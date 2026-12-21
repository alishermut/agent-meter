using System;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AIUsageMetrics
{
    internal sealed class TrayApp : ApplicationContext
    {
        private sealed class Dispatcher : Control { public Dispatcher() { CreateHandle(); } }
        private readonly Dispatcher dispatcher = new Dispatcher();
        private readonly NotifyIcon tray = new NotifyIcon();
        private readonly ContextMenuStrip menu = new ContextMenuStrip();
        private readonly Font menuFont = new Font("Segoe UI", 9F);
        private PopupForm popup;
        private readonly System.Windows.Forms.Timer periodic = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer midnight = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer debounce = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer staleTimer = new System.Windows.Forms.Timer();
        private readonly string dataDir;
        private readonly Runner runner;
        private readonly FileSystemWatcher watcher;
        private readonly FileSystemWatcher limitsWatcher;
        private Summary summary;
        private LimitsSnapshot limits;
        private string readError = "";
        private Icon icon;
        private string iconKey = "";
        private bool reading;
        private bool readAgain;
        private bool balloonShown;
        private bool disposed;
        private readonly EventWaitHandle exitSignal = new EventWaitHandle(false, EventResetMode.ManualReset, @"Local\AIUsageMetrics.Widget.Exit");
        private RegisteredWaitHandle exitWait;

        public TrayApp()
        {
            string configured = Environment.GetEnvironmentVariable("AIUM_DATA_DIR");
            string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (String.IsNullOrEmpty(local)) local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            dataDir = !String.IsNullOrEmpty(configured) ? Path.GetFullPath(configured)
                : Path.Combine(local, "AIUsageMetrics");
            Directory.CreateDirectory(dataDir);
            runner = new Runner(dataDir);
            runner.Changed += RunnerChanged;
            runner.MissingNode += NodeMissing;
            runner.DashboardReady += DashboardReady;
            runner.DashboardFailed += DashboardFailed;
            menu.Font = menuFont;
            menu.Items.Add("Refresh now", null, delegate { runner.Collect(); });
            menu.Items.Add("Open dashboard", null, delegate { runner.OpenDashboard(); });
            menu.Items.Add("Open data folder", null, delegate
            {
                try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(dataDir) { UseShellExecute = true }); }
                catch (Exception) { readError = "Cannot open the data folder"; UpdateView(); }
            });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Exit", null, delegate { ExitThread(); });
            tray.ContextMenuStrip = menu;
            tray.MouseClick += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                if (popup != null && popup.Visible) popup.Dismiss();
                else
                {
                    if (popup == null)
                    {
                        popup = new PopupForm();
                        popup.RefreshRequested += delegate { if (popup.IsLimits) runner.RequestLimits(false); else runner.Collect(); };
                        popup.LimitsOpened += delegate { runner.RequestLimits(true); };
                        popup.DashboardRequested += delegate { runner.OpenDashboard(); };
                    }
                    ReadSummary(); UpdateView(); popup.ShowNearCursor();
                }
            };
            watcher = new FileSystemWatcher(dataDir, "summary.json");
            watcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size;
            watcher.Changed += SummaryChanged; watcher.Created += SummaryChanged; watcher.Deleted += SummaryChanged;
            watcher.Renamed += delegate { ScheduleRead(); };
            watcher.Error += delegate { Post(delegate { readError = "Summary watcher failed; refresh to retry"; UpdateView(); }); };
            watcher.EnableRaisingEvents = true;
            limitsWatcher = new FileSystemWatcher(dataDir, "limits.json");
            limitsWatcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size;
            limitsWatcher.Changed += SummaryChanged; limitsWatcher.Created += SummaryChanged; limitsWatcher.Deleted += SummaryChanged;
            limitsWatcher.Renamed += delegate { ScheduleRead(); }; limitsWatcher.EnableRaisingEvents = true;
            debounce.Interval = 300;
            debounce.Tick += delegate { debounce.Stop(); ReadSummary(); };
            // The schedule owns the 10-minute cadence and shorter startup/retry deadlines.
            // Check child health independently of Exited and summary file notifications.
            periodic.Interval = 1000;
            periodic.Tick += delegate { runner.Tick(); };
            midnight.Tick += delegate { midnight.Stop(); ArmMidnight(); UpdateView(); ReadSummary(); runner.Collect(); };
            staleTimer.Tick += delegate { staleTimer.Stop(); UpdateView(); ArmStaleTimer(); };
            SystemEvents.UserPreferenceChanged += PreferencesChanged;
            SystemEvents.DisplaySettingsChanged += DisplayChanged;
            SystemEvents.TimeChanged += TimeChanged;
            SystemEvents.PowerModeChanged += PowerModeChanged;
            SystemEvents.SessionSwitch += SessionSwitch;
            UpdateTheme(); UpdateView(); tray.Visible = true;
            periodic.Start(); ArmMidnight(); ReadSummary();
            exitWait = ThreadPool.RegisterWaitForSingleObject(exitSignal, delegate { Post(delegate { ExitThread(); }); }, null, Timeout.Infinite, true);
        }

        private void Post(MethodInvoker action)
        {
            if (disposed) return;
            try { dispatcher.BeginInvoke((MethodInvoker)delegate { if (!disposed) action(); }); }
            catch (InvalidOperationException) { }
        }
        private void ArmMidnight()
        {
            midnight.Interval = (int)Math.Max(1, Math.Min(Int32.MaxValue, (DateTime.Today.AddDays(1) - DateTime.Now).TotalMilliseconds + 100));
            midnight.Start();
        }
        private void ArmStaleTimer()
        {
            staleTimer.Stop();
            if (summary == null || !summary.HasTimestamp || summary.IsStale(DateTimeOffset.Now)) return;
            double delay = TimeSpan.FromMinutes(30).TotalMilliseconds - (DateTimeOffset.Now - summary.GeneratedAt).TotalMilliseconds + 10;
            staleTimer.Interval = (int)Math.Max(1, Math.Min(Int32.MaxValue, Math.Ceiling(delay)));
            staleTimer.Start();
        }
        private void SummaryChanged(object sender, FileSystemEventArgs e) { ScheduleRead(); }
        private void ScheduleRead() { Post(delegate { debounce.Stop(); debounce.Start(); }); }
        private void RunnerChanged(object sender, EventArgs e)
        {
            Post(delegate { UpdateView(); if (!runner.IsCollecting) ReadSummary(); });
        }
        private void NodeMissing(string message)
        {
            Post(delegate
            {
                if (balloonShown) return;
                balloonShown = true;
                tray.ShowBalloonTip(8000, "Agent Meter", message, ToolTipIcon.Error);
            });
        }
        private void DashboardReady(string url)
        {
            Post(delegate
            {
                try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url) { UseShellExecute = true }); }
                catch (Exception) { readError = "Cannot open the dashboard in the default browser"; UpdateView(); }
            });
        }
        private void DashboardFailed(string message)
        {
            Post(delegate { if (popup == null || !popup.Visible) tray.ShowBalloonTip(5000, "Agent Meter", message, ToolTipIcon.Info); });
        }
        private void PreferencesChanged(object sender, UserPreferenceChangedEventArgs e) { Post(UpdateTheme); }
        private void DisplayChanged(object sender, EventArgs e) { Post(delegate { iconKey = ""; UpdateView(); }); }
        private void TimeChanged(object sender, EventArgs e) { Post(delegate { ArmMidnight(); ArmStaleTimer(); ReadSummary(); runner.Collect(); }); }
        private void PowerModeChanged(object sender, PowerModeChangedEventArgs e)
        {
            if (e.Mode == PowerModes.Resume) Post(delegate { ArmMidnight(); ArmStaleTimer(); ReadSummary(); runner.RequestCollection("resume"); });
        }
        private void SessionSwitch(object sender, SessionSwitchEventArgs e)
        {
            if (e.Reason == SessionSwitchReason.SessionUnlock) Post(delegate { ReadSummary(); runner.RequestCollection("unlock"); });
        }
        private void UpdateTheme()
        {
            bool dark = PopupForm.IsDarkTheme();
            menu.BackColor = dark ? Color.FromArgb(32, 32, 32) : Color.White;
            menu.ForeColor = dark ? Color.WhiteSmoke : Color.Black;
            foreach (ToolStripItem item in menu.Items) { item.BackColor = menu.BackColor; item.ForeColor = menu.ForeColor; }
            if (popup != null) popup.ApplyTheme();
            iconKey = ""; UpdateView();
        }

        private void ReadSummary()
        {
            if (disposed) return;
            if (reading) { readAgain = true; return; }
            reading = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                Summary next = null;
                LimitsSnapshot nextLimits = null;
                try
                {
                    using (FileStream stream = new FileStream(Path.Combine(dataDir, "limits.json"), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                    {
                        if (stream.Length > 4 * 1024 * 1024) throw new InvalidDataException("Limits are too large");
                        using (StreamReader reader = new StreamReader(stream, Encoding.UTF8)) nextLimits = LimitsSnapshot.Parse(reader.ReadToEnd());
                    }
                }
                catch (Exception) { /* Retain the last complete snapshot across transient writes. */ }
                string error = "";
                bool notFound = false;
                for (int attempt = 0; attempt < 5; attempt++)
                {
                    try
                    {
                        string file = Path.Combine(dataDir, "summary.json");
                        using (FileStream stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                        {
                            if (stream.Length > 4 * 1024 * 1024) throw new InvalidDataException("Summary is too large");
                            using (StreamReader reader = new StreamReader(stream, Encoding.UTF8)) next = Summary.Parse(reader.ReadToEnd());
                        }
                        break;
                    }
                    catch (FileNotFoundException) { if (attempt < 4) { Thread.Sleep(25 * (attempt + 1)); continue; } notFound = true; }
                    catch (DirectoryNotFoundException) { if (attempt < 4) { Thread.Sleep(25 * (attempt + 1)); continue; } notFound = true; }
                    catch (IOException) { if (attempt < 4) { Thread.Sleep(25 * (attempt + 1)); continue; } error = "Summary is unavailable"; }
                    catch (UnauthorizedAccessException) { if (attempt < 4) { Thread.Sleep(25 * (attempt + 1)); continue; } error = "Summary cannot be read"; }
                    catch (Exception) { error = "Summary is invalid"; }
                    break;
                }
                Post(delegate
                {
                    reading = false;
                    if (nextLimits != null) limits = nextLimits;
                    // Keep the last successful data and its timestamp across failed/partial writes
                    // and transient I/O errors; a missing file on first run is not an error.
                    if (next != null && next.Ok) summary = next;
                    if (next != null && !next.Ok && error.Length == 0) error = "Collector produced an unsuccessful summary";
                    if (next == null && notFound) error = summary == null ? "" : "Summary is unavailable";
                    readError = error; UpdateView(); ArmStaleTimer();
                    if (readAgain) { readAgain = false; ReadSummary(); }
                });
            });
        }

        private void UpdateView()
        {
            bool stale = summary == null || summary.IsStale(DateTimeOffset.Now) || runner.NodeUnavailable;
            Size size = SystemInformation.SmallIconSize;
            bool light = FocusTheme.LightSetting("SystemUsesLightTheme");
            string text = stale ? "\u2013" : Format.IconText(Format.TokenCount(summary.Today.Tokens));
            string key = text + ":" + size.Width + ":" + size.Height + ":" + stale + ":" + light;
            if (key != iconKey)
            {
                Icon next = IconRenderer.Draw(text, size, stale, light);
                Icon previous = icon;
                tray.Icon = next; icon = next; iconKey = key;
                if (previous != null) previous.Dispose();
            }
            tray.Text = runner.NodeUnavailable ? "Agent Meter: Node.js unavailable" : Format.Tooltip(summary, DateTimeOffset.Now);
            string error = !String.IsNullOrEmpty(runner.LastError) ? runner.LastError : readError;
            if (popup != null) { popup.SetSummary(summary, runner.IsCollecting, error); popup.SetLimits(limits, runner.IsCheckingLimits); }
        }

        protected override void ExitThreadCore() { tray.Visible = false; base.ExitThreadCore(); }
        protected override void Dispose(bool disposing)
        {
            if (disposing && !disposed)
            {
                disposed = true;
                if (exitWait != null) exitWait.Unregister(null);
                exitSignal.Dispose();
                SystemEvents.UserPreferenceChanged -= PreferencesChanged;
                SystemEvents.DisplaySettingsChanged -= DisplayChanged;
                SystemEvents.TimeChanged -= TimeChanged;
                SystemEvents.PowerModeChanged -= PowerModeChanged;
                SystemEvents.SessionSwitch -= SessionSwitch;
                periodic.Dispose(); midnight.Dispose(); debounce.Dispose(); staleTimer.Dispose(); watcher.Dispose(); limitsWatcher.Dispose();
                runner.Changed -= RunnerChanged; runner.MissingNode -= NodeMissing; runner.DashboardReady -= DashboardReady;
                runner.DashboardFailed -= DashboardFailed;
                runner.Dispose();
                tray.Visible = false; tray.Icon = null; tray.Dispose();
                if (icon != null) icon.Dispose();
                menu.Dispose(); menuFont.Dispose(); if (popup != null) popup.Dispose(); dispatcher.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
