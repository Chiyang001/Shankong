using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;

internal static class FlashLogin
{
    [STAThread]
    static int Main()
    {
        string directory = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
        try
        {
            using (Process.Start(new ProcessStartInfo(Path.Combine(directory, "FlashRemote.exe"))
            {
                Arguments = "--shankong-start-at-login",
                UseShellExecute = true,
                WorkingDirectory = directory
            })) { }
            return 0;
        }
        catch (Win32Exception error) { return error.NativeErrorCode; }
    }
}
