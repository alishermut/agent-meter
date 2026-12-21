using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
namespace AIUsageMetrics
{
    internal static class FocusWindow
    {
        [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; public Rectangle Value { get { return Rectangle.FromLTRB(Left, Top, Right, Bottom); } } }
        [StructLayout(LayoutKind.Sequential)] private struct AppBar { public uint Size; public IntPtr Window; public uint Callback, Edge; public Rect Bounds; public IntPtr Parameter; }
        [DllImport("shell32.dll")] private static extern UIntPtr SHAppBarMessage(uint message, ref AppBar data);
        [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
        [DllImport("dwmapi.dll")] private static extern int DwmExtendFrameIntoClientArea(IntPtr window, ref Margins margins);
        [StructLayout(LayoutKind.Sequential)] private struct Margins { public int Left, Right, Top, Bottom; }
        [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool SystemParametersInfo(uint action, uint parameter, out int value, uint flags);
        public static bool Animations()
        {
            int enabled;
            try { return SystemParametersInfo(0x1042, 0, out enabled, 0) && enabled != 0; }
            catch (EntryPointNotFoundException) { return false; }
        }
        public static float Scale(IntPtr window)
        {
            try { uint dpi = GetDpiForWindow(window); if (dpi != 0) return dpi / 96F; } catch (EntryPointNotFoundException) { }
            using (Graphics graphics = Graphics.FromHwnd(window)) return graphics.DpiX / 96F;
        }
        public static void Apply(IntPtr window, bool dark)
        {
            if (window == IntPtr.Zero) return;
            try
            {
                int corners = 2, theme = dark ? 1 : 0;
                DwmSetWindowAttribute(window, 33, ref corners, 4);
                DwmSetWindowAttribute(window, 20, ref theme, 4);
                Margins margins = new Margins { Left = 1, Right = 1, Top = 1, Bottom = 1 };
                DwmExtendFrameIntoClientArea(window, ref margins);
            }
            catch (DllNotFoundException) { } catch (EntryPointNotFoundException) { }
        }
        public static Rectangle Taskbar(Screen screen, Point cursor, out int edge)
        {
            AppBar data = new AppBar { Size = (uint)Marshal.SizeOf(typeof(AppBar)) };
            if (SHAppBarMessage(5, ref data) != UIntPtr.Zero && screen.Bounds.IntersectsWith(data.Bounds.Value))
            { edge = (int)data.Edge; return data.Bounds.Value; }
            // ABM_GETTASKBARPOS reports the primary taskbar. WorkArea covers
            // secondary taskbars; an auto-hidden bar is inferred at the cursor edge.
            Rectangle bounds = screen.Bounds, work = screen.WorkingArea;
            if (work.Left > bounds.Left) { edge = 0; return Rectangle.FromLTRB(bounds.Left, bounds.Top, work.Left, bounds.Bottom); }
            if (work.Top > bounds.Top) { edge = 1; return Rectangle.FromLTRB(bounds.Left, bounds.Top, bounds.Right, work.Top); }
            if (work.Right < bounds.Right) { edge = 2; return Rectangle.FromLTRB(work.Right, bounds.Top, bounds.Right, bounds.Bottom); }
            if (work.Bottom < bounds.Bottom) { edge = 3; return Rectangle.FromLTRB(bounds.Left, work.Bottom, bounds.Right, bounds.Bottom); }
            int[] distances = { Math.Abs(cursor.X - bounds.Left), Math.Abs(cursor.Y - bounds.Top), Math.Abs(bounds.Right - cursor.X), Math.Abs(bounds.Bottom - cursor.Y) };
            edge = 0; for (int i = 1; i < 4; i++) if (distances[i] < distances[edge]) edge = i;
            return edge == 0 ? new Rectangle(bounds.Left, bounds.Top, 1, bounds.Height) : edge == 1 ? new Rectangle(bounds.Left, bounds.Top, bounds.Width, 1)
                : edge == 2 ? new Rectangle(bounds.Right - 1, bounds.Top, 1, bounds.Height) : new Rectangle(bounds.Left, bounds.Bottom - 1, bounds.Width, 1);
        }
        public static Point Place(Rectangle work, Rectangle bar, int edge, Size size, int gap, Point cursor)
        {
            int x = cursor.X - size.Width, y = cursor.Y - size.Height;
            if (edge == 0) { x = bar.Right + gap; y = cursor.Y - size.Height; }
            if (edge == 1) { x = cursor.X - size.Width; y = bar.Bottom + gap; }
            if (edge == 2) { x = bar.Left - gap - size.Width; y = cursor.Y - size.Height; }
            if (edge == 3) { x = cursor.X - size.Width; y = bar.Top - gap - size.Height; }
            return new Point(Math.Max(work.Left, Math.Min(x, work.Right - size.Width)), Math.Max(work.Top, Math.Min(y, work.Bottom - size.Height)));
        }
    }
}
