using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AIUsageMetrics.Installer
{
    internal static class Setup
    {
        [STAThread]
        private static int Main(string[] args)
        {
            bool quiet = false, uninstall = String.Equals(Path.GetFileName(Assembly.GetExecutingAssembly().Location), "Uninstall.exe", StringComparison.OrdinalIgnoreCase);
            bool deleteData = false, cleanup = false;
            int parent = 0; long parentStart = 0;
            try
            {
                foreach (string arg in args)
                {
                    if (arg.Equals("/quiet", StringComparison.OrdinalIgnoreCase)) quiet = true;
                    else if (arg.Equals("/uninstall", StringComparison.OrdinalIgnoreCase)) uninstall = true;
                    else if (arg.Equals("/deletedata", StringComparison.OrdinalIgnoreCase)) deleteData = true;
                    else if (arg.Equals("/cleanup", StringComparison.OrdinalIgnoreCase)) { cleanup = true; uninstall = true; }
                    else if (arg.StartsWith("/parent=", StringComparison.OrdinalIgnoreCase)) parent = Int32.Parse(arg.Substring(8));
                    else if (arg.StartsWith("/parent-start=", StringComparison.OrdinalIgnoreCase)) parentStart = Int64.Parse(arg.Substring(14));
                    else throw new ArgumentException("Unknown installer option: " + arg);
                }
                if (deleteData && !uninstall) throw new ArgumentException("/deletedata requires /uninstall.");
                if (cleanup)
                {
                    // Both sides are expanded to long names: TEMP may be an 8.3 short path
                    // (C:\Users\JOHNSM~1\...) while the process path is the long form, or vice versa.
                    string tempRoot = InstallOperations.LongPath(Path.GetTempPath());
                    string ownDirectory = InstallOperations.LongPath(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location));
                    if (!InstallerLogic.SamePath(Path.GetDirectoryName(ownDirectory), tempRoot)
                        || !Path.GetFileName(ownDirectory).StartsWith("AIUsageMetrics-Uninstall-", StringComparison.Ordinal))
                        throw new ArgumentException("Cleanup must run from the temporary uninstall copy.");
                    // Never keep the install folder (or anything being deleted) as the current directory.
                    Environment.CurrentDirectory = tempRoot;
                    InstallOperations.WaitForParent(parent, parentStart);
                }
                else if (parent != 0 || parentStart != 0) throw new ArgumentException("Unexpected cleanup parent.");
                bool created;
                using (Mutex mutex = new Mutex(true, @"Local\AIUsageMetrics.Setup", out created))
                {
                    if (!created) throw new IOException("Another installation or removal is already running.");
                    try
                    {
                        if (!quiet) { Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false); }
                        if (cleanup)
                        {
                            InstallOperations.CleanStaleUninstallCopies(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location));
                            InstallOperations.UninstallApp(deleteData);
                            InstallOperations.WriteCleanupLog(0, "Agent Meter was removed." + (deleteData ? " Usage data was also deleted." : " Usage data was kept."));
                            if (!quiet) MessageBox.Show("Agent Meter was removed." + (deleteData ? " Usage data was also deleted." : " Your usage data was kept."), "Agent Meter", MessageBoxButtons.OK, MessageBoxIcon.Information);
                            return 0;
                        }
                        if (uninstall)
                        {
                            if (!quiet)
                                using (SetupDialog dialog = new SetupDialog(true))
                                {
                                    if (dialog.ShowDialog() != DialogResult.OK) return 2;
                                    deleteData = deleteData || dialog.DeleteData;
                                }
                            InstallOperations.StopWidget(); InstallOperations.StopDashboard();
                            // This process runs from Install\Uninstall.exe, whose image blocks deleting the install
                            // folder until it exits, and the cleanup copy waits for that exit. Waiting for the copy here
                            // would deadlock, so even with /quiet this returns 0 once cleanup has started. The copy
                            // records its real result in %TEMP%\AIUsageMetrics-Uninstall.log.
                            InstallOperations.LaunchCleanup(quiet, deleteData);
                            return 0;
                        }
                        if (quiet)
                        {
                            if (!InstallOperations.CheckNode().Supported) return 3;
                            InstallOperations.InstallApp(true, delegate { });
                            InstallOperations.OpenWidget(); return 0;
                        }
                        using (SetupDialog dialog = new SetupDialog(false)) { Application.Run(dialog); return dialog.ExitCode; }
                    }
                    finally { mutex.ReleaseMutex(); }
                }
            }
            catch (Exception error)
            {
                if (cleanup) InstallOperations.WriteCleanupLog(1, "Uninstall failed: " + error.Message);
                if (!quiet) MessageBox.Show(error.Message, "Agent Meter", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }

    internal sealed class RoundedButton : Button
    {
        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            using (GraphicsPath path = new GraphicsPath())
            {
                int d = Math.Min(16, Math.Min(Width, Height));
                if (d < 1) return;
                path.AddArc(0, 0, d, d, 180, 90); path.AddArc(Width - d, 0, d, d, 270, 90);
                path.AddArc(Width - d, Height - d, d, d, 0, 90); path.AddArc(0, Height - d, d, d, 90, 90); path.CloseFigure();
                Region previous = Region; Region = new Region(path); if (previous != null) previous.Dispose();
            }
        }
    }

    internal sealed class SetupDialog : Form
    {
        private readonly CheckBox startup = new CheckBox(), open = new CheckBox(), remove = new CheckBox();
        private readonly RoundedButton install = new RoundedButton(), cancel = new RoundedButton(), node = new RoundedButton();
        private readonly Label progress = new Label();
        private bool busy;
        public int ExitCode = 2;
        public bool DeleteData { get { return remove.Checked; } }
        public SetupDialog(bool uninstall)
        {
            Text = "Agent Meter"; Font = new Font("Segoe UI", 10F);
            ClientSize = new Size(660, uninstall ? 270 : 392); AutoScaleMode = AutoScaleMode.Dpi;
            FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; MinimizeBox = false; StartPosition = FormStartPosition.CenterScreen;
            bool dark = false;
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                dark = key != null && Convert.ToInt32(key.GetValue("AppsUseLightTheme", 1)) == 0;
            BackColor = ColorTranslator.FromHtml(dark ? "#1F1F1F" : "#FAFAFA"); ForeColor = dark ? Color.White : ColorTranslator.FromHtml("#1A1A1A");
            Color secondary = ColorTranslator.FromHtml(dark ? "#C2C2C2" : "#5B5B5B"), accent = ColorTranslator.FromHtml(dark ? "#4CC2FF" : "#0F6CBD");
            Label title = new Label { Text = uninstall ? "Uninstall Agent Meter?" : "Agent Meter", Location = new Point(24, 22), Size = new Size(612, 36), Font = new Font("Segoe UI Semibold", 18F) };
            Label description = new Label { Text = uninstall ? "The application will be removed. Your usage data is kept unless selected below." : "Shows your AI tokens in the tray; reads tool logs on this PC only, sends nothing anywhere", Location = new Point(24, 68), Size = new Size(612, 46), ForeColor = secondary };
            Controls.Add(title); Controls.Add(description);
            if (uninstall)
            {
                remove.Text = "Also delete my usage data (%LOCALAPPDATA%\\AIUsageMetrics)";
                remove.SetBounds(24, 126, 612, 42); Controls.Add(remove);
            }
            else
            {
                Label folder = new Label { Text = "Install folder", Location = new Point(24, 123), AutoSize = true, ForeColor = secondary }; Controls.Add(folder);
                TextBox path = new TextBox { Text = InstallOperations.Install, ReadOnly = true, Location = new Point(24, 149), Size = new Size(612, 28), BackColor = BackColor, ForeColor = ForeColor, BorderStyle = BorderStyle.FixedSingle }; Controls.Add(path);
                startup.Text = "Start with Windows"; startup.Checked = true; startup.SetBounds(24, 192, 300, 28); Controls.Add(startup);
                open.Text = "Open after install"; open.Checked = true; open.SetBounds(24, 224, 300, 28); Controls.Add(open);
            }
            int bottom = ClientSize.Height - 64;
            install.Text = uninstall ? "Uninstall" : "Install"; install.SetBounds(416, bottom, 104, 36); install.FlatStyle = FlatStyle.Flat; install.FlatAppearance.BorderSize = 0; install.BackColor = accent; install.ForeColor = dark ? Color.FromArgb(26, 26, 26) : Color.White;
            cancel.Text = "Cancel"; cancel.SetBounds(532, bottom, 104, 36); cancel.FlatStyle = FlatStyle.Flat; cancel.FlatAppearance.BorderColor = ColorTranslator.FromHtml(dark ? "#454545" : "#D1D1D1"); cancel.BackColor = BackColor; cancel.ForeColor = ForeColor;
            progress.SetBounds(24, bottom - 45, 612, 40); progress.ForeColor = secondary; Controls.Add(progress);
            node.Text = "Get Node.js"; node.SetBounds(24, bottom, 138, 36); node.Visible = false; node.FlatStyle = FlatStyle.Flat; node.ForeColor = accent;
            node.Click += delegate { Process.Start(new ProcessStartInfo("https://nodejs.org/") { UseShellExecute = true }); };
            Controls.Add(install); Controls.Add(cancel); Controls.Add(node);
            AcceptButton = install; CancelButton = cancel;
            cancel.Click += delegate { if (!busy) Close(); };
            install.Click += async delegate
            {
                if (uninstall) { DialogResult = DialogResult.OK; Close(); return; }
                busy = true; install.Enabled = false; cancel.Enabled = false;
                try
                {
                    progress.Text = "Checking Node.js...";
                    NodeResult result = await Task.Run(() => InstallOperations.CheckNode());
                    if (!result.Supported)
                    {
                        progress.Text = "Node.js 24 or newer is required. Found: " + result.Version + ". Install Node.js, then run setup again.";
                        node.Visible = true; ExitCode = 3; return;
                    }
                    bool startWithWindows = startup.Checked;
                    await Task.Run(() => InstallOperations.InstallApp(startWithWindows, message => BeginInvoke((Action)delegate { progress.Text = message; })));
                    if (open.Checked) InstallOperations.OpenWidget();
                    ExitCode = 0; busy = false; Close();
                }
                catch (Exception error) { progress.Text = error.Message; ExitCode = 1; install.Enabled = true; }
                finally { busy = false; cancel.Enabled = true; }
            };
            FormClosing += delegate(object sender, FormClosingEventArgs e) { if (busy) e.Cancel = true; };
        }
    }
}
