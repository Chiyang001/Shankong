using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32;

internal static class FlashInput
{
    private const int CoordinateScale = 1000000;
    private const uint MouseMove = 0x0001;
    private const uint MouseWheel = 0x0800;
    private const uint MouseHorizontalWheel = 0x1000;
    private const uint MouseAbsolute = 0x8000;
    private const uint MouseVirtualDesktop = 0x4000;
    private const uint KeyExtended = 0x0001;
    private const uint KeyUp = 0x0002;
    private const uint KeyUnicode = 0x0004;
    private const uint KeyScanCode = 0x0008;
    private const uint TouchType = 2;
    private const int MaximumContacts = 10;
    private const uint TouchInRange = 0x00000002;
    private const uint TouchInContact = 0x00000004;
    private const uint TouchCanceled = 0x00008000;
    private const uint TouchDown = 0x00010000;
    private const uint TouchUpdate = 0x00020000;
    private const uint TouchUp = 0x00040000;
    private const uint ActiveTouch = TouchInRange | TouchInContact;
    private const int CaptionMinimize = 8, CaptionMaximize = 9, CaptionClose = 20;

    private static readonly uint[] ButtonDown = { 0x0002, 0x0020, 0x0008 };
    private static readonly uint[] ButtonUp = { 0x0004, 0x0040, 0x0010 };
    private static readonly HashSet<ushort> HeldKeys = new HashSet<ushort>();
    private static readonly bool[] HeldButtons = new bool[3];
    private static IntPtr sharingWindow;
    private static int pendingCaption;
    private static uint captionTouchContact;
    private static int pendingTouchCaption;
    private static uint lastTapTime;
    private static int lastTapX, lastTapY;
    private const string ExplorerKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer";
    private static readonly string SessionDesktopKey = ExplorerKey + @"\SessionInfo\" + Process.GetCurrentProcess().SessionId + @"\VirtualDesktops";
    [DllImport("user32")] private static extern IntPtr WindowFromPoint(PointerPoint point);
    [DllImport("user32")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32")] private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32")] private static extern uint GetDoubleClickTime();
    [DllImport("user32", EntryPoint = "PostMessageW")] private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32")] private static extern bool IsZoomed(IntPtr hwnd);

    private static int CaptionButton(PointerPoint point) {
        if (sharingWindow == IntPtr.Zero || GetAncestor(WindowFromPoint(point), 2) != sharingWindow) return 0;
        IntPtr hit;
        var position = new IntPtr((point.Y << 16) | (point.X & 65535));
        if (SendMessageTimeout(sharingWindow, 0x84, IntPtr.Zero, position, 2, 70, out hit) == IntPtr.Zero) return 0;
        int button = hit.ToInt32();
        return button == CaptionMinimize || button == CaptionMaximize || button == CaptionClose ? button : 0;
    }

    private static void InvokeCaptionButton(int button)
    {
        const uint systemCommand = 0x0112;
        const int minimize = 0xF020, maximize = 0xF030, close = 0xF060, restore = 0xF120;
        int command;
        switch (button)
        {
            case CaptionMinimize: command = minimize; break;
            case CaptionMaximize: command = IsZoomed(sharingWindow) ? restore : maximize; break;
            case CaptionClose: command = close; break;
            default: return;
        }
        // Keep FlashRemote's message loop available to deliver frames and subsequent input.
        PostMessage(sharingWindow, systemCommand, new IntPtr(command), new IntPtr(-1));
    }
    private static readonly int InputSize = Marshal.SizeOf(typeof(Input));
    private static readonly object TouchGate = new object();
    private static readonly SortedDictionary<uint, PointerPoint> HeldTouches = new SortedDictionary<uint, PointerPoint>();
    private static bool touchInitialized;
    private static readonly Dictionary<string, ushort> ScanCodes = new Dictionary<string, ushort>(StringComparer.Ordinal)
    {
        { "Escape", 0x01 }, { "Digit1", 0x02 }, { "Digit2", 0x03 }, { "Digit3", 0x04 },
        { "Digit4", 0x05 }, { "Digit5", 0x06 }, { "Digit6", 0x07 }, { "Digit7", 0x08 },
        { "Digit8", 0x09 }, { "Digit9", 0x0a }, { "Digit0", 0x0b }, { "Minus", 0x0c },
        { "Equal", 0x0d }, { "Backspace", 0x0e }, { "Tab", 0x0f }, { "KeyQ", 0x10 },
        { "KeyW", 0x11 }, { "KeyE", 0x12 }, { "KeyR", 0x13 }, { "KeyT", 0x14 },
        { "KeyY", 0x15 }, { "KeyU", 0x16 }, { "KeyI", 0x17 }, { "KeyO", 0x18 },
        { "KeyP", 0x19 }, { "BracketLeft", 0x1a }, { "BracketRight", 0x1b }, { "Enter", 0x1c },
        { "ControlLeft", 0x1d }, { "KeyA", 0x1e }, { "KeyS", 0x1f }, { "KeyD", 0x20 },
        { "KeyF", 0x21 }, { "KeyG", 0x22 }, { "KeyH", 0x23 }, { "KeyJ", 0x24 },
        { "KeyK", 0x25 }, { "KeyL", 0x26 }, { "Semicolon", 0x27 }, { "Quote", 0x28 },
        { "Backquote", 0x29 }, { "ShiftLeft", 0x2a }, { "Backslash", 0x2b }, { "KeyZ", 0x2c },
        { "KeyX", 0x2d }, { "KeyC", 0x2e }, { "KeyV", 0x2f }, { "KeyB", 0x30 },
        { "KeyN", 0x31 }, { "KeyM", 0x32 }, { "Comma", 0x33 }, { "Period", 0x34 },
        { "Slash", 0x35 }, { "ShiftRight", 0x36 }, { "NumpadMultiply", 0x37 }, { "AltLeft", 0x38 },
        { "Space", 0x39 }, { "CapsLock", 0x3a }, { "F1", 0x3b }, { "F2", 0x3c },
        { "F3", 0x3d }, { "F4", 0x3e }, { "F5", 0x3f }, { "F6", 0x40 },
        { "F7", 0x41 }, { "F8", 0x42 }, { "F9", 0x43 }, { "F10", 0x44 },
        { "ScrollLock", 0x46 }, { "Numpad7", 0x47 }, { "Numpad8", 0x48 }, { "Numpad9", 0x49 },
        { "NumpadSubtract", 0x4a }, { "Numpad4", 0x4b }, { "Numpad5", 0x4c }, { "Numpad6", 0x4d },
        { "NumpadAdd", 0x4e }, { "Numpad1", 0x4f }, { "Numpad2", 0x50 }, { "Numpad3", 0x51 },
        { "Numpad0", 0x52 }, { "NumpadDecimal", 0x53 }, { "IntlBackslash", 0x56 }, { "F11", 0x57 },
        { "F12", 0x58 }, { "IntlRo", 0x73 }, { "IntlYen", 0x7d },
        { "NumpadEnter", 0xe01c }, { "ControlRight", 0xe01d }, { "NumpadDivide", 0xe035 },
        { "PrintScreen", 0xe037 }, { "AltRight", 0xe038 }, { "NumLock", 0xe045 }, { "Home", 0xe047 },
        { "ArrowUp", 0xe048 }, { "PageUp", 0xe049 }, { "ArrowLeft", 0xe04b }, { "ArrowRight", 0xe04d },
        { "End", 0xe04f }, { "ArrowDown", 0xe050 }, { "PageDown", 0xe051 }, { "Insert", 0xe052 },
        { "Delete", 0xe053 }, { "MetaLeft", 0xe05b }, { "MetaRight", 0xe05c }, { "ContextMenu", 0xe05d },
    };

    [DllImport("user32.dll")]
    private static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    public static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "--viewer-keys") return ViewerSystemKeys.Run(args[1]);
        if (args.Length == 1 && args[0] == "--lock") return LockWorkStation() ? 0 : 1;
        long handle;
        if (args.Length > 0 && long.TryParse(args[0], out handle)) sharingWindow = new IntPtr(handle);
        // This child receives commands only from the parent pipe. EOF also releases held inputs.
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
#if WIN7
        SetProcessDPIAware();
#else
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
#endif
        Console.WriteLine("ready");
        Console.Out.Flush();
        uint clipboardSequence = GetClipboardSequenceNumber();
        using (var clipboardTimer = new Timer(delegate(object unused) {
            uint next = GetClipboardSequenceNumber();
            if (next != clipboardSequence) {
                clipboardSequence = next;
                Console.WriteLine("clipboard");
            }
        }, null, 100, 100))
        using (var touchTimer = new Timer(RefreshTouches, null, 70, 70))
        using (var cursor = args.Length == 2 && args[1] == "--cursor-shapes" ? new FlashCursor() : null)
        {
            try
            {
                string line;
                while ((line = Console.ReadLine()) != null)
                {
                    if (line.Length <= 1500) HandleCommand(line.Split(' '));
                }
            }
            finally
            {
                ReleaseAll();
            }
        }
        return 0;
    }

    private static void HandleCommand(string[] command)
    {
        switch (command[0])
        {
            case "desktops":
                HandleDesktops(command);
                break;
            case "copy":
            case "paste":
                long target;
                if (command.Length > 1 && (!long.TryParse(command[1], out target) || GetForegroundWindow().ToInt64() != target)) break;
                bool held = HeldKeys.Contains(ScanCodes["ControlLeft"]) || HeldKeys.Contains(ScanCodes["ControlRight"]);
                string shortcut = command[0] == "copy" ? "KeyC" : "KeyV";
                if (!held) SendKey("ControlLeft", false);
                SendKey(shortcut, false);
                SendKey(shortcut, true);
                if (!held) SendKey("ControlLeft", true);
                break;
            case "reset":
                ReleaseAll();
                break;
            case "keyDown":
            case "keyUp":
                if (command.Length == 2) SendKey(command[1], command[0] == "keyUp");
                break;
            case "text":
                if (command.Length == 2) SendText(command[1]);
                break;
            case "move":
            case "down":
            case "up":
            case "tap":
            case "scroll":
                SendPointer(command);
                break;
            case "touchDown":
            case "touchMove":
            case "touchUp":
            case "touchCancel":
                SendTouch(command);
                break;
        }
    }

    private sealed class DesktopState
    {
        public Guid[] Ids = new Guid[0];
        public int Active;
        public byte[] Layout;
        public int Count { get { return Math.Max(1, Ids.Length); } }

        public string Revision()
        {
            if (Layout == null) return "-";
            using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(Layout)).Replace("-", "");
        }
    }

    private static DesktopState ReadDesktops()
    {
        var state = new DesktopState();
        using (var key = Registry.CurrentUser.OpenSubKey(ExplorerKey + @"\VirtualDesktops"))
        {
            var bytes = key == null ? null : key.GetValue("VirtualDesktopIDs") as byte[];
            if (bytes == null || bytes.Length < 16 || bytes.Length % 16 != 0) return state;

            state.Layout = bytes;
            state.Ids = new Guid[bytes.Length / 16];
            state.Active = -1;
            var id = new byte[16];
            for (int i = 0; i < state.Ids.Length; i++)
            {
                Buffer.BlockCopy(bytes, 16 * i, id, 0, 16);
                state.Ids[i] = new Guid(id);
            }
            var current = key.GetValue("CurrentVirtualDesktop") as byte[];
            if (current != null && current.Length == 16) state.Active = Array.IndexOf(state.Ids, new Guid(current));
            if (state.Active == -1)
            {
                using (var session = Registry.CurrentUser.OpenSubKey(SessionDesktopKey))
                {
                    current = session == null ? null : session.GetValue("CurrentVirtualDesktop") as byte[];
                    if (current != null && current.Length == 16) state.Active = Array.IndexOf(state.Ids, new Guid(current));
                }
            }
            if (state.Active == -1 && state.Count == 1) state.Active = 0;
            return state;
        }
    }

    private static bool DesktopShortcut(string key)
    {
        ushort win = ScanCodes["MetaLeft"], ctrl = ScanCodes["ControlLeft"], scan = ScanCodes[key];
        return Send(PhysicalKey(win, false), PhysicalKey(ctrl, false), PhysicalKey(scan, false),
            PhysicalKey(scan, true), PhysicalKey(ctrl, true), PhysicalKey(win, true));
    }

    private static bool SwitchDesktop(Guid target, ref DesktopState state, Stopwatch watch, int deadline)
    {
        while (watch.ElapsedMilliseconds < deadline)
        {
            int next = Array.IndexOf(state.Ids, target);
            if (next < 0 || state.Active < 0) return false;
            if (state.Active == next) return true;
            Guid before = state.Ids[state.Active];
            if (!DesktopShortcut(next < state.Active ? "ArrowLeft" : "ArrowRight")) return false;
            var step = Stopwatch.StartNew();
            do
            {
                Thread.Sleep(45);
                state = ReadDesktops();
            } while (state.Ids.Length > 0 && state.Active >= 0 && state.Ids[state.Active] == before &&
                step.ElapsedMilliseconds < 750 && watch.ElapsedMilliseconds < deadline);
            if (state.Ids.Length == 0 || state.Active < 0 || state.Ids[state.Active] == before) return false;
        }
        return state.Ids.Length > 0 && state.Active >= 0 && state.Ids[state.Active] == target;
    }

    private static bool CloseDesktop(Guid target, string revision, ref DesktopState state)
    {
        Guid original = state.Ids[state.Active];
        var watch = Stopwatch.StartNew();
        bool closed = false;
        if (SwitchDesktop(target, ref state, watch, 3500))
        {
            state = ReadDesktops();
            if (state.Count > 1 && state.Active >= 0 && state.Ids[state.Active] == target &&
                state.Revision() == revision && DesktopShortcut("F4"))
            {
                do
                {
                    Thread.Sleep(45);
                    state = ReadDesktops();
                    closed = state.Ids.Length > 0 && Array.IndexOf(state.Ids, target) < 0;
                } while ((!closed || state.Active < 0) && watch.ElapsedMilliseconds < 5500);
            }
        }
        if (original != target && Array.IndexOf(state.Ids, original) >= 0)
            SwitchDesktop(original, ref state, watch, 9000);
        return closed;
    }

    private static void HandleDesktops(string[] command)
    {
        int request;
        if (command.Length < 3 || !int.TryParse(command[1], out request) || request <= 0) return;
        var state = new DesktopState();
        bool ok = false;
        try
        {
            state = ReadDesktops();
            if (command[2] == "state") ok = true;
            else if (command[2] == "new")
            {
                var previous = state.Ids;
                int previousCount = state.Count;
                ReleaseAll();
                if (DesktopShortcut("KeyD"))
                {
                    var watch = Stopwatch.StartNew();
                    do
                    {
                        Thread.Sleep(45);
                        state = ReadDesktops();
                        ok = state.Ids.Length > previousCount && state.Active >= 0 &&
                            Array.IndexOf(previous, state.Ids[state.Active]) == -1;
                    } while (!ok && watch.ElapsedMilliseconds < 2500);
                }
            }
            else if ((command[2] == "switch" && command.Length == 4) || (command[2] == "close" && command.Length == 5))
            {
                int index;
                if (int.TryParse(command[3], out index) && index >= 0 && index < state.Ids.Length && state.Active >= 0)
                {
                    Guid target = state.Ids[index];
                    if (command[2] == "switch")
                    {
                        ReleaseAll();
                        ok = SwitchDesktop(target, ref state, Stopwatch.StartNew(), 5000);
                    }
                    else if (state.Count > 1 && state.Revision() == command[4])
                    {
                        ReleaseAll();
                        ok = CloseDesktop(target, command[4], ref state);
                    }
                }
            }
        }
        catch (System.IO.IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (System.Security.SecurityException) { }
        Console.WriteLine("desktops {0} {1} {2} {3} {4}", request, ok ? 1 : 0, state.Count, state.Active, state.Revision());
    }

    private static void SendKey(string code, bool up)
    {
        ushort scan;
        if (!ScanCodes.TryGetValue(code, out scan) || (up && !HeldKeys.Contains(scan))) return;
        if (!Send(PhysicalKey(scan, up))) return;
        if (up) HeldKeys.Remove(scan);
        else HeldKeys.Add(scan);
    }

    private static void SendText(string encoded)
    {
        string text;
        try
        {
            byte[] bytes = Convert.FromBase64String(encoded);
            if (bytes.Length > 1024 || (bytes.Length % 2) != 0) return;
            text = Encoding.Unicode.GetString(bytes);
        }
        catch (FormatException)
        {
            return;
        }

        var events = new List<Input>(text.Length * 2);
        foreach (char character in text)
        {
            if (character == '\r') continue;
            if (character == '\n' || character == '\t')
            {
                ushort scan = character == '\n' ? ScanCodes["Enter"] : ScanCodes["Tab"];
                events.Add(PhysicalKey(scan, false));
                events.Add(PhysicalKey(scan, true));
            }
            else if (!char.IsControl(character))
            {
                events.Add(Keyboard(character, KeyUnicode));
                events.Add(Keyboard(character, KeyUnicode | KeyUp));
            }
        }
        if (events.Count > 0) Send(events.ToArray());
    }

    private static void SendPointer(string[] command)
    {
        int x, y;
        if (command.Length < 3 || !ReadInteger(command[1], 0, CoordinateScale, out x) ||
            !ReadInteger(command[2], 0, CoordinateScale, out y)) return;

        // The parent maps the selected display to the virtual desktop before sending coordinates.
        int width = GetSystemMetrics(78); // SM_CXVIRTUALSCREEN
        int height = GetSystemMetrics(79); // SM_CYVIRTUALSCREEN
        if (width <= 0 || height <= 0) return;
        int absoluteX = ToAbsoluteCoordinate(x, width);
        int absoluteY = ToAbsoluteCoordinate(y, height);
        uint flags = MouseMove | MouseAbsolute | MouseVirtualDesktop;
        string action = command[0];
        if (action == "move")
        {
            Send(Mouse(flags, absoluteX, absoluteY, 0));
            return;
        }

        if (action == "tap")
        {
            int interval;
            if (command.Length != 4 || !ReadInteger(command[3], 0, 300, out interval) ||
                HeldButtons[0] || pendingCaption != 0) return;
            int caption = CaptionButton(MouseScreenPoint(x, y, width, height));
            if (caption != 0)
            {
                lastTapTime = 0;
                Send(Mouse(flags, absoluteX, absoluteY, 0));
                InvokeCaptionButton(caption);
                return;
            }
            uint now = unchecked((uint)Environment.TickCount);
            uint time = now;
            // Keep the phone's tap interval when the second click is delayed in transit.
            if (interval > 0 && lastTapTime != 0 && unchecked(now - lastTapTime) <= 1800 &&
                absoluteX == lastTapX && absoluteY == lastTapY)
            {
                uint nextTime = unchecked(lastTapTime + Math.Min((uint)interval, GetDoubleClickTime()));
                if (unchecked((int)(now - nextTime)) >= 0) time = nextTime;
            }
            bool sent = Send(Mouse(flags | ButtonDown[0], absoluteX, absoluteY, 0, time),
                Mouse(flags | ButtonUp[0], absoluteX, absoluteY, 0, time));
            lastTapTime = sent && interval == 0 ? time : 0;
            lastTapX = absoluteX;
            lastTapY = absoluteY;
            return;
        }
        lastTapTime = 0;

        if (action == "scroll")
        {
            int horizontal, vertical;
            if (command.Length != 5 || !ReadInteger(command[3], -960, 960, out horizontal) ||
                !ReadInteger(command[4], -960, 960, out vertical)) return;
            var events = new List<Input> { Mouse(flags, absoluteX, absoluteY, 0) };
            if (horizontal != 0) events.Add(Mouse(MouseHorizontalWheel, 0, 0, horizontal));
            if (vertical != 0) events.Add(Mouse(MouseWheel, 0, 0, vertical));
            Send(events.ToArray());
            return;
        }

        int button;
        if (command.Length != 4 || !ReadInteger(command[3], 0, 2, out button)) return;
        bool down = action == "down";
        if (button == 0 && (pendingCaption != 0 || down && !HeldButtons[0]))
        {
            if (!down)
            {
                int pressed = pendingCaption;
                pendingCaption = 0;
                if (CaptionButton(MouseScreenPoint(x, y, width, height)) == pressed) InvokeCaptionButton(pressed);
                return;
            }
            if (pendingCaption != 0) return;
            pendingCaption = CaptionButton(MouseScreenPoint(x, y, width, height));
            if (pendingCaption != 0)
            {
                Send(Mouse(flags, absoluteX, absoluteY, 0));
                return;
            }
        }
        if (HeldButtons[button] == down) return;
        flags |= down ? ButtonDown[button] : ButtonUp[button];
        if (Send(Mouse(flags, absoluteX, absoluteY, 0))) HeldButtons[button] = down;
    }

    private static int ToAbsoluteCoordinate(int coordinate, int dimension)
    {
        long pixel = (long)coordinate * (dimension - 1) / CoordinateScale;
        return (int)((pixel * 65536 + 32768) / dimension);
    }

    private static PointerPoint MouseScreenPoint(int x, int y, int width, int height)
    {
        return new PointerPoint {
            X = GetSystemMetrics(76) + (int)((long)x * (width - 1) / CoordinateScale),
            Y = GetSystemMetrics(77) + (int)((long)y * (height - 1) / CoordinateScale),
        };
    }

    private static void SendTouch(string[] command)
    {
        int x, y, id;
        if (command.Length != 4 || !ReadInteger(command[1], 0, CoordinateScale, out x) ||
            !ReadInteger(command[2], 0, CoordinateScale, out y) ||
            !ReadInteger(command[3], 1, MaximumContacts, out id)) return;

        int width = GetSystemMetrics(78);
        int height = GetSystemMetrics(79);
        if (width <= 0 || height <= 0) return;
        var point = new PointerPoint {
            X = GetSystemMetrics(76) + (int)(((long)x * (width - 1) + CoordinateScale / 2) / CoordinateScale),
            Y = GetSystemMetrics(77) + (int)(((long)y * (height - 1) + CoordinateScale / 2) / CoordinateScale),
        };
        uint contact = (uint)id;
        lock (TouchGate)
        {
            if (contact == captionTouchContact)
            {
                if (command[0] == "touchUp" || command[0] == "touchCancel")
                {
                    int pressed = pendingTouchCaption;
                    captionTouchContact = 0;
                    pendingTouchCaption = 0;
                    if (command[0] == "touchUp" && pressed != 0 && CaptionButton(point) == pressed) InvokeCaptionButton(pressed);
                }
                return;
            }
            if (command[0] == "touchDown")
            {
                if (captionTouchContact != 0) pendingTouchCaption = 0;
                else if (HeldTouches.Count == 0)
                {
                    pendingTouchCaption = CaptionButton(point);
                    if (pendingTouchCaption != 0)
                    {
                        captionTouchContact = contact;
                        return;
                    }
                }
            }
            if (!touchInitialized)
            {
                if (command[0] != "touchDown") return;
                try { touchInitialized = InitializeTouchInjection(MaximumContacts, 3); }
                catch (EntryPointNotFoundException) { return; }
                if (!touchInitialized) return;
            }
            PointerPoint previous;
            bool held = HeldTouches.TryGetValue(contact, out previous);
            switch (command[0])
            {
                case "touchDown":
                    if (!held && SendTouchFrame(contact, point, TouchDown | ActiveTouch)) HeldTouches.Add(contact, point);
                    break;
                case "touchMove":
                    if (held && SendTouchFrame(contact, point, TouchUpdate | ActiveTouch)) HeldTouches[contact] = point;
                    break;
                case "touchUp":
                case "touchCancel":
                    if (!held) return;
                    bool cancel = command[0] == "touchCancel";
                    if (!cancel && (previous.X != point.X || previous.Y != point.Y))
                    {
                        if (!SendTouchFrame(contact, point, TouchUpdate | ActiveTouch)) return;
                        previous = point;
                    }
                    SendTouchFrame(contact, previous, TouchUp | (cancel ? TouchCanceled : 0));
                    HeldTouches.Remove(contact);
                    break;
            }
        }
    }

    private static void RefreshTouches(object state)
    {
        lock (TouchGate)
        {
            if (HeldTouches.Count != 0) SendTouchFrame(0, new PointerPoint(), TouchUpdate | ActiveTouch);
        }
    }

    private static bool SendTouchFrame(uint contact, PointerPoint point, uint flags)
    {
        var frame = new List<PointerTouchInfo>(HeldTouches.Count + 1);
        foreach (var active in HeldTouches)
        {
            if (active.Key != contact) frame.Add(Touch(active.Key, active.Value, TouchUpdate | ActiveTouch));
        }
        if (contact != 0) frame.Add(Touch(contact, point, flags));
        return InjectFrame(frame.ToArray());
    }

    private static bool InjectFrame(PointerTouchInfo[] frame)
    {
        if (frame.Length == 0) return true;
        for (int attempt = 0; attempt < 3; attempt++)
        {
            if (InjectTouchInput((uint)frame.Length, frame)) return true;
            if (Marshal.GetLastWin32Error() != 21) break; // Wait for the next supported frame timestamp.
            Thread.Sleep(1);
        }
        HeldTouches.Clear();
        return false;
    }

    private static PointerTouchInfo Touch(uint contact, PointerPoint point, uint flags)
    {
        return new PointerTouchInfo {
            Pointer = new PointerInfo { Type = TouchType, Id = contact, Flags = flags, Location = point },
            Mask = 1, // TOUCH_MASK_CONTACTAREA
            Area = new PointerRectangle { Left = point.X - 2, Top = point.Y - 2, Right = point.X + 2, Bottom = point.Y + 2 },
        };
    }

    private static bool ReadInteger(string text, int minimum, int maximum, out int value)
    {
        return int.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out value) &&
            value >= minimum && value <= maximum;
    }

    private static void ReleaseAll()
    {
        pendingCaption = 0;
        lastTapTime = 0;
        lock (TouchGate)
        {
            captionTouchContact = 0;
            pendingTouchCaption = 0;
            if (HeldTouches.Count != 0)
            {
                var frame = new List<PointerTouchInfo>(HeldTouches.Count);
                foreach (var active in HeldTouches) frame.Add(Touch(active.Key, active.Value, TouchUp | TouchCanceled));
                InjectFrame(frame.ToArray());
                HeldTouches.Clear();
            }
        }
        foreach (ushort scan in HeldKeys) Send(PhysicalKey(scan, true));
        HeldKeys.Clear();
        for (int button = 0; button < HeldButtons.Length; button++)
        {
            if (HeldButtons[button]) Send(Mouse(ButtonUp[button], 0, 0, 0));
            HeldButtons[button] = false;
        }
    }

    private static Input PhysicalKey(ushort scan, bool up)
    {
        uint flags = KeyScanCode;
        if ((scan & 0xff00) == 0xe000) flags |= KeyExtended;
        if (up) flags |= KeyUp;
        return Keyboard((ushort)(scan & 0xff), flags);
    }

    private static Input Keyboard(ushort value, uint flags)
    {
        var key = new KeyboardInput { ScanCode = value, Flags = flags };
        return new Input { Type = 1, Data = new InputData { Keyboard = key } };
    }

    private static Input Mouse(uint flags, int x, int y, int delta, uint time = 0)
    {
        var mouse = new MouseInput { X = x, Y = y, Flags = flags, MouseData = unchecked((uint)delta), Time = time };
        return new Input { Type = 0, Data = new InputData { Mouse = mouse } };
    }

    private static bool Send(params Input[] inputs)
    {
        return SendInput((uint)inputs.Length, inputs, InputSize) == inputs.Length;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool LockWorkStation();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, Input[] inputs, int size);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeTouchInjection(uint maximumCount, uint feedback);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InjectTouchInput(uint count, [In] PointerTouchInfo[] contacts);

    [StructLayout(LayoutKind.Sequential)]
    private struct PointerPoint
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PointerRectangle
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PointerInfo
    {
        public uint Type, Id, FrameId, Flags;
        public IntPtr Device, Target;
        public PointerPoint Location, Himetric, LocationRaw, HimetricRaw;
        public uint Time, HistoryCount;
        public int InputData;
        public uint KeyStates;
        public ulong PerformanceCount;
        public uint ButtonChange;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PointerTouchInfo
    {
        public PointerInfo Pointer;
        public uint Flags, Mask;
        public PointerRectangle Area, AreaRaw;
        public uint Orientation, Pressure;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Input
    {
        public uint Type;
        public InputData Data;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputData
    {
        [FieldOffset(0)] public MouseInput Mouse;
        [FieldOffset(0)] public KeyboardInput Keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int X;
        public int Y;
        public uint MouseData;
        public uint Flags;
        public uint Time;
        public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput
    {
        public ushort VirtualKey;
        public ushort ScanCode;
        public uint Flags;
        public uint Time;
        public IntPtr ExtraInfo;
    }
}

// Windows handles these keys before the Chromium page can receive them.
internal static class ViewerSystemKeys
{
    private delegate IntPtr KeyCallback(int code, IntPtr message, IntPtr data);
    private static readonly KeyCallback callback = Dispatch;
    private static readonly HashSet<int> held = new HashSet<int>();
    private static IntPtr window, hook;
    [DllImport("user32")] private static extern IntPtr SetWindowsHookEx(int type, KeyCallback handler, IntPtr module, uint thread);
    [DllImport("user32")] private static extern bool UnhookWindowsHookEx(IntPtr handle);
    [DllImport("user32")] private static extern IntPtr CallNextHookEx(IntPtr handle, int code, IntPtr message, IntPtr data);
    [DllImport("user32")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] private static extern short GetAsyncKeyState(int key);
    [DllImport("kernel32", CharSet=CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string name);

    private static string Name(int vk) {
        switch (vk) {
            case 0x5b: return "MetaLeft";
            case 0x5c: return "MetaRight";
            case 0x2c: return "PrintScreen";
            case 9: return "Tab";
            case 0x73: return "F4";
            case 0x7a: return "F11";
            case 27: return "Escape";
            case 32: return "Space";
            default: return null;
        }
    }

    private static IntPtr Dispatch(int code, IntPtr message, IntPtr data) {
        if (code >= 0 && GetForegroundWindow() == window) {
            int vk = Marshal.ReadInt32(data);
            string name = Name(vk);
            bool up = (Marshal.ReadInt32(data, 8) & 128) != 0;
            bool system = vk == 0x5b || vk == 0x5c || vk == 0x2c || vk == 27 || vk == 0x7a;
            bool alt = (Marshal.ReadInt32(data, 8) & 32) != 0;
            if (name != null && (system || held.Contains(vk) || !up && (alt || vk == 27 && GetAsyncKeyState(17) < 0))) {
                if (up && vk == 0x2c && !held.Contains(vk)) Console.WriteLine("keyDown PrintScreen");
                Console.WriteLine((up ? "keyUp " : "keyDown ") + name);
                if (up) held.Remove(vk); else held.Add(vk);
                return new IntPtr(1);
            }
        }
        return CallNextHookEx(hook, code, message, data);
    }

    internal static int Run(string handle) {
        long value;
        if (!long.TryParse(handle, out value) || value == 0 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;
        window = new IntPtr(value);
        hook = SetWindowsHookEx(13, callback, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero) return 2;
        var reader = new Thread(delegate() { Console.ReadLine(); Environment.Exit(0); });
        reader.IsBackground = true;
        reader.Start();
        try { System.Windows.Forms.Application.Run(); }
        finally { UnhookWindowsHookEx(hook); }
        return 0;
    }
}
