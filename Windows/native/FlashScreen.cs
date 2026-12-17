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
    [DllImport("user32")] private static extern bool SetProcessDPIAware();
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
    [DllImport("msvcrt", CallingConvention = CallingConvention.Cdecl)]
    private static extern int memcmp(IntPtr a, IntPtr b, UIntPtr size);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] private static extern IntPtr CreateWaitableTimerEx(IntPtr attributes, string name, uint flags, uint access);
    [DllImport("kernel32")] private static extern bool SetWaitableTimer(IntPtr timer, ref long due, int period, IntPtr callback, IntPtr argument, bool resume);
    [DllImport("kernel32")] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32")] private static extern bool CloseHandle(IntPtr handle);

    private sealed class CaptureClock : IDisposable
    {
#if WIN7
        private readonly IntPtr timer = CreateWaitableTimerEx(IntPtr.Zero, null, 0, 0x00100002);
#else
        private readonly IntPtr timer = CreateWaitableTimerEx(IntPtr.Zero, null, 2, 0x00100002);
#endif
        private long due;
        private int rate;

        public uint Wait(int framesPerSecond, int earlyMilliseconds = 0)
        {
            if (framesPerSecond == 1) { rate = 0; return 0; }
            long now = Stopwatch.GetTimestamp();
            long interval = Stopwatch.Frequency / framesPerSecond;
            if (rate != framesPerSecond || now - due >= interval)
            {
                rate = framesPerSecond;
                due = now + interval;
                return 0;
            }
            long lead = earlyMilliseconds * Stopwatch.Frequency / 1000;
            long remaining = due - now - lead;
            if (remaining > 0)
            {
                long relative = -Math.Max(1, remaining * 10000000L / Stopwatch.Frequency);
                // Synchronize capture to an on-demand deadline without depending on background renderer timers.
                if (timer == IntPtr.Zero || !SetWaitableTimer(timer, ref relative, 0, IntPtr.Zero, IntPtr.Zero, false))
                    Thread.Sleep((int)Math.Ceiling(remaining * 1000.0 / Stopwatch.Frequency));
                else WaitForSingleObject(timer, 250);
            }
            long timeToDeadline = due - Stopwatch.GetTimestamp();
            due += interval;
            return (uint)Math.Min(earlyMilliseconds, Math.Max(0, timeToDeadline * 1000 / Stopwatch.Frequency));
        }

        public void Dispose()
        {
            if (timer != IntPtr.Zero) CloseHandle(timer);
        }
    }

    private sealed class DesktopDuplication : IDisposable
    {
        private readonly int[] bounds;
        private FlashDxgi capture;
        private long retryAt;
        private int retryDelay = 250;
        public int[] Columns { get; private set; }
        public int[] Rows { get; private set; }

        public DesktopDuplication(int[] bounds) { this.bounds = bounds; }

        public bool TryRead(bool cursor, Func<bool> cursorOnDisplay, Action<IntPtr, int, bool, FlashDxgi.Region> convert,
            uint waitForUpdate, out bool changed)
        {
            changed = false;
            if (capture == null)
            {
                if (Stopwatch.GetTimestamp() < retryAt) return false;
                capture = FlashDxgi.TryCreate(bounds);
                if (capture == null)
                {
                    ScheduleRetry();
                    return false;
                }
                Columns = capture.Width == bounds[4] ? null : Enumerable.Range(0, bounds[4])
                    .Select(i => i * capture.Width / bounds[4] * 4).ToArray();
                Rows = capture.Height == bounds[5] ? null : Enumerable.Range(0, bounds[5])
                    .Select(i => i * capture.Height / bounds[5]).ToArray();
            }
            var result = capture.Capture(cursor, cursorOnDisplay, convert, waitForUpdate, out changed);
            if (result == FlashDxgi.CaptureResult.Ready)
            {
                retryDelay = 250;
                return true;
            }
            if (result == FlashDxgi.CaptureResult.Lost)
            {
                Dispose();
                ScheduleRetry();
            }
            return false;
        }

        public FlashDxgi.Region OutputRegion(FlashDxgi.Region source)
        {
            if (Columns == null && Rows == null) return source;
            return MapUpdateRegion(source, capture.Width, capture.Height, bounds[4], bounds[5]);
        }

        private void ScheduleRetry()
        {
            retryAt = Stopwatch.GetTimestamp() + Stopwatch.Frequency * retryDelay / 1000;
            retryDelay = Math.Min(4000, retryDelay * 2);
        }

        public void Dispose()
        {
            if (capture == null) return;
            capture.Dispose();
            capture = null;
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

    internal static FlashDxgi.Region MapUpdateRegion(FlashDxgi.Region source,
        int sourceWidth, int sourceHeight, int outputWidth, int outputHeight)
    {
        // Match the nearest-neighbor sample coordinates used by Columns and Rows.
        int left = ScaleEdge(source.Left, sourceWidth, outputWidth);
        int top = ScaleEdge(source.Top, sourceHeight, outputHeight);
        int right = ScaleEdge(source.Right, sourceWidth, outputWidth);
        int bottom = ScaleEdge(source.Bottom, sourceHeight, outputHeight);
        return new FlashDxgi.Region(left & ~1, top & ~1, (right + 1) & ~1, (bottom + 1) & ~1);
    }

    private static int ScaleEdge(int coordinate, int sourceSize, int outputSize)
    {
        return (int)(((long)coordinate * outputSize + sourceSize - 1) / sourceSize);
    }

    private static unsafe void ConvertToI420(IntPtr bits, int stride, int width, int height, byte[] pixels,
        int[] columns = null, int[] rows = null, FlashDxgi.Region? update = null)
    {
        int lumaLength = width * height;
        var region = update ?? new FlashDxgi.Region(0, 0, width, height);
        fixed (byte* output = pixels)
        {
            // DIB pixels are BGRX. I420 stores one luma sample per pixel and one chroma pair per 2-by-2 block.
            var source = (byte*)bits.ToPointer();
            for (int y = region.Top; y < region.Bottom; y += 2)
            {
                byte* top = source + (rows == null ? y : rows[y]) * stride;
                byte* bottom = source + (rows == null ? y + 1 : rows[y + 1]) * stride;
                byte* lumaTop = output + y * width + region.Left;
                byte* lumaBottom = lumaTop + width;
                byte* u = output + lumaLength + (y / 2 * width + region.Left) / 2;
                byte* v = u + lumaLength / 4;
                for (int x = region.Left; x < region.Right; x += 2)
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

    private static unsafe void ScaleBgrx(IntPtr source, int stride, IntPtr destination, int width, int height,
        int[] columns, int[] rows)
    {
        int rowBytes = width * 4;
        for (int y = 0; y < height; y++)
        {
            byte* input = (byte*)source + (rows == null ? y : rows[y]) * stride;
            byte* output = (byte*)destination + y * rowBytes;
            if (columns == null) Buffer.MemoryCopy(input, output, rowBytes, rowBytes);
            else for (int x = 0; x < width; x++) ((int*)output)[x] = *(int*)(input + columns[x]);
        }
    }

    private static unsafe bool RememberFrame(IntPtr current, ref byte[] previous, int size)
    {
        if (previous != null)
        {
            fixed (byte* pixels = previous)
            {
                if (memcmp(current, (IntPtr)pixels, (UIntPtr)(uint)size) == 0) return false;
            }
        }
        else previous = new byte[size];
        Marshal.Copy(current, previous, 0, size);
        return true;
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
#if WIN7
        SetProcessDPIAware();
#else
        SetProcessDpiAwarenessContext(new IntPtr(-4));
#endif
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
#if WIN7
            // Windows 7 has no desktop duplication API. Capture GDI frames directly.
            using (DesktopDuplication accelerated = null)
#else
            using (var accelerated = pixels != null ? new DesktopDuplication(bounds) : null)
#endif
            {
                parameters.Param[0] = new EncoderParameter(Encoder.Quality, 72L);
                Action<IntPtr, int, bool, FlashDxgi.Region> convert = (data, pitch, drawCursor, region) => {
                    if (drawCursor)
                    {
                        ScaleBgrx(data, pitch, bits, width, height, accelerated.Columns, accelerated.Rows);
                        DrawCursor(dc, bounds);
                        GdiFlush();
                        ConvertToI420(bits, width * 4, width, height, pixels);
                    }
                    else ConvertToI420(data, pitch, width, height, pixels, accelerated.Columns, accelerated.Rows,
                        accelerated.OutputRegion(region));
                };
                Func<bool> cursorOnDisplay = () => CursorOnDisplay(bounds);
                byte[] previousGdiFrame = null;
                bool lastFrameAccelerated = false;
                long lastFrameSent = 0;
                int request;
                while ((request = input.ReadByte()) >= 1 && request <= 144)
                {
                    int allowUnchanged = input.ReadByte();
                    if (allowUnchanged < 0 || allowUnchanged > 1) return 1;
                    // Give a new DXGI presentation a short opportunity to wake the capture before the scheduled read.
                    uint waitForUpdate = clock.Wait(request, request >= 60 && lastFrameAccelerated ? 6 : 0);
                    bool dxgiChanged;
                    if (accelerated != null && accelerated.TryRead(includeCursor, cursorOnDisplay, convert, waitForUpdate, out dxgiChanged))
                    {
                        long now = Stopwatch.GetTimestamp();
                        bool sendPixels = dxgiChanged || !lastFrameAccelerated || allowUnchanged == 0 ||
                            now - lastFrameSent >= Stopwatch.Frequency * 3 / 10;
                        lastFrameAccelerated = true;
                        output.Write((sendPixels ? pixels.Length : 0) | unchecked((int)0x80000000));
                        if (sendPixels)
                        {
                            output.Write(pixels);
                            lastFrameSent = now;
                        }
                        output.Flush();
                        continue;
                    }
                    if (!StretchBlt(dc, 0, 0, width, height, screen, bounds[0], bounds[1], bounds[2], bounds[3], 0x00CC0020)) return 3;
                    if (includeCursor) DrawCursor(dc, bounds);
                    GdiFlush();
                    if (pixels != null)
                    {
                        long now = Stopwatch.GetTimestamp();
                        bool imageChanged = RememberFrame(bits, ref previousGdiFrame, width * height * 4);
                        bool changed = imageChanged || lastFrameAccelerated;
                        lastFrameAccelerated = false;
                        if (changed) ConvertToI420(bits, width * 4, width, height, pixels);
                        if (changed || allowUnchanged == 0 || now - lastFrameSent >= Stopwatch.Frequency * 3 / 10)
                        {
                            output.Write(pixels.Length);
                            output.Write(pixels);
                            lastFrameSent = now;
                        }
                        else output.Write(unchecked((int)0x80000000));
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
