using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Windows.Forms;

internal static class FlashUpdate
{
    private static void WaitForExit(int pid)
    {
        Process parent;
        try { parent = Process.GetProcessById(pid); }
        catch (ArgumentException) { return; } // The client has already exited.
        using (parent)
        {
            if (!parent.WaitForExit(30000)) throw new IOException("闪控仍在运行，请退出后重试。");
        }
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length != 1 && args.Length != 3) return 1;
        string setup = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "Setup.exe");
        string client = args.Length == 3 ? args[2] : null;
        string directory = client == null ? null : Path.GetDirectoryName(client);
        if (client != null && (!Path.IsPathRooted(client) ||
            !String.Equals(Path.GetFileName(client), "FlashRemote.exe", StringComparison.OrdinalIgnoreCase))) return 1;
        try
        {
            if (client != null) WaitForExit(Int32.Parse(args[1]));
            // Keep the verified file locked against writes and replacement until setup exits.
            using (FileStream file = File.Open(setup, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (SHA256 sha = SHA256.Create())
            {
                string hash = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "");
                if (!String.Equals(hash, args[0], StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("安装包校验失败，请重新下载。");

                // NSIS requires /D to be unquoted and last, including paths containing spaces.
                var start = new ProcessStartInfo(setup) {
                    UseShellExecute = false,
                    WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory,
                    Arguments = client == null ? "" : "/S /NO_SHORTCUTS /D=" + directory
                };
                using (Process installer = Process.Start(start))
                {
                    installer.WaitForExit();
                    if (installer.ExitCode != 0 && installer.ExitCode != 3010)
                        throw new IOException("安装程序未完成，退出代码 " + installer.ExitCode + "。");
                    if (installer.ExitCode == 3010)
                        MessageBox.Show("驱动更新后需要重启 Windows 才能生效。", "闪控更新");
                }
            }
            if (client != null)
                using (Process.Start(new ProcessStartInfo(client) { WorkingDirectory = directory, UseShellExecute = false })) { }
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message + "\n请重新打开闪控，在「关于」中重试。", "闪控更新未完成",
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
        finally
        {
            try { File.Delete(setup); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }
}
