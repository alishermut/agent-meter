using System;

namespace AIUsageMetrics
{
    public enum LimitsAction { Wait, Start, ClearExited, StopHung }

    // Pure scheduling decisions. A request never postpones an earlier deadline.
    public sealed class LimitsSchedule
    {
        public DateTimeOffset NextRun { get; private set; }
        public DateTimeOffset? LastStart { get; private set; }
        public DateTimeOffset? LastFinish { get; private set; }
        public bool Running { get; private set; }
        private DateTimeOffset? before;
        public LimitsSchedule(DateTimeOffset now) { NextRun = now.AddSeconds(30); }
        public void Request(DateTimeOffset now, bool wake, bool opening)
        {
            if (Running || opening && LastFinish.HasValue && now - LastFinish.Value <= TimeSpan.FromMinutes(5)) return;
            DateTimeOffset requested = wake ? now.AddSeconds(15) : now;
            if (requested < NextRun) NextRun = requested;
        }
        public LimitsAction Decide(DateTimeOffset now, bool hasProcess, bool exited)
        {
            if (hasProcess && exited || !hasProcess && Running) return LimitsAction.ClearExited;
            if (hasProcess) return LastStart.HasValue && now - LastStart.Value >= TimeSpan.FromMinutes(3) ? LimitsAction.StopHung : LimitsAction.Wait;
            return now >= NextRun ? LimitsAction.Start : LimitsAction.Wait;
        }
        public void Begin(DateTimeOffset now, DateTimeOffset? fileTime) { LastStart = now; before = fileTime; Running = true; }
        public bool Finish(DateTimeOffset now, int? code, DateTimeOffset? fileTime, bool hung)
        {
            bool success = !hung && code == 0 && fileTime.HasValue && LastStart.HasValue && fileTime.Value >= LastStart.Value
                && (!before.HasValue || fileTime.Value > before.Value);
            Running = false; LastFinish = now; NextRun = now.AddMinutes(success || hung ? 15 : 5);
            return success;
        }
    }
}
