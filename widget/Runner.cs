using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Globalization;
using System.Net;
using System.Text;
using System.Threading;

namespace AIUsageMetrics
{
    public enum DashboardHealthAction { Open, Retry, StopOwned, LeaveRunning }

    // Decisions only: no network, filesystem, process or timer dependencies.
    public static class RunnerLogic
    {
        public static DashboardHealthAction DashboardHealth(bool healthy, int attempts, bool sameOwnedPid)
        {
            if (healthy) return DashboardHealthAction.Open;
            if (attempts < 3) return DashboardHealthAction.Retry;
            return sameOwnedPid ? DashboardHealthAction.StopOwned : DashboardHealthAction.LeaveRunning;
        }

        public static bool IsAbsoluteDirectory(string directory)
        {
            if (String.IsNullOrWhiteSpace(directory)) return false;
            try
            {
                string root = Path.GetPathRoot(directory);
                return Path.IsPathRooted(directory) && root != null && root.Length >= 3;
            }
            catch (ArgumentException) { return false; }
        }

        public static bool DeferForResume(DateTimeOffset now, DateTimeOffset? resumedAt, bool lockOwnerAlive)
        {
            return lockOwnerAlive && resumedAt.HasValue && now < resumedAt.Value.AddSeconds(60);
        }
    }

    internal sealed partial class Runner : IDisposable
    {
        private readonly object gate = new object();
        private readonly string dataDir;
        private readonly string appRoot;
        private readonly string nodePath;
        private readonly ManualResetEvent stopping = new ManualResetEvent(false);
        private readonly CollectorSchedule schedule = new CollectorSchedule(DateTimeOffset.UtcNow);
        private readonly WidgetLog log;
        private Process collector;
        private int collectorPid;
        private bool stateErrorReported;
        private bool collectorHung;
        private DateTimeOffset nextStopAttempt;
        private Process dashboard;
        private bool openingDashboard;
        private DateTimeOffset? resumedAt;
        private bool resumeWaitLogged;
        private bool disposed;
        private bool nodeMissing;
        private string foundNode;
        private string lastError = "";
        public event EventHandler Changed;
        public event Action<string> MissingNode;
        public event Action<string> DashboardReady;
        public event Action<string> DashboardFailed;

        public Runner(string directory)
        {
            dataDir = directory;
            log = new WidgetLog(dataDir);
            appRoot = AppPaths.Discover(AppDomain.CurrentDomain.BaseDirectory, null);
            nodePath = "";
            string configFile = Path.Combine(dataDir, "config.json");
            try
            {
                if (File.Exists(configFile))
                {
                    Dictionary<string, object> config = Json.Parse(ReadJsonFile(configFile));
                    string root = Json.String(config, "appRoot");
                    if (!String.IsNullOrWhiteSpace(root)) appRoot = AppPaths.Discover(AppDomain.CurrentDomain.BaseDirectory, root);
                    nodePath = Json.String(config, "nodePath");
                }
            }
            catch (Exception) { lastError = "Cannot read widget settings in config.json"; }
            log.Write("widget start version=" + typeof(Runner).Assembly.GetName().Version.ToString(3)
                + " appRoot=" + Quote(appRoot) + " node=" + Quote(FindNode() ?? (String.IsNullOrWhiteSpace(nodePath) ? "node.exe" : nodePath)));
            if (lastError.Length > 0) log.Write("error " + lastError);
            log.Write("collection requested reason=startup delay=15s");
            InitializeLimits();
            InitializeHub();
        }

        public bool IsCollecting { get { lock (gate) return collector != null; } }
        public string LastError { get { lock (gate) return lastError; } }
        public bool NodeUnavailable { get { lock (gate) return nodeMissing; } }
        private void Notify() { EventHandler handler = Changed; if (handler != null) handler(this, EventArgs.Empty); }
        private void Error(string message)
        {
            lock (gate) lastError = message;
            if (message.Length > 0) log.Write("error " + message);
            Notify();
        }
        private void DashboardError(string message)
        {
            Error(message);
            Action<string> handler = DashboardFailed;
            if (handler != null) handler(message);
        }
        private static string ReadJsonFile(string file)
        {
            using (FileStream stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                if (stream.Length > 4 * 1024 * 1024) throw new InvalidDataException("JSON file is too large");
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8)) return reader.ReadToEnd();
            }
        }

        // The PATH scan runs at most once per successful find; later calls only
        // re-check the cached file, so a dead network drive on PATH cannot
        // stall the UI thread again.
        private string FindNode()
        {
            string cached = foundNode;
            if (cached != null && File.Exists(cached)) return cached;
            string found = ScanForNode();
            foundNode = found;
            return found;
        }

        private string ScanForNode()
        {
            string wanted = String.IsNullOrWhiteSpace(nodePath) ? "node.exe" : Environment.ExpandEnvironmentVariables(nodePath);
            if (Path.IsPathRooted(wanted)) return File.Exists(wanted) ? wanted : null;
            if (!String.IsNullOrWhiteSpace(nodePath))
            {
                string local = Path.Combine(appRoot, wanted);
                if (File.Exists(local)) return local;
            }
            foreach (string directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
            {
                try
                {
                    string absolute = directory.Trim().Trim('"');
                    if (!RunnerLogic.IsAbsoluteDirectory(absolute)) continue;
                    string file = Path.Combine(absolute, wanted);
                    if (File.Exists(file)) return file;
                }
                catch (ArgumentException) { }
            }
            string standard = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            return String.IsNullOrWhiteSpace(nodePath) && File.Exists(standard) ? standard : null;
        }

        private string NodeOrError()
        {
            string node = FindNode();
            if (node != null) { lock (gate) nodeMissing = false; return node; }
            lock (gate) nodeMissing = true;
            const string message = "Node.js was not found. Set nodePath in config.json or put node.exe on PATH, then restart the widget.";
            Error(message);
            Action<string> handler = MissingNode;
            if (handler != null) handler(message);
            return null;
        }

        // Windows CommandLineToArgvW quoting, including embedded quotes and a
        // trailing backslash. No shell is involved in either Node launch.
        internal static string Quote(string value)
        {
            StringBuilder result = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in value)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') result.Append('\\', slashes * 2 + 1);
                else result.Append('\\', slashes);
                result.Append(c); slashes = 0;
            }
            result.Append('\\', slashes * 2); result.Append('"');
            return result.ToString();
        }

        private Process NewProcess(string node, string arguments)
        {
            Process process = new Process();
            // Children run from the data folder: a process's current directory cannot be
            // renamed or deleted on Windows, and the install folder must stay replaceable.
            try { Directory.CreateDirectory(dataDir); } catch (Exception) { /* Start reports the failure. */ }
            process.StartInfo = new ProcessStartInfo(node, arguments) { WorkingDirectory = dataDir,
                CreateNoWindow = true, UseShellExecute = false, WindowStyle = ProcessWindowStyle.Hidden };
            process.StartInfo.EnvironmentVariables["AIUM_DATA_DIR"] = dataDir;
            process.EnableRaisingEvents = true;
            return process;
        }

        private DateTimeOffset? SummaryTime()
        {
            try
            {
                Summary summary = Summary.Parse(ReadJsonFile(Path.Combine(dataDir, "summary.json")));
                return summary.Ok && summary.HasTimestamp ? (DateTimeOffset?)summary.GeneratedAt : null;
            }
            catch (Exception) { return null; }
        }

        private string Duration(DateTimeOffset now)
        {
            return Math.Max(0, schedule.LastStart.HasValue ? (now - schedule.LastStart.Value).TotalSeconds : 0)
                .ToString("0.0", CultureInfo.InvariantCulture) + "s";
        }

        private void RecordResult(DateTimeOffset now, int? code, bool hung, string failure)
        {
            bool success = schedule.Finish(now, code, hung ? null : SummaryTime());
            lastError = success ? "" : failure ?? (hung ? "Collector was stopped after 45 minutes"
                : !code.HasValue ? "Cannot read collector exit code or start the collector"
                : code != 0 ? "Collector exited with code " + code : "Collector produced no new successful summary.json");
            if (!success)
            {
                log.Write("error " + lastError);
                log.Write("collector retry delay=" + (schedule.Failures == 1 ? "1m" : schedule.Failures == 2 ? "5m" : "10m")
                    + " failures=" + schedule.Failures);
            }
        }

        private void FinishCollector(Process process, DateTimeOffset now, string source, bool hung)
        {
            if (collector != process) return;
            int? code = null;
            try { code = process.ExitCode; }
            catch (Exception error) { log.Write("error collector exit-code pid=" + collectorPid + " type=" + error.GetType().Name); }
            finally
            {
                // Both the event and watchdog use this path. Even ExitCode/summary failures release ownership.
                collector = null;
                try
                {
                    log.Write("collector exit pid=" + collectorPid + " code=" + (code.HasValue ? code.Value.ToString(CultureInfo.InvariantCulture) : "unknown")
                        + " duration=" + Duration(now) + " source=" + source);
                    RecordResult(now, code, hung || collectorHung, null);
                }
                finally { process.Dispose(); Notify(); }
            }
        }

        private void ReconcileCollector(DateTimeOffset now)
        {
            Process process = collector;
            if (process == null)
            {
                if (schedule.Running) RecordResult(now, null, false, "Collector process state was lost");
                return;
            }
            bool exited = false;
            try { exited = process.HasExited; stateErrorReported = false; }
            catch (Exception error)
            {
                if (!stateErrorReported) log.Write("error collector state pid=" + collectorPid + " type=" + error.GetType().Name);
                stateErrorReported = true;
            }
            CollectorAction action = schedule.Decide(now, true, exited);
            if (action == CollectorAction.ClearExited) FinishCollector(process, now, "tick", false);
            else if (action == CollectorAction.LogLongRunning)
            {
                schedule.MarkLongRunning();
                log.Write("collector long-running pid=" + collectorPid + " duration=" + Duration(now));
            }
            else if (action == CollectorAction.StopHung && now >= nextStopAttempt)
            {
                nextStopAttempt = now.AddMinutes(1);
                collectorHung = true;
                log.Write("collector hung pid=" + collectorPid + " duration=" + Duration(now) + " action=stop-owned-child");
                try
                {
                    // Only the Process instance returned by our own Start, never a name or discovered PID.
                    process.Kill();
                    if (process.WaitForExit(1000)) FinishCollector(process, now, "hung", true);
                    else log.Write("collector stop pending pid=" + collectorPid);
                }
                catch (Exception error) { log.Write("error collector stop pid=" + collectorPid + " type=" + error.GetType().Name); }
                // Retain ownership until exit is confirmed, so a failed kill cannot create overlapping collectors.
            }
        }

        public void RequestCollection(string reason)
        {
            lock (gate)
            {
                if (disposed) return;
                DateTimeOffset now = DateTimeOffset.UtcNow;
                if (reason == "resume") { resumedAt = now; resumeWaitLogged = false; }
                ReconcileCollector(now);
                schedule.Request(now);
                RequestWakeLimits(now);
                log.Write("collection requested reason=" + reason + " delay=15s");
            }
            Notify();
        }

        public void Tick() { RunCollection(false); TickLimits(); TickHub(); }
        public void Collect() { RunCollection(true); }

        private bool CollectorLockOwnerAlive()
        {
            try
            {
                Dictionary<string, object> row = Json.Parse(ReadJsonFile(Path.Combine(dataDir, "collector.lock")));
                long pid = Json.Integer(row, "pid");
                if (pid <= 0 || pid > Int32.MaxValue) return false;
                using (Process owner = Process.GetProcessById((int)pid)) return !owner.HasExited;
            }
            catch (System.ComponentModel.Win32Exception) { return true; /* Inaccessible may still be alive. */ }
            catch (Exception) { return false; }
        }

        private void RunCollection(bool force)
        {
            lock (gate)
            {
                if (disposed) return;
                DateTimeOffset now = DateTimeOffset.UtcNow;
                ReconcileCollector(now);
                if (collector != null || !force && schedule.Decide(now, false, false) != CollectorAction.Start) return;
                // Give a suspended live owner time to refresh its heartbeat after resume.
                // The collector still applies its normal 10-minute stale rule after this grace.
                if (RunnerLogic.DeferForResume(now, resumedAt, true) && CollectorLockOwnerAlive())
                {
                    if (!resumeWaitLogged) log.Write("collection deferred reason=resume live-lock grace=60s");
                    resumeWaitLogged = true;
                    return;
                }
                if (resumeWaitLogged) { log.Write("collection resume grace complete action=start"); resumeWaitLogged = false; }
                schedule.Begin(now, SummaryTime());
                string flags = "--max-old-space-size=96 --max-semi-space-size=1 --initial-old-space-size=4 "
                    + "--heap-growing-percent=10 --optimize-for-size --single-threaded-gc --expose-gc "
                    + "--disable-warning=ExperimentalWarning ";
                Process process = null;
                try
                {
                    string node = NodeOrError();
                    if (node == null) { RecordResult(now, null, false, lastError); return; }
                    string script = Path.Combine(appRoot, "collector", "collector.mjs");
                    if (!File.Exists(script))
                    {
                        RecordResult(now, null, false, "Collector script was not found; check appRoot in config.json");
                        Notify(); return;
                    }
                    process = NewProcess(node, flags + Quote(script) + " collect --quiet");
                    collector = process;
                    process.Exited += delegate
                    {
                        // Process can raise Exited while holding its own lock (including from HasExited).
                        // Queue first to avoid reversing that lock and gate during watchdog cleanup.
                        ThreadPool.QueueUserWorkItem(delegate
                        {
                            lock (gate)
                            {
                                try { if (!disposed) FinishCollector(process, DateTimeOffset.UtcNow, "event", false); }
                                finally { if (collector == process) collector = null; }
                            }
                        });
                    };
                    lastError = ""; stateErrorReported = false; collectorHung = false; nextStopAttempt = DateTimeOffset.MinValue;
                    if (!process.Start()) throw new InvalidOperationException("Process did not start");
                    collectorPid = process.Id;
                    log.Write("collector start pid=" + collectorPid);
                }
                catch (Exception error)
                {
                    collector = null;
                    if (process != null) process.Dispose();
                    RecordResult(now, null, false, "Cannot start the collector type=" + error.GetType().Name);
                }
            }
            Notify();
        }

        private sealed class DashboardInfo
        {
            public int Port;
            public string Token;
            public int Pid;
        }

        private DashboardInfo ReadDashboard()
        {
            try
            {
                Dictionary<string, object> row = Json.Parse(ReadJsonFile(Path.Combine(dataDir, "dashboard.json")));
                long port = Json.Integer(row, "port");
                string token = Json.String(row, "token");
                if (port < 1 || port > 65535 || String.IsNullOrEmpty(token)) return null;
                return new DashboardInfo { Port = (int)port, Token = token, Pid = (int)Math.Min(Int32.MaxValue, Json.Integer(row, "pid")) };
            }
            catch (Exception) { return null; }
        }
        private bool OpenHealthy(int timeout)
        {
            DashboardInfo info = ReadDashboard();
            if (info == null) return false;
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + info.Port + "/health");
                request.Timeout = timeout; request.ReadWriteTimeout = timeout;
                request.Proxy = null; request.AllowAutoRedirect = false; request.KeepAlive = false;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                    if (response.StatusCode != HttpStatusCode.OK) return false;
                Error("");
                Action<string> handler = DashboardReady;
                if (handler != null) handler("http://127.0.0.1:" + info.Port + "/?t=" + Uri.EscapeDataString(info.Token));
                return true;
            }
            catch (WebException) { return false; }
            catch (IOException) { return false; }
        }

        // All health probes failed. A dashboard this widget started itself may be stuck. It is
        // stopped through that exact Process object, never by name or PID lookup. Returns false when
        // it could not be stopped; `stopped` is the process to forget once the lock is retaken.
        private bool StopOwnedDashboard(Process expected, int expectedPid, out Process stopped)
        {
            stopped = null;
            Process old;
            lock (gate)
            {
                old = dashboard;
                if (old == null || disposed) return true;
                try
                {
                    DashboardInfo info = ReadDashboard();
                    if (old != expected || old.Id != expectedPid || info != null && info.Pid != expectedPid)
                    {
                        log.Write("dashboard stop skipped reason=ownership-changed");
                        return true;
                    }
                    stopped = old;
                    if (old.HasExited) return true;
                }
                catch (InvalidOperationException) { return true; }
                catch (System.ComponentModel.Win32Exception) { return false; }
                log.Write("dashboard health failed all=3 pid=" + expectedPid + " action=stop-owned-child");
                try { old.Kill(); }
                catch (InvalidOperationException) { /* Exited meanwhile. */ }
                catch (System.ComponentModel.Win32Exception) { /* Verified by the wait below. */ }
            }
            // Outside the lock: its Exited handler needs the lock to clear the field.
            try { return old.WaitForExit(5000); }
            catch (InvalidOperationException) { return true; /* Exited handler already disposed it. */ }
            catch (System.ComponentModel.Win32Exception) { return false; }
        }

        public void OpenDashboard()
        {
            lock (gate) { if (disposed || openingDashboard) return; openingDashboard = true; }
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    Process expected;
                    int expectedPid = 0;
                    lock (gate)
                    {
                        if (disposed) return;
                        expected = dashboard;
                        if (expected != null) expectedPid = expected.Id;
                    }
                    DashboardHealthAction decision;
                    for (int attempt = 1; ; attempt++)
                    {
                        if (stopping.WaitOne(0)) return;
                        int timeout = attempt == 1 ? 1000 : 4000;
                        bool healthy = OpenHealthy(timeout);
                        bool sameOwnedPid;
                        lock (gate)
                        {
                            if (disposed) return;
                            DashboardInfo info = ReadDashboard();
                            sameOwnedPid = expected != null && dashboard == expected && expected.Id == expectedPid
                                && (info == null || info.Pid == expectedPid);
                        }
                        decision = RunnerLogic.DashboardHealth(healthy, attempt, sameOwnedPid);
                        log.Write("dashboard health attempt=" + attempt + " timeout=" + timeout + " healthy=" + healthy + " action=" + decision);
                        if (decision == DashboardHealthAction.Open) return;
                        if (decision != DashboardHealthAction.Retry) break;
                        if (stopping.WaitOne(1000)) { log.Write("dashboard health retry cancelled reason=widget-stopping"); return; }
                    }
                    string script = Path.Combine(appRoot, "dashboard", "server.mjs");
                    if (!File.Exists(script)) { DashboardError("Dashboard not built yet"); return; }
                    string node = NodeOrError();
                    if (node == null) return;
                    Process hung = null;
                    if (decision == DashboardHealthAction.StopOwned && !StopOwnedDashboard(expected, expectedPid, out hung))
                    { DashboardError("Cannot stop the unresponsive dashboard"); return; }
                    using (AutoResetEvent changed = new AutoResetEvent(false))
                    using (FileSystemWatcher watcher = new FileSystemWatcher(dataDir, "dashboard.json"))
                    {
                        FileSystemEventHandler change = delegate { try { changed.Set(); } catch (ObjectDisposedException) { } };
                        RenamedEventHandler rename = delegate { try { changed.Set(); } catch (ObjectDisposedException) { } };
                        watcher.Changed += change; watcher.Created += change; watcher.Renamed += rename;
                        watcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size;
                        watcher.EnableRaisingEvents = true;
                        Stopwatch watch = Stopwatch.StartNew();
                        bool startedExited = false;
                        int startedCode = 0;
                        lock (gate)
                        {
                            if (disposed) return;
                            // The stopped dashboard's Exited handler may not have run yet; it ignores
                            // a process that is no longer the current one.
                            if (hung != null && dashboard == hung) dashboard = null;
                            // Health failed, so any dashboard.json is stale (or its PID was reused).
                            // server.mjs revalidates the state file and holds a start lock itself.
                            if (dashboard == null)
                            {
                                string dashboardFlags = "--max-old-space-size=16 --max-semi-space-size=1 --initial-old-space-size=2 " +
                                    "--heap-growing-percent=10 --optimize-for-size --single-threaded-gc " +
                                    "--lite-mode --disable-warning=ExperimentalWarning ";
                                Process process = NewProcess(node, dashboardFlags + Quote(script));
                                dashboard = process;
                                process.Exited += delegate
                                {
                                    int code = -1;
                                    try { code = process.ExitCode; } catch (InvalidOperationException) { }
                                    lock (gate)
                                    {
                                        if (dashboard == process) dashboard = null;
                                        startedExited = true; startedCode = code;
                                    }
                                    process.Dispose();
                                    try { changed.Set(); } catch (ObjectDisposedException) { }
                                };
                                try { process.Start(); }
                                catch { dashboard = null; process.Dispose(); throw; }
                            }
                        }
                        // Event-driven startup wait, not a periodic health poll.
                        while (watch.ElapsedMilliseconds < 10000)
                        {
                            if (stopping.WaitOne(0)) return;
                            int remaining = (int)Math.Max(1, 10000 - watch.ElapsedMilliseconds);
                            if (OpenHealthy(Math.Min(1000, remaining))) return;
                            bool exited; int exitCode;
                            lock (gate) { exited = startedExited; exitCode = startedCode; }
                            if (exited)
                            {
                                DashboardError(exitCode == 0 ? "Dashboard exited before it became ready"
                                    : "Dashboard exited with code " + exitCode);
                                return;
                            }
                            remaining = (int)Math.Max(0, 10000 - watch.ElapsedMilliseconds);
                            int signaled = WaitHandle.WaitAny(new WaitHandle[] { changed, stopping }, remaining);
                            if (signaled == 1) return;
                            if (signaled == WaitHandle.WaitTimeout) break;
                        }
                        DashboardError("Dashboard did not become ready within 10 seconds");
                    }
                }
                catch (Exception) { DashboardError("Cannot start the dashboard"); }
                finally
                {
                    lock (gate) { openingDashboard = false; if (disposed) stopping.Dispose(); }
                }
            });
        }

        public void Dispose()
        {
            lock (gate)
            {
                if (disposed) return;
                disposed = true; stopping.Set();
                DisposeLimits();
                DisposeHub();
                if (collector != null) { collector.EnableRaisingEvents = false; collector.Dispose(); collector = null; }
                if (dashboard != null) { dashboard.EnableRaisingEvents = false; dashboard.Dispose(); dashboard = null; }
                if (!openingDashboard) stopping.Dispose();
            }
            // Children finish normally. Disposing a Process never kills it.
            // An active startup waiter disposes its stop handle when it exits.
        }
        partial void InitializeLimits();
        partial void RequestWakeLimits(DateTimeOffset now);
        partial void TickLimits();
        partial void DisposeLimits();
        partial void InitializeHub();
        partial void TickHub();
        partial void DisposeHub();
    }
}
