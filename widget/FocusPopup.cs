using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Globalization;
using System.Text;
using System.Windows.Forms;

namespace AIUsageMetrics
{
    // LimitsTab.dc.html, Limits 1. Coordinates are CSS logical pixels; only the final
    // bitmap/window size is rounded when converting to device pixels.
    public sealed class FocusPopup : Control
    {
        public const int LogicalWidth = 360, LogicalHeight = 560;
        private readonly Font text = FocusDrawing.Font(13, false, "Text");
        private readonly Font strong = FocusDrawing.Font(13, true, "Text");
        private readonly Font small = FocusDrawing.Font(12, false, "Text");
        private readonly Font smallStrong = FocusDrawing.Font(12, true, "Text");
        private readonly Font caption = FocusDrawing.Font(14, false, "Text");
        private readonly Font freshCount = FocusDrawing.Font(14, true, "Text");
        private readonly Font hero = FocusDrawing.Font(44, true, "Display");
        private readonly Font chipFont = FocusDrawing.Font(11, false, "Text");
        private readonly System.Windows.Forms.Timer animation = new System.Windows.Forms.Timer();
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private readonly ToolTip tooltip = new ToolTip();
        private readonly System.Windows.Forms.Timer countdown = new System.Windows.Forms.Timer();
        private FocusTheme theme = new FocusTheme(false);
        private Summary summary;
        private LimitsSnapshot limits;
        private bool checkingLimits, listHover, viewPlaced, viewMoving;
        private int view;
        private float scroll;
        private RectangleF viewPill, viewFrom;
        private double viewStart;
        private bool refreshing, placed, moving, animations = true;
        private string error = "", tooltipText = "";
        private int selected, focusPart, hot = -1, pressed = -1;
        private bool keyboardFocus;
        private float scale = 1;
        private readonly float refreshWidth, dashboardWidth;
        private RectangleF pill, pillFrom;
        private double selectionStart;
        private int machine;
        private bool machinePlaced, machineMoving;
        private RectangleF machinePill, machineFrom;
        private double machineStart;
        // Machines with usage of their own in the last 30 days. A cloud hub (or a peer idle for a month) is a device
        // for sync status, but not a choice in the switcher.
        private readonly System.Collections.Generic.List<DeviceSummary> machines = new System.Collections.Generic.List<DeviceSummary>();
        private bool HasMachines { get { return machines.Count > 1; } }
        private int MachineCount { get { return HasMachines ? Math.Min(4, machines.Count + 1) : 1; } }
        // The popup grows instead of squeezing: one row for the machine switcher, one for the sync status line.
        public const int MachineRowHeight = 38, SyncRowHeight = 18;
        private int Extra { get { return (HasMachines ? MachineRowHeight : 0) + (SyncText().Length > 0 ? SyncRowHeight : 0); } }
        public int CurrentLogicalHeight { get { return LogicalHeight + Extra; } }
        public event EventHandler LogicalHeightChanged;
        private static bool HasUsage(Summary value, DeviceSummary device)
        {
            DeviceRanges ranges;
            if (!value.ByDevice.TryGetValue(device.Id ?? "", out ranges)) return false;
            foreach (RangeSummary range in new RangeSummary[] { ranges.Today, ranges.Week, ranges.Month })
                if (range != null && (range.Records > 0 || range.Tokens > 0)) return true;
            return false;
        }
        public int SelectedMachine
        {
            get { return machine; }
            set {
                int next = Math.Max(0, Math.Min(MachineCount - 1, value)); if (machine == next) return;
                Advance(); machineFrom = machinePill; machine = next; machineStart = clock.Elapsed.TotalMilliseconds;
                machineMoving = machinePlaced && Visible && animations;
                if (!machineMoving) machinePill = MachineSegment(machine);
                Invalidate(); Arm();
            }
        }
        private RectangleF MachineSegment(int index) { return new RectangleF(32 + index * (296F / MachineCount), 141, 296F / MachineCount, 27); }
        private string MachineLabel(int index) { return index == 0 ? "All" : machines[index - 1].Name; }
        private readonly double[] shade = new double[2], shadeFrom = new double[2], shadeTo = new double[2], shadeStart = new double[2];
        public event EventHandler RefreshRequested;
        public event EventHandler DashboardRequested;
        public event EventHandler DismissRequested;
        public event EventHandler LimitsOpened;
        public bool IsLimits { get { return view == 1; } }
        public FocusPopup()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.ResizeRedraw | ControlStyles.Selectable, true);
            Size = new Size(LogicalWidth, LogicalHeight); TabStop = true;
            using (Bitmap metrics = new Bitmap(1, 1)) using (Graphics graphics = Graphics.FromImage(metrics))
            {
                refreshWidth = TextWidth(graphics, "Refresh", text) + 24;
                dashboardWidth = TextWidth(graphics, "Open dashboard", strong) + 24;
            }
            AccessibleName = "AI usage"; AccessibleRole = AccessibleRole.Pane;
            animation.Interval = 16; animation.Tick += delegate { Advance(); };
            tooltip.InitialDelay = 350; tooltip.ReshowDelay = 100;
            countdown.Interval = 1000; countdown.Tick += delegate { if (IsLimits || summary != null) Invalidate(); };
        }
        public bool AnimationsEnabled
        {
            get { return animations; }
            set { animations = value; if (!value) { moving = viewMoving = machineMoving = false; machinePill = MachineSegment(machine); pill = Segment(selected); viewPill = ViewSegment(view); for (int i = 0; i < 2; i++) shade[i] = shadeTo[i]; animation.Stop(); Invalidate(); } }
        }
        public float RenderScale
        {
            get { return scale; }
            set { scale = Math.Max(.5F, value); Size = new Size((int)Math.Round(LogicalWidth * scale), (int)Math.Round(CurrentLogicalHeight * scale)); Invalidate(); }
        }
        public int SelectedPeriod
        {
            get { return selected; }
            set
            {
                int next = FocusLogic.Select(value); if (next == selected) return;
                Advance(); pillFrom = pill; selected = next;
                moving = placed && Visible && animations; selectionStart = clock.Elapsed.TotalMilliseconds;
                if (!moving) pill = Segment(selected);
                UpdateTooltip(Point.Empty); Invalidate(); Arm();
            }
        }
        private RangeSummary Range { get { return summary == null ? null : summary.RangeFor(machine > 0 && machine < MachineCount ? machines[machine - 1].Id : "", selected); } }
        private string[] PeriodLabels()
        {
            return new string[] { Format.PeriodLabel(summary == null ? null : summary.Today, "Today"),
                Format.PeriodLabel(summary == null ? null : summary.Week, "7 days"),
                Format.PeriodLabel(summary == null ? null : summary.Month, "30 days") };
        }
        public void SetTheme(bool dark) { theme = new FocusTheme(dark); BackColor = theme.Background; Invalidate(); }
        public void SetSummary(Summary value, bool collecting, string failure)
        {
            int before = CurrentLogicalHeight;
            summary = value; machines.Clear();
            if (value != null) foreach (DeviceSummary device in value.Devices) if (HasUsage(value, device)) machines.Add(device);
            if (machine >= MachineCount) machine = 0; machinePlaced = machineMoving = false; refreshing = collecting; error = failure ?? ""; tooltipText = "";
            if (CurrentLogicalHeight != before)
            {
                Size = new Size((int)Math.Round(LogicalWidth * scale), (int)Math.Round(CurrentLogicalHeight * scale)); ClampScroll();
                EventHandler handler = LogicalHeightChanged; if (handler != null) handler(this, EventArgs.Empty);
            }
            Invalidate();
        }
        public void SetLimits(LimitsSnapshot value, bool checking) { limits = value; checkingLimits = checking; ClampScroll(); Invalidate(); }
        public void ResetView() { view = 0; focusPart = 0; scroll = 0; viewMoving = viewPlaced = false; tooltipText = ""; Invalidate(); }
        public void SelectView(int index)
        {
            int next = Math.Max(0, Math.Min(1, index)); if (next == view) return;
            Advance(); viewFrom = viewPill; view = next;
            viewMoving = viewPlaced && Visible && animations; viewStart = clock.Elapsed.TotalMilliseconds;
            if (!viewMoving) viewPill = ViewSegment(view);
            hot = pressed = -1; tooltip.Hide(this); tooltipText = ""; tooltip.SetToolTip(this, "");
            if (IsLimits) { EventHandler handler = LimitsOpened; if (handler != null) handler(this, EventArgs.Empty); }
            Invalidate(); Arm();
        }
        private static RectangleF ViewSegment(int index) { return new RectangleF(20 + index * 160, 51F + 1F / 3, 160, 32); }
        private static RectangleF Segment(int index) { return new RectangleF(32 + index * (296F / 3), 103F + 1F / 3, 296F / 3, 30); }
        private RectangleF Footer(int index) { float y = 507 + Extra; return IsLimits ? new RectangleF(343 - refreshWidth, y, refreshWidth, 36)
            : index == 0 ? new RectangleF(17, y, refreshWidth, 36) : new RectangleF(343 - dashboardWidth, y, dashboardWidth, 36); }
        private void Arm()
        {
            bool active = moving || viewMoving || machineMoving;
            for (int i = 0; i < 2; i++) active |= Math.Abs(shade[i] - shadeTo[i]) > .001;
            if (Visible && animations && active) animation.Start(); else animation.Stop();
        }
        private void Advance()
        {
            double now = clock.Elapsed.TotalMilliseconds;
            if (machineMoving)
            {
                double progress = FocusLogic.Clamp((now - machineStart) / 220), ease = FocusLogic.Ease(progress);
                RectangleF target = MachineSegment(machine);
                machinePill = new RectangleF((float)FocusLogic.Lerp(machineFrom.X, target.X, ease), target.Y,
                    (float)FocusLogic.Lerp(machineFrom.Width, target.Width, ease), target.Height);
                if (progress >= 1) machineMoving = false;
            }
            if (viewMoving)
            {
                double progress = FocusLogic.Clamp((now - viewStart) / 220), ease = FocusLogic.Ease(progress);
                RectangleF target = ViewSegment(view);
                viewPill = new RectangleF((float)FocusLogic.Lerp(viewFrom.X, target.X, ease), target.Y,
                    (float)FocusLogic.Lerp(viewFrom.Width, target.Width, ease), target.Height);
                if (progress >= 1) viewMoving = false;
            }
            if (moving)
            {
                double progress = FocusLogic.Clamp((now - selectionStart) / 220), ease = FocusLogic.Ease(progress);
                RectangleF target = Segment(selected);
                pill = new RectangleF((float)FocusLogic.Lerp(pillFrom.X, target.X, ease), target.Y,
                    (float)FocusLogic.Lerp(pillFrom.Width, target.Width, ease), target.Height);
                if (progress >= 1) moving = false;
            }
            for (int i = 0; i < 2; i++) shade[i] = FocusLogic.Lerp(shadeFrom[i], shadeTo[i], FocusLogic.Ease((now - shadeStart[i]) / 100));
            Invalidate(); Arm();
        }
        private void Highlight()
        {
            Advance();
            for (int i = 0; i < 2; i++)
            {
                shadeFrom[i] = shade[i]; shadeTo[i] = pressed == i + 3 ? 1 : hot == i + 3 ? .8 : 0;
                shadeStart[i] = clock.Elapsed.TotalMilliseconds;
                if (!animations) shade[i] = shadeTo[i];
            }
            Invalidate(); Arm();
        }
        private string Header()
        {
            if (IsLimits) return checkingLimits || limits == null ? "Checking\u2026" : "Limits checked " + LimitsFormat.Time(limits.CheckedAt);
            if (summary != null && summary.HasTimestamp && summary.IsStale(DateTimeOffset.Now))
                return "Last updated " + summary.GeneratedAt.ToLocalTime().ToString("HH:mm", CultureInfo.InvariantCulture) + " \u00b7 retrying";
            return refreshing ? "Refreshing\u2026" : summary != null && summary.HasTimestamp
                ? "Updated " + summary.GeneratedAt.ToLocalTime().ToString("HH:mm", CultureInfo.InvariantCulture) : "";
        }
        public string ErrorText()
        {
            if (error.IndexOf("node", StringComparison.OrdinalIgnoreCase) >= 0) return "\u26a0 Set nodePath in config.json";
            bool warnings = false;
            if (summary != null) foreach (string warning in summary.Warnings)
                if (!warning.StartsWith("Clock skew on ", StringComparison.Ordinal)) warnings = true;
            if (error.Length > 0 || summary != null && (!summary.Ok || summary.CollectorErrors > 0 || warnings))
                return "\u26a0 Collector error. Refresh to retry.";
            return "";
        }
        public string VisibleText()
        {
            StringBuilder result = new StringBuilder("AI usage | " + Header() + " | Usage | Limits | ");
            if (IsLimits)
            {
                DateTimeOffset now = DateTimeOffset.Now;
                if (limits == null) result.Append("Checking limits\u2026");
                else foreach (LimitAccount account in limits.Accounts)
                {
                    result.Append(account.Name + " | " + account.Plan + " | " + LimitsFormat.AsOf(account.AsOf, now));
                    foreach (LimitWindow window in account.Windows) result.Append(" | " + window.Label + " " + LimitsFormat.Percent(window, now) + " " + LimitsFormat.ResetText(window, now));
                    result.Append(" | " + LimitsFormat.Status(account, now) + " | " + Via(account) + " | ");
                }
                return result + " | Checked every 15 min \u00b7 no tokens used | Refresh";
            }
            result.Append(String.Join(" | ", PeriodLabels()) + " | ");
            if (HasMachines) for (int i = 0; i < MachineCount; i++) result.Append(MachineLabel(i) + " | ");
            RangeSummary range = Range;
            if (range == null) result.Append("\u2013 | Importing your history\u2026 a few minutes the first time");
            else
            {
                result.Append(Format.CompactTokens(range.Tokens) + " tokens | " + Format.Activity(range));
                string[] percentages = Format.CachePercentages(range);
                result.Append(" | Input " + Format.FreshTokens(range.Input) + " | Output " + Format.FreshTokens(range.Output));
                result.Append(" | Cache read " + percentages[0] + " | write " + percentages[1] + " | in + out " + percentages[2] + " | not from cache | Top tools");
                for (int i = 0; i < Math.Min(3, range.Tools.Count); i++) result.Append(" | " + range.Tools[i].Name + " " + Format.DetailTokens(range.Tools[i].Tokens));
            }
            return result + " | " + ErrorText() + " | " + SyncText() + " | Refresh | Open dashboard";
        }
        public string SyncText()
        {
            if (summary == null) return "";
            double skew = 0;
            foreach (DeviceSummary device in summary.Devices) if (Math.Abs(device.SkewMs) > Math.Abs(skew)) skew = device.SkewMs;
            return FocusLogic.SyncText(summary.Sync.Role, summary.Sync.Ok, summary.Sync.Message, summary.Sync.LastOkMs,
                summary.Sync.PendingPush, skew, (DateTimeOffset.UtcNow - new DateTimeOffset(1970,1,1,0,0,0,TimeSpan.Zero)).TotalMilliseconds);
        }
        private string Via(LimitAccount account)
        {
            if (summary == null || String.IsNullOrEmpty(account.Device)) return "";
            foreach (DeviceSummary device in summary.Devices)
                if (device.Local) return account.Device == device.Name ? "" : "via " + account.Device;
            return "";
        }
        private static StringFormat TextFormat(bool right, bool wrap)
        {
            StringFormat format = (StringFormat)StringFormat.GenericTypographic.Clone();
            format.Alignment = right ? StringAlignment.Far : StringAlignment.Near;
            format.Trimming = StringTrimming.None;
            format.FormatFlags = StringFormatFlags.MeasureTrailingSpaces | (wrap ? 0 : StringFormatFlags.NoWrap | StringFormatFlags.NoClip);
            return format;
        }
        private static float TextWidth(Graphics g, string value, Font font)
        { using (StringFormat format = TextFormat(false, false)) return g.MeasureString(value, font, Int32.MaxValue, format).Width; }
        private float ActivityTop()
        {
            // A 44 px GDI+ font has a taller ascent/descent box than a CSS
            // 44 px line box. Leave the requested 4 px after its full descent.
            FontFamily family = hero.FontFamily;
            float descentBottom = (family.GetCellAscent(hero.Style) + family.GetCellDescent(hero.Style))
                * hero.Size / family.GetEmHeight(hero.Style);
            return 100F + 1F / 3 + Math.Max(44, descentBottom) + 4;
        }
        private float Hero(Graphics g, string value, float x, float y)
        {
            // The canvas uses -0.5 px letter spacing for the 44 px hero.
            float start = x;
            for (int i = 0; i < value.Length; i++)
            {
                string glyph = value[i].ToString(); float width = TextWidth(g, glyph, hero);
                Label(g, glyph, hero, theme.Text, new RectangleF(x, y, width, 62), false, false);
                x += width - (i + 1 < value.Length ? .5F : 0);
            }
            return x - start;
        }
        private static void Label(Graphics g, string value, Font font, Color color, RectangleF rect, bool right, bool wrap)
        {
            using (Brush brush = new SolidBrush(color)) using (StringFormat format = TextFormat(right, wrap)) g.DrawString(value, font, brush, rect, format);
        }
        private void FocusRing(Graphics g, RectangleF rect)
        {
            using (Pen pen = new Pen(theme.Link, 1)) using (GraphicsPath path = FocusDrawing.Rounded(rect, 6)) { pen.DashStyle = DashStyle.Dot; g.DrawPath(pen, path); }
        }
        private void Tabular(Graphics g, string value, float right, float y)
        {
            float digit = 0;
            for (int i = 0; i < 10; i++) digit = Math.Max(digit, TextWidth(g, i.ToString(CultureInfo.InvariantCulture), strong));
            float length = 0;
            foreach (char c in value) length += Char.IsDigit(c) ? digit : TextWidth(g, c.ToString(), strong);
            float x = right - length;
            foreach (char c in value)
            {
                string part = c.ToString(); float measured = TextWidth(g, part, strong), advance = Char.IsDigit(c) ? digit : measured;
                Label(g, part, strong, theme.Text, new RectangleF(x + (advance - measured) / 2, y, advance, 24), false, false); x += advance;
            }
        }
        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            Graphics g = e.Graphics; GraphicsState original = g.Save();
            try
            {
                g.ScaleTransform(scale, scale); g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
                g.Clear(theme.Background);
                float outer = CurrentLogicalHeight - 1;
                FocusDrawing.Fill(g, theme.Background, new RectangleF(.5F, .5F, 359, outer), 12);
                using (Pen border = new Pen(theme.Border, 1)) using (GraphicsPath path = FocusDrawing.Rounded(new RectangleF(.5F, .5F, 359, outer), 12)) g.DrawPath(border, path);
                Label(g, "AI usage", strong, theme.Text, new RectangleF(17, 17, 130, 22), false, false);
                using (StringFormat headerFormat = TextFormat(true, false)) using (Brush headerBrush = new SolidBrush(theme.Secondary))
                {
                    headerFormat.FormatFlags = StringFormatFlags.NoWrap; headerFormat.Trimming = StringTrimming.EllipsisCharacter;
                    g.DrawString(Header(), small, headerBrush, new RectangleF(95, 17, 248, 22), headerFormat);
                }
                FocusDrawing.Fill(g, theme.Segment, new RectangleF(17, 48F + 1F / 3, 326, 38), 8);
                if (!viewPlaced) { viewPill = ViewSegment(view); viewPlaced = true; }
                if (!theme.Dark) FocusDrawing.Fill(g, Color.FromArgb(16, 0, 0, 0), new RectangleF(viewPill.X - 1, viewPill.Y + 1, viewPill.Width + 2, viewPill.Height + 1), 7);
                FocusDrawing.Fill(g, theme.Pill, viewPill, 6);
                string[] views = { "Usage", "Limits" };
                for (int i = 0; i < 2; i++)
                {
                    RectangleF rect = ViewSegment(i);
                    double overlap = Math.Max(0, Math.Min(rect.Right, viewPill.Right) - Math.Max(rect.Left, viewPill.Left)) / rect.Width;
                    Label(g, views[i], strong, FocusDrawing.Mix(theme.Secondary, theme.Text, overlap),
                        new RectangleF(rect.X + (rect.Width - TextWidth(g, views[i], strong)) / 2, rect.Y + 7, rect.Width, 24), false, false);
                }
                if (Focused && keyboardFocus && focusPart == 0) FocusRing(g, ViewSegment(view));
                if (IsLimits) { PaintLimits(g); return; }
                Card(g, new RectangleF(17, 98F + 1F / 3, 326, 397 + Extra));
                using (Pen divider = new Pen(theme.Divider, 1)) g.DrawLine(divider, 32, 133, 328, 133);
                if (!placed) { pill = Segment(selected); placed = true; }
                FocusDrawing.Fill(g, theme.ToolFill, new RectangleF(pill.X, 132F + 1F / 3, pill.Width, 2), 1);
                string[] titles = PeriodLabels();
                for (int i = 0; i < 3; i++)
                {
                    RectangleF segment = Segment(i);
                    double overlap = Math.Max(0, Math.Min(segment.Right, pill.Right) - Math.Max(segment.Left, pill.Left)) / segment.Width;
                    Color color = FocusDrawing.Mix(theme.Secondary, theme.Text, overlap);
                    Label(g, titles[i], strong, color, new RectangleF(segment.X + (segment.Width - TextWidth(g, titles[i], strong)) / 2, segment.Y + 7, segment.Width, 24), false, false);
                }
                if (Focused && keyboardFocus && focusPart == 1) FocusRing(g, Segment(selected));
                if (HasMachines)
                {
                    FocusDrawing.Fill(g, theme.Segment, new RectangleF(30, 139, 300, 31), 7);
                    if (!machinePlaced) { machinePill = MachineSegment(machine); machinePlaced = true; }
                    // Same raised pill as the Usage/Limits switch. The old Chip grey was almost the track's grey,
                    // so the selected machine could not be seen in the light theme.
                    if (!theme.Dark) FocusDrawing.Fill(g, Color.FromArgb(16, 0, 0, 0), new RectangleF(machinePill.X - 1, machinePill.Y + 1, machinePill.Width + 2, machinePill.Height + 1), 6);
                    FocusDrawing.Fill(g, theme.Pill, machinePill, 5);
                    for (int i = 0; i < MachineCount; i++)
                    {
                        RectangleF rect = MachineSegment(i);
                        double overlap = Math.Max(0, Math.Min(rect.Right, machinePill.Right) - Math.Max(rect.Left, machinePill.Left)) / rect.Width;
                        using (StringFormat format = TextFormat(false, false)) using (Brush brush = new SolidBrush(FocusDrawing.Mix(theme.Secondary, theme.Text, overlap)))
                        {
                            format.Alignment = StringAlignment.Center; format.FormatFlags = StringFormatFlags.NoWrap; format.Trimming = StringTrimming.EllipsisCharacter;
                            g.DrawString(MachineLabel(i), chipFont, brush, new RectangleF(rect.X + 3, rect.Y + 5, rect.Width - 6, 20), format);
                        }
                    }
                    if (Focused && keyboardFocus && focusPart == 4) FocusRing(g, MachineSegment(machine));
                }
                GraphicsState usageState = g.Save();
                g.TranslateTransform(15, 45 + (HasMachines ? MachineRowHeight : 0));
                RangeSummary range = Range;
                float activityTop = ActivityTop(), contentShift = activityTop - (148F + 1F / 3);
                string total = range == null ? "\u2013" : Format.CompactTokens(range.Tokens);
                float totalWidth = Hero(g, total, 17, 100F + 1F / 3);
                Label(g, "tokens", caption, theme.Secondary, new RectangleF(17 + totalWidth + 8, 126, 90, 25), false, false);
                if (range == null)
                    Label(g, "Importing your history\u2026 a few minutes the first time", small, theme.Secondary, new RectangleF(17, activityTop, 296, 48), false, true);
                else
                {
                    Label(g, Format.Activity(range), small, theme.Secondary, new RectangleF(17, activityTop, 296, 22), false, false);
                    float rowTop = 178F + 1F / 3 + contentShift;
                    float x = 17;
                    float space = TextWidth(g, " ", small);
                    string[] freshLabels = { "Input", "Output" }, freshValues = { Format.FreshTokens(range.Input), Format.FreshTokens(range.Output) };
                    for (int i = 0; i < 2; i++)
                    {
                        float labelWidth = TextWidth(g, freshLabels[i], small), valueWidth = TextWidth(g, freshValues[i], freshCount);
                        Label(g, freshLabels[i], small, theme.Secondary, new RectangleF(x, rowTop + 2, labelWidth, 24), false, false);
                        x += labelWidth + space;
                        Label(g, freshValues[i], freshCount, theme.Text, new RectangleF(x, rowTop, valueWidth, 24), false, false);
                        x += valueWidth + 16;
                    }
                    Label(g, "not from cache", small, theme.Secondary, new RectangleF(x, rowTop + 2, 313 - x, 24), false, false);
                    double[] widths = FocusLogic.CacheSplitWidths(296, range.CacheRead, range.CacheWrite, range.Input + range.Output);
                    Color[] colors = { theme.Cache, theme.Output, theme.Input };
                    x = 17;
                    if (range.Input + range.Output + range.CacheRead + range.CacheWrite > 0)
                    {
                        GraphicsState barState = g.Save();
                        try
                        {
                            using (GraphicsPath clip = FocusDrawing.Rounded(new RectangleF(17, 205 + contentShift, 296, 6), 3)) g.SetClip(clip, CombineMode.Intersect);
                            for (int i = 0; i < 3; i++)
                            {
                                using (Brush brush = new SolidBrush(colors[i])) g.FillRectangle(brush, x, 205 + contentShift, (float)widths[i], 6);
                                x += (float)widths[i] + 2;
                            }
                        }
                        finally { g.Restore(barState); }
                    }
                    string[] labels = { "Cache read", "write", "in + out" };
                    string[] legend = Format.CachePercentages(range);
                    x = 17;
                    for (int i = 0; i < 3; i++)
                    {
                        FocusDrawing.Fill(g, colors[i], new RectangleF(x, 223 + contentShift, 8, 8), 4);
                        float labelWidth = TextWidth(g, labels[i], small), valueX = x + 14 + labelWidth + space;
                        Label(g, labels[i], small, theme.Secondary, new RectangleF(x + 14, 219 + contentShift, labelWidth, 22), false, false);
                        Label(g, legend[i], small, theme.Secondary, new RectangleF(valueX, 219 + contentShift, 120, 22), false, false);
                        x = valueX + TextWidth(g, legend[i], small) + 12;
                    }
                    using (Pen divider = new Pen(theme.Divider, 1)) g.DrawLine(divider, 17, 249.5F + contentShift, 313, 249.5F + contentShift);
                    Label(g, "Top tools", smallStrong, theme.Secondary, new RectangleF(17, 264 + contentShift, 296, 22), false, false);
                    bool hasError = ErrorText().Length > 0;
                    float y = 290 + contentShift - (hasError ? 4 : 0);
                    for (int i = 0; i < Math.Min(3, range.Tools.Count); i++)
                    {
                        ToolSummary tool = range.Tools[i]; string value = Format.DetailTokens(tool.Tokens);
                        float nameWidth = 296 - TextWidth(g, value, strong) - 16;
                        Font nameFont = TextWidth(g, tool.Name, text) <= nameWidth ? text : small;
                        float height;
                        using (StringFormat wrap = TextFormat(false, true)) height = Math.Max(13F * 4 / 3, g.MeasureString(tool.Name, nameFont, (int)nameWidth, wrap).Height);
                        Label(g, tool.Name, nameFont, theme.Text, new RectangleF(17, y, nameWidth, height), false, true);
                        Tabular(g, value, 313, y);
                        FocusDrawing.Fill(g, theme.ToolTrack, new RectangleF(17, y + height + 5, 296, 3), 2);
                        FocusDrawing.Fill(g, theme.ToolFill, new RectangleF(17, y + height + 5, (float)FocusLogic.Share(tool.Tokens, range.Tokens, 296), 3), 2);
                        y += height + 5 + 3 + (hasError ? 2 : 10);
                    }
                }
                g.Restore(usageState);
                // Below the content (shifted by the machine row), inside the card: the sync row has its own height.
                string syncStatus = SyncText();
                float statusTop = HasMachines ? MachineRowHeight : 0;
                Label(g, ErrorText(), small, theme.Secondary, new RectangleF(32, 474 + statusTop - (syncStatus.Length > 0 ? 4 : 0), 296, 20), false, false);
                Label(g, syncStatus, chipFont, theme.Secondary, new RectangleF(32, 474 + statusTop + SyncRowHeight, 296, 17), false, false);
                for (int i = 0; i < 2; i++)
                {
                    RectangleF rect = Footer(i);
                    FocusDrawing.Fill(g, FocusDrawing.Mix(theme.Background, theme.Hover, shade[i]), rect, 6);
                    Label(g, i == 0 ? "Refresh" : "Open dashboard", i == 0 ? text : strong, i == 0 ? theme.Text : theme.Link,
                        new RectangleF(rect.X + 12, rect.Y + 9, rect.Width - 24, 24), false, false);
                    if (Focused && keyboardFocus && focusPart == i + 2) FocusRing(g, rect);
                }
            }
            finally { g.Restore(original); }
        }
        private PointF Logical(Point p) { return new PointF(p.X / scale, p.Y / scale); }
        private RectangleF ListBounds { get { return new RectangleF(17, 98F + 1F / 3, 326, 397 + Extra); } }
        private float CardHeight(LimitAccount account)
        { return 40 + account.Windows.Count * 16 + Math.Max(0, account.Windows.Count - 1) * 6 + (LimitsFormat.Status(account, DateTimeOffset.Now).Length > 0 ? 22 : 0) + (Via(account).Length > 0 ? 17 : 0); }
        private float ListHeight()
        {
            float height = 0;
            if (limits != null) foreach (LimitAccount account in limits.Accounts) height += CardHeight(account) + 6;
            return Math.Max(0, height - 6);
        }
        private void ClampScroll() { scroll = Math.Max(0, Math.Min(scroll, Math.Max(0, ListHeight() - ListBounds.Height))); }
        private void Card(Graphics g, RectangleF rect)
        {
            FocusDrawing.Fill(g, theme.Card, rect, 10);
            using (Pen pen = new Pen(theme.CardBorder, 1)) using (GraphicsPath path = FocusDrawing.Rounded(rect, 10)) g.DrawPath(pen, path);
        }
        private void PaintLimits(Graphics g)
        {
            DateTimeOffset now = DateTimeOffset.Now;
            ClampScroll(); GraphicsState state = g.Save();
            try
            {
                g.SetClip(ListBounds, CombineMode.Intersect);
                if (limits == null) Label(g, "Checking limits\u2026", small, theme.Secondary, new RectangleF(30, 110, 302, 24), false, false);
                else
                {
                    float y = ListBounds.Y - scroll;
                    foreach (LimitAccount account in limits.Accounts)
                    {
                        float height = CardHeight(account);
                        Card(g, new RectangleF(17, y, 326, height));
                        float planWidth = TextWidth(g, account.Plan, chipFont) + 14;
                        string asOf = account.Source == "codex" ? LimitsFormat.AsOf(account.AsOf, now) : "";
                        float asOfWidth = asOf.Length > 0 ? TextWidth(g, asOf, chipFont) + 8 : 0;
                        float nameWidth = Math.Max(60, 302 - planWidth - asOfWidth - 8);
                        using (StringFormat format = TextFormat(false, false)) using (Brush brush = new SolidBrush(theme.Text))
                        {
                            format.FormatFlags = StringFormatFlags.NoWrap; format.Trimming = StringTrimming.EllipsisCharacter;
                            g.DrawString(account.Name, strong, brush, new RectangleF(30, y + 8, nameWidth, 20), format);
                        }
                        if (asOfWidth > 0) Label(g, asOf, chipFont, theme.Secondary, new RectangleF(332 - planWidth - asOfWidth, y + 10, asOfWidth - 8, 18), true, false);
                        FocusDrawing.Fill(g, theme.Chip, new RectangleF(332 - planWidth, y + 8, planWidth, 17), 5);
                        Label(g, account.Plan, chipFont, theme.Secondary, new RectangleF(339 - planWidth, y + 9, planWidth - 14, 18), false, false);
                        float rowY = y + 30;
                        bool failed = account.Status != "ok";
                        foreach (LimitWindow window in account.Windows)
                        {
                            bool muted = failed || !window.UsedPercent.HasValue || LimitsFormat.Reset(window, now);
                            Color color = muted ? theme.Secondary : LimitsFormat.Warning(window, now) ? theme.Warn : theme.Text;
                            Label(g, window.Label, small, theme.Secondary, new RectangleF(30, rowY, 58, 18), false, false);
                            FocusDrawing.Fill(g, theme.ToolTrack, new RectangleF(96, rowY + 5, 86, 6), 3);
                            FocusDrawing.Fill(g, failed ? theme.Secondary : LimitsFormat.Warning(window, now) ? theme.Warn : theme.ToolFill,
                                new RectangleF(96, rowY + 5, (float)(86 * LimitsFormat.Used(window, now) / 100), 6), 3);
                            string value = LimitsFormat.Percent(window, now);
                            Font valueFont = TextWidth(g, value, smallStrong) <= 70 ? smallStrong : chipFont;
                            Label(g, value, valueFont, color, new RectangleF(190, rowY, 70, 18), true, false);
                            string reset = LimitsFormat.ResetText(window, now);
                            Label(g, reset, TextWidth(g, reset, small) <= 64 ? small : chipFont, theme.Secondary, new RectangleF(268, rowY, 64, 18), true, false);
                            rowY += 22;
                        }
                        if (failed)
                        {
                            string status = LimitsFormat.FitStatus(account, now, delegate(string value) { return TextWidth(g, value, chipFont) <= 302; });
                            Label(g, status, chipFont, LimitsFormat.OldValues(account, now) ? theme.Warn : theme.Secondary, new RectangleF(30, rowY - 2, 302, 18), false, false);
                        }
                        if (Via(account).Length > 0) Label(g, Via(account), chipFont, theme.Secondary, new RectangleF(30, rowY + (failed ? 20 : -2), 302, 18), false, false);
                        y += height + 6;
                    }
                }
                float total = ListHeight();
                if (listHover && total > ListBounds.Height)
                {
                    float height = Math.Max(24, ListBounds.Height * ListBounds.Height / total);
                    float top = ListBounds.Y + scroll / (total - ListBounds.Height) * (ListBounds.Height - height);
                    FocusDrawing.Fill(g, theme.Cache, new RectangleF(338, top, 3, height), 2);
                }
            }
            finally { g.Restore(state); }
            if (Focused && keyboardFocus && focusPart == 1) FocusRing(g, ListBounds);
            Label(g, "Checked every 15 min \u00b7 no tokens used", small, theme.Secondary, new RectangleF(17, 518 + Extra, 245, 20), false, false);
            RectangleF footer = Footer(0);
            FocusDrawing.Fill(g, FocusDrawing.Mix(theme.Background, theme.Hover, shade[0]), footer, 6);
            Label(g, "Refresh", strong, theme.Link, new RectangleF(footer.X + 12, footer.Y + 9, footer.Width - 24, 24), false, false);
            if (Focused && keyboardFocus && focusPart == 2) FocusRing(g, footer);
        }
        private int Hit(Point p)
        {
            PointF point = Logical(p);
            for (int i = 0; i < 2; i++) if (ViewSegment(i).Contains(point)) return i + 5;
            if (!IsLimits && HasMachines) for (int i = 0; i < MachineCount; i++) if (MachineSegment(i).Contains(point)) return i + 10;
            if (!IsLimits) for (int i = 0; i < 3; i++) if (Segment(i).Contains(point)) return i;
            for (int i = 0; i < (IsLimits ? 1 : 2); i++) if (Footer(i).Contains(point)) return i + 3;
            return -1;
        }
        private void UpdateTooltip(Point p)
        {
            string next = TooltipTextAt(p);
            if (next == tooltipText) return;
            tooltipText = next; tooltip.SetToolTip(this, next);
        }
        public string TooltipTextAt(Point p)
        {
            RangeSummary range = Range;
            if (range == null || IsLimits) return "";
            PointF point = Logical(p);
            float offset = 45 + (HasMachines ? MachineRowHeight : 0);
            float splitY = offset + 205 + ActivityTop() - (148F + 1F / 3);
            if (new RectangleF(32, splitY - 3, 296, 12).Contains(point)) return Format.CacheSplitTooltip(range);
            return new RectangleF(32, offset + 100F, 296, 48).Contains(point) ? Format.ExactTokens(range.Tokens) : "";
        }
        protected override void OnMouseMove(MouseEventArgs e)
        { base.OnMouseMove(e); bool hover = ListBounds.Contains(Logical(e.Location)); if (hover != listHover) { listHover = hover; Invalidate(); } int next = Hit(e.Location); if (next != hot) { hot = next; Cursor = hot < 0 ? Cursors.Default : Cursors.Hand; Highlight(); } UpdateTooltip(e.Location); }
        protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); listHover = false; hot = -1; Highlight(); tooltip.Hide(this); }
        protected override void OnMouseWheel(MouseEventArgs e)
        { base.OnMouseWheel(e); if (IsLimits) { scroll -= e.Delta / 120F * 48; ClampScroll(); Invalidate(); } }
        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e); if (e.Button != MouseButtons.Left) return;
            Focus(); keyboardFocus = false; pressed = Hit(e.Location); Capture = true;
            if (pressed >= 0) focusPart = pressed >= 10 ? 4 : pressed >= 5 ? 0 : pressed < 3 ? 1 : pressed - 1;
            else if (IsLimits && ListBounds.Contains(Logical(e.Location))) focusPart = 1;
            Highlight();
        }
        private void ActivatePart(int part)
        {
            if (part >= 10 && part < 10 + MachineCount) { SelectedMachine = part - 10; return; }
            if (part == 5 || part == 6) { SelectView(part - 5); return; }
            if (part >= 0 && part < 3) SelectedPeriod = part;
            EventHandler handler = part == 3 ? RefreshRequested : part == 4 ? DashboardRequested : null;
            if (handler != null) handler(this, EventArgs.Empty);
        }
        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e); if (e.Button != MouseButtons.Left) return;
            int action = pressed; pressed = -1; Capture = false; Highlight();
            if (action == Hit(e.Location)) ActivatePart(action);
        }
        protected override void OnMouseCaptureChanged(EventArgs e) { base.OnMouseCaptureChanged(e); if (!Capture) { pressed = -1; Highlight(); } }
        protected override bool ProcessCmdKey(ref Message message, Keys key)
        {
            keyboardFocus = true;
            if (key == Keys.Escape) { EventHandler handler = DismissRequested; if (handler != null) handler(this, EventArgs.Empty); return true; }
            if (key == Keys.Tab || key == (Keys.Shift | Keys.Tab)) {
                bool back = (key & Keys.Shift) != 0;
                if (!IsLimits && HasMachines) {
                    int[] order = { 0, 1, 4, 2, 3 }; int index = Array.IndexOf(order, focusPart);
                    focusPart = order[(Math.Max(0, index) + (back ? 4 : 1)) % order.Length];
                } else { int count = IsLimits ? 3 : 4; focusPart = (focusPart + (back ? count - 1 : 1)) % count; }
                Invalidate(); return true;
            }
            if (focusPart == 4 && !IsLimits && HasMachines && (key == Keys.Left || key == Keys.Right || key == Keys.Home || key == Keys.End))
            { SelectedMachine = FocusLogic.MachineKey(machine, MachineCount, key.ToString()); return true; }
            if (focusPart == 0 && (key == Keys.Left || key == Keys.Right || key == Keys.Home || key == Keys.End))
            { SelectView(key == Keys.Home ? 0 : key == Keys.End ? 1 : 1 - view); return true; }
            if (focusPart == 1 && !IsLimits && (key == Keys.Left || key == Keys.Right || key == Keys.Home || key == Keys.End))
            { SelectedPeriod = FocusLogic.Key(selected, key.ToString()); Invalidate(); return true; }
            if (focusPart == 1 && IsLimits && (key == Keys.Up || key == Keys.Down || key == Keys.PageUp || key == Keys.PageDown || key == Keys.Home || key == Keys.End))
            {
                scroll = key == Keys.Home ? 0 : key == Keys.End ? ListHeight() : scroll + (key == Keys.Up ? -24 : key == Keys.Down ? 24 : key == Keys.PageUp ? -ListBounds.Height : ListBounds.Height);
                ClampScroll(); Invalidate(); return true;
            }
            if (key == Keys.Enter || key == Keys.Space) { if (focusPart >= 2 && focusPart < 4) ActivatePart(focusPart + 1); Invalidate(); return true; }
            return base.ProcessCmdKey(ref message, key);
        }
        protected override void OnGotFocus(EventArgs e) { base.OnGotFocus(e); Invalidate(); }
        protected override void OnLostFocus(EventArgs e) { base.OnLostFocus(e); pressed = -1; Highlight(); }
        protected override void OnVisibleChanged(EventArgs e)
        {
            base.OnVisibleChanged(e);
            if (!Visible) { countdown.Stop(); animation.Stop(); moving = placed = viewMoving = viewPlaced = machineMoving = machinePlaced = false; hot = pressed = -1; for (int i = 0; i < 2; i++) shade[i] = shadeFrom[i] = shadeTo[i] = 0; }
            else { ResetView(); countdown.Start(); }
        }
        protected override void Dispose(bool disposing)
        {
            if (disposing) { countdown.Dispose(); animation.Dispose(); tooltip.Dispose(); clock.Stop(); text.Dispose(); strong.Dispose(); small.Dispose(); smallStrong.Dispose(); caption.Dispose(); freshCount.Dispose(); hero.Dispose(); chipFont.Dispose(); }
            base.Dispose(disposing);
        }
    }
}

