using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal sealed class FlashCursor : IDisposable
{
    private const int MaxDimension = 96;
    private readonly Dictionary<IntPtr, string> standard = new Dictionary<IntPtr, string>();
    private readonly Timer timer;
    private IntPtr previousHandle;
    private string previousShape;
    private int sampling;

    [StructLayout(LayoutKind.Sequential)]
    private struct CursorInfo
    {
        public int Size, Flags;
        public IntPtr Handle;
        public int X, Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IconInfo
    {
        public int IsIcon, HotX, HotY;
        public IntPtr Mask, Color;
    }

    [DllImport("user32")] private static extern bool GetCursorInfo(ref CursorInfo info);
    [DllImport("user32", EntryPoint = "LoadCursorW")] private static extern IntPtr LoadCursor(IntPtr instance, IntPtr id);
    [DllImport("user32")] private static extern bool GetIconInfo(IntPtr cursor, out IconInfo info);
    [DllImport("gdi32")] private static extern bool DeleteObject(IntPtr bitmap);
    [DllImport("user32")] private static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr cursor,
        int width, int height, uint step, IntPtr brush, uint flags);

    internal FlashCursor()
    {
        Add(32512, "default"); Add(32513, "text"); Add(32514, "wait");
        Add(32515, "crosshair"); Add(32642, "nwse-resize"); Add(32643, "nesw-resize");
        Add(32644, "ew-resize"); Add(32645, "ns-resize"); Add(32646, "move");
        Add(32648, "not-allowed"); Add(32649, "pointer"); Add(32650, "progress"); Add(32651, "help");
        timer = new Timer(Sample, null, 0, 16);
    }

    private void Add(int id, string name)
    {
        IntPtr cursor = LoadCursor(IntPtr.Zero, new IntPtr(id));
        if (cursor != IntPtr.Zero) standard[cursor] = name;
    }

    private void Sample(object unused)
    {
        if (Interlocked.Exchange(ref sampling, 1) != 0) return;
        try
        {
            var info = new CursorInfo { Size = Marshal.SizeOf(typeof(CursorInfo)) };
            if (!GetCursorInfo(ref info)) return;
            IntPtr handle = (info.Flags & 1) != 0 ? info.Handle : IntPtr.Zero;
            if (previousShape != null && handle == previousHandle) return;
            string shape;
            if (handle == IntPtr.Zero) shape = "default";
            else if (!standard.TryGetValue(handle, out shape)) shape = ReadImage(handle);
            previousHandle = handle;
            if (shape == previousShape) return;
            previousShape = shape;
            Console.WriteLine("cursor " + shape);
        }
        catch (IOException) { /* The parent can close its pipe while a sample is running. */ }
        finally { Volatile.Write(ref sampling, 0); }
    }

    private static string ReadImage(IntPtr handle)
    {
        IconInfo info;
        if (!GetIconInfo(handle, out info)) return "default";
        try
        {
            bool monochrome = info.Color == IntPtr.Zero;
            using (var mask = Image.FromHbitmap(monochrome ? info.Mask : info.Color))
            {
                int width = mask.Width, height = monochrome ? mask.Height / 2 : mask.Height;
                if (width < 1 || height < 1 || width > MaxDimension || height > MaxDimension ||
                    info.HotX < 0 || info.HotX >= width || info.HotY < 0 || info.HotY >= height) return "default";
                using (var dark = new Bitmap(width, height, PixelFormat.Format32bppArgb))
                using (var light = new Bitmap(width, height, PixelFormat.Format32bppArgb))
                using (var png = new MemoryStream())
                {
                    if (!Draw(dark, handle, Color.Black) || !Draw(light, handle, Color.White)) return "default";
                    // The difference between two backgrounds recovers transparency for both mask and ARGB cursors.
                    for (int y = 0; y < height; y++) for (int x = 0; x < width; x++)
                    {
                        Color black = dark.GetPixel(x, y), white = light.GetPixel(x, y);
                        int delta = Math.Max(white.R - black.R, Math.Max(white.G - black.G, white.B - black.B));
                        int alpha = 255 - Math.Max(0, delta);
                        dark.SetPixel(x, y, alpha == 0 ? Color.Transparent : Color.FromArgb(alpha,
                            Math.Min(255, black.R * 255 / alpha),
                            Math.Min(255, black.G * 255 / alpha),
                            Math.Min(255, black.B * 255 / alpha)));
                    }
                    dark.Save(png, ImageFormat.Png);
                    if (png.Length > 32768) return "default";
                    return "image " + info.HotX + " " + info.HotY + " " + Convert.ToBase64String(png.ToArray());
                }
            }
        }
        catch (ArgumentException) { return "default"; }
        catch (ExternalException) { return "default"; }
        finally
        {
            if (info.Mask != IntPtr.Zero) DeleteObject(info.Mask);
            if (info.Color != IntPtr.Zero) DeleteObject(info.Color);
        }
    }

    private static bool Draw(Bitmap target, IntPtr handle, Color background)
    {
        using (var graphics = Graphics.FromImage(target))
        {
            graphics.Clear(background);
            IntPtr dc = graphics.GetHdc();
            try { return DrawIconEx(dc, 0, 0, handle, target.Width, target.Height, 0, IntPtr.Zero, 3); }
            finally { graphics.ReleaseHdc(dc); }
        }
    }

    public void Dispose() { timer.Dispose(); }
}
