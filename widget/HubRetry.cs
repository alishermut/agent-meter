using System;
namespace AIUsageMetrics
{
    public static class HubRetry
    {
        public const string NodeFlags = "--max-old-space-size=96 --max-semi-space-size=1 --initial-old-space-size=4 "
            + "--heap-growing-percent=10 --optimize-for-size --single-threaded-gc --expose-gc --disable-warning=ExperimentalWarning ";
        public static int FailuresAfterExit(int failures, double uptimeSeconds)
        { return uptimeSeconds >= 600 ? 1 : Math.Min(20, failures + 1); }
        public static int DelaySeconds(int failures)
        { return (int)Math.Min(300, 5 * Math.Pow(2, Math.Max(0, Math.Min(10, failures - 1)))); }
    }
}
