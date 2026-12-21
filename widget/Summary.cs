using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Web.Script.Serialization;

namespace AIUsageMetrics
{
    public sealed class ToolSummary
    {
        public string Id { get; set; }
        public string Name { get; set; }
        public double CostUsd { get; set; }
        public double Tokens { get; set; }
        public long Sessions { get; set; }
    }

    public sealed class RangeSummary
    {
        public string Label { get; set; }
        public string From { get; set; }
        public double CostUsd { get; set; }
        public double Tokens { get; set; }
        public long Sessions { get; set; }
        public List<ToolSummary> Tools { get; private set; }
        public long Records { get; set; }
        public double Input { get; set; }
        public double Output { get; set; }
        public double CacheRead { get; set; }
        public double CacheWrite { get; set; }
        public RangeSummary() { Tools = new List<ToolSummary>(); From = ""; }

        internal static RangeSummary Read(object value)
        {
            Dictionary<string, object> row = Json.Object(value);
            RangeSummary result = new RangeSummary();
            result.Label = Json.String(row, "label");
            result.From = Json.String(row, "from");
            result.CostUsd = Json.Number(row, "costUsd");
            result.Tokens = Json.Number(row, "tokens");
            result.Input = Json.Number(row, "input"); result.Output = Json.Number(row, "output");
            result.CacheRead = Json.Number(row, "cacheRead"); result.CacheWrite = Json.Number(row, "cacheWrite");
            result.Sessions = Json.Integer(row, "sessions");
            result.Records = Json.Integer(row, "records");
            foreach (object item in Json.Array(row, "tools"))
            {
                Dictionary<string, object> tool = Json.Object(item);
                if (tool == null) continue;
                string id = Json.String(tool, "id");
                string name = Json.String(tool, "name");
                result.Tools.Add(new ToolSummary { Id = id, Name = String.IsNullOrEmpty(name) ? id : name,
                    CostUsd = Json.Number(tool, "costUsd"), Tokens = Json.Number(tool, "tokens"), Sessions = Json.Integer(tool, "sessions") });
            }
            result.Tools.Sort(delegate(ToolSummary a, ToolSummary b) {
                int tokens = b.Tokens.CompareTo(a.Tokens);
                if (tokens != 0) return tokens;
                int cost = b.CostUsd.CompareTo(a.CostUsd);
                return cost != 0 ? cost : String.CompareOrdinal(a.Id, b.Id);
            });
            return result;
        }
    }

    public sealed class DeviceSummary
    {
        public string Id, Name;
        public bool Local;
        public double LastSeenMs, LastSyncMs, SkewMs, FirstSeenMs;
    }
    public sealed class DeviceRanges
    {
        public RangeSummary Today, Week, Month;
    }
    public sealed class SyncSummary
    {
        public string Role = "", Message = "";
        public bool Ok = true;
        public double LastAttemptMs, LastOkMs;
        public long PendingPush;
    }
    public sealed class Summary
    {
        public int Version { get; private set; }
        public DateTimeOffset GeneratedAt { get; private set; }
        public bool HasTimestamp { get; private set; }
        public bool Ok { get; private set; }
        public RangeSummary Today { get; private set; }
        public RangeSummary Week { get; private set; }
        public RangeSummary Month { get; private set; }
        public int UnknownModels { get; private set; }
        public int CollectorErrors { get; private set; }
        public List<string> Warnings { get; private set; }
        public readonly List<DeviceSummary> Devices = new List<DeviceSummary>();
        public readonly Dictionary<string, DeviceRanges> ByDevice = new Dictionary<string, DeviceRanges>(StringComparer.Ordinal);
        public readonly SyncSummary Sync = new SyncSummary();
        public RangeSummary RangeFor(string device, int period)
        {
            DeviceRanges ranges;
            if (!String.IsNullOrEmpty(device) && ByDevice.TryGetValue(device, out ranges))
                return period == 0 ? ranges.Today : period == 1 ? ranges.Week : ranges.Month;
            return period == 0 ? Today : period == 1 ? Week : Month;
        }

        private Summary()
        {
            Version = 1; Ok = true;
            Today = new RangeSummary(); Week = new RangeSummary(); Month = new RangeSummary();
            Warnings = new List<string>();
        }

        public bool IsStale(DateTimeOffset now)
        {
            if (!HasTimestamp || now - GeneratedAt > TimeSpan.FromMinutes(30)) return true;
            // After local midnight a summary from yesterday must not be shown as "Today".
            string day = Today == null ? "" : Today.From;
            return !String.IsNullOrEmpty(day)
                && !String.Equals(day, now.LocalDateTime.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), StringComparison.Ordinal);
        }

        public string WarningText()
        {
            List<string> parts = new List<string>();
            if (!Ok || CollectorErrors > 0) parts.Add("Collector error");
            if (UnknownModels > 0) parts.Add("Unknown models: " + UnknownModels.ToString(CultureInfo.InvariantCulture));
            if (Warnings.Count > 0) parts.Add(Warnings[0]);
            return String.Join(" \u00b7 ", parts.ToArray());
        }

        public static Summary Parse(string text)
        {
            Dictionary<string, object> root = Json.Parse(text);
            Summary result = new Summary();
            object value = Json.Value(root, "version");
            if (value != null && Json.Number(root, "version") != 1) throw new FormatException("Unsupported summary version");
            value = Json.Value(root, "ok");
            if (value is bool) result.Ok = (bool)value;
            double ms = Json.Number(root, "generatedAtMs");
            if (ms > 0)
            {
                try { result.GeneratedAt = new DateTimeOffset(1970, 1, 1, 0, 0, 0, TimeSpan.Zero).AddMilliseconds(ms); result.HasTimestamp = true; }
                catch (ArgumentOutOfRangeException) { }
            }
            DateTimeOffset generated;
            if (!result.HasTimestamp && DateTimeOffset.TryParse(Json.String(root, "generatedAt"), CultureInfo.InvariantCulture,
                DateTimeStyles.None, out generated)) { result.GeneratedAt = generated; result.HasTimestamp = true; }
            Dictionary<string, object> ranges = Json.Object(Json.Value(root, "ranges"));
            result.Today = RangeSummary.Read(Json.Value(ranges, "today"));
            result.Week = RangeSummary.Read(Json.Value(ranges, "week"));
            result.Month = RangeSummary.Read(Json.Value(ranges, "month"));
            foreach (object item in Json.Array(root, "devices"))
            {
                Dictionary<string, object> d = Json.Object(item); if (d == null) continue;
                result.Devices.Add(new DeviceSummary { Id = Json.String(d, "id"), Name = Json.String(d, "name"),
                    Local = Object.Equals(Json.Value(d, "local"), true) || Json.Number(d, "local") == 1,
                    FirstSeenMs = Json.Number(d, "firstSeenMs"), LastSeenMs = Json.Number(d, "lastSeenMs"),
                    LastSyncMs = Json.Number(d, "lastSyncMs"), SkewMs = Json.Number(d, "skewMs") });
            }
            result.Devices.Sort(delegate(DeviceSummary a, DeviceSummary b) {
                int local = b.Local.CompareTo(a.Local); if (local != 0) return local;
                int seen = a.FirstSeenMs.CompareTo(b.FirstSeenMs); return seen != 0 ? seen : String.CompareOrdinal(a.Id, b.Id);
            });
            Dictionary<string, object> perDevice = Json.Object(Json.Value(root, "byDevice"));
            if (perDevice != null) foreach (KeyValuePair<string, object> item in perDevice)
            {
                Dictionary<string, object> r = Json.Object(item.Value);
                result.ByDevice[item.Key] = new DeviceRanges { Today = RangeSummary.Read(Json.Value(r, "today")),
                    Week = RangeSummary.Read(Json.Value(r, "week")), Month = RangeSummary.Read(Json.Value(r, "month")) };
            }
            Dictionary<string, object> sync = Json.Object(Json.Value(root, "sync"));
            result.Sync.Role = Json.String(sync, "role"); result.Sync.Message = Json.String(sync, "message");
            if (Json.Value(sync, "ok") is bool) result.Sync.Ok = (bool)Json.Value(sync, "ok");
            result.Sync.LastAttemptMs = Json.Number(sync, "lastAttemptMs"); result.Sync.LastOkMs = Json.Number(sync, "lastOkMs");
            result.Sync.PendingPush = Json.Integer(sync, "pendingPush");
            foreach (object warning in Json.Array(root, "warnings")) if (warning is string) result.Warnings.Add((string)warning);
            foreach (object model in Json.Array(root, "unknownModels")) if (Json.Object(model) != null) result.UnknownModels++;
            result.CollectorErrors = (int)Math.Min(Int32.MaxValue, Json.Integer(Json.Object(Json.Value(root, "lastRun")), "errors"));
            return result;
        }
    }

    public sealed class LimitWindow
    {
        public string Kind, Label;
        public double? UsedPercent;
        public DateTimeOffset? ResetsAt;
    }
    public sealed class LimitAccount
    {
        public string Id, Name, Source, Plan, Status, Message, Device;
        public DateTimeOffset? CheckedAt, LastGoodAt, AsOf;
        public readonly List<LimitWindow> Windows = new List<LimitWindow>();
    }
    public sealed class LimitsSnapshot
    {
        public DateTimeOffset? CheckedAt;
        public readonly List<LimitAccount> Accounts = new List<LimitAccount>();
        private static DateTimeOffset? Timestamp(Dictionary<string, object> row, string key)
        {
            if (Json.Value(row, key) == null) return null;
            try { return new DateTimeOffset(1970, 1, 1, 0, 0, 0, TimeSpan.Zero).AddMilliseconds(Json.Number(row, key)); }
            catch (ArgumentOutOfRangeException) { return null; }
        }
        public static LimitsSnapshot Parse(string text)
        {
            Dictionary<string, object> root = Json.Parse(text);
            if (Json.Number(root, "version") != 1) throw new FormatException("Unsupported limits version");
            LimitsSnapshot result = new LimitsSnapshot { CheckedAt = Timestamp(root, "checkedAtMs") };
            foreach (object item in Json.Array(root, "accounts"))
            {
                Dictionary<string, object> row = Json.Object(item); if (row == null) continue;
                LimitAccount account = new LimitAccount { Id = Json.String(row, "id"), Name = Json.String(row, "name"),
                    Source = Json.String(row, "source"), Plan = Json.String(row, "plan"), Status = Json.String(row, "status"), Device = Json.String(row, "device"),
                    Message = Json.String(row, "message"), CheckedAt = Timestamp(row, "checkedAtMs"),
                    LastGoodAt = Json.Number(row, "lastGoodAtMs") > 0 ? Timestamp(row, "lastGoodAtMs") : null, AsOf = Timestamp(row, "asOfMs") };
                foreach (object window in Json.Array(row, "windows"))
                {
                    Dictionary<string, object> w = Json.Object(window); if (w == null) continue;
                    account.Windows.Add(new LimitWindow { Kind = Json.String(w, "kind"), Label = Json.String(w, "label"),
                        UsedPercent = Json.Value(w, "usedPercent") == null ? (double?)null : Math.Max(0, Math.Min(100, Json.Number(w, "usedPercent"))),
                        ResetsAt = Timestamp(w, "resetsAtMs") });
                }
                result.Accounts.Add(account);
            }
            return result;
        }
    }

    internal static class Json
    {
        public static Dictionary<string, object> Parse(string text)
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024, RecursionLimit = 32 };
            Dictionary<string, object> result = Object(serializer.DeserializeObject(text));
            if (result == null) throw new FormatException("Expected a JSON object");
            return result;
        }
        public static Dictionary<string, object> Object(object value) { return value as Dictionary<string, object>; }
        public static object Value(Dictionary<string, object> row, string key)
        {
            object value;
            return row != null && row.TryGetValue(key, out value) ? value : null;
        }
        public static string String(Dictionary<string, object> row, string key) { return Value(row, key) as string ?? ""; }
        public static IEnumerable Array(Dictionary<string, object> row, string key)
        {
            object value = Value(row, key);
            return value is object[] || value is ArrayList ? (IEnumerable)value : new object[0];
        }
        public static double Number(Dictionary<string, object> row, string key)
        {
            object value = Value(row, key);
            if (value == null || value is bool) return 0;
            double number;
            return Double.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), NumberStyles.Float,
                CultureInfo.InvariantCulture, out number) && !Double.IsNaN(number) && !Double.IsInfinity(number) ? number : 0;
        }
        public static long Integer(Dictionary<string, object> row, string key)
        {
            double number = Math.Max(0, Number(row, key));
            return number >= Int64.MaxValue ? Int64.MaxValue : (long)number;
        }
    }
}
