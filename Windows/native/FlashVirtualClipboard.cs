using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Threading;
using System.Windows.Forms;

// A Shell virtual file has a descriptor at copy time. Explorer opens its stream when pasting.
public static class FlashVirtualClipboard
{
    private const int InvalidFormat = unchecked((int)0x80040064);
    private const int NotImplemented = unchecked((int)0x80004001);
    private const int ReadFault = unchecked((int)0x8003001E);
    private const int DescriptorSize = 592;
    private static readonly short Descriptors = Format("FileGroupDescriptorW");
    private static readonly short Contents = Format("FileContents");
    private static readonly short PreferredEffect = Format("Preferred DropEffect");
    private static readonly short ExcludeFromHistory = Format("ExcludeClipboardContentFromMonitorProcessing");
    private const short FileDrop = 15;

    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormat(string name);
    [DllImport("user32.dll")] private static extern uint GetClipboardSequenceNumber();
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr handle);
    [DllImport("ole32.dll")] private static extern int OleSetClipboard([MarshalAs(UnmanagedType.Interface)] System.Runtime.InteropServices.ComTypes.IDataObject data);
    [DllImport("ole32.dll")] private static extern int OleIsCurrentClipboard([MarshalAs(UnmanagedType.Interface)] System.Runtime.InteropServices.ComTypes.IDataObject data);
    [DllImport("ole32.dll")] private static extern void ReleaseStgMedium(ref STGMEDIUM medium);

    private static short Format(string name) { return unchecked((short)RegisterClipboardFormat(name)); }
    private static void Signal(string line) { Console.WriteLine(line); Console.Out.Flush(); }

    internal static int Run(string expectedSequence, string cache)
    {
        uint sequence;
        int count;
        if (!UInt32.TryParse(expectedSequence, out sequence) || !Int32.TryParse(Console.ReadLine(), out count) ||
            count < 1 || count > 10000) return 1;
        var items = new Item[count];
        for (int i = 0; i < count; i++) {
            string[] row = (Console.ReadLine() ?? "").Split(' ');
            long size;
            int root;
            if (row.Length != 3 || !Int32.TryParse(row[0], out root) || root < 1 || root > 16 ||
                !Int64.TryParse(row[1], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out size) || size < -1) return 1;
            string name = Encoding.UTF8.GetString(Convert.FromBase64String(row[2]));
            if (name.Length == 0 || name.Length > 259) return 1;
            items[i] = new Item { Name = name, Path = Path.Combine(cache, root.ToString(), name), Size = size };
        }

        Application.OleRequired();
        if (GetClipboardSequenceNumber() != sequence) return 3;
        var data = new VirtualData(items);
        if (OleSetClipboard(data) < 0) return 1;
        var reader = new Thread(() => {
            string command;
            while ((command = Console.ReadLine()) != null) {
                if (command == "complete") data.Complete = true;
                else if (command.StartsWith("progress ", StringComparison.Ordinal)) {
                    long value;
                    if (Int64.TryParse(command.Substring(9), out value)) Interlocked.Exchange(ref data.TransferProgress, value);
                    Volatile.Write(ref data.LastProgress, Environment.TickCount);
                }
                else if (command == "abort") break;
            }
            data.Stopped = true;
        }) { IsBackground = true };
        reader.Start();
        Signal("ready");
        uint clipboardSequence = GetClipboardSequenceNumber();
        using (var shortcut = new ExplorerPasteShortcut(() => !data.Complete && !data.Stopped &&
                GetClipboardSequenceNumber() == clipboardSequence))
        using (var timer = new System.Windows.Forms.Timer { Interval = 100 }) {
            timer.Tick += (sender, args) => {
                bool ownsClipboard = OleIsCurrentClipboard(data) == 0;
                if (ownsClipboard) clipboardSequence = GetClipboardSequenceNumber();
                if (data.Stopped || (!data.Busy && !ownsClipboard)) {
                    Application.ExitThread();
                    return;
                }
                IntPtr target = shortcut.TakeTarget();
                if (target != IntPtr.Zero && !data.Complete && !data.Stopped && ownsClipboard)
                    data.PasteInExplorer(target);
            };
            timer.Start();
            Application.Run();
        }
        data.Stopped = true;
        if (OleIsCurrentClipboard(data) == 0) OleSetClipboard(null);
        return 0;
    }

    private sealed class Item
    {
        internal string Name;
        internal string Path;
        internal long Size;
    }

    [ComVisible(true), Guid("3D8B0590-F691-11D2-8EA9-006097DF5BD4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAsyncData
    {
        void SetAsyncMode([MarshalAs(UnmanagedType.Bool)] bool value);
        void GetAsyncMode([MarshalAs(UnmanagedType.Bool)] out bool value);
        void StartOperation(IntPtr context);
        void InOperation([MarshalAs(UnmanagedType.Bool)] out bool value);
        void EndOperation(int result, IntPtr context, uint effect);
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    private sealed class VirtualData : System.Runtime.InteropServices.ComTypes.IDataObject, IAsyncData
    {
        internal volatile bool Stopped;
        internal volatile bool Complete;
        internal int LastProgress;
        internal long TransferProgress;
        internal bool Busy { get { return operating || requested && !Complete; } }
        private bool requested;
        private bool async = true;
        private bool operating;
        private readonly Item[] items;

        internal VirtualData(Item[] items) { this.items = items; }

        internal void Request()
        {
            if (Stopped) throw new COMException("Clipboard transfer stopped.", ReadFault);
            if (requested) return;
            requested = true;
            Volatile.Write(ref LastProgress, Environment.TickCount);
            Signal("paste");
        }

        public void SetAsyncMode(bool value) { async = value; }
        public void GetAsyncMode(out bool value) { value = async; }
        public void StartOperation(IntPtr context) { operating = true; Request(); }
        public void InOperation(out bool value) { value = operating; }
        public void EndOperation(int result, IntPtr context, uint effect)
        {
            operating = false;
            if (!Complete && (result < 0 || effect == 0)) {
                Stopped = true;
                Signal("cancel");
            }
        }

        internal void PasteInExplorer(IntPtr target)
        {
            if (operating || !ExplorerPasteShortcut.IsForeground(target)) return;
            string folder = FlashShellPaste.Folder(target);
            if (folder == null) return;
            operating = true;
            try {
                Request();
                long total = items.Sum(item => Math.Max(0L, item.Size));
                bool finished = FlashCopyProgress.Show(target, items[0].Name, total,
                    () => Interlocked.Read(ref TransferProgress),
                    () => Complete || Stopped || OleIsCurrentClipboard(this) != 0 ||
                        unchecked(Environment.TickCount - Volatile.Read(ref LastProgress)) > 45000);
                if (!finished || !Complete || Stopped) {
                    Stopped = true;
                    Signal("cancel");
                    return;
                }
                if (OleIsCurrentClipboard(this) != 0 || OleSetClipboard(this) < 0) return;
                FlashShellPaste.Copy(ExplorerPasteShortcut.IsForeground(target) ? target : IntPtr.Zero, folder, RootPaths());
            } finally { operating = false; }
        }

        private string[] RootPaths() { return items.Where(item => item.Name.IndexOf('\\') < 0).Select(item => item.Path).ToArray(); }

        public int QueryGetData(ref FORMATETC format)
        {
            if (format.dwAspect != DVASPECT.DVASPECT_CONTENT) return InvalidFormat;
            if ((format.cfFormat == Descriptors || format.cfFormat == PreferredEffect || format.cfFormat == ExcludeFromHistory) &&
                (format.tymed & TYMED.TYMED_HGLOBAL) != 0) return 0;
            if (format.cfFormat == FileDrop && Complete && (format.tymed & TYMED.TYMED_HGLOBAL) != 0) return 0;
            if (format.cfFormat == Contents && (format.tymed & TYMED.TYMED_ISTREAM) != 0 &&
                ContentIndex(format.lindex) >= 0) return 0;
            return InvalidFormat;
        }

        private int ContentIndex(int index)
        {
            if (index == -1) return Array.FindIndex(items, item => item.Size >= 0);
            return index >= 0 && index < items.Length && items[index].Size >= 0 ? index : -1;
        }

        public void GetData(ref FORMATETC format, out STGMEDIUM medium)
        {
            medium = new STGMEDIUM();
            int query = QueryGetData(ref format);
            if (query != 0) Marshal.ThrowExceptionForHR(query);
            if (format.cfFormat == FileDrop) {
                medium.unionmember = FlashClipboard.Allocate(FlashClipboard.DropData(RootPaths()));
                if (medium.unionmember == IntPtr.Zero) throw new OutOfMemoryException();
                medium.tymed = TYMED.TYMED_HGLOBAL;
                return;
            }
            if (format.cfFormat == Contents) {
                int index = ContentIndex(format.lindex);
                medium.tymed = TYMED.TYMED_ISTREAM;
                var stream = new FileContent(this, items[index]);
                // OLE uses the current stream position as the length of the data returned by GetData.
                stream.Seek(0, 2, IntPtr.Zero);
                medium.unionmember = Marshal.GetComInterfaceForObject(stream, typeof(IStream));
                return;
            }
            bool descriptorList = format.cfFormat == Descriptors;
            int bytes = descriptorList ? 4 + items.Length * DescriptorSize : 4;
            IntPtr handle = GlobalAlloc(0x42, (UIntPtr)(uint)bytes);
            if (handle == IntPtr.Zero) throw new OutOfMemoryException();
            IntPtr memory = GlobalLock(handle);
            if (memory == IntPtr.Zero) { GlobalFree(handle); throw new OutOfMemoryException(); }
            try {
                Marshal.WriteInt32(memory, descriptorList ? items.Length : 1);
                if (descriptorList) {
                    for (int i = 0; i < items.Length; i++) {
                        Item item = items[i];
                        IntPtr descriptor = IntPtr.Add(memory, 4 + i * DescriptorSize);
                        Marshal.WriteInt32(descriptor, 0, unchecked((int)0x80004004) | (item.Size < 0 ? 0 : 0x40));
                        Marshal.WriteInt32(descriptor, 36, item.Size < 0 ? 0x10 : 0x80);
                        if (item.Size >= 0) {
                            Marshal.WriteInt32(descriptor, 64, (int)(item.Size >> 32));
                            Marshal.WriteInt32(descriptor, 68, unchecked((int)item.Size));
                        }
                        byte[] name = Encoding.Unicode.GetBytes(item.Name);
                        Marshal.Copy(name, 0, IntPtr.Add(descriptor, 72), name.Length);
                    }
                }
            } finally { GlobalUnlock(handle); }
            medium.tymed = TYMED.TYMED_HGLOBAL;
            medium.unionmember = handle;
        }

        private static FORMATETC Entry(short type, TYMED storage, int index = -1)
        {
            return new FORMATETC { cfFormat = type, tymed = storage, dwAspect = DVASPECT.DVASPECT_CONTENT, lindex = index };
        }

        public IEnumFORMATETC EnumFormatEtc(DATADIR direction)
        {
            if (direction != DATADIR.DATADIR_GET) throw new COMException("Unsupported direction.", NotImplemented);
            if (Complete) return new Formats(new[] { Entry(FileDrop, TYMED.TYMED_HGLOBAL), Entry(PreferredEffect, TYMED.TYMED_HGLOBAL) });
            return new Formats(new[] { Entry(Descriptors, TYMED.TYMED_HGLOBAL), Entry(Contents, TYMED.TYMED_ISTREAM),
                Entry(PreferredEffect, TYMED.TYMED_HGLOBAL), Entry(ExcludeFromHistory, TYMED.TYMED_HGLOBAL) });
        }
        public void GetDataHere(ref FORMATETC format, ref STGMEDIUM medium) { throw new COMException("Unsupported storage.", NotImplemented); }
        public int GetCanonicalFormatEtc(ref FORMATETC input, out FORMATETC output) { output = input; output.ptd = IntPtr.Zero; return 0x40130; }
        public void SetData(ref FORMATETC format, ref STGMEDIUM medium, bool release) { if (release) ReleaseStgMedium(ref medium); }
        public int DAdvise(ref FORMATETC format, ADVF flags, IAdviseSink sink, out int connection) { connection = 0; return NotImplemented; }
        public void DUnadvise(int connection) { throw new COMException("Unsupported advice.", NotImplemented); }
        public int EnumDAdvise(out IEnumSTATDATA result) { result = null; return NotImplemented; }
    }

    // File Explorer can require a path-based clipboard format. Observe only its paste shortcut
    // while this helper owns a pending copy, and publish the paths after the transfer succeeds.
    private sealed class ExplorerPasteShortcut : IDisposable
    {
        private delegate IntPtr KeyboardCallback(int code, IntPtr message, IntPtr data);
        [DllImport("user32.dll")] private static extern IntPtr SetWindowsHookEx(int type, KeyboardCallback handler, IntPtr module, uint thread);
        [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr handle);
        [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr handle, int code, IntPtr message, IntPtr data);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int length);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string module);

        private readonly KeyboardCallback callback;
        private readonly Func<bool> enabled;
        private readonly IntPtr hook;
        private IntPtr queuedWindow;

        internal ExplorerPasteShortcut(Func<bool> enabled)
        {
            this.enabled = enabled;
            callback = Handle;
            hook = SetWindowsHookEx(13, callback, GetModuleHandle(null), 0);
        }

        internal static bool IsForeground(IntPtr window) { return window != IntPtr.Zero && GetForegroundWindow() == window; }
        private static bool IsDown(int key) { return GetAsyncKeyState(key) < 0; }

        private IntPtr Handle(int code, IntPtr message, IntPtr data)
        {
            if (code >= 0 && message.ToInt64() == 0x100 && Marshal.ReadInt32(data) == 0x56 &&
                IsDown(0x11) && !IsDown(0x12) && !IsDown(0x10) && !IsDown(0x5B) && !IsDown(0x5C) && enabled()) {
                IntPtr window = GetForegroundWindow();
                var name = new StringBuilder(32);
                if (GetClassName(window, name, name.Capacity) > 0 &&
                    (name.ToString() == "CabinetWClass" || name.ToString() == "Progman" || name.ToString() == "WorkerW")) {
                    queuedWindow = window;
                    return new IntPtr(1);
                }
            }
            return CallNextHookEx(hook, code, message, data);
        }

        internal IntPtr TakeTarget()
        {
            IntPtr target = queuedWindow;
            queuedWindow = IntPtr.Zero;
            return target;
        }

        public void Dispose() { if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook); }
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    private sealed class Formats : IEnumFORMATETC
    {
        private readonly FORMATETC[] items;
        private int position;
        internal Formats(FORMATETC[] items) { this.items = items; }
        public int Next(int count, FORMATETC[] result, int[] fetched)
        {
            int copied = Math.Min(count, items.Length - position);
            Array.Copy(items, position, result, 0, copied);
            position += copied;
            if (fetched != null && fetched.Length > 0) fetched[0] = copied;
            return copied == count ? 0 : 1;
        }
        public int Skip(int count) { int moved = Math.Min(count, items.Length - position); position += moved; return moved == count ? 0 : 1; }
        public int Reset() { position = 0; return 0; }
        public void Clone(out IEnumFORMATETC clone) { clone = new Formats(items) { position = position }; }
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    private sealed class FileContent : IStream
    {
        private readonly VirtualData owner;
        private readonly Item item;
        private long position;
        internal FileContent(VirtualData owner, Item item) { this.owner = owner; this.item = item; }

        public void Read(byte[] bytes, int count, IntPtr read)
        {
            owner.Request();
            int required = (int)Math.Min(Math.Max(0L, item.Size - position), count);
            int actual = 0;
            while (actual < required) {
                if (owner.Stopped) throw new COMException("Clipboard transfer stopped.", ReadFault);
                int got = 0;
                try {
                    using (var input = new FileStream(item.Path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
                        input.Position = position;
                        got = input.Read(bytes, actual, required - actual);
                    }
                } catch (FileNotFoundException) {
                    if (owner.Complete) throw new COMException("Clipboard file missing.", ReadFault);
                } catch (DirectoryNotFoundException) {
                    if (owner.Complete) throw new COMException("Clipboard folder missing.", ReadFault);
                }
                if (got > 0) {
                    position += got;
                    actual += got;
                } else {
                    if (owner.Complete || unchecked(Environment.TickCount - Volatile.Read(ref owner.LastProgress)) > 45000) {
                        owner.Stopped = true;
                        Signal("cancel");
                        throw new COMException("Clipboard file transfer timed out.", ReadFault);
                    }
                    Application.DoEvents();
                    Thread.Sleep(25);
                }
            }
            if (read != IntPtr.Zero) Marshal.WriteInt32(read, actual);
        }

        public void Seek(long offset, int origin, IntPtr result)
        {
            if (origin < 0 || origin > 2) throw new COMException("Invalid seek.", ReadFault);
            long next = checked((origin == 0 ? 0 : origin == 1 ? position : item.Size) + offset);
            if (next < 0) throw new COMException("Invalid seek.", ReadFault);
            position = next;
            if (result != IntPtr.Zero) Marshal.WriteInt64(result, position);
        }
        public void Stat(out System.Runtime.InteropServices.ComTypes.STATSTG info, int flags)
        {
            info = new System.Runtime.InteropServices.ComTypes.STATSTG { type = 2, cbSize = item.Size,
                pwcsName = (flags & 1) == 0 ? item.Name : null };
        }
        public void CopyTo(IStream target, long count, IntPtr read, IntPtr written)
        {
            long total = 0;
            byte[] bytes = new byte[65536];
            IntPtr part = Marshal.AllocHGlobal(4);
            try {
                while (total < count) {
                    Read(bytes, (int)Math.Min(count - total, bytes.Length), part);
                    int size = Marshal.ReadInt32(part);
                    if (size == 0) break;
                    target.Write(bytes, size, part);
                    if (Marshal.ReadInt32(part) != size) throw new COMException("Incomplete copy.", ReadFault);
                    total += size;
                }
            } finally { Marshal.FreeHGlobal(part); }
            if (read != IntPtr.Zero) Marshal.WriteInt64(read, total);
            if (written != IntPtr.Zero) Marshal.WriteInt64(written, total);
        }
        public void Clone(out IStream clone) { clone = new FileContent(owner, item) { position = position }; }
        public void Write(byte[] bytes, int count, IntPtr written) { throw new COMException("Read only.", NotImplemented); }
        public void SetSize(long length) { throw new COMException("Read only.", NotImplemented); }
        public void Commit(int flags) {}
        public void Revert() { throw new COMException("Read only.", NotImplemented); }
        public void LockRegion(long offset, long count, int type) { throw new COMException("Unsupported lock.", NotImplemented); }
        public void UnlockRegion(long offset, long count, int type) { throw new COMException("Unsupported lock.", NotImplemented); }
    }
}
