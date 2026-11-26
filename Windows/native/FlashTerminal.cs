using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class FlashTerminal
{
    private const uint ExtendedStartupInfo = 0x00080000;
    private const int UseStdHandles = 0x00000100;
    private static readonly IntPtr ConsoleAttribute = new IntPtr(0x00020016);
    private static readonly IntPtr InvalidHandle = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)]
    private struct Size
    {
        public short Width;
        public short Height;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public short ShowWindow, ReservedLength;
        public IntPtr ReservedBytes, StdIn, StdOut, StdErr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedInfo
    {
        public StartupInfo Base;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CreatePipe(out IntPtr read, out IntPtr write, IntPtr attributes, int size);

    [DllImport("kernel32.dll")]
    private static extern int CreatePseudoConsole(Size dimensions, IntPtr input, IntPtr output, uint flags, out IntPtr console);

    [DllImport("kernel32.dll")]
    private static extern void ClosePseudoConsole(IntPtr console);

    [DllImport("kernel32.dll")]
    private static extern int ResizePseudoConsole(IntPtr console, Size dimensions);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr bytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr attributes, uint flags, IntPtr attribute,
        IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr attributes);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string executable, StringBuilder arguments, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
        ref ExtendedInfo startup, out ProcessInfo process);

    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(IntPtr handle, uint timeout);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int kind);

    [DllImport("kernel32.dll")]
    private static extern bool ReadFile(IntPtr handle, byte[] buffer, int length, out int read, IntPtr overlapped);

    [DllImport("kernel32.dll")]
    private static extern bool WriteFile(IntPtr handle, IntPtr buffer, int length, out int written, IntPtr overlapped);

    private static void Check(bool ok)
    {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static void Close(ref IntPtr handle)
    {
        if (handle != IntPtr.Zero && handle != InvalidHandle) CloseHandle(handle);
        handle = IntPtr.Zero;
    }

    private static void Copy(IntPtr from, IntPtr to)
    {
        byte[] buffer = new byte[4096];
        GCHandle pinned = GCHandle.Alloc(buffer, GCHandleType.Pinned);
        try
        {
            int count;
            while (ReadFile(from, buffer, buffer.Length, out count, IntPtr.Zero) && count > 0)
            {
                for (int offset = 0; offset < count;)
                {
                    int written;
                    if (!WriteFile(to, IntPtr.Add(pinned.AddrOfPinnedObject(), offset), count - offset, out written, IntPtr.Zero) || written <= 0) return;
                    offset += written;
                }
            }
        }
        finally { pinned.Free(); }
    }

    private static ProcessInfo StartShell(IntPtr console)
    {
        IntPtr bytes = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
        IntPtr attributes = Marshal.AllocHGlobal(bytes);
        bool initialized = false;
        try
        {
            Check(InitializeProcThreadAttributeList(attributes, 1, 0, ref bytes));
            initialized = true;
            Check(UpdateProcThreadAttribute(attributes, 0, ConsoleAttribute, console, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            string executable = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
            // The terminal transport reads UTF-8. Legacy console code pages can put non-UTF-8 bytes in the pipe.
            const string encoding = "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
                "[Console]::InputEncoding = $OutputEncoding; [Console]::OutputEncoding = $OutputEncoding";
            var arguments = new StringBuilder("\"" + executable + "\" -NoLogo -NoProfile -NoExit -Command \"" + encoding + "\"");
            // Let ConPTY open all three console handles. Inheriting the transport's
            // redirected output disables PowerShell's normal line editor.
            var startup = new ExtendedInfo {
                Base = new StartupInfo { Size = Marshal.SizeOf(typeof(ExtendedInfo)), Flags = UseStdHandles },
                Attributes = attributes
            };
            ProcessInfo child;
            Check(CreateProcess(executable, arguments, IntPtr.Zero, IntPtr.Zero, false, ExtendedStartupInfo,
                IntPtr.Zero, Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ref startup, out child));
            return child;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
        }
    }

    private static void ReadControls(IntPtr from, IntPtr to, Action<Size> resize)
    {
        using (var input = new BinaryReader(new FileStream(new SafeFileHandle(from, false), FileAccess.Read)))
        using (var output = new FileStream(new SafeFileHandle(to, false), FileAccess.Write))
        {
            try {
                while (true)
                {
                    int kind = input.ReadByte();
                    if (kind == 1) {
                        int length = input.ReadUInt16();
                        if (length < 1 || length > 32768) return;
                        var data = input.ReadBytes(length);
                        if (data.Length != length) return;
                        output.Write(data, 0, data.Length);
                        output.Flush();
                    } else if (kind == 2) {
                        int cols = input.ReadUInt16(), rows = input.ReadUInt16();
                        if (cols >= 10 && cols <= 400 && rows >= 3 && rows <= 180)
                            resize(new Size { Width = (short)cols, Height = (short)rows });
                    } else return;
                }
            } catch (IOException) { /* The app or remote shell closed its end of the pipe. */ }
        }
    }

    public static int Main(string[] args)
    {
        bool framed = args.Length > 0 && args[0] == "--framed";
        var dimensions = new Size { Width = 100, Height = 30 };
        if (framed && args.Length == 3) {
            if (!short.TryParse(args[1], out dimensions.Width) || !short.TryParse(args[2], out dimensions.Height) ||
                dimensions.Width < 10 || dimensions.Width > 400 || dimensions.Height < 3 || dimensions.Height > 180) return 1;
        }
        IntPtr input = IntPtr.Zero, writeInput = IntPtr.Zero, output = IntPtr.Zero, readOutput = IntPtr.Zero;
        IntPtr console = IntPtr.Zero;
        var child = new ProcessInfo();
        Thread outputWorker = null;
        var consoleGate = new object();
        try
        {
            Check(CreatePipe(out input, out writeInput, IntPtr.Zero, 0));
            Check(CreatePipe(out readOutput, out output, IntPtr.Zero, 0));
            Marshal.ThrowExceptionForHR(CreatePseudoConsole(dimensions, input, output, 0, out console));
            IntPtr outputPipe = readOutput;
            readOutput = IntPtr.Zero;
            outputWorker = new Thread(() => { try { Copy(outputPipe, GetStdHandle(-11)); } finally { CloseHandle(outputPipe); } });
            outputWorker.IsBackground = true;
            outputWorker.Start();
            IntPtr parentInput = GetStdHandle(-10);
            child = StartShell(console);
            Console.Error.WriteLine("ready");
            Close(ref input);
            Close(ref output);

            IntPtr inputPipe = writeInput;
            writeInput = IntPtr.Zero;
            var inputWorker = new Thread(() => {
                try {
                    if (framed)
                        ReadControls(parentInput, inputPipe, size => {
                            lock (consoleGate) if (console != IntPtr.Zero) ResizePseudoConsole(console, size);
                        });
                    else Copy(parentInput, inputPipe);
                } finally { CloseHandle(inputPipe); }
            });
            inputWorker.IsBackground = true;
            inputWorker.Start();
            while (inputWorker.IsAlive && WaitForSingleObject(child.Process, 100) == 0x102) { }
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
        finally
        {
            Close(ref input);
            Close(ref output);
            Close(ref writeInput);
            Close(ref readOutput);
            lock (consoleGate) {
                if (console != IntPtr.Zero) ClosePseudoConsole(console);
                console = IntPtr.Zero;
            }
            if (outputWorker != null) outputWorker.Join(1000);
            Close(ref child.Thread);
            Close(ref child.Process);
        }
    }
}
