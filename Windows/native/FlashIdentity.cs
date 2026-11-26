using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

internal static class FlashIdentity
{
    public static int Main(string[] args)
    {
        if (args.Length != 3 || !Regex.IsMatch(args[0], "^[a-f0-9]{64}$") ||
            !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        string directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "ShankongDeviceIdentity");
        string path = Path.Combine(directory, args[0] + ".dpapi");
        byte[] entropy = Encoding.UTF8.GetBytes("FlashRemote/device/" + args[0]);
        string candidate = Console.In.ReadToEnd();
        using (var mutex = new Mutex(false, @"Local\FlashRemoteIdentity-" + args[0]))
        {
            try { if (!mutex.WaitOne(5000)) return 2; }
            catch (AbandonedMutexException) { }
            try
            {
                if (File.Exists(path))
                {
                    string entry = Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(path), entropy, DataProtectionScope.CurrentUser));
                    int end = entry.IndexOf('\n');
                    if (end < 0) return 3;
                    if (candidate.Length == 0 || entry.Substring(0, end) != args[2])
                    {
                        Console.Write(entry.Substring(end + 1));
                        return 0;
                    }
                }
                if (candidate.Length == 0) return 0;
                if (candidate.Length > 8192 || !Regex.IsMatch(args[1], "^[A-Za-z0-9_-]{22}$")) return 1;
                Directory.CreateDirectory(directory);
                string temp = path + "." + Guid.NewGuid() + ".tmp";
                try
                {
                    File.WriteAllBytes(temp, ProtectedData.Protect(Encoding.UTF8.GetBytes(args[1] + "\n" + candidate), entropy, DataProtectionScope.CurrentUser));
                    if (File.Exists(path)) File.Replace(temp, path, null);
                    else File.Move(temp, path);
                }
                finally { if (File.Exists(temp)) File.Delete(temp); }
                Console.Write(candidate);
                return 0;
            }
            finally { mutex.ReleaseMutex(); }
        }
    }
}
