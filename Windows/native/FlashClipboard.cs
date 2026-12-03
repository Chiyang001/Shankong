using System;
using System.Collections.Generic;
using System.Globalization;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class FlashClipboard
{
    private const uint Files = 15, UnicodeText = 13, BitmapFormat = 2, Dib = 8, DibV5 = 17;
    private const int MaxFiles = 16, MaxText = 8192;
    private const int MaxImageBytes = 16 * 1024 * 1024;

    [DllImport("user32.dll")] private static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] private static extern bool CloseClipboard();
    [DllImport("user32.dll")] private static extern bool EmptyClipboard();
    [DllImport("user32.dll")] private static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] private static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32.dll")] private static extern IntPtr SetClipboardData(uint format, IntPtr memory);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormat(string name);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] private static extern uint DragQueryFile(IntPtr drop, uint index, StringBuilder path, uint length);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr memory);
    [DllImport("kernel32.dll")] private static extern UIntPtr GlobalSize(IntPtr memory);
    [DllImport("gdi32.dll", EntryPoint = "GetObjectW")] private static extern int GetBitmapObject(IntPtr bitmap, int bytes, out BitmapInfo info);

    [StructLayout(LayoutKind.Sequential)]
    private struct BitmapInfo
    {
        public int Type, Width, Height, RowBytes;
        public ushort Planes, BitsPerPixel;
        public IntPtr Bits;
    }

    private static string Stamp()
    {
        return GetClipboardSequenceNumber().ToString(CultureInfo.InvariantCulture) + " " +
            GetForegroundWindow().ToInt64().ToString(CultureInfo.InvariantCulture);
    }

    private static bool Open(IntPtr owner)
    {
        for (int attempt = 0; attempt < 12; attempt++)
        {
            if (OpenClipboard(owner)) return true;
            Thread.Sleep(15);
        }
        return false;
    }

    private static void Value(string value)
    {
        Console.WriteLine(Convert.ToBase64String(Encoding.UTF8.GetBytes(value)));
    }

    private static int Read(uint? previous)
    {
        if (previous.HasValue)
        {
            for (int attempt = 0; attempt < 42 && GetClipboardSequenceNumber() == previous.Value; attempt++) Thread.Sleep(15);
            if (GetClipboardSequenceNumber() == previous.Value) return 3;
        }
        if (!Open(IntPtr.Zero)) return 1;
        try
        {
            string stamp = Stamp();
            if (IsClipboardFormatAvailable(Files))
            {
                IntPtr drop = GetClipboardData(Files);
                if (drop == IntPtr.Zero) return 1;
                uint count = DragQueryFile(drop, UInt32.MaxValue, null, 0);
                if (count == 0 || count > MaxFiles) return 4;
                var paths = new List<string>();
                for (uint index = 0; index < count; index++)
                {
                    uint length = DragQueryFile(drop, index, null, 0);
                    if (length == 0 || length >= 32768) return 1;
                    var path = new StringBuilder((int)length + 1);
                    if (DragQueryFile(drop, index, path, (uint)path.Capacity) != length) return 1;
                    paths.Add(path.ToString());
                }
                Console.WriteLine(stamp + " files");
                foreach (string path in paths) Value(path);
                return 0;
            }
            uint png = RegisterClipboardFormat("PNG");
            bool textAvailable = IsClipboardFormatAvailable(UnicodeText);
            uint image = IsClipboardFormatAvailable(png) ? png :
                !textAvailable && IsClipboardFormatAvailable(DibV5) ? DibV5 :
                !textAvailable && IsClipboardFormatAvailable(Dib) ? Dib :
                !textAvailable && IsClipboardFormatAvailable(BitmapFormat) ? BitmapFormat : 0;
            if (image != 0 && GetClipboardData(image) != IntPtr.Zero)
            {
                Console.WriteLine(Stamp() + " image");
                return 0;
            }
            if (!textAvailable) { Console.WriteLine(stamp + " empty"); return 0; }
            IntPtr data = GetClipboardData(UnicodeText);
            if (data == IntPtr.Zero) return 1;
            IntPtr locked = GlobalLock(data);
            if (locked == IntPtr.Zero) return 1;
            try
            {
                int cap = (int)Math.Min((ulong)MaxText + 1, GlobalSize(data).ToUInt64() / 2);
                int length = 0;
                while (length < cap && Marshal.ReadInt16(locked, length * 2) != 0) length++;
                if (length > MaxText) return 4;
                Console.WriteLine(stamp + " text");
                Value(Marshal.PtrToStringUni(locked, length));
                return 0;
            }
            finally { GlobalUnlock(data); }
        }
        finally { CloseClipboard(); }
    }

    internal static IntPtr Allocate(byte[] bytes)
    {
        IntPtr memory = GlobalAlloc(2, (UIntPtr)(uint)bytes.Length);
        if (memory == IntPtr.Zero) return memory;
        IntPtr locked = GlobalLock(memory);
        if (locked == IntPtr.Zero) { GlobalFree(memory); return IntPtr.Zero; }
        try { Marshal.Copy(bytes, 0, locked, bytes.Length); }
        finally { GlobalUnlock(memory); }
        return memory;
    }

    internal static byte[] DropData(string[] entries)
    {
        byte[] paths = Encoding.Unicode.GetBytes(String.Join("\0", entries) + "\0\0");
        byte[] payload = new byte[20 + paths.Length];
        payload[0] = 20;
        payload[16] = 1;
        Array.Copy(paths, 0, payload, 20, paths.Length);
        return payload;
    }

    private static int Publish(string kind, uint sequence, long target)
    {
        var entries = new List<string>();
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            if (entries.Count >= MaxFiles || line.Length > 175000) return 1;
            string value = Encoding.UTF8.GetString(Convert.FromBase64String(line));
            if (value.IndexOf('\0') >= 0) return 1;
            entries.Add(value);
        }
        if (entries.Count == 0 || (kind == "text" && (entries.Count != 1 || entries[0].Length > MaxText))) return 1;
        bool files = kind == "files";
        byte[] payload = files ? DropData(entries.ToArray()) : Encoding.Unicode.GetBytes(entries[0] + "\0");

        return PublishFormats(sequence, target, files ? Files : UnicodeText, payload,
            files ? RegisterClipboardFormat("Preferred DropEffect") : 0, files ? BitConverter.GetBytes(1u) : null);
    }

    private static uint BigEndian(byte[] data, int offset)
    {
        return (uint)data[offset] << 24 | (uint)data[offset + 1] << 16 | (uint)data[offset + 2] << 8 | data[offset + 3];
    }

    private static bool AllowedImageSize(long width, long height)
    {
        return width > 0 && height > 0 && width <= 16384 && height <= 16384 && width * height <= 24000000;
    }

    private static int WriteImage(uint sequence)
    {
        byte[] png = null;
        Bitmap bitmap = null;
        if (!Open(IntPtr.Zero)) return 1;
        try
        {
            if (GetClipboardSequenceNumber() != sequence) return 3;
            uint format = RegisterClipboardFormat("PNG");
            if (IsClipboardFormatAvailable(format))
            {
                IntPtr data = GetClipboardData(format);
                if (data == IntPtr.Zero) return 1;
                ulong size = GlobalSize(data).ToUInt64();
                if (size > MaxImageBytes) return 4;
                IntPtr locked = GlobalLock(data);
                if (locked == IntPtr.Zero) return 1;
                try
                {
                    png = new byte[(int)size];
                    Marshal.Copy(locked, png, 0, png.Length);
                }
                finally { GlobalUnlock(data); }
            }
            else
            {
                IntPtr image = GetClipboardData(BitmapFormat);
                BitmapInfo info;
                if (image == IntPtr.Zero || GetBitmapObject(image, Marshal.SizeOf(typeof(BitmapInfo)), out info) == 0) return 1;
                if (!AllowedImageSize(info.Width, info.Height)) return 4;
                bitmap = Image.FromHbitmap(image);
            }
        }
        finally { CloseClipboard(); }
        using (Stream output = Console.OpenStandardOutput())
        {
            if (png != null) output.Write(png, 0, png.Length);
            else
            {
                using (bitmap)
                using (var encoded = new MemoryStream())
                {
                    bitmap.Save(encoded, ImageFormat.Png);
                    if (encoded.Length > MaxImageBytes) return 4;
                    encoded.WriteTo(output);
                }
            }
        }
        return 0;
    }

    private static int PublishImage(uint sequence, long target)
    {
        byte[] png;
        using (Stream input = Console.OpenStandardInput())
        using (var bytes = new MemoryStream())
        {
            var buffer = new byte[65536];
            int count;
            while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
            {
                if (bytes.Length + count > MaxImageBytes) return 4;
                bytes.Write(buffer, 0, count);
            }
            png = bytes.ToArray();
        }
        if (png.Length < 33 || BigEndian(png, 0) != 0x89504e47 || BigEndian(png, 4) != 0x0d0a1a0a ||
            BigEndian(png, 8) != 13 || BigEndian(png, 12) != 0x49484452) return 1;
        uint width = BigEndian(png, 16), height = BigEndian(png, 20);
        if (!AllowedImageSize(width, height)) return 4;
        byte[] dib;
        using (var source = new MemoryStream(png, false))
        using (var image = Image.FromStream(source, false, true))
        using (var bitmap = new Bitmap(image))
        using (var encoded = new MemoryStream())
        {
            if (image.Width != width || image.Height != height) return 1;
            bitmap.Save(encoded, ImageFormat.Bmp);
            byte[] bmp = encoded.ToArray();
            if (bmp.Length <= 14 || bmp[0] != 'B' || bmp[1] != 'M') return 1;
            dib = new byte[bmp.Length - 14];
            Array.Copy(bmp, 14, dib, 0, dib.Length);
        }
        return PublishFormats(sequence, target, Dib, dib, RegisterClipboardFormat("PNG"), png);
    }

    private static int PublishFormats(uint sequence, long target, uint first, byte[] payload, uint second, byte[] extra)
    {
        IntPtr content = Allocate(payload);
        IntPtr additional = second != 0 ? Allocate(extra) : IntPtr.Zero;
        if (content == IntPtr.Zero || (second != 0 && additional == IntPtr.Zero))
        {
            if (content != IntPtr.Zero) GlobalFree(content);
            if (additional != IntPtr.Zero) GlobalFree(additional);
            return 1;
        }
        var owner = new NativeWindow();
        try
        {
            owner.CreateHandle(new CreateParams());
            if (!Open(owner.Handle)) return 1;
            try
            {
                if (GetClipboardSequenceNumber() != sequence || (target != 0 && GetForegroundWindow().ToInt64() != target)) return 3;
                if (!EmptyClipboard() || SetClipboardData(first, content) == IntPtr.Zero) return 1;
                content = IntPtr.Zero;
                if (second != 0 && SetClipboardData(second, additional) != IntPtr.Zero) additional = IntPtr.Zero;
                Console.WriteLine(Stamp());
                return 0;
            }
            finally { CloseClipboard(); }
        }
        finally
        {
            owner.DestroyHandle();
            if (content != IntPtr.Zero) GlobalFree(content);
            if (additional != IntPtr.Zero) GlobalFree(additional);
        }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        try
        {
            if (args.Length == 3 && args[0] == "virtual") return FlashVirtualClipboard.Run(args[1], args[2]);
            if (args.Length == 3 && args[0] == "progress") return FlashCopyProgress.Run(args[1], args[2]);
            if (args.Length == 1 && args[0] == "stamp") { Console.WriteLine(Stamp()); return 0; }
            uint sequence;
            if (args.Length == 2 && args[0] == "image" && UInt32.TryParse(args[1], out sequence)) return WriteImage(sequence);
            if (args.Length > 0 && args[0] == "read")
            {
                if (args.Length == 1) return Read(null);
                if (args.Length == 2 && UInt32.TryParse(args[1], out sequence)) return Read(sequence);
            }
            long target;
            if (args.Length == 4 && args[0] == "publish" &&
                UInt32.TryParse(args[2], out sequence) && Int64.TryParse(args[3], out target))
            {
                if (args[1] == "image") return PublishImage(sequence, target);
                if (args[1] == "files" || args[1] == "text") return Publish(args[1], sequence, target);
            }
        }
        catch (Exception) { }
        return 1;
    }
}
