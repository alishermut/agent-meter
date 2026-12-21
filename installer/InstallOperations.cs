using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Management;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace AIUsageMetrics.Installer
{
    internal sealed class NodeResult
    {
        public string Version = "not found";
        public bool Supported;
    }

    internal static class InstallOperations
    {
        internal static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        internal static readonly string Install = InstallerLogic.InstallPath(Local);
        internal static readonly string Data = InstallerLogic.DataPath(Local);
        internal static string Version { get { return Assembly.GetExecutingAssembly().GetName().Version.ToString(3); } }
        private static string Widget { get { return Path.Combine(Install, "widget", "AIUsageMetrics.exe"); } }
        private static string StartLink { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Agent Meter.lnk"); } }
        private static string StartupLink { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), "Agent Meter.lnk"); } }
        private static string SyncLink { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Agent Meter - Set up sync.lnk"); } }

        private static bool HasPath(List<string> list, string path)
        {
            foreach (string item in list) if (String.Equals(item, path, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        // Full paths only. A bare "node.exe" would be resolved by Windows from this program's own
        // folder (often Downloads) first, so a planted binary there would run. Relative PATH
        // entries are skipped for the same reason.
        internal static List<string> NodeCandidates()
        {
            List<string> candidates = new List<string>();
            foreach (string entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
            {
                try
                {
                    string directory = entry.Trim().Trim('"');
                    if (!InstallerLogic.IsAbsoluteDirectory(directory)) continue;
                    string file = Path.Combine(directory, "node.exe");
                    if (File.Exists(file) && !HasPath(candidates, file)) candidates.Add(file);
                }
                catch (ArgumentException) { /* Invalid PATH entry. */ }
            }
            string standard = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            if (File.Exists(standard) && !HasPath(candidates, standard)) candidates.Add(standard);
            return candidates;
        }

        internal static NodeResult CheckNode()
        {
            NodeResult found = new NodeResult();
            foreach (string candidate in NodeCandidates())
            {
                try
                {
                    using (Process probe = new Process())
                    {
                        probe.StartInfo = new ProcessStartInfo(candidate, "--version") {
                            UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
                            RedirectStandardOutput = true, RedirectStandardError = true
                        };
                        string output = "";
                        probe.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { if (e.Data != null && e.Data.Length < 256) output = e.Data; };
                        probe.Start(); probe.BeginOutputReadLine(); probe.BeginErrorReadLine();
                        if (!probe.WaitForExit(2000))
                        {
                            // Only this exact probe process is stopped, never a process found by name.
                            probe.Kill(); probe.WaitForExit(1000); continue;
                        }
                        probe.WaitForExit();
                        int major = InstallerLogic.NodeMajor(output);
                        if (major < 0 || probe.ExitCode != 0) continue;
                        NodeResult result = new NodeResult { Version = output, Supported = major >= 24 };
                        if (result.Supported) return result;
                        found = result;
                    }
                }
                catch (Exception) { /* Try the standard Node installation as well. */ }
            }
            return found;
        }

        // An elevated widget owns handles that a normal process is not allowed to open.
        private const string ElevatedWidgetMessage = "The widget is running as administrator. Close it from its tray menu and try again.";

        internal static void StopWidget()
        {
            try { using (EventWaitHandle signal = EventWaitHandle.OpenExisting(@"Local\AIUsageMetrics.Widget.Exit")) signal.Set(); }
            catch (WaitHandleCannotBeOpenedException) { }
            catch (UnauthorizedAccessException) { throw new IOException(ElevatedWidgetMessage); }
            try
            {
                using (Mutex mutex = Mutex.OpenExisting(@"Local\AIUsageMetrics.Widget"))
                {
                    bool acquired;
                    try { acquired = mutex.WaitOne(10000); } catch (AbandonedMutexException) { acquired = true; }
                    if (!acquired) throw new IOException("The widget did not close within 10 seconds. Close it from its tray menu and try again.");
                    mutex.ReleaseMutex();
                }
            }
            catch (WaitHandleCannotBeOpenedException) { }
            catch (UnauthorizedAccessException) { throw new IOException(ElevatedWidgetMessage); }
        }

        internal static void StopDashboard()
        {
            string file = Path.Combine(Data, "dashboard.json");
            if (!File.Exists(file)) return;
            Dictionary<string, object> state;
            try
            {
                using (FileStream stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    if (stream.Length > 16384) return;
                    using (StreamReader reader = new StreamReader(stream)) state = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                }
                int pid = Convert.ToInt32(state["pid"]), port = Convert.ToInt32(state["port"]);
                string token = Convert.ToString(state["token"]);
                if (pid < 1 || port < 1 || port > 65535 || !System.Text.RegularExpressions.Regex.IsMatch(token, "^[a-f0-9]{64}$")) return;
                using (Process process = Process.GetProcessById(pid))
                {
                    if (process.HasExited) return;
                    bool matches = false;
                    using (ManagementObject record = new ManagementObject("Win32_Process.Handle='" + pid + "'"))
                    {
                        record.Get();
                        string executable = Convert.ToString(record["ExecutablePath"]);
                        matches = String.Equals(Path.GetFileName(executable), "node.exe", StringComparison.OrdinalIgnoreCase)
                            && InstallerLogic.IsInstalledDashboard(Convert.ToString(record["CommandLine"]), Install);
                    }
                    if (!matches) return;
                    Stopwatch deadline = Stopwatch.StartNew();
                    HttpWebRequest request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/shutdown?t=" + token);
                    request.Proxy = null; request.Method = "POST"; request.Timeout = 2000; request.ReadWriteTimeout = 2000;
                    request.Headers["Origin"] = "http://127.0.0.1:" + port; request.ContentLength = 0;
                    using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                        if (response.StatusCode != HttpStatusCode.Accepted) throw new IOException("Dashboard refused to shut down.");
                    if (!process.WaitForExit(Math.Max(1, 5000 - (int)deadline.ElapsedMilliseconds)))
                        throw new IOException("The dashboard did not close within 5 seconds. Close it and try uninstalling again.");
                }
            }
            catch (ArgumentException) { /* State names a process that no longer exists. */ }
            catch (FileNotFoundException) { }
            catch (KeyNotFoundException) { }
        }

        // Installed collectors are node.exe processes whose script argument is exactly the installed
        // collector\collector.mjs. Found through WMI like the dashboard, never by process name alone.
        private static List<int> InstalledCollectorPids()
        {
            List<int> result = new List<int>();
            try
            {
                using (ManagementObjectSearcher searcher = new ManagementObjectSearcher("SELECT ProcessId, ExecutablePath, CommandLine FROM Win32_Process WHERE Name = 'node.exe'"))
                using (ManagementObjectCollection records = searcher.Get())
                    foreach (ManagementBaseObject record in records)
                        using (record)
                        {
                            string executable = Convert.ToString(record["ExecutablePath"]);
                            if (!String.Equals(Path.GetFileName(executable), "node.exe", StringComparison.OrdinalIgnoreCase)) continue;
                            if (!InstallerLogic.IsInstalledCollector(Convert.ToString(record["CommandLine"]), Install)) continue;
                            result.Add(Convert.ToInt32(record["ProcessId"]));
                        }
            }
            catch (ManagementException) { /* WMI unavailable: the folder retries below report any real lock. */ }
            return result;
        }
        internal static void StopHub()
        {
            foreach (int pid in InstalledCollectorPids())
            {
                try {
                    using (Process process = Process.GetProcessById(pid))
                    using (ManagementObject record = new ManagementObject("Win32_Process.Handle='" + pid + "'"))
                    {
                        record.Get();
                        if (!String.Equals(Path.GetFileName(Convert.ToString(record["ExecutablePath"])), "node.exe", StringComparison.OrdinalIgnoreCase)
                            || !InstallerLogic.IsInstalledHub(Convert.ToString(record["CommandLine"]), Install) || process.HasExited) continue;
                        process.Kill(); process.WaitForExit(5000);
                    }
                } catch (ArgumentException) { } catch (InvalidOperationException) { }
                catch (ManagementException) { } catch (System.ComponentModel.Win32Exception) { }
            }
        }

        // A running collector may hold the install folder, so wait for it to finish; after 30 seconds
        // stop exactly the processes that were verified above, never anything found by name.
        internal static void StopCollector()
        {
            Stopwatch wait = Stopwatch.StartNew();
            while (InstalledCollectorPids().Count > 0)
            {
                if (wait.ElapsedMilliseconds >= 30000) break;
                Thread.Sleep(500);
            }
            foreach (int pid in InstalledCollectorPids())
            {
                try
                {
                    using (Process process = Process.GetProcessById(pid))
                    {
                        if (process.HasExited) continue;
                        process.Kill();
                        process.WaitForExit(5000);
                    }
                }
                catch (ArgumentException) { /* Already gone. */ }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
            if (InstalledCollectorPids().Count > 0) throw new IOException("The collector did not close. End it from Task Manager and try again.");
        }

        // Antivirus scanners and a child that is still exiting can briefly hold a folder.
        private static void Retry(Action action)
        {
            for (int attempt = 1; ; attempt++)
            {
                try { action(); return; }
                catch (IOException) { if (attempt >= 10) throw; }
                catch (UnauthorizedAccessException) { if (attempt >= 10) throw; }
                Thread.Sleep(500);
            }
        }
        private static void MoveFolder(string source, string target) { Retry(delegate { Directory.Move(source, target); }); }
        private static void DeleteFolder(string folder) { Retry(delegate { if (Directory.Exists(folder)) Directory.Delete(folder, true); }); }

        private static bool ContainsReparsePoint(string folder)
        {
            if ((File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0) return true;
            foreach (string entry in Directory.GetFileSystemEntries(folder))
            {
                FileAttributes attributes = File.GetAttributes(entry);
                if ((attributes & FileAttributes.ReparsePoint) != 0) return true;
                if ((attributes & FileAttributes.Directory) != 0 && ContainsReparsePoint(entry)) return true;
            }
            return false;
        }

        // Only direct siblings with the exact generated names are eligible. Never follow links,
        // including links within an otherwise ordinary leftover tree.
        internal static void CleanupInstallLeftovers(string parent, string currentInstall, Action<string> writeLog)
        {
            try
            {
                if (!Directory.Exists(parent)) return;
                if ((File.GetAttributes(parent) & FileAttributes.ReparsePoint) != 0)
                { writeLog("leftover cleanup skipped reason=parent-reparse-point"); return; }
                foreach (string folder in Directory.GetDirectories(parent))
                {
                    if (!InstallerLogic.IsInstallLeftoverFolderName(Path.GetFileName(folder))) continue;
                    try
                    {
                        if (InstallerLogic.SamePath(folder, currentInstall))
                        { writeLog("leftover cleanup skipped folder=" + folder + " reason=current-install"); continue; }
                        if (ContainsReparsePoint(folder))
                        { writeLog("leftover cleanup skipped folder=" + folder + " reason=reparse-point"); continue; }
                        Directory.Delete(folder, true);
                        writeLog("leftover cleanup deleted folder=" + folder);
                    }
                    catch (Exception error) { writeLog("leftover cleanup failed folder=" + folder + " type=" + error.GetType().Name); }
                }
            }
            catch (Exception error) { writeLog("leftover cleanup failed type=" + error.GetType().Name); }
        }

        private static void LogInstallCleanup(string message)
        {
            try
            {
                Directory.CreateDirectory(Data);
                File.AppendAllText(Path.Combine(Data, "installer.log"), DateTimeOffset.Now.ToString("o") + " " + message + Environment.NewLine, Encoding.UTF8);
            }
            catch (Exception) { /* Cleanup and its logging are best effort. */ }
        }

        private static void Extract(string stage)
        {
            using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("AIUsageMetrics.Payload.zip"))
            {
                if (payload == null) throw new InvalidDataException("Installer payload is missing.");
                using (ZipArchive archive = new ZipArchive(payload, ZipArchiveMode.Read))
                {
                    HashSet<string> names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (ZipArchiveEntry entry in archive.Entries)
                    {
                        string name = entry.FullName;
                        if (!InstallerLogic.IncludePayloadFile(name) || name.Contains("..") || name.Contains(":") || !names.Add(name))
                            throw new InvalidDataException("Unexpected payload entry.");
                        string target = Path.GetFullPath(Path.Combine(stage, name));
                        if (!target.StartsWith(stage + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Invalid payload path.");
                        Directory.CreateDirectory(Path.GetDirectoryName(target));
                        entry.ExtractToFile(target);
                    }
                }
            }
            foreach (string required in new string[] { "collector/collector.mjs", "collector/setup-device.ps1", "dashboard/server.mjs", "widget/AIUsageMetrics.exe", "package.json", "README.md", "THIRD_PARTY_NOTICES.md" })
                if (!File.Exists(Path.Combine(stage, required))) throw new InvalidDataException("Incomplete installer payload.");
        }

        private static void Shortcut(string file)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            object shell = null, link = null;
            try
            {
                Type type = Type.GetTypeFromProgID("WScript.Shell", true);
                shell = Activator.CreateInstance(type);
                link = type.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { file });
                Type linkType = link.GetType();
                bool sync = InstallerLogic.SamePath(file, SyncLink);
                linkType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, link, new object[] { sync ? InstallerLogic.SetupShortcutTarget(Environment.GetFolderPath(Environment.SpecialFolder.Windows)) : Widget });
                if (sync) linkType.InvokeMember("Arguments", BindingFlags.SetProperty, null, link, new object[] { InstallerLogic.SetupShortcutArguments(Install) });
                linkType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, link, new object[] { Install });
                linkType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, link, new object[] { Widget + ",0" });
                linkType.InvokeMember("Description", BindingFlags.SetProperty, null, link, new object[] { "Agent Meter" });
                linkType.InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
            }
            finally
            {
                if (link != null) Marshal.FinalReleaseComObject(link);
                if (shell != null) Marshal.FinalReleaseComObject(shell);
            }
        }

        private static Dictionary<string, object> ReadRegistration()
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(InstallerLogic.RegistryPath))
            {
                if (key == null) return null;
                Dictionary<string, object> result = new Dictionary<string, object>();
                foreach (string name in key.GetValueNames()) result[name] = key.GetValue(name);
                return result;
            }
        }
        private static void WriteRegistration(Dictionary<string, object> values)
        {
            Registry.CurrentUser.DeleteSubKeyTree(InstallerLogic.RegistryPath, false);
            if (values == null) return;
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(InstallerLogic.RegistryPath))
                foreach (KeyValuePair<string, object> pair in values)
                    key.SetValue(pair.Key, pair.Value, pair.Value is int ? RegistryValueKind.DWord : RegistryValueKind.String);
        }
        private static void RestoreLink(string file, byte[] bytes)
        {
            if (bytes == null) { if (File.Exists(file)) File.Delete(file); }
            else File.WriteAllBytes(file, bytes);
        }

        // A previous run may have been interrupted after moving the old install aside.
        private static void ResolveBackup(string backup)
        {
            if (!Directory.Exists(backup)) return;
            if (!Directory.Exists(Install))
            {
                MoveFolder(backup, Install);
                return;
            }
            if (File.Exists(Widget))
            {
                try { DeleteFolder(backup); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            if (Directory.Exists(backup)) throw new IOException("A previous backup is still present at " + backup + ". Preserve it before trying again.");
        }

        // Every step is independent so one failure cannot strand the backup.
        private static void RollBack(bool oldMoved, bool newMoved, bool integrated, string backup,
            byte[] start, byte[] login, byte[] sync, Dictionary<string, object> registration)
        {
            bool cleared = !newMoved;
            if (newMoved)
            {
                try { DeleteFolder(Install); cleared = true; }
                catch (Exception) { }
                if (!cleared)
                {
                    try { MoveFolder(Install, Install + ".failed-" + Guid.NewGuid().ToString("N")); cleared = true; }
                    catch (Exception) { }
                }
            }
            if (oldMoved && cleared)
            {
                try { MoveFolder(backup, Install); }
                catch (Exception) { }
            }
            if (integrated)
            {
                try { RestoreLink(StartLink, start); } catch (Exception) { }
                try { RestoreLink(StartupLink, login); } catch (Exception) { }
                try { RestoreLink(SyncLink, sync); } catch (Exception) { }
                try { WriteRegistration(registration); } catch (Exception) { }
            }
        }

        internal static void InstallApp(bool startup, Action<string> progress)
        {
            progress("Closing the widget, hub, dashboard and collector..."); StopWidget(); StopHub(); StopDashboard(); StopCollector();
            string parent = Path.GetDirectoryName(Install);
            Directory.CreateDirectory(parent);
            CleanupInstallLeftovers(parent, Install, LogInstallCleanup);
            string stage = Path.Combine(parent, "Agent Meter.new-" + Guid.NewGuid().ToString("N"));
            string backup = Install + ".old";
            ResolveBackup(backup);
            byte[] start = File.Exists(StartLink) ? File.ReadAllBytes(StartLink) : null;
            byte[] login = File.Exists(StartupLink) ? File.ReadAllBytes(StartupLink) : null;
            byte[] sync = File.Exists(SyncLink) ? File.ReadAllBytes(SyncLink) : null;
            Dictionary<string, object> registration = ReadRegistration();
            bool oldMoved = false, newMoved = false, integrated = false;
            Directory.CreateDirectory(stage);
            try
            {
                progress("Extracting application files..."); Extract(stage);
                File.Copy(Assembly.GetExecutingAssembly().Location, Path.Combine(stage, "Uninstall.exe"));
                progress("Installing...");
                if (Directory.Exists(Install)) { MoveFolder(Install, backup); oldMoved = true; }
                MoveFolder(stage, Install); newMoved = true;
                integrated = true;
                Shortcut(StartLink);
                Shortcut(SyncLink);
                if (startup) Shortcut(StartupLink); else if (File.Exists(StartupLink)) File.Delete(StartupLink);
                long bytes = 0;
                foreach (string file in Directory.GetFiles(Install, "*", SearchOption.AllDirectories)) bytes += new FileInfo(file).Length;
                WriteRegistration(InstallerLogic.RegistryValues(Install, Version, (int)Math.Min(Int32.MaxValue, (bytes + 1023) / 1024)));
            }
            catch
            {
                RollBack(oldMoved, newMoved, integrated, backup, start, login, sync, registration);
                throw; // The original failure, not a rollback error.
            }
            finally
            {
                try { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
                catch (Exception) { /* Best effort: never hide the real result. */ }
            }
            // The install succeeded; a stuck backup is cleaned up by the next run.
            if (oldMoved)
            {
                try { DeleteFolder(backup); }
                catch (Exception) { }
            }
            progress("Installation complete.");
        }

        internal static void OpenWidget()
        {
            Process.Start(new ProcessStartInfo(Widget) { UseShellExecute = false, WorkingDirectory = Install });
        }

        // The running cleanup copy cannot delete its own folder, so earlier copies are removed by the
        // next uninstall. Only folders named exactly like ours are touched; a copy that is still
        // running keeps its locked exe and survives. Best effort: nothing here may fail an uninstall.
        internal static void CleanStaleUninstallCopies(string keepDirectory)
        {
            string[] directories;
            string keep = null;
            try
            {
                directories = Directory.GetDirectories(Path.GetTempPath(), InstallerLogic.UninstallTempPrefix + "*");
                if (keepDirectory != null) keep = LongPath(keepDirectory);
            }
            catch (IOException) { return; }
            catch (UnauthorizedAccessException) { return; }
            catch (ArgumentException) { return; }
            foreach (string directory in directories)
            {
                try
                {
                    if (!InstallerLogic.IsUninstallTempFolderName(Path.GetFileName(directory))) continue;
                    if (keep != null && InstallerLogic.SamePath(LongPath(directory), keep)) continue;
                    // Never follow a link planted under a matching name.
                    if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) continue;
                    Directory.Delete(directory, true);
                }
                catch (IOException) { /* In use or already gone. */ }
                catch (UnauthorizedAccessException) { /* Locked by a running copy. */ }
                catch (ArgumentException) { }
            }
        }

        internal static void LaunchCleanup(bool quiet, bool deleteData)
        {
            CleanStaleUninstallCopies(null);
            string temporary = Path.Combine(Path.GetTempPath(), InstallerLogic.UninstallTempPrefix + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(temporary);
            string copy = Path.Combine(temporary, "Uninstall.exe");
            File.Copy(Assembly.GetExecutingAssembly().Location, copy);
            // Neither process may keep the install folder as its current directory.
            try { Environment.CurrentDirectory = temporary; } catch (Exception) { }
            using (Process parent = Process.GetCurrentProcess())
            {
                string args = "/cleanup /parent=" + parent.Id + " /parent-start=" + parent.StartTime.ToUniversalTime().Ticks
                    + (quiet ? " /quiet" : "") + (deleteData ? " /deletedata" : "");
                Process.Start(new ProcessStartInfo(copy, args) { UseShellExecute = false, WorkingDirectory = temporary,
                    CreateNoWindow = quiet, WindowStyle = quiet ? ProcessWindowStyle.Hidden : ProcessWindowStyle.Normal });
            }
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern int GetLongPathName(string shortPath, StringBuilder longPath, int bufferLength);

        // Expands 8.3 short names (C:\Users\JOHNSM~1) so two spellings of one folder compare equal.
        // Falls back to the full path when the call fails.
        internal static string LongPath(string path)
        {
            string full = Path.GetFullPath(path);
            try
            {
                StringBuilder buffer = new StringBuilder(1024);
                int length = GetLongPathName(full, buffer, buffer.Capacity);
                if (length > buffer.Capacity)
                {
                    buffer = new StringBuilder(length + 1);
                    length = GetLongPathName(full, buffer, buffer.Capacity);
                }
                if (length > 0 && length < buffer.Capacity) return buffer.ToString();
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            return full;
        }

        // The cleanup copy has no console and its parent has already exited, so a quiet uninstall
        // cannot report its result through an exit code. The outcome is written to this file instead.
        internal static string CleanupLogPath { get { return Path.Combine(Path.GetTempPath(), "AIUsageMetrics-Uninstall.log"); } }
        internal static void WriteCleanupLog(int code, string message)
        {
            try
            {
                File.WriteAllText(CleanupLogPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", System.Globalization.CultureInfo.InvariantCulture)
                    + " exit " + code + Environment.NewLine + message + Environment.NewLine, Encoding.UTF8);
            }
            catch (Exception) { /* Logging must never change the uninstall result. */ }
        }

        internal static void WaitForParent(int pid, long ticks)
        {
            if (pid <= 0 || ticks <= 0) throw new ArgumentException("Invalid cleanup parent.");
            Process parent;
            try { parent = Process.GetProcessById(pid); }
            catch (ArgumentException) { return; /* The original parent may already have exited. */ }
            using (parent)
            {
                long started;
                try { started = parent.StartTime.ToUniversalTime().Ticks; }
                catch (System.ComponentModel.Win32Exception) { return; /* Cannot be inspected: treat as gone. */ }
                catch (InvalidOperationException) { return; /* Exited meanwhile. */ }
                // A different start time means the PID was reused: the real parent has already exited.
                if (started != ticks) return;
                if (!parent.WaitForExit(15000)) throw new IOException("The uninstaller has not closed.");
            }
        }
        internal static void UninstallApp(bool deleteData)
        {
            StopWidget(); StopHub(); StopDashboard(); StopCollector();
            CleanupInstallLeftovers(Path.GetDirectoryName(Install), Install, LogInstallCleanup);
            // The install folder goes first. If it cannot be moved aside the app is still fully
            // registered, so the user can simply run the uninstaller again. Only these fixed
            // per-user locations are removed, never a path supplied on the command line.
            string removed = null;
            if (Directory.Exists(Install))
            {
                removed = Install + ".removing-" + Guid.NewGuid().ToString("N");
                MoveFolder(Install, removed);
            }
            try
            {
                if (File.Exists(StartLink)) File.Delete(StartLink);
                if (File.Exists(StartupLink)) File.Delete(StartupLink);
                if (File.Exists(SyncLink)) File.Delete(SyncLink);
                WriteRegistration(null);
            }
            catch
            {
                // Keep the app registered with its files in place so the uninstall can be repeated.
                if (removed != null)
                {
                    try { MoveFolder(removed, Install); }
                    catch (Exception) { }
                }
                throw;
            }
            if (removed != null)
            {
                // The app is already unregistered; a leftover folder is harmless and not an error.
                try { DeleteFolder(removed); }
                catch (Exception) { }
            }
            if (deleteData && Directory.Exists(Data)) DeleteFolder(Data);
        }
    }
}
