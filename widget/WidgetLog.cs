using System;
using System.Globalization;
using System.IO;
using System.Text;

namespace AIUsageMetrics
{
    public sealed class WidgetLog
    {
        private readonly object gate = new object();
        private readonly string file;
        public WidgetLog(string directory) { file = Path.Combine(directory, "widget.log"); }

        public void Write(string message)
        {
            lock (gate)
            {
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(file));
                    byte[] line = Encoding.UTF8.GetBytes(DateTimeOffset.Now.ToString("yyyy-MM-dd HH:mm:ss zzz", CultureInfo.InvariantCulture)
                        + " " + message.Replace('\r', ' ').Replace('\n', ' ') + Environment.NewLine);
                    if (File.Exists(file) && new FileInfo(file).Length + line.Length > 1024 * 1024)
                    {
                        if (File.Exists(file + ".1")) File.Delete(file + ".1");
                        File.Move(file, file + ".1");
                    }
                    using (FileStream stream = new FileStream(file, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
                        stream.Write(line, 0, line.Length);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                // A diagnostic write must never stop collection.
            }
        }
    }
}
