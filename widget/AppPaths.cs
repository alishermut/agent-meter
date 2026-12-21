using System;
using System.IO;

namespace AIUsageMetrics
{
    public static class AppPaths
    {
        public static string Discover(string exeDirectory, string configuredRoot)
        {
            return Discover(exeDirectory, configuredRoot, File.Exists);
        }

        public static string Discover(string exeDirectory, string configuredRoot, Func<string, bool> exists)
        {
            string parent = Path.GetFullPath(Path.Combine(exeDirectory, ".."));
            string devRoot = Path.GetFullPath(Path.Combine(parent, ".."));
            if (!String.IsNullOrWhiteSpace(configuredRoot))
                return Path.GetFullPath(Path.IsPathRooted(configuredRoot) ? configuredRoot : Path.Combine(Discover(exeDirectory, null, exists), configuredRoot));
            foreach (string candidate in new string[] { parent, devRoot })
                if (exists(Path.Combine(candidate, "collector", "collector.mjs"))) return candidate;
            return devRoot;
        }
    }
}
