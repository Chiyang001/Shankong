using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

internal static class FlashScreen
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BitmapHeader
    {
        public uint Size;
        public int Width, Height;
        public ushort Planes, BitCount;
        public uint Compression, ImageSize;
        public int XPels, YPels;
        public uint Colors, Important;
    }

    [DllImport("user32")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32")] private static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32")] private static extern IntPtr CreateCompatibleDC(IntPtr source);
    [DllImport("gdi32")] private static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32")] private static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr obj);
    [DllImport("gdi32")] private static extern IntPtr CreateDIBSection(IntPtr dc, ref BitmapHeader info, uint type, out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32")] private static extern int SetStretchBltMode(IntPtr dc, int mode);
    [DllImport("gdi32")] private static extern bool GdiFlush();
    [DllImport("gdi32")] private static extern bool StretchBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, int sw, int sh, uint operation);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] private static extern IntPtr CreateWaitableTimerEx(IntPtr attributes, string name, uint flags, uint access);
    [DllImport("kernel32")] private static extern bool SetWaitableTimer(IntPtr timer, ref long due, int period, IntPtr callback, IntPtr argument, bool resume);
    [DllImport("kernel32")] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32")] private static extern bool CloseHandle(IntPtr handle);

    private sealed class CaptureClock : IDisposable
    {
        private readonly IntPtr timer = CreateWaitableTimerEx(IntPtr.Zero, null, 2, 0x00100002);
        private long due;
        private int rate;

        public void Wait(int framesPerSecond)
        {
            if (framesPerSecond == 1) { rate = 0; return; }
            long now = Stopwatch.GetTimestamp();
            long interval = Stopwatch.Frequency / framesPerSecond;
            if (rate != framesPerSecond || now - due >= interval)
            {
                rate = framesPerSecond;
                due = now + interval;
                return;
            }
            long remaining = due - now;
            if (remaining > 0)
            {
                long relative = -Math.Max(1, remaining * 10000000L / Stopwatch.Frequency);
                // Synchronize capture to an on-demand deadline without depending on background renderer timers.
                if (timer == IntPtr.Zero || !SetWaitableTimer(timer, ref relative, 0, IntPtr.Zero, IntPtr.Zero, false))
                    Thread.Sleep((int)Math.Ceiling(remaining * 1000.0 / Stopwatch.Frequency));
                else WaitForSingleObject(timer, 250);
            }
            due += interval;
        }

        public void Dispose()
        {
            if (timer != IntPtr.Zero) CloseHandle(timer);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CursorInfo { public int Size, Flags; public IntPtr Handle; public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct IconInfo { public int IsIcon, HotX, HotY; public IntPtr Mask, Color; }
    [StructLayout(LayoutKind.Sequential)]
    private struct BitmapInfo { public int Type, Width, Height, Stride; public ushort Planes, Bits; public IntPtr Data; }
    [DllImport("user32")] private static extern bool GetCursorInfo(ref CursorInfo info);
    [DllImport("user32")] private static extern bool GetIconInfo(IntPtr icon, out IconInfo info);
    [DllImport("gdi32", EntryPoint="GetObjectW")] private static extern int GetBitmap(IntPtr bitmap, int size, out BitmapInfo info);
    [DllImport("user32")] private static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr icon, int w, int h, uint step, IntPtr brush, uint flags);

    private static bool CursorOnDisplay(int[] bounds)
    {
        var cursor = new CursorInfo { Size = Marshal.SizeOf(typeof(CursorInfo)) };
        return GetCursorInfo(ref cursor) && cursor.Flags == 1 &&
            cursor.X >= bounds[0] && cursor.X < bounds[0] + bounds[2] &&
            cursor.Y >= bounds[1] && cursor.Y < bounds[1] + bounds[3];
    }

    private static void DrawCursor(IntPtr dc, int[] bounds)
    {
        var cursor = new CursorInfo { Size = Marshal.SizeOf(typeof(CursorInfo)) };
        IconInfo icon;
        if (!GetCursorInfo(ref cursor) || cursor.Flags != 1 || !GetIconInfo(cursor.Handle, out icon)) return;
        try {
            BitmapInfo bitmap;
            bool monochrome = icon.Color == IntPtr.Zero;
            if (GetBitmap(monochrome ? icon.Mask : icon.Color, Marshal.SizeOf(typeof(BitmapInfo)), out bitmap) == 0) return;
            double sx = (double)bounds[4] / bounds[2], sy = (double)bounds[5] / bounds[3];
            DrawIconEx(dc, (int)Math.Round((cursor.X - bounds[0] - icon.HotX) * sx),
                (int)Math.Round((cursor.Y - bounds[1] - icon.HotY) * sy), cursor.Handle,
                Math.Max(1,(int)Math.Round(bitmap.Width * sx)),
                Math.Max(1,(int)Math.Round(bitmap.Height * sy / (monochrome ? 2 : 1))), 0, IntPtr.Zero, 3);
        } finally {
            if (icon.Mask != IntPtr.Zero) DeleteObject(icon.Mask);
            if (icon.Color != IntPtr.Zero) DeleteObject(icon.Color);
        }
    }

    private static unsafe void ConvertToI420(IntPtr bits, int stride, int width, int height, byte[] pixels,
        int[] columns = null, int[] rows = null)
    {
        int lumaLength = width * height;
        fixed (byte* output = pixels)
        {
            // DIB pixels are BGRX. I420 stores one luma sample per pixel and one chroma pair per 2-by-2 block.
            var source = (byte*)bits.ToPointer();
            byte* u = output + lumaLength;
            byte* v = u + lumaLength / 4;
            for (int y = 0; y < height; y += 2)
            {
                byte* top = source + (rows == null ? y : rows[y]) * stride;
                byte* bottom = source + (rows == null ? y + 1 : rows[y + 1]) * stride;
                byte* lumaTop = output + y * width;
                byte* lumaBottom = lumaTop + width;
                for (int x = 0; x < width; x += 2)
                {
                    int left = columns == null ? x * 4 : columns[x];
                    int right = columns == null ? left + 4 : columns[x + 1];
                    int b = top[left], g = top[left + 1], r = top[left + 2];
                    int b2 = top[right], g2 = top[right + 1], r2 = top[right + 2];
                    int b3 = bottom[left], g3 = bottom[left + 1], r3 = bottom[left + 2];
                    int b4 = bottom[right], g4 = bottom[right + 1], r4 = bottom[right + 2];
                    *lumaTop++ = Luma(r, g, b);
                    *lumaTop++ = Luma(r2, g2, b2);
                    *lumaBottom++ = Luma(r3, g3, b3);
                    *lumaBottom++ = Luma(r4, g4, b4);
                    r += r2 + r3 + r4;
                    g += g2 + g3 + g4;
                    b += b2 + b3 + b4;
                    *u++ = (byte)(128 + ((112 * b - 86 * g - 26 * r + 512) >> 10));
                    *v++ = (byte)(128 + ((112 * r - 102 * g - 10 * b + 512) >> 10));
                }
            }
        }
    }

    private static byte Luma(int r, int g, int b)
    {
        return (byte)(16 + ((47 * r + 157 * g + 16 * b + 128) >> 8));
    }

    public static int Main(string[] args)
    {
        if (args.Length < 6 || args.Length > 8 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        int[] bounds = new int[6];
        for (int i = 0; i < bounds.Length; i++) if (!int.TryParse(args[i], out bounds[i])) return 1;
        int width = bounds[4], height = bounds[5];
        if (width < 1 || height < 1 || width > 3840 || height > 3840 || bounds[2] < 1 || bounds[3] < 1) return 1;
        bool includeCursor = args.Skip(6).Contains("cursor");
        bool raw = args.Skip(6).Contains("raw");
        if (raw && (((width | height) & 1) != 0 || width * height > 1920 * 1080)) return 1;
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        var screen = GetDC(IntPtr.Zero);
        var dc = CreateCompatibleDC(screen);
        var header = new BitmapHeader { Size = 40, Width = width, Height = -height, Planes = 1, BitCount = 32 };
        IntPtr bits;
        var surface = CreateDIBSection(screen, ref header, 0, out bits, IntPtr.Zero, 0);
        if (screen == IntPtr.Zero || dc == IntPtr.Zero || surface == IntPtr.Zero) return 2;
        var previous = SelectObject(dc, surface);
        try
        {
            SetStretchBltMode(dc, 3);
            var pixels = raw ? new byte[width * height * 3 / 2] : null;
            var jpeg = ImageCodecInfo.GetImageEncoders().First(codec => codec.FormatID == ImageFormat.Jpeg.Guid);
            using (var frame = new Bitmap(width, height, width * 4, PixelFormat.Format32bppRgb, bits))
            using (var parameters = new EncoderParameters(1))
            using (var encoded = new MemoryStream())
            using (var output = new BinaryWriter(Console.OpenStandardOutput()))
            using (var input = Console.OpenStandardInput())
            using (var clock = new CaptureClock())
            using (var accelerated = pixels != null && !includeCursor ? FlashDxgi.TryCreate(bounds) : null)
            {
                parameters.Param[0] = new EncoderParameter(Encoder.Quality, 72L);
                bool tryDxgi = accelerated != null;
                int[] x = tryDxgi && accelerated.Width != width ? Enumerable.Range(0, width).Select(i => i * accelerated.Width / width * 4).ToArray() : null;
                int[] y = tryDxgi && accelerated.Height != height ? Enumerable.Range(0, height).Select(i => i * accelerated.Height / height).ToArray() : null;
                Action<IntPtr, int> convert = (data, pitch) => ConvertToI420(data, pitch, width, height, pixels, x, y);
                Func<bool> cursorOnDisplay = () => CursorOnDisplay(bounds);
                int request;
                while ((request = input.ReadByte()) >= 1 && request <= 144)
                {
                    clock.Wait(request);
                    if (tryDxgi)
                    {
                        if (accelerated.Capture((uint)(request == 1 ? 30 : Math.Max(6, 1000 / request)), cursorOnDisplay, convert))
                        {
                            output.Write(pixels.Length | unchecked((int)0x80000000));
                            output.Write(pixels);
                            output.Flush();
                            continue;
                        }
                        // A display change or adapter failure can invalidate duplication mid-session.
                        tryDxgi = false;
                        accelerated.Dispose();
                    }
                    if (!StretchBlt(dc, 0, 0, width, height, screen, bounds[0], bounds[1], bounds[2], bounds[3], 0x00CC0020)) return 3;
                    if (includeCursor) DrawCursor(dc, bounds);
                    GdiFlush();
                    if (pixels != null)
                    {
                        ConvertToI420(bits, width * 4, width, height, pixels);
                        output.Write(pixels.Length);
                        output.Write(pixels);
                        output.Flush();
                        continue;
                    }
                    encoded.SetLength(0);
                    frame.Save(encoded, jpeg, parameters);
                    output.Write((int)encoded.Length);
                    output.Write(encoded.GetBuffer(), 0, (int)encoded.Length);
                    output.Flush();
                }
            }
            return 0;
        }
        catch (IOException) { return 4; }
        catch (ExternalException) { return 5; }
        finally
        {
            SelectObject(dc, previous);
            DeleteObject(surface);
            DeleteDC(dc);
            ReleaseDC(IntPtr.Zero, screen);
        }
    }
}
