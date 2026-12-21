using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;

namespace AIUsageMetrics
{
    internal sealed partial class Runner
    {
        private Process hubProcess;
        private DateTimeOffset hubStarted, hubNext;
        private int hubFailures;
        partial void InitializeHub() { hubNext = DateTimeOffset.UtcNow; TickHub(); }
        private bool IsHubConfigured()
        {
            try {
                Dictionary<string, object> config = Json.Parse(ReadJsonFile(Path.Combine(dataDir, "config.json")));
                return Json.String(Json.Object(Json.Value(config, "sync")), "role") == "hub";
            } catch (Exception) { return false; }
        }
        partial void TickHub()
        {
            lock (gate)
            {
                if (disposed) return;
                DateTimeOffset now = DateTimeOffset.UtcNow;
                if (!IsHubConfigured()) { StopHub(); return; }
                if (hubProcess != null)
                {
                    try {
                        if (!hubProcess.HasExited) return;
                        log.Write("hub exit pid=" + hubProcess.Id + " code=" + hubProcess.ExitCode);
                    } catch (Exception) { log.Write("hub exit state unavailable"); }
                    hubProcess.Dispose(); hubProcess = null;
                    hubFailures = HubRetry.FailuresAfterExit(hubFailures, (now - hubStarted).TotalSeconds);
                    hubNext = now.AddSeconds(HubRetry.DelaySeconds(hubFailures));
                    log.Write("hub restart delay=" + HubRetry.DelaySeconds(hubFailures) + "s");
                }
                if (now < hubNext) return;
                Process child = null;
                try {
                    string node = FindNode(); if (node == null) throw new FileNotFoundException();
                    child = NewProcess(node, HubRetry.NodeFlags + Quote(Path.Combine(appRoot, "collector", "collector.mjs")) + " hub --quiet");
                    // Keep the owned input pipe open. Closing it is the graceful shutdown signal.
                    child.StartInfo.RedirectStandardInput = true;
                    if (!child.Start()) throw new InvalidOperationException();
                    hubProcess = child; hubStarted = now;
                    log.Write("hub start pid=" + child.Id);
                } catch (Exception error) {
                    if (child != null) child.Dispose();
                    hubFailures = HubRetry.FailuresAfterExit(hubFailures, 0);
                    hubNext = now.AddSeconds(HubRetry.DelaySeconds(hubFailures));
                    log.Write("hub start failed type=" + error.GetType().Name + " retry=" + HubRetry.DelaySeconds(hubFailures) + "s");
                }
            }
        }
        private void StopHub()
        {
            if (hubProcess == null) return;
            try {
                log.Write("hub stop pid=" + hubProcess.Id + " reason=widget-exit-or-role-change");
                hubProcess.EnableRaisingEvents = false;
                if (!hubProcess.HasExited) {
                    hubProcess.StandardInput.Close();
                    if (!hubProcess.WaitForExit(3000)) { hubProcess.Kill(); hubProcess.WaitForExit(2000); }
                }
            } catch (Exception error) { log.Write("hub stop failed type=" + error.GetType().Name); }
            finally { hubProcess.Dispose(); hubProcess = null; }
        }
        partial void DisposeHub() { StopHub(); }
    }
}
