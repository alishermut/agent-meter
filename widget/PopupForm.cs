using System;
using System.Diagnostics;
using System.Drawing;
using System.Windows.Forms;
namespace AIUsageMetrics
{
    public sealed class PopupForm : Form
    {
        private readonly FocusPopup canvas = new FocusPopup();
        private readonly System.Windows.Forms.Timer animation = new System.Windows.Forms.Timer();
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private bool animations, closing, moving;
        private double began, fromOpacity;
        private Point from, to, resting, offset;
        private int edge = 3;
        private Size Scaled(float scale) { return new Size((int)Math.Round(FocusPopup.LogicalWidth * scale), (int)Math.Round(canvas.CurrentLogicalHeight * scale)); }
        public event EventHandler RefreshRequested;
        public event EventHandler DashboardRequested;
        public event EventHandler LimitsOpened;
        public bool IsLimits { get { return canvas.IsLimits; } }
        public PopupForm()
        {
            Text = "AI usage"; FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual; TopMost = true; DoubleBuffered = true;
            AutoScaleMode = AutoScaleMode.None; ClientSize = new Size(360, 560);
            canvas.Dock = DockStyle.Fill; Controls.Add(canvas);
            canvas.RefreshRequested += delegate { EventHandler handler = RefreshRequested; if (handler != null) handler(this, EventArgs.Empty); };
            canvas.DashboardRequested += delegate { EventHandler handler = DashboardRequested; if (handler != null) handler(this, EventArgs.Empty); };
            canvas.DismissRequested += delegate { Dismiss(); };
            canvas.LimitsOpened += delegate { EventHandler handler = LimitsOpened; if (handler != null) handler(this, EventArgs.Empty); };
            canvas.LogicalHeightChanged += delegate { Regrow(); };
            animation.Interval = 16; animation.Tick += delegate { Animate(); };
            ApplyTheme();
        }
        protected override CreateParams CreateParams
        { get { CreateParams value = base.CreateParams; value.ClassStyle |= 0x20000; return value; } }
        public static bool IsDarkTheme() { return !FocusTheme.LightSetting("AppsUseLightTheme"); }
        public void ApplyTheme()
        {
            bool dark = IsDarkTheme(); canvas.SetTheme(dark); BackColor = new FocusTheme(dark).Background;
            animations = FocusWindow.Animations(); canvas.AnimationsEnabled = animations;
            if (IsHandleCreated) FocusWindow.Apply(Handle, dark);
        }
        public void SetSummary(Summary summary, bool refreshing, string error) { canvas.SetSummary(summary, refreshing, error); }
        public void SetLimits(LimitsSnapshot limits, bool checking) { canvas.SetLimits(limits, checking); }
        protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); FocusWindow.Apply(Handle, IsDarkTheme()); }
        public void ShowNearCursor()
        {
            animation.Stop(); moving = closing = false; canvas.ResetView(); ApplyTheme();
            Point cursor = Cursor.Position; Screen screen = Screen.FromPoint(cursor);
            Location = cursor; if (!IsHandleCreated) CreateHandle();
            float scale = FocusWindow.Scale(Handle); canvas.RenderScale = scale;
            ClientSize = Scaled(scale);
            Rectangle bar = FocusWindow.Taskbar(screen, cursor, out edge);
            resting = FocusWindow.Place(screen.WorkingArea, bar, edge, Size, (int)Math.Round(8 * scale), cursor);
            int slide = (int)Math.Round(8 * scale);
            offset = edge == 0 ? new Point(-slide, 0) : edge == 2 ? new Point(slide, 0) : new Point(0, edge == 1 ? -slide : slide);
            from = new Point(resting.X + offset.X, resting.Y + offset.Y); to = resting;
            fromOpacity = 0; began = clock.Elapsed.TotalMilliseconds; moving = animations;
            Location = animations ? from : resting; Opacity = animations ? 0 : 1;
            Show(); Activate(); canvas.Focus(); if (moving) animation.Start();
        }
        public void Dismiss()
        {
            if (!Visible || closing) return;
            if (!animations) { animation.Stop(); moving = false; Hide(); return; }
            closing = moving = true; from = Location; to = new Point(resting.X + offset.X, resting.Y + offset.Y);
            fromOpacity = Opacity; began = clock.Elapsed.TotalMilliseconds; animation.Start();
        }
        private void Animate()
        {
            if (!moving) { animation.Stop(); return; }
            double progress = FocusLogic.Clamp((clock.Elapsed.TotalMilliseconds - began) / (closing ? 100 : 150));
            if (!animations) progress = 1;
            double ease = closing ? FocusLogic.EaseIn(progress) : FocusLogic.Ease(progress);
            Location = new Point((int)Math.Round(FocusLogic.Lerp(from.X, to.X, ease)), (int)Math.Round(FocusLogic.Lerp(from.Y, to.Y, ease)));
            Opacity = FocusLogic.Lerp(fromOpacity, closing ? 0 : 1, ease);
            if (progress >= 1) { animation.Stop(); moving = false; if (closing) { Hide(); closing = false; } }
        }
        protected override void OnDeactivate(EventArgs e) { base.OnDeactivate(e); Dismiss(); }
        protected override bool ProcessCmdKey(ref Message message, Keys key)
        { if (key == Keys.Escape) { Dismiss(); return true; } return base.ProcessCmdKey(ref message, key); }
        protected override void WndProc(ref Message message)
        {
            base.WndProc(ref message);
            if (message.Msg == 0x02E0) { float scale = ((int)message.WParam.ToInt64() & 0xffff) / 96F; canvas.RenderScale = scale; ClientSize = Scaled(scale); }
        }
        // The content height changed while shown (a machine or the sync line appeared). Grow away from the taskbar
        // and stay inside the working area.
        private void Regrow()
        {
            if (!IsHandleCreated) return;
            Size before = Size; ClientSize = Scaled(canvas.RenderScale);
            int delta = Size.Height - before.Height; if (delta == 0) return;
            Rectangle work = Screen.FromControl(this).WorkingArea;
            int y = edge == 1 ? Top : Top - delta;
            y = Math.Max(work.Top, Math.Min(y, work.Bottom - Size.Height));
            resting = new Point(resting.X, resting.Y + (y - Top)); to = new Point(to.X, to.Y + (y - Top)); from = new Point(from.X, from.Y + (y - Top));
            Top = y;
        }
        protected override void Dispose(bool disposing)
        { if (disposing) { animation.Dispose(); clock.Stop(); } base.Dispose(disposing); }
    }
}
