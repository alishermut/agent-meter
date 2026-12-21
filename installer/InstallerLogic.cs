using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace AIUsageMetrics.Installer
{
    // No UI, registry access, process launch or filesystem writes in this class.
    public static class InstallerLogic
    {
        public const string RegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\AIUsageMetrics";
        public static int NodeMajor(string version)
        {
            Match match = Regex.Match((version ?? "").Trim(), @"^v?(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$");
            int major;
            return match.Success && Int32.TryParse(match.Groups[1].Value, out major) ? major : -1;
        }
        public static string InstallPath(string local) { return Path.GetFullPath(Path.Combine(local, "Programs", "Agent Meter")); }
        public static string DataPath(string local) { return Path.GetFullPath(Path.Combine(local, "AIUsageMetrics")); }
        public static Dictionary<string, object> RegistryValues(string install, string version, int sizeKb)
        {
            string uninstall = Quote(Path.Combine(install, "Uninstall.exe")) + " /uninstall";
            return new Dictionary<string, object> {
                { "DisplayName", "Agent Meter" }, { "DisplayVersion", version }, { "Publisher", "Agent Meter" },
                { "InstallLocation", install }, { "DisplayIcon", Path.Combine(install, "widget", "AIUsageMetrics.exe") },
                { "UninstallString", uninstall }, { "QuietUninstallString", uninstall + " /quiet" },
                { "EstimatedSize", sizeKb }, { "NoModify", 1 }, { "NoRepair", 1 }
            };
        }
        public static bool IncludePayloadFile(string relative)
        {
            string file = relative.Replace('\\', '/');
            if (file == "package.json" || file == "README.md" || file == "THIRD_PARTY_NOTICES.md" || file == "widget/AIUsageMetrics.exe") return true;
            string[] parts = file.Split('/');
            foreach (string part in parts)
                if (part.StartsWith(".", StringComparison.Ordinal) || Regex.IsMatch(part, @"^(tests?|docs|scripts|generated|fixtures|node_modules|bin|obj)$", RegexOptions.IgnoreCase)
                    || Regex.IsMatch(part, @"(credentials|tokens|auth|\.test\.)", RegexOptions.IgnoreCase)) return false;
            if (file.StartsWith("collector/", StringComparison.Ordinal)) return file.EndsWith(".mjs", StringComparison.Ordinal) || file == "collector/prices.json" || file == "collector/setup-device.ps1";
            if (file.StartsWith("dashboard/public/", StringComparison.Ordinal))
                return Regex.IsMatch(file, @"\.(html|js|css|svg|ico)$");
            return parts.Length == 2 && parts[0] == "dashboard" && file.EndsWith(".mjs", StringComparison.Ordinal);
        }
        public static string[] PayloadFiles(string root)
        {
            List<string> files = new List<string> { "package.json", "README.md", "THIRD_PARTY_NOTICES.md", "widget/AIUsageMetrics.exe" };
            foreach (string directory in new string[] { "collector", "dashboard" })
                foreach (string file in Directory.GetFiles(Path.Combine(root, directory), "*", SearchOption.AllDirectories))
                {
                    string relative = file.Substring(root.TrimEnd(Path.DirectorySeparatorChar).Length + 1).Replace('\\', '/');
                    if (IncludePayloadFile(relative)) files.Add(relative);
                }
            files.Sort(StringComparer.Ordinal);
            return files.ToArray();
        }
        public static string Quote(string value)
        {
            StringBuilder result = new StringBuilder("\""); int slashes = 0;
            foreach (char c in value)
            {
                if (c == '\\') { slashes++; continue; }
                result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes); result.Append(c); slashes = 0;
            }
            return result.Append('\\', slashes * 2).Append('"').ToString();
        }
        public static bool IsInstalledDashboard(string commandLine, string install)
        {
            return IsInstalledScript(commandLine, Path.Combine(install, "dashboard", "server.mjs"));
        }
        // The collector is started by the widget and by the dashboard with the same script path.
        public static bool IsInstalledCollector(string commandLine, string install)
        {
            return IsInstalledScript(commandLine, Path.Combine(install, "collector", "collector.mjs"));
        }
        public static string SetupShortcutTarget(string windows)
        { return Path.Combine(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"); }
        public static string SetupShortcutArguments(string install)
        { return "-NoProfile -ExecutionPolicy Bypass -File " + Quote(Path.Combine(install, "collector", "setup-device.ps1")); }
        public static bool IsInstalledHub(string commandLine, string install)
        {
            if (!IsInstalledCollector(commandLine, install)) return false;
            bool scriptSeen = false;
            foreach (Match match in Regex.Matches(commandLine, "\"([^\"]*)\"|([^\\s\"]+)"))
            {
                string arg = match.Groups[1].Success ? match.Groups[1].Value : match.Groups[2].Value;
                if (scriptSeen) return arg == "hub";
                scriptSeen = String.Equals(arg.Replace('/', '\\'), Path.GetFullPath(Path.Combine(install, "collector", "collector.mjs")), StringComparison.OrdinalIgnoreCase);
            }
            return false;
        }
        // Compares two paths ignoring case, a trailing separator and relative segments.
        public static bool SamePath(string left, string right)
        {
            if (String.IsNullOrEmpty(left) || String.IsNullOrEmpty(right)) return false;
            char[] separators = new char[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar };
            return String.Equals(Path.GetFullPath(left).TrimEnd(separators), Path.GetFullPath(right).TrimEnd(separators), StringComparison.OrdinalIgnoreCase);
        }
        public const string UninstallTempPrefix = "AIUsageMetrics-Uninstall-";
        // Only the two sibling names created with Guid.ToString("N"), including lowercase hex.
        public static bool IsInstallLeftoverFolderName(string name)
        {
            if (name == null) return false;
            const string failed = "Agent Meter.failed-", removing = "Agent Meter.removing-";
            string prefix = name.StartsWith(failed, StringComparison.Ordinal) ? failed
                : name.StartsWith(removing, StringComparison.Ordinal) ? removing : null;
            if (prefix == null || name.Length != prefix.Length + 32) return false;
            for (int i = prefix.Length; i < name.Length; i++)
            {
                char c = name[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            }
            return true;
        }
        // Exactly the folder LaunchCleanup creates: the prefix plus Guid.ToString("N") (32 lowercase hex).
        // Anything else in %TEMP% is never touched.
        public static bool IsUninstallTempFolderName(string name)
        {
            if (name == null || name.Length != UninstallTempPrefix.Length + 32) return false;
            if (!name.StartsWith(UninstallTempPrefix, StringComparison.Ordinal)) return false;
            for (int i = UninstallTempPrefix.Length; i < name.Length; i++)
            {
                char c = name[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            }
            return true;
        }
        // A PATH entry is only trusted when it is absolute: not empty, not relative to the
        // current directory or drive, so a planted node.exe next to the installer is never used.
        public static bool IsAbsoluteDirectory(string directory)
        {
            if (String.IsNullOrWhiteSpace(directory)) return false;
            try
            {
                string root = Path.GetPathRoot(directory);
                return Path.IsPathRooted(directory) && root != null && root.Length >= 3;
            }
            catch (ArgumentException) { return false; }
        }
        private static bool IsInstalledScript(string commandLine, string script)
        {
            // Require the script argument, not a substring or an argument passed to another script.
            string wanted = Path.GetFullPath(script);
            if (String.IsNullOrWhiteSpace(commandLine)) return false;
            bool executable = true, options = true;
            foreach (Match match in Regex.Matches(commandLine, "\"([^\"]*)\"|([^\\s\"]+)"))
            {
                string argument = match.Groups[1].Success ? match.Groups[1].Value : match.Groups[2].Value;
                if (executable) { executable = false; continue; }
                if (options && argument == "--") { options = false; continue; }
                if (options && (argument == "-e" || argument == "-p" || argument.StartsWith("--eval", StringComparison.Ordinal) || argument.StartsWith("--print", StringComparison.Ordinal))) return false;
                if (options && argument.StartsWith("-", StringComparison.Ordinal)) continue;
                return String.Equals(argument.Replace('/', '\\'), wanted, StringComparison.OrdinalIgnoreCase);
            }
            return false;
        }
    }
}
