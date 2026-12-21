using System;
using System.Globalization;
namespace AIUsageMetrics
{
    // Pure presentation rules, with time supplied by the caller for paint and tests.
    public static class LimitsFormat
    {
        public static bool Reset(LimitWindow window, DateTimeOffset now)
        { return window.UsedPercent.HasValue && window.ResetsAt.HasValue && window.ResetsAt.Value <= now; }
        public static bool Warning(LimitWindow window, DateTimeOffset now)
        { return window.UsedPercent.HasValue && window.UsedPercent.Value >= 75 && !Reset(window, now); }
        public static double Used(LimitWindow window, DateTimeOffset now)
        { return Reset(window, now) ? 0 : window.UsedPercent ?? 0; }
        public static string Percent(LimitWindow window, DateTimeOffset now)
        {
            if (!window.UsedPercent.HasValue) return "\u2014";
            return Used(window, now).ToString("0.#", CultureInfo.InvariantCulture) + "% used" + (Warning(window, now) ? " \u00b7 low" : "");
        }
        public static string Countdown(DateTimeOffset? reset, DateTimeOffset now)
        {
            if (!reset.HasValue) return "";
            double seconds = (reset.Value - now).TotalSeconds;
            if (seconds < 60) return "now";
            long minutes = (long)Math.Floor(seconds / 60), hours = minutes / 60, days = hours / 24;
            if (days > 0) return days + "d" + (hours % 24 > 0 ? " " + hours % 24 + "h" : "");
            if (hours > 0) return hours + "h" + (minutes % 60 > 0 ? " " + minutes % 60 + "m" : "");
            return minutes + "m";
        }
        public static string ResetText(LimitWindow window, DateTimeOffset now)
        { return !window.UsedPercent.HasValue ? "not started" : Reset(window, now) ? "reset" : Countdown(window.ResetsAt, now); }
        public static string Time(DateTimeOffset? value)
        { return value.HasValue ? value.Value.ToLocalTime().ToString("HH:mm", CultureInfo.InvariantCulture) : ""; }
        public static string AsOf(DateTimeOffset? value, DateTimeOffset now)
        {
            return !value.HasValue ? "" : "as of " + value.Value.ToLocalTime().ToString(
                value.Value.LocalDateTime.Date == now.LocalDateTime.Date ? "HH:mm" : "d MMM HH:mm", CultureInfo.InvariantCulture);
        }
        public static string Status(LimitAccount account)
        { return Status(account, DateTimeOffset.Now); }
        public static string ValueAge(LimitAccount account, DateTimeOffset now)
        {
            if (!account.LastGoodAt.HasValue) return "";
            DateTime local = account.LastGoodAt.Value.LocalDateTime;
            string day = local.Date == now.LocalDateTime.Date ? ""
                : local.Date == now.LocalDateTime.Date.AddDays(-1) ? "yesterday "
                : local.ToString("d MMM ", CultureInfo.InvariantCulture);
            return "from " + day + local.ToString("HH:mm", CultureInfo.InvariantCulture);
        }
        public static bool OldValues(LimitAccount account, DateTimeOffset now)
        { return account.Status != "ok" && account.LastGoodAt.HasValue && now - account.LastGoodAt.Value > TimeSpan.FromMinutes(30); }
        public static string Status(LimitAccount account, DateTimeOffset now)
        {
            if (account.Status == "ok") return "";
            if (account.Status == "not-found") return account.Message ?? "";
            if (account.Status == "signed-out") return account.Message ?? "Signed out";
            string status = account.Status == "unavailable" ? "Claude didn't report limits \u00b7 sign in again" : "Couldn't check";
            string age = ValueAge(account, now);
            return status + (age.Length > 0 ? " \u00b7 " + age : "");
        }
        public static string FitStatus(LimitAccount account, DateTimeOffset now, Func<string, bool> fits)
        {
            string status = Status(account, now), age = ValueAge(account, now);
            return fits(status) || age.Length == 0 ? status : age;
        }
    }

    public static class Format
    {
        private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
        private static readonly string[] Units = { "", "K", "M", "B", "T" };
        public static long TokenCount(double value)
        {
            if (Double.IsNaN(value) || value < 0) return 0;
            return value >= Int64.MaxValue ? Int64.MaxValue : (long)Math.Round(value, MidpointRounding.AwayFromZero);
        }
        public static string IconText(long tokens)
        {
            decimal value = Math.Max(0, tokens);
            int unit = 0;
            while (value >= 1000 && unit < Units.Length - 1) { value /= 1000; unit++; }
            if (unit == 0) return value.ToString("0", Invariant);
            value = Math.Round(value, value < 10 ? 1 : 0, MidpointRounding.AwayFromZero);
            if (value >= 1000 && unit < Units.Length - 1) { value /= 1000; unit++; }
            // Keep even extreme long values within four characters, in trillions.
            if (value >= 1000) return ((double)value).ToString("0E0", Invariant).Replace("E+", "E") + "T";
            return value.ToString(value < 10 ? "0.0" : "0", Invariant) + Units[unit];
        }
        public static string CompactTokens(double tokens)
        {
            decimal value = TokenCount(tokens);
            int unit = 0;
            while (value >= 1000 && unit < Units.Length - 1) { value /= 1000; unit++; }
            int digits = unit == 0 ? 0 : value < 10 ? 2 : value < 100 ? 1 : 0;
            if (value >= 1000)
            {
                decimal factor = 1;
                while (value / factor >= 1000) factor *= 10;
                value = Math.Round(value / factor, 0, MidpointRounding.AwayFromZero) * factor;
            }
            else value = Math.Round(value, digits, MidpointRounding.AwayFromZero);
            if (value >= 1000 && unit < Units.Length - 1) { value /= 1000; unit++; }
            return value.ToString(unit > 0 && value >= 10 && value < 100 ? "0.0" : "0.##", Invariant) + Units[unit];
        }
        public static string Split(RangeSummary range)
        {
            return "in " + CompactTokens(range.Input) + " \u00b7 out " + CompactTokens(range.Output)
                + " \u00b7 cache " + CompactTokens(range.CacheRead + range.CacheWrite);
        }
        public static string ExactTokens(double tokens) { return TokenCount(tokens).ToString("N0", Invariant) + " tokens"; }
        public static string FreshTokens(double tokens)
        {
            decimal value = TokenCount(tokens); int unit = 0;
            while (value >= 1000 && unit < Units.Length - 1) { value /= 1000; unit++; }
            value = Math.Round(value, unit == 0 ? 0 : value < 10 ? 2 : 1, MidpointRounding.AwayFromZero);
            if (value >= 1000 && unit < Units.Length - 1) { value /= 1000; unit++; }
            return value.ToString(unit > 0 && value < 10 ? "0.00" : "0.#", Invariant) + Units[unit];
        }
        public static int[] CachePercentTenths(double input, double output, double cacheRead, double cacheWrite)
        {
            double[] counts = { input, output, cacheRead, cacheWrite };
            double scale = 0;
            for (int i = 0; i < counts.Length; i++)
            {
                if (Double.IsNaN(counts[i]) || Double.IsInfinity(counts[i]) || counts[i] < 0) counts[i] = 0;
                scale = Math.Max(scale, counts[i]);
            }
            if (scale == 0) return new int[3];
            double[] parts = { counts[2] / scale, counts[3] / scale, counts[0] / scale + counts[1] / scale };
            double total = parts[0] + parts[1] + parts[2];
            int[] result = new int[3]; int sum = 0, largest = 0;
            for (int i = 0; i < 3; i++)
            {
                result[i] = (int)Math.Round(parts[i] / total * 1000, MidpointRounding.AwayFromZero); sum += result[i];
                if (parts[i] > parts[largest]) largest = i;
            }
            result[largest] += 1000 - sum;
            return result;
        }
        public static string[] CachePercentages(RangeSummary range)
        {
            int[] values = CachePercentTenths(range.Input, range.Output, range.CacheRead, range.CacheWrite);
            return Array.ConvertAll(values, delegate(int value) { return (value / 10.0).ToString("0.0", Invariant) + "%"; });
        }
        public static string CacheSplitTooltip(RangeSummary range)
        {
            return "Cache read: " + ExactTokens(range.CacheRead) + Environment.NewLine
                + "Cache write: " + ExactTokens(range.CacheWrite) + Environment.NewLine
                + "Input + output: " + ExactTokens(range.Input + range.Output);
        }
        // The canvas keeps one extra decimal for splits and tool counts (127.3M).
        public static string DetailTokens(double tokens)
        {
            decimal value = TokenCount(tokens); int unit = 0;
            while (value >= 1000 && unit < Units.Length - 1) { value /= 1000; unit++; }
            value = Math.Round(value, unit == 0 ? 0 : value < 10 ? 2 : 1, MidpointRounding.AwayFromZero);
            if (value >= 1000 && unit < Units.Length - 1) { value /= 1000; unit++; }
            return value.ToString("0.##", Invariant) + Units[unit];
        }
        public static string Activity(RangeSummary range)
        {
            return range.Sessions.ToString("N0", Invariant) + " sessions \u00b7 " + range.Records.ToString("N0", Invariant) + " model calls";
        }
        public static string PeriodLabel(RangeSummary range, string fallback)
        {
            return range != null && !String.IsNullOrWhiteSpace(range.Label) ? range.Label : fallback;
        }
        public static string Tooltip(Summary summary, DateTimeOffset now)
        {
            if (summary == null) return "AI usage: importing history";
            string time = summary.HasTimestamp ? summary.GeneratedAt.ToLocalTime().ToString("HH:mm", Invariant) : "unknown";
            string text = PeriodLabel(summary.Today, "Today") + " " + CompactTokens(summary.Today.Tokens)
                + " \u00b7 " + PeriodLabel(summary.Week, "7 days") + " " + CompactTokens(summary.Week.Tokens)
                + " \u00b7 " + PeriodLabel(summary.Month, "30 days") + " " + CompactTokens(summary.Month.Tokens) + " \u00b7 updated " + time;
            if (summary.IsStale(now) && text.Length <= 55) text += " (stale)";
            if (text.Length <= 63) return text;
            text = "Today " + CompactTokens(summary.Today.Tokens) + " \u00b7 7d " + CompactTokens(summary.Week.Tokens)
                + " \u00b7 30d " + CompactTokens(summary.Month.Tokens) + " \u00b7 updated " + time;
            if (text.Length <= 63) return text;
            return "T " + CompactTokens(summary.Today.Tokens) + " \u00b7 7d " + CompactTokens(summary.Week.Tokens)
                + " \u00b7 30d " + CompactTokens(summary.Month.Tokens) + " \u00b7 " + time;
        }
    }
}
