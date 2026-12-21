using System;
using System.Threading;
using System.Windows.Forms;

namespace AIUsageMetrics
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            bool created;
            using (Mutex mutex = new Mutex(true, @"Local\AIUsageMetrics.Widget", out created))
            {
                if (!created) return;
                try
                {
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    using (TrayApp app = new TrayApp()) Application.Run(app);
                }
                finally { mutex.ReleaseMutex(); }
            }
        }
    }
}
