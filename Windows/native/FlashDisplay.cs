using System;
using System.Runtime.InteropServices;

// Keep the original active display paths in this process until the parent releases the pipe.
internal static class FlashDisplay {
    [StructLayout(LayoutKind.Sequential)]
    struct Adapter { public uint Low; public int High; }
    [StructLayout(LayoutKind.Sequential)]
    struct Source { public Adapter Adapter; public uint Id, Mode, Flags; }
    [StructLayout(LayoutKind.Sequential)]
    struct Target {
        public Adapter Adapter;
        public uint Id, Mode, Technology, Rotation, Scaling, FrequencyNumerator, FrequencyDenominator, Scan;
        public int Available;
        public uint Flags;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Path { public Source Source; public Target Target; public uint Flags; }
    [StructLayout(LayoutKind.Sequential, Size=64)]
    struct Mode { public uint Type, Id; public Adapter Adapter; }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct SourceName {
        public uint Type, Size; public Adapter Adapter; public uint Id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string Name;
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Device {
        public uint Size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string Description;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string Id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string Key;
    }
    [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
    [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref uint paths, [Out] Path[] path, ref uint modes, [Out] Mode[] mode, IntPtr topology);
    [DllImport("user32.dll")] static extern int SetDisplayConfig(uint paths, Path[] path, uint modes, Mode[] mode, uint flags);
    [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(ref SourceName source);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool EnumDisplayDevices(string device, uint index, ref Device info, uint flags);

    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int index, IntPtr mode);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int ChangeDisplaySettingsEx(string device, IntPtr mode, IntPtr hwnd, uint flags, IntPtr reserved);
    [StructLayout(LayoutKind.Explicit, Size=220)]
    struct DevMode {
        [FieldOffset(68)] public ushort Size;
        [FieldOffset(72)] public uint Fields;
        [FieldOffset(172)] public uint Width;
        [FieldOffset(176)] public uint Height;
        [FieldOffset(184)] public uint Refresh;
    }
    static void ChooseMode(Source source) {
        SourceName name = new SourceName { Type=1, Size=(uint)Marshal.SizeOf(typeof(SourceName)), Adapter=source.Adapter, Id=source.Id };
        if (DisplayConfigGetDeviceInfo(ref name)!=0) return;
        IntPtr buffer=Marshal.AllocHGlobal(220);
        try {
            DevMode best = new DevMode();
            for (int i=0; ;i++) {
                Marshal.StructureToPtr(new DevMode { Size=220 },buffer,false);
                if (!EnumDisplaySettings(name.Name,i,buffer)) break;
                DevMode m=(DevMode)Marshal.PtrToStructure(buffer,typeof(DevMode));
                if (m.Width>3840 || m.Height>2160 || m.Width*9!=m.Height*16) continue;
                if (m.Width>best.Width || (m.Width==best.Width && m.Refresh>best.Refresh)) best=m;
            }
            if (best.Width!=0) {
                best.Fields=0x80000|0x100000|0x400000;
                Marshal.StructureToPtr(best,buffer,false);
                ChangeDisplaySettingsEx(name.Name,buffer,IntPtr.Zero,0,IntPtr.Zero);
            }
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    static bool IsVirtual(Source source) {
        SourceName name = new SourceName { Type=1, Size=(uint)Marshal.SizeOf(typeof(SourceName)), Adapter=source.Adapter, Id=source.Id };
        if (DisplayConfigGetDeviceInfo(ref name) != 0) return false;
        for (uint i=0; ; ++i) {
            Device dev = new Device { Size=(uint)Marshal.SizeOf(typeof(Device)) };
            if (!EnumDisplayDevices(null,i,ref dev,0)) return false;
            if (String.Equals(dev.Name,name.Name,StringComparison.OrdinalIgnoreCase))
                return dev.Description.IndexOf("USB Mobile Monitor",StringComparison.OrdinalIgnoreCase)>=0;
        }
    }
    static int OwnMonitor() {
        string tool = FlashDisplayDriver.FindTool();
        if (tool == null || !FlashDisplayDriver.IsReady()) return 4;
        if (FlashDisplayDriver.RunTool(tool, "enableidd 1") != 0) return 5;
        try { Console.WriteLine("READY"); Console.Out.Flush(); Console.ReadLine(); }
        finally { FlashDisplayDriver.RunTool(tool, "enableidd 0"); }
        return 0;
    }
    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--monitor") return OwnMonitor();
        if (args.Length == 1 && args[0] == "--install-driver") return FlashDisplayDriver.Install();
        if (args.Length == 2 && args[0] == "--prepare-driver") return FlashDisplayDriver.Prepare(args[1]);
        uint paths, modes;
        if (GetDisplayConfigBufferSizes(2,out paths,out modes)!=0) return 1;
        Path[] original=new Path[paths]; Mode[] settings=new Mode[modes];
        if (QueryDisplayConfig(2,ref paths,original,ref modes,settings,IntPtr.Zero)!=0) return 1;
        Path[] found=Array.FindAll(original, p => (p.Flags&1)!=0 && IsVirtual(p.Source));
        if (found.Length!=1 || paths<2) return 2;
        Path path=found[0];
        path.Source.Mode=path.Target.Mode=UInt32.MaxValue;
        if (SetDisplayConfig(1,new Path[]{path},0,null,0x80|0x20|0x400)!=0) return 3;
        try { ChooseMode(path.Source); Console.WriteLine("READY"); Console.Out.Flush(); Console.ReadLine(); }
        finally {
            if (SetDisplayConfig(paths,original,modes,settings,0x80|0x20|0x400)!=0)
                SetDisplayConfig(0,null,0,null,0x80|0x4);
        }
        return 0;
    }
}
