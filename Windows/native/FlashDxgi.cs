
using System;
using System.Runtime.InteropServices;

internal sealed class FlashDxgi : IDisposable
{
    internal enum CaptureResult { Ready, Pending, Lost }
    private const int WaitTimeout = unchecked((int)0x887A0027);
    private const int Bgra8 = 87;
    private static readonly Guid FactoryId = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    private static readonly Guid OutputId = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
    private static readonly Guid TextureId = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");

    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    private struct OutputDescription
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string Name;
        public int Left, Top, Right, Bottom, Attached, Rotation;
        public IntPtr Monitor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FrameInfo
    {
        public long LastPresentTime, LastMouseUpdateTime;
        public uint AccumulatedFrames;
        public int RectanglesCoalesced, ProtectedContentMaskedOut, PointerX, PointerY, PointerVisible;
        public uint MetadataBytes, PointerBytes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TextureDescription
    {
        public uint Width, Height, MipLevels, ArraySize;
        public int Format;
        public uint SampleCount, SampleQuality, Usage, Bind, Cpu, Misc;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MappedTexture
    {
        public IntPtr Pixels;
        public uint RowPitch, DepthPitch;
    }

    internal struct Region
    {
        public int Left, Top, Right, Bottom;
        public Region(int left, int top, int right, int bottom)
        {
            Left = left; Top = top; Right = right; Bottom = bottom;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TextureBox
    {
        public uint Left, Top, Front, Right, Bottom, Back;
    }

    [DllImport("dxgi.dll")]
    private static extern int CreateDXGIFactory1(ref Guid id, out IntPtr factory);

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags,
        IntPtr levels, uint levelCount, uint sdk, out IntPtr device, out uint feature, out IntPtr context);

    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(Point point, uint fallback);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int EnumMember(IntPtr instance, uint index, out IntPtr member);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetOutput(IntPtr instance, out OutputDescription output);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int DuplicateOutput(IntPtr instance, IntPtr device, out IntPtr duplication);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int AcquireFrame(IntPtr instance, uint timeout, out FrameInfo info, out IntPtr data);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ReleaseFrame(IntPtr instance);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void GetTexture(IntPtr instance, out TextureDescription texture);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int CreateTexture(IntPtr instance, ref TextureDescription texture, IntPtr initial, out IntPtr created);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void CopyTexture(IntPtr instance, IntPtr destination, IntPtr source);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void CopyTextureRegion(IntPtr instance,
        IntPtr destination, uint subresource, uint x, uint y, uint z, IntPtr source, uint sourceSubresource, ref TextureBox box);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ReadChanges(IntPtr instance, uint size, IntPtr changes, out uint used);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int MapTexture(IntPtr instance, IntPtr texture, uint subresource, uint mode, uint flags, out MappedTexture mapped);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void UnmapTexture(IntPtr instance, IntPtr texture, uint subresource);

    private static T Method<T>(IntPtr instance, int index) where T : class
    {
        return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), index * IntPtr.Size), typeof(T));
    }

    private static void Release(ref IntPtr value)
    {
        if (value == IntPtr.Zero) return;
        Marshal.Release(value);
        value = IntPtr.Zero;
    }

    public readonly int Width, Height;
    private IntPtr device, context, duplication, staging;
    private readonly AcquireFrame acquire;
    private readonly ReleaseFrame releaseFrame;
    private readonly CopyTexture copy;
    private readonly CopyTextureRegion copyRegion;
    private readonly ReadChanges readDirty, readMoved;
    private readonly MapTexture map;
    private readonly UnmapTexture unmap;
    private bool hasFrame, pointerSeparate;
    private IntPtr changeBuffer;
    private uint changeCapacity;

    private FlashDxgi(IntPtr device, IntPtr context, IntPtr duplication, int width, int height)
    {
        this.device = device;
        this.context = context;
        this.duplication = duplication;
        Width = width;
        Height = height;
        acquire = Method<AcquireFrame>(duplication, 8);
        releaseFrame = Method<ReleaseFrame>(duplication, 14);
        copy = Method<CopyTexture>(context, 47);
        copyRegion = Method<CopyTextureRegion>(context, 46);
        readDirty = Method<ReadChanges>(duplication, 9);
        readMoved = Method<ReadChanges>(duplication, 10);
        map = Method<MapTexture>(context, 14);
        unmap = Method<UnmapTexture>(context, 15);
    }

    public static FlashDxgi TryCreate(int[] bounds)
    {
        var center = new Point { X = bounds[0] + bounds[2] / 2, Y = bounds[1] + bounds[3] / 2 };
        IntPtr monitor = MonitorFromPoint(center, 0);
        if (monitor == IntPtr.Zero) return null;
        IntPtr factory = IntPtr.Zero;
        try
        {
            Guid id = FactoryId;
            if (CreateDXGIFactory1(ref id, out factory) < 0) return null;
            var enumerateAdapters = Method<EnumMember>(factory, 12);
            for (uint index = 0; ; index++)
            {
                IntPtr adapter;
                if (enumerateAdapters(factory, index, out adapter) < 0) break;
                try
                {
                    var candidate = TryAdapter(adapter, monitor, bounds);
                    if (candidate != null) return candidate;
                }
                finally { Release(ref adapter); }
            }
        }
        catch (DllNotFoundException) { }
        catch (EntryPointNotFoundException) { }
        finally { Release(ref factory); }
        return null;
    }

    private static FlashDxgi TryAdapter(IntPtr adapter, IntPtr monitor, int[] bounds)
    {
        var enumerateOutputs = Method<EnumMember>(adapter, 7);
        for (uint index = 0; ; index++)
        {
            IntPtr output;
            if (enumerateOutputs(adapter, index, out output) < 0) return null;
            IntPtr output1 = IntPtr.Zero, device = IntPtr.Zero, context = IntPtr.Zero, duplication = IntPtr.Zero;
            try
            {
                OutputDescription info;
                if (Method<GetOutput>(output, 7)(output, out info) < 0 || info.Attached == 0 ||
                    info.Rotation != 1 || info.Monitor != monitor) continue;
                int width = info.Right - info.Left, height = info.Bottom - info.Top;
                // Electron rounds DIP bounds before converting back to pixels on scaled displays.
                if (Math.Abs(info.Left - bounds[0]) > 2 || Math.Abs(info.Top - bounds[1]) > 2 ||
                    Math.Abs(width - bounds[2]) > 2 || Math.Abs(height - bounds[3]) > 2) continue;
                Guid id = OutputId;
                if (Marshal.QueryInterface(output, ref id, out output1) < 0) continue;
                uint feature;
                if (D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out feature, out context) < 0) continue;
                if (Method<DuplicateOutput>(output1, 22)(output1, device, out duplication) < 0) continue;
                var result = new FlashDxgi(device, context, duplication, width, height);
                device = context = duplication = IntPtr.Zero;
                return result;
            }
            finally
            {
                Release(ref duplication);
                Release(ref context);
                Release(ref device);
                Release(ref output1);
                Release(ref output);
            }
        }
    }

    private bool acquiredDesktop;
    private bool frameAcquired;

    public CaptureResult Capture(bool includeCursor, Func<bool> cursorOnDisplay,
        Action<IntPtr, int, bool, Region> consume, uint waitForUpdate, out bool changed)
    {
        changed = false;
        IntPtr resource;
        FrameInfo info;
        // Keep the frame acquired between reads so Windows can accumulate desktop changes.
        ReleaseAcquiredFrame();
        int status = acquire(duplication, acquiredDesktop ? waitForUpdate : 6u, out info, out resource);
        if (status == WaitTimeout) return hasFrame ? CaptureResult.Ready : CaptureResult.Pending;
        if (status < 0) return CaptureResult.Lost;
        frameAcquired = true;
        IntPtr texture = IntPtr.Zero;
        try
        {
            bool mouseUpdated = !acquiredDesktop || info.LastMouseUpdateTime != 0;
            acquiredDesktop = true;
            bool wasSeparate = pointerSeparate;
            if (mouseUpdated) pointerSeparate = info.PointerVisible != 0;
            // Keep duplication alive when a composited pointer makes only this frame unsuitable.
            if (!includeCursor && !pointerSeparate && cursorOnDisplay())
            {
                hasFrame = false;
                return CaptureResult.Pending;
            }
            bool desktopUpdated = !hasFrame || info.LastPresentTime != 0;
            bool redrawCursor = includeCursor && mouseUpdated && (pointerSeparate || wasSeparate);
            if (!desktopUpdated && !redrawCursor) return CaptureResult.Ready;
            var region = new Region(0, 0, Width, Height);
            if (desktopUpdated)
            {
                Guid id = TextureId;
                if (Marshal.QueryInterface(resource, ref id, out texture) < 0) return CaptureResult.Lost;
                if (staging == IntPtr.Zero)
                {
                    TextureDescription desc;
                    Method<GetTexture>(texture, 10)(texture, out desc);
                    if (desc.Format != Bgra8 || desc.Width != Width || desc.Height != Height) return CaptureResult.Lost;
                    desc.Usage = 3; // D3D11_USAGE_STAGING
                    desc.Bind = desc.Misc = 0;
                    desc.Cpu = 0x20000; // D3D11_CPU_ACCESS_READ
                    var create = Method<CreateTexture>(device, 5);
                    if (create(device, ref desc, IntPtr.Zero, out staging) < 0) return CaptureResult.Lost;
                }
                Region update;
                if (hasFrame && !includeCursor && TryGetSmallUpdate(info.MetadataBytes, out update))
                {
                    region = update;
                    var box = new TextureBox { Left = (uint)update.Left, Top = (uint)update.Top,
                        Right = (uint)update.Right, Bottom = (uint)update.Bottom, Back = 1 };
                    copyRegion(context, staging, 0, box.Left, box.Top, 0, texture, 0, ref box);
                }
                else copy(context, staging, texture);
            }
            MappedTexture surface;
            if (map(context, staging, 0, 1, 0, out surface) < 0) return CaptureResult.Lost;
            try
            {
                if (surface.Pixels == IntPtr.Zero || surface.RowPitch < Width * 4) return CaptureResult.Lost;
                consume(surface.Pixels, (int)surface.RowPitch, includeCursor && pointerSeparate, region);
                hasFrame = true;
                changed = true;
                return CaptureResult.Ready;
            }
            finally { unmap(context, staging, 0); }
        }
        finally
        {
            Release(ref texture);
            Release(ref resource);
        }
    }

    private bool TryGetSmallUpdate(uint metadataSize, out Region region)
    {
        region = new Region(Width, Height, 0, 0);
        if (metadataSize == 0 || metadataSize > 65536) return false;
        if (metadataSize > changeCapacity)
        {
            changeBuffer = changeBuffer == IntPtr.Zero ? Marshal.AllocHGlobal((int)metadataSize) :
                Marshal.ReAllocHGlobal(changeBuffer, (IntPtr)metadataSize);
            changeCapacity = metadataSize;
        }
        uint bytes;
        if (readMoved(duplication, changeCapacity, changeBuffer, out bytes) < 0 || bytes > changeCapacity || bytes % 24 != 0) return false;
        for (int i = 0; i < bytes; i += 24)
        {
            int x = Marshal.ReadInt32(changeBuffer, i), y = Marshal.ReadInt32(changeBuffer, i + 4);
            int l = Marshal.ReadInt32(changeBuffer, i + 8), t = Marshal.ReadInt32(changeBuffer, i + 12);
            int r = Marshal.ReadInt32(changeBuffer, i + 16), b = Marshal.ReadInt32(changeBuffer, i + 20);
            // The source texture already contains the composed desktop. Refresh both ends of each move.
            if (!Include(ref region, l, t, r, b) || !Include(ref region, x, y, x + (r - l), y + (b - t))) return false;
        }
        if (readDirty(duplication, changeCapacity, changeBuffer, out bytes) < 0 || bytes > changeCapacity || bytes % 16 != 0) return false;
        for (int i = 0; i < bytes; i += 16)
        {
            if (!Include(ref region, Marshal.ReadInt32(changeBuffer, i), Marshal.ReadInt32(changeBuffer, i + 4),
                Marshal.ReadInt32(changeBuffer, i + 8), Marshal.ReadInt32(changeBuffer, i + 12))) return false;
        }
        if (region.Left >= region.Right || region.Top >= region.Bottom) return false;
        // Every I420 chroma sample covers a block of four pixels.
        region.Left &= ~1; region.Top &= ~1;
        region.Right = (region.Right + 1) & ~1; region.Bottom = (region.Bottom + 1) & ~1;
        return (long)(region.Right - region.Left) * (region.Bottom - region.Top) <= (long)Width * Height / 2;
    }

    private bool Include(ref Region region, int left, int top, int right, int bottom)
    {
        if (left < 0 || top < 0 || right > Width || bottom > Height || left >= right || top >= bottom) return false;
        region.Left = Math.Min(region.Left, left); region.Top = Math.Min(region.Top, top);
        region.Right = Math.Max(region.Right, right); region.Bottom = Math.Max(region.Bottom, bottom);
        return true;
    }

    private void ReleaseAcquiredFrame()
    {
        if (!frameAcquired) return;
        frameAcquired = false;
        releaseFrame(duplication);
    }

    public void Dispose()
    {
        ReleaseAcquiredFrame();
        if (changeBuffer != IntPtr.Zero) Marshal.FreeHGlobal(changeBuffer);
        changeBuffer = IntPtr.Zero;
        Release(ref staging);
        Release(ref duplication);
        Release(ref context);
        Release(ref device);
    }
}
