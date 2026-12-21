using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using Microsoft.Win32;
namespace AIUsageMetrics
{
    public sealed class FocusTheme
    {
        public readonly Color Background, Border, Text, Secondary, Divider, Segment, Pill, Input, Output, Cache, ToolTrack, ToolFill, Link, Hover, Card, CardBorder, Chip, Warn;
        public readonly bool Dark;
        private static Color Hex(string value) { return ColorTranslator.FromHtml(value); }
        public FocusTheme(bool dark)
        {
            Dark = dark;
            Background = Hex(dark ? "#1F1F1F" : "#FAFAFA"); Border = Hex(dark ? "#333333" : "#E3E3E3");
            Text = Hex(dark ? "#FFFFFF" : "#1A1A1A"); Secondary = Hex(dark ? "#C2C2C2" : "#5B5B5B");
            Divider = Hex(dark ? "#363636" : "#E6E6E6"); Segment = Hex(dark ? "#2D2D2D" : "#EDEDED");
            Pill = Hex(dark ? "#3D3D3D" : "#FFFFFF"); Input = Hex(dark ? "#5B8DEF" : "#2F6FEB");
            Output = Hex(dark ? "#E8913F" : "#D9731A"); Cache = Hex(dark ? "#8A8F98" : "#A2A7AE");
            ToolTrack = Hex(dark ? "#3A3A3A" : "#E9E9E9"); ToolFill = Hex(dark ? "#4CC2FF" : "#0F6CBD");
            Link = Hex(dark ? "#7FD4FF" : "#0F5FA8"); Hover = Hex(dark ? "#333333" : "#EBEBEB");
            Card = Hex(dark ? "#262626" : "#FFFFFF"); CardBorder = Hex(dark ? "#333333" : "#E6E6E6");
            Chip = Hex(dark ? "#333333" : "#F0F0F0"); Warn = Hex(dark ? "#E8913F" : "#C25E00");
        }
        public static bool LightSetting(string name)
        {
            try { using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                return key == null || Convert.ToInt32(key.GetValue(name, 1)) != 0; }
            catch (Exception) { return true; }
        }
    }
    public static class FocusDrawing
    {
        public static Font Font(float pixels, bool semibold, string kind)
        {
            string variable = "Segoe UI Variable " + kind;
            string[] names = semibold ? new string[] { variable + " Semibold", variable + " Semib", "Segoe UI Semibold" }
                : new string[] { variable, "Segoe UI" };
            foreach (string name in names)
            {
                Font font = new Font(name, pixels, FontStyle.Regular, GraphicsUnit.Pixel);
                if (String.Equals(font.FontFamily.Name, name, StringComparison.OrdinalIgnoreCase)) return font;
                font.Dispose();
            }
            return new Font("Segoe UI", pixels, semibold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel);
        }
        public static GraphicsPath Rounded(RectangleF rect, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float d = Math.Min(radius * 2, Math.Min(rect.Width, rect.Height));
            if (d <= 0) { path.AddRectangle(rect); return path; }
            path.AddArc(rect.X, rect.Y, d, d, 180, 90); path.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90); path.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90); path.CloseFigure(); return path;
        }
        public static void Fill(Graphics graphics, Color color, RectangleF rect, float radius)
        {
            if (rect.Width <= 0 || rect.Height <= 0) return;
            using (Brush brush = new SolidBrush(color)) using (GraphicsPath path = Rounded(rect, radius)) graphics.FillPath(brush, path);
        }
        public static Color Mix(Color a, Color b, double t)
        {
            return Color.FromArgb((int)Math.Round(FocusLogic.Lerp(a.R, b.R, t)), (int)Math.Round(FocusLogic.Lerp(a.G, b.G, t)), (int)Math.Round(FocusLogic.Lerp(a.B, b.B, t)));
        }
    }
}
