using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
namespace AIUsageMetrics
{
    public static class IconRenderer
    {
        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)] private static extern bool DestroyIcon(IntPtr handle);
        public static Bitmap DrawBitmap(string text, Size size, bool stale, bool light)
        {
            Bitmap bitmap = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppArgb);
            try
            {
                using (Graphics graphics = Graphics.FromImage(bitmap))
                using (StringFormat format = StringFormat.GenericTypographic)
                {
                    graphics.Clear(Color.Transparent);
                    // Antialiasing preserves the four-character glyphs at native
                    // 16/20 px sizes better than monochrome hinting in previews.
                    graphics.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    Color ink = light ? Color.FromArgb(27, 27, 27) : Color.White;
                    if (stale) ink = Color.FromArgb(115, ink);
                    float pixels = size.Height * .95F; Font font = null;
                    try
                    {
                        SizeF measured;
                        do
                        {
                            if (font != null) font.Dispose(); font = FocusDrawing.Font(pixels, true, "Small");
                            measured = graphics.MeasureString(text, font, Int32.MaxValue, format); pixels -= .25F;
                        } while ((measured.Width > size.Width || measured.Height > size.Height + 1) && pixels > 2);
                        using (Brush brush = new SolidBrush(ink)) graphics.DrawString(text, font, brush,
                            (float)Math.Round((size.Width - measured.Width) / 2), (float)Math.Floor((size.Height - measured.Height) / 2), format);
                    }
                    finally { if (font != null) font.Dispose(); }
                }
                return bitmap;
            }
            catch { bitmap.Dispose(); throw; }
        }
        public static Icon Draw(string text, Size size, bool stale, bool light)
        {
            using (Bitmap bitmap = DrawBitmap(text, size, stale, light))
            {
                IntPtr handle = bitmap.GetHicon();
                try { using (Icon borrowed = Icon.FromHandle(handle)) return (Icon)borrowed.Clone(); }
                finally { DestroyIcon(handle); }
            }
        }
    }
}
