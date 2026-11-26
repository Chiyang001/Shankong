using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class FlashTerminalViewer
{
    private const ushort KeyInput = 1;
    private const uint Alt = 3, Control = 12, Shift = 16;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct KeyEvent
    {
        public int Down;
        public ushort Repeat, VirtualKey, ScanCode;
        public char Character;
        public uint Modifiers;
    }

    [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
    private struct InputRecord
    {
        [FieldOffset(0)] public ushort Type;
        [FieldOffset(4)] public KeyEvent Key;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public short X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct ScreenInfo
    {
        public Point Size, Cursor;
        public ushort Attributes;
        public short Left, Top, Right, Bottom;
        public Point Maximum;
    }

    [DllImport("kernel32.dll")] private static extern bool AllocConsole();
    [DllImport("kernel32.dll")] private static extern bool FreeConsole();
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool SetConsoleTitle(string title);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFile(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")] private static extern bool GetConsoleMode(IntPtr handle, out uint mode);
    [DllImport("kernel32.dll")] private static extern bool SetConsoleMode(IntPtr handle, uint mode);
    [DllImport("kernel32.dll")] private static extern bool GetConsoleScreenBufferInfo(IntPtr handle, out ScreenInfo info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool ReadConsoleInput(IntPtr handle, [Out] InputRecord[] data, uint length, out uint read);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool WriteConsole(IntPtr handle, char[] data, uint length, out uint written, IntPtr reserved);

    private static string EncodeKey(KeyEvent key)
    {
        string sequence;
        switch (key.VirtualKey)
        {
            case 8: return "\x7f";
            case 9: return (key.Modifiers & Shift) != 0 ? "\x1b[Z" : "\t";
            case 13: return "\r";
            case 27: return "\x1b";
            case 0x21: sequence = "5~"; break;
            case 0x22: sequence = "6~"; break;
            case 0x23: sequence = "F"; break;
            case 0x24: sequence = "H"; break;
            case 0x25: sequence = "D"; break;
            case 0x26: sequence = "A"; break;
            case 0x27: sequence = "C"; break;
            case 0x28: sequence = "B"; break;
            case 0x2d: sequence = "2~"; break;
            case 0x2e: sequence = "3~"; break;
            case 0x71: return "\x1bOQ";
            default:
                if (key.Character == '\0') return "";
                return ((key.Modifiers & Alt) != 0 && (key.Modifiers & Control) == 0 ? "\x1b" : "") + key.Character;
        }
        int modifier = 1 + ((key.Modifiers & Shift) != 0 ? 1 : 0) +
            ((key.Modifiers & Alt) != 0 ? 2 : 0) + ((key.Modifiers & Control) != 0 ? 4 : 0);
        if (modifier == 1) return "\x1b[" + sequence;
        if (sequence.Length == 1) return "\x1b[1;" + modifier + sequence;
        return "\x1b[" + sequence.Substring(0, sequence.Length - 1) + ";" + modifier + "~";
    }

    private static void Display(Stream from, IntPtr console)
    {
        var chars = new char[2048];
        try {
            using (var text = new StreamReader(from, Encoding.UTF8))
            {
                int count;
                while ((count = text.Read(chars, 0, chars.Length)) > 0)
                {
                    uint written;
                    if (!WriteConsole(console, chars, (uint)count, out written, IntPtr.Zero) || written != count) break;
                }
            }
        } catch (IOException) { /* The controlling app closed the connection. */ }
        Environment.Exit(0);
    }

    private static void ReportSize(IntPtr console, TextWriter pipe)
    {
        ScreenInfo info;
        if (GetConsoleScreenBufferInfo(console, out info))
            pipe.WriteLine("resize " + (info.Right - info.Left + 1) + " " + (info.Bottom - info.Top + 1));
    }

    public static int Main(string[] args)
    {
        if (args.Length != 1 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        var from = Console.OpenStandardInput();
        var to = Console.OpenStandardOutput();
        FreeConsole();
        if (!AllocConsole()) return 1;
        var input = CreateFile("CONIN$", 0xc0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        var output = CreateFile("CONOUT$", 0xc0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        try
        {
            uint mode;
            if (input.ToInt64() == -1 || output.ToInt64() == -1 ||
                !SetConsoleMode(input, 0xc0) || !GetConsoleMode(output, out mode) ||
                !SetConsoleMode(output, mode | 7)) return 1;
            SetConsoleTitle(args[0]);
            var worker = new Thread(() => Display(from, output)) { IsBackground = true };
            worker.Start();
            using (var pipe = new StreamWriter(to, new UTF8Encoding(false)) { AutoFlush = true })
            {
                pipe.WriteLine("ready");
                ReportSize(output, pipe);
                var records = new InputRecord[128];
                uint count;
                var pending = new StringBuilder();
                char highSurrogate = '\0';
                while (ReadConsoleInput(input, records, (uint)records.Length, out count))
                {
                    for (int i = 0; i < count; i++)
                    {
                        var entry = records[i];
                        if (entry.Type != KeyInput || entry.Key.Down == 0) continue;
                        var key = entry.Key;
                        string value = EncodeKey(key);
                        if (value.Length == 1 && char.IsHighSurrogate(value[0])) {
                            highSurrogate = value[0];
                            continue;
                        }
                        if (highSurrogate != '\0') {
                            if (value.Length == 1 && char.IsLowSurrogate(value[0])) value = highSurrogate + value;
                            highSurrogate = '\0';
                        }
                        for (int repeat = 0; repeat < Math.Min(32, (int)key.Repeat); repeat++) pending.Append(value);
                    }
                    if (pending.Length == 0) continue;
                    pipe.WriteLine("input " + Convert.ToBase64String(Encoding.UTF8.GetBytes(pending.ToString())));
                    pending.Clear();
                }
            }
            return 0;
        }
        catch (IOException) { return 0; }
        finally
        {
            CloseHandle(input);
            CloseHandle(output);
        }
    }
}
