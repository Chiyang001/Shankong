using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal static class FlashDisplayDriver
{
    const string HardwareId = "usbmmidd";
    const int RestartRequired = 3010;
    const int InstallFailed = 10;
    const int ElevationCancelled = 1223;
    const int NoMoreItems = 259;
    const int InsufficientBuffer = 122;
    const uint AllPresentDevices = 0x06;
    const uint HardwareIdProperty = 1;
    const uint DriverStarted = 0x08;
    const uint HasProblem = 0x0400;
    const uint ProblemNeedsRestart = 14;
    const uint ProblemDisabled = 22;

    enum DriverState { Missing, Ready, RestartRequired, Disabled, Unavailable }

    [StructLayout(LayoutKind.Sequential)]
    struct DeviceInfo
    {
        public uint Size;
        public Guid ClassGuid;
        public uint Instance;
        public IntPtr Reserved;
    }

    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr SetupDiGetClassDevs(IntPtr classGuid, string enumerator, IntPtr parent, uint flags);

    [DllImport("setupapi.dll", SetLastError = true)]
    static extern bool SetupDiEnumDeviceInfo(IntPtr devices, uint index, ref DeviceInfo device);

    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool SetupDiGetDeviceRegistryProperty(IntPtr devices, ref DeviceInfo device, uint property,
        out uint type, [Out] byte[] buffer, uint size, out uint required);

    [DllImport("setupapi.dll")]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr devices);

    [DllImport("cfgmgr32.dll")]
    static extern uint CM_Get_DevNode_Status(out uint status, out uint problem, uint instance, uint flags);

    static DriverState GetState()
    {
        // Include unclassified root devices left behind by an incomplete driver installation.
        IntPtr devices = SetupDiGetClassDevs(IntPtr.Zero, "ROOT", IntPtr.Zero, AllPresentDevices);
        if (devices == new IntPtr(-1)) throw new Win32Exception();
        try
        {
            DriverState state = DriverState.Missing;
            byte[] buffer = new byte[1024];
            DeviceInfo device = new DeviceInfo { Size = (uint)Marshal.SizeOf(typeof(DeviceInfo)) };
            for (uint index = 0; SetupDiEnumDeviceInfo(devices, index, ref device); index++)
            {
                uint type, required;
                if (!SetupDiGetDeviceRegistryProperty(devices, ref device, HardwareIdProperty,
                    out type, buffer, (uint)buffer.Length, out required))
                {
                    if (Marshal.GetLastWin32Error() != InsufficientBuffer) continue;
                    buffer = new byte[required];
                    if (!SetupDiGetDeviceRegistryProperty(devices, ref device, HardwareIdProperty,
                        out type, buffer, (uint)buffer.Length, out required)) continue;
                }
                if (!Array.Exists(Encoding.Unicode.GetString(buffer, 0, (int)required).Split('\0'),
                    id => String.Equals(id, HardwareId, StringComparison.OrdinalIgnoreCase))) continue;

                uint status, problem;
                if (CM_Get_DevNode_Status(out status, out problem, device.Instance, 0) == 0)
                {
                    if ((status & (DriverStarted | HasProblem)) == DriverStarted) return DriverState.Ready;
                    if (problem == ProblemNeedsRestart) state = DriverState.RestartRequired;
                    else if (problem == ProblemDisabled && state != DriverState.RestartRequired) state = DriverState.Disabled;
                }
                if (state == DriverState.Missing) state = DriverState.Unavailable;
            }
            if (Marshal.GetLastWin32Error() != NoMoreItems) throw new Win32Exception();
            return state;
        }
        finally { SetupDiDestroyDeviceInfoList(devices); }
    }

    public static bool IsReady()
    {
        try { return GetState() == DriverState.Ready; }
        catch (Win32Exception) { return false; }
    }

    static string BundledTool()
    {
        return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "usbmmidd_v2", "deviceinstaller64.exe");
    }

    public static string FindTool()
    {
        string bundled = BundledTool();
        if (File.Exists(bundled)) return bundled;
        string legacy = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            "Shankong Virtual Display", "usbmmidd_v2", "deviceinstaller64.exe");
        return File.Exists(legacy) ? legacy : null;
    }

    public static int RunTool(string tool, string arguments)
    {
        try
        {
            using (Process process = Process.Start(new ProcessStartInfo(tool, arguments)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                WorkingDirectory = Path.GetDirectoryName(tool)
            }))
            {
                process.BeginOutputReadLine();
                if (process.WaitForExit(30000)) return process.ExitCode;
                process.Kill();
                process.WaitForExit();
                return InstallFailed;
            }
        }
        catch (Win32Exception error) { Console.Error.WriteLine(error.Message); return InstallFailed; }
        catch (InvalidOperationException error) { Console.Error.WriteLine(error.Message); return InstallFailed; }
    }

    public static int Prepare(string installer)
    {
        try
        {
            DriverState state = GetState();
            if (state == DriverState.Ready) return 0;
            if (state == DriverState.RestartRequired) return RestartRequired;
            using (Process process = Process.Start(new ProcessStartInfo(installer, "/S /DRIVERONLY")
            {
                UseShellExecute = true,
                Verb = "runas",
                WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.Windows)
            }))
            {
                process.WaitForExit();
                return process.ExitCode;
            }
        }
        catch (Win32Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return error.NativeErrorCode == ElevationCancelled ? ElevationCancelled : InstallFailed;
        }
    }

    public static int Install()
    {
        if (!IsAdministrator()) return InstallFailed;

        string tool = BundledTool();
        if (!File.Exists(tool)) return InstallFailed;
        try
        {
            using (Mutex mutex = new Mutex(false, @"Global\FlashRemote.VirtualDisplay.Install"))
            {
                try { if (!mutex.WaitOne(60000)) return InstallFailed; }
                catch (AbandonedMutexException) { }
                try
                {
                    DriverState state = GetState();
                    if (state == DriverState.Ready) return 0;
                    if (state == DriverState.RestartRequired) return RestartRequired;

                    string arguments = "updateni usbmmidd.inf " + HardwareId;
                    if (state == DriverState.Missing) arguments = "install usbmmidd.inf " + HardwareId;
                    else if (state == DriverState.Disabled) arguments = "enable " + HardwareId;
                    int result = RunTool(tool, arguments);
                    for (int attempt = 0; attempt < 20; attempt++)
                    {
                        state = GetState();
                        if (state == DriverState.Ready) return 0;
                        if (state == DriverState.RestartRequired || result == 1) return RestartRequired;
                        Thread.Sleep(250);
                    }
                    return InstallFailed;
                }
                finally { mutex.ReleaseMutex(); }
            }
        }
        catch (Win32Exception error) { Console.Error.WriteLine(error.Message); return InstallFailed; }
        catch (UnauthorizedAccessException error) { Console.Error.WriteLine(error.Message); return InstallFailed; }
    }

    public static bool IsAdministrator()
    {
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
        {
            return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        }
    }
}
