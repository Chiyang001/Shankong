using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class FlashShellPaste
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int length);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FileOperation
    {
        public IntPtr Owner;
        public uint Command;
        public IntPtr Sources;
        public IntPtr Destination;
        public ushort Flags;
        [MarshalAs(UnmanagedType.Bool)] public bool Aborted;
        public IntPtr Mappings;
        public IntPtr ProgressTitle;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHFileOperation(ref FileOperation operation);

    internal static string Folder(IntPtr window)
    {
        var kind = new StringBuilder(32);
        GetClassName(window, kind, kind.Capacity);
        if (kind.ToString() == "Progman" || kind.ToString() == "WorkerW")
            return Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        if (kind.ToString() != "CabinetWClass") return null;
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
        string folder = null;
        foreach (dynamic view in shell.Windows()) {
            try {
                if ((long)view.HWND != window.ToInt64()) continue;
                string path = view.Document.Folder.Self.Path;
                if (!Path.IsPathRooted(path) || !Directory.Exists(path)) continue;
                if (folder != null && !String.Equals(folder, path, StringComparison.OrdinalIgnoreCase)) return null;
                folder = path;
            } catch (COMException) { /* Ignore closed Shell windows. */ }
            catch (Microsoft.CSharp.RuntimeBinder.RuntimeBinderException) { /* Ignore non-folder views. */ }
        }
        return folder;
    }

    internal static void Copy(IntPtr owner, string folder, string[] sources)
    {
        var operation = new FileOperation {
            Owner = owner, Command = 2, Flags = 0x40,
            Sources = Marshal.StringToHGlobalUni(String.Join("\0", sources) + "\0"),
            Destination = Marshal.StringToHGlobalUni(folder + "\0")
        };
        try { SHFileOperation(ref operation); }
        finally {
            Marshal.FreeHGlobal(operation.Sources);
            Marshal.FreeHGlobal(operation.Destination);
        }
    }
}
