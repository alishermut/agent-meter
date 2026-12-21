using System;
namespace AIUsageMetrics
{
    // Pure logic shared by input, animation, drawing and in-process tests.
    public static class FocusLogic
    {
        public static double Clamp(double x) { return Math.Max(0, Math.Min(1, x)); }
        public static double Lerp(double a, double b, double t) { return a + (b - a) * Clamp(t); }
        public static int Select(int index) { return Math.Max(0, Math.Min(2, index)); }
        public static int MachineKey(int index, int count, string key)
        {
            count = Math.Max(1, Math.Min(4, count)); index = Math.Max(0, Math.Min(count - 1, index));
            if (key == "Home") return 0; if (key == "End") return count - 1;
            return (index + (key == "Left" ? count - 1 : key == "Right" ? 1 : 0)) % count;
        }
        public static string SyncText(string role, bool ok, string message, double lastOkMs, long waiting, double skewMs, double nowMs)
        {
            if (String.IsNullOrEmpty(role) || role == "standalone") return "";
            if (Math.Abs(skewMs) > 120000) return "Clock off by " + Math.Round(Math.Abs(skewMs) / 60000).ToString(System.Globalization.CultureInfo.InvariantCulture) + " min";
            if (!ok) return (String.IsNullOrEmpty(message) ? "Sync failed" : message) + (waiting > 0 ? " \u00b7 " + waiting.ToString("N0", System.Globalization.CultureInfo.InvariantCulture) + " waiting" : "");
            return lastOkMs > 0 ? "Synced " + Math.Max(0, Math.Floor((nowMs - lastOkMs) / 60000)).ToString(System.Globalization.CultureInfo.InvariantCulture) + " min ago" : "Not synced yet";
        }
        public static int Key(int selected, string key)
        {
            if (key == "Left") return (Select(selected) + 2) % 3;
            if (key == "Right") return (Select(selected) + 1) % 3;
            if (key == "Home") return 0;
            if (key == "End") return 2;
            return Select(selected);
        }
        public static int Tab(int focus, bool backwards) { return (Select(focus) + (backwards ? 2 : 1)) % 3; }
        private static double Cubic(double t, double a, double b)
        { double inverse = 1 - t; return 3 * inverse * inverse * t * a + 3 * inverse * t * t * b + t * t * t; }
        public static double Ease(double progress)
        {
            double x = Clamp(progress); if (x == 0 || x == 1) return x;
            double low = 0, high = 1;
            // Invert x before evaluating y for cubic-bezier(.2,.8,.2,1).
            for (int i = 0; i < 30; i++) { double mid = (low + high) / 2; if (Cubic(mid, .2, .2) < x) low = mid; else high = mid; }
            return Cubic((low + high) / 2, .8, 1);
        }
        public static double EaseIn(double progress) { double t = Clamp(progress); return t * t * t; }
        public static double Share(double value, double total, double width)
        { return total > 0 ? Math.Max(0, width) * Clamp(value / total) : 0; }
        public static double[] SplitWidths(double width, double input, double output, double cache)
        {
            input = Math.Max(0, input); output = Math.Max(0, output); cache = Math.Max(0, cache);
            double total = input + output + cache;
            if (total == 0 || width <= 0) return new double[3];
            int count = (input > 0 ? 1 : 0) + (output > 0 ? 1 : 0) + (cache > 0 ? 1 : 0);
            double available = Math.Max(0, width - (count - 1) * 2);
            double a = input > 0 ? Math.Max(3, available * input / total) : 0;
            double b = output > 0 ? Math.Max(3, available * output / total) : 0;
            if (a + b > available || cache == 0)
            {
                double minimum = (input > 0 ? 3 : 0) + (output > 0 ? 3 : 0);
                if (available < minimum) return minimum > 0 ? new double[] { input > 0 ? available * 3 / minimum : 0, output > 0 ? available * 3 / minimum : 0, 0 } : new double[3];
                double sum = input + output;
                a = sum > 0 ? available * input / sum : 0; b = available - a;
                if (input > 0 && a < 3) { a = 3; b = available - a; }
                if (output > 0 && b < 3) { b = 3; a = available - b; }
                return new double[] { a, b, 0 };
            }
            return new double[] { a, b, available - a - b };
        }
        public static double[] CacheSplitWidths(double width, double cacheRead, double cacheWrite, double fresh)
        {
            cacheRead = Math.Max(0, cacheRead); cacheWrite = Math.Max(0, cacheWrite); fresh = Math.Max(0, fresh);
            double total = cacheRead + cacheWrite + fresh;
            if (total == 0 || width <= 0) return new double[3];
            double available = Math.Max(0, width - 4), minimum = Math.Min(3, available / 2);
            double write = Math.Max(minimum, available * cacheWrite / total);
            double uncached = Math.Max(minimum, available * fresh / total);
            if (write + uncached > available)
            {
                double flexible = Math.Max(0, available - minimum * 2), sum = cacheWrite + fresh;
                write = minimum + (sum > 0 ? flexible * cacheWrite / sum : 0);
                uncached = available - write;
            }
            return new double[] { Math.Max(0, available - write - uncached), write, uncached };
        }
    }
}
