using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Threading;

namespace AIUsageMetrics
{
    internal sealed partial class Runner
    {
        private readonly LimitsSchedule limitsSchedule = new LimitsSchedule(DateTimeOffset.UtcNow);
        private Process limitsProcess;
        private bool limitsHung;
        private DateTimeOffset limitsStopAttempt;
        public bool IsCheckingLimits { get { lock (gate) return limitsProcess != null; } }
        partial void InitializeLimits() { log.Write("limits requested reason=startup delay=30s"); }
        partial void RequestWakeLimits(DateTimeOffset now)
        {
            limitsSchedule.Request(now, true, false);
            log.Write("limits requested reason=resume-or-unlock delay=15s");
        }
        public void RequestLimits(bool opening)
        {
            lock (gate)
            {
                if (disposed) return;
                limitsSchedule.Request(DateTimeOffset.UtcNow, false, opening);
            }
            TickLimits();
        }
        private DateTimeOffset? LimitsTime()
        {
            try { return LimitsSnapshot.Parse(ReadJsonFile(Path.Combine(dataDir, "limits.json"))).CheckedAt; }
            catch (Exception) { return null; }
        }
        private void FinishLimits(Process process, DateTimeOffset now)
        {
            if (limitsProcess != process) return;
            int? code = null;
            try { code = process.ExitCode; } catch (Exception) { }
            limitsProcess = null;
            bool success = limitsSchedule.Finish(now, code, LimitsTime(), limitsHung);
            log.Write("limits finish code=" + (code.HasValue ? code.Value.ToString(CultureInfo.InvariantCulture) : "unknown")
                + " duration=" + (now - limitsSchedule.LastStart.Value).TotalSeconds.ToString("0.0", CultureInfo.InvariantCulture)
                + "s status=" + (success ? "ok" : "error") + " next=" + (success || limitsHung ? "15m" : "5m"));
            process.Dispose(); Notify();
        }
        partial void TickLimits()
        {
            lock (gate)
            {
                if (disposed) return;
                DateTimeOffset now = DateTimeOffset.UtcNow;
                if (limitsProcess != null)
                {
                    Process owned = limitsProcess;
                    bool exited = false;
                    try { exited = owned.HasExited; } catch (Exception) { }
                    LimitsAction action = limitsSchedule.Decide(now, true, exited);
                    if (action == LimitsAction.ClearExited) FinishLimits(owned, now);
                    else if (action == LimitsAction.StopHung && now >= limitsStopAttempt)
                    {
                        limitsHung = true; limitsStopAttempt = now.AddSeconds(15);
                        log.Write("limits stop pid=" + owned.Id + " reason=hung action=stop-owned-child");
                        try { owned.Kill(); if (owned.WaitForExit(1000)) FinishLimits(owned, now); }
                        catch (Exception error) { log.Write("limits stop failed type=" + error.GetType().Name); }
                    }
                    if (limitsProcess != null) return;
                }
                else if (limitsSchedule.Running) limitsSchedule.Finish(now, null, null, false);
                if (limitsSchedule.Decide(now, false, false) != LimitsAction.Start) return;
                limitsSchedule.Begin(now, LimitsTime()); limitsHung = false; limitsStopAttempt = DateTimeOffset.MinValue;
                Process process = null;
                try
                {
                    string node = NodeOrError();
                    if (node == null) { limitsSchedule.Finish(now, null, null, false); return; }
                    process = NewProcess(node, "--disable-warning=ExperimentalWarning " + Quote(Path.Combine(appRoot, "collector", "collector.mjs")) + " limits --quiet");
                    limitsProcess = process;
                    Process owned = process;
                    process.Exited += delegate { ThreadPool.QueueUserWorkItem(delegate { lock (gate) { if (!disposed) FinishLimits(owned, DateTimeOffset.UtcNow); } }); };
                    if (!process.Start()) throw new InvalidOperationException("Process did not start");
                    log.Write("limits start pid=" + process.Id);
                }
                catch (Exception error)
                {
                    limitsProcess = null; if (process != null) process.Dispose();
                    limitsSchedule.Finish(now, null, null, false);
                    log.Write("limits start failed type=" + error.GetType().Name + " retry=5m");
                }
            }
            Notify();
        }
        partial void DisposeLimits()
        {
            if (limitsProcess == null) return;
            try
            {
                limitsProcess.EnableRaisingEvents = false;
                if (!limitsProcess.HasExited) { log.Write("limits stop pid=" + limitsProcess.Id + " reason=widget-exit"); limitsProcess.Kill(); }
            }
            catch (Exception error) { log.Write("limits stop failed type=" + error.GetType().Name); }
            finally { limitsProcess.Dispose(); limitsProcess = null; }
        }
    }
}
