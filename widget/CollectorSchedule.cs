using System;

namespace AIUsageMetrics
{
    public enum CollectorAction { Wait, Start, ClearExited, LogLongRunning, StopHung }

    // No process, timer, filesystem or UI dependencies. All times are supplied by the caller.
    public sealed class CollectorSchedule
    {
        public DateTimeOffset NextRun { get; private set; }
        public DateTimeOffset? LastStart { get; private set; }
        public DateTimeOffset? LastExit { get; private set; }
        public int? LastExitCode { get; private set; }
        public DateTimeOffset? LastSuccessfulSummary { get; private set; }
        public int Failures { get; private set; }
        public bool Running { get; private set; }
        private DateTimeOffset? summaryBefore;
        private bool longRunningReported;

        public CollectorSchedule(DateTimeOffset now) { NextRun = now.AddSeconds(15); }

        public void Request(DateTimeOffset now)
        {
            if (Running) return;
            // Resume/unlock cannot postpone an already pending run or reset its retry ladder.
            DateTimeOffset requested = now.AddSeconds(15);
            if (requested < NextRun) NextRun = requested;
        }

        public CollectorAction Decide(DateTimeOffset now, bool hasCollector, bool hasExited)
        {
            if (hasCollector && hasExited || !hasCollector && Running) return CollectorAction.ClearExited;
            if (hasCollector)
            {
                TimeSpan duration = LastStart.HasValue ? now - LastStart.Value : TimeSpan.Zero;
                if (duration >= TimeSpan.FromMinutes(45)) return CollectorAction.StopHung;
                if (duration > TimeSpan.FromMinutes(20) && !longRunningReported) return CollectorAction.LogLongRunning;
                return CollectorAction.Wait;
            }
            return now >= NextRun ? CollectorAction.Start : CollectorAction.Wait;
        }

        public void Begin(DateTimeOffset now, DateTimeOffset? summaryTime)
        {
            LastStart = now; summaryBefore = summaryTime; Running = true; longRunningReported = false;
        }

        public void MarkLongRunning() { longRunningReported = true; }

        public bool Finish(DateTimeOffset now, int? code, DateTimeOffset? summaryTime)
        {
            bool success = code == 0 && LastStart.HasValue && summaryTime.HasValue
                && summaryTime.Value >= LastStart.Value
                && (!summaryBefore.HasValue || summaryTime.Value > summaryBefore.Value);
            Running = false; LastExit = now; LastExitCode = code;
            if (success) { Failures = 0; LastSuccessfulSummary = summaryTime; }
            else Failures = Math.Min(3, Failures + 1);
            NextRun = now.AddMinutes(Failures == 1 ? 1 : Failures == 2 ? 5 : 10);
            return success;
        }
    }
}
