using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal static class FlashCopyProgress
{
    [ComImport, Guid("EBBC7C04-315E-11D2-B62F-006097DF5BD4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IProgressDialog
    {
        void StartProgressDialog(IntPtr owner, IntPtr reserved, uint flags, IntPtr unused);
        void StopProgressDialog();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetAnimation(IntPtr module, uint resource);
        [PreserveSig]
        [return: MarshalAs(UnmanagedType.Bool)]
        bool HasUserCancelled();
        void SetProgress(uint completed, uint total);
        void SetProgress64(ulong completed, ulong total);
        void SetLine(uint line, [MarshalAs(UnmanagedType.LPWStr)] string text, [MarshalAs(UnmanagedType.Bool)] bool compact, IntPtr unused);
        void SetCancelMsg([MarshalAs(UnmanagedType.LPWStr)] string text, IntPtr unused);
        void Timer(uint action, IntPtr unused);
    }

    internal static int Run(string length, string foreground)
    {
        long total;
        if (!Int64.TryParse(length, out total) || total < 0) return 1;
        long owner;
        if (!Int64.TryParse(foreground, out owner)) return 1;
        string filename = EncodingLine();
        long progress = 0;
        int ended = 0;
        var reader = new Thread(() => {
            string line;
            while ((line = Console.ReadLine()) != null) {
                long value;
                if (Int64.TryParse(line, NumberStyles.None, CultureInfo.InvariantCulture, out value) && value <= total)
                    Interlocked.Exchange(ref progress, value);
            }
            Interlocked.Exchange(ref ended, 1);
        }) { IsBackground = true };
        reader.Start();
        if (Show(new IntPtr(owner), filename, total, () => Interlocked.Read(ref progress),
                () => Volatile.Read(ref ended) != 0)) return 0;
        Console.WriteLine("cancel");
        Console.Out.Flush();
        return 3;
    }

    internal static bool Show(IntPtr owner, string filename, long total, Func<long> progress, Func<bool> ended)
    {
        var dialog = (IProgressDialog)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("F8383852-FCD3-11D1-A6B9-006097DF5BD4")));
        try {
            dialog.SetTitle("闪控 · 正在复制");
            dialog.StartProgressDialog(owner, IntPtr.Zero, 0x2, IntPtr.Zero);
            dialog.SetLine(1, filename, true, IntPtr.Zero);
            dialog.SetProgress64(0, (ulong)Math.Max(1, total));
            while (!ended()) {
                Application.DoEvents();
                if (dialog.HasUserCancelled()) return false;
                dialog.SetProgress64((ulong)Math.Min(progress(), total), (ulong)Math.Max(1, total));
                Thread.Sleep(100);
            }
            return true;
        } finally {
            dialog.StopProgressDialog();
            Marshal.ReleaseComObject(dialog);
        }
    }

    private static string EncodingLine()
    {
        return System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(Console.ReadLine() ?? ""));
    }
}
