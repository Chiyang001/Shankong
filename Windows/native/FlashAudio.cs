using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal static class FlashAudio
{
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class Enumerator { }
    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDevices {
        void EnumAudioEndpoints(int flow, uint mask, out IntPtr collection);
        void GetDefaultAudioEndpoint(int flow, int role, out IDevice device);
    }
    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IDevice {
        void Activate(ref Guid iid, uint context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object client);
    }
    [StructLayout(LayoutKind.Sequential, Pack=2)]
    private struct Format {
        public ushort tag, channels;
        public uint rate, bytesPerSecond;
        public ushort alignment, bits, extra;
    }
    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioClient {
        void Initialize(int mode, uint flags, long duration, long periodicity, ref Format format, IntPtr session);
        void GetBufferSize(out uint frames);
        void GetStreamLatency(out long latency);
        void GetCurrentPadding(out uint frames);
        void IsFormatSupported(int mode, IntPtr format, out IntPtr closest);
        void GetMixFormat(out IntPtr format);
        void GetDevicePeriod(out long period, out long minimum);
        void Start();
        void Stop();
        void Reset();
        void SetEventHandle(IntPtr handle);
        void GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }
    [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ICapture {
        void GetBuffer(out IntPtr data, out uint frames, out uint flags, IntPtr position, IntPtr time);
        void ReleaseBuffer(uint frames);
        void GetNextPacketSize(out uint frames);
    }
    [MTAThread]
    private static int Main() {
        try {
            IDevice device;
            ((IDevices)new Enumerator()).GetDefaultAudioEndpoint(0, 0, out device);
            Guid iid = typeof(IAudioClient).GUID;
            object instance;
            device.Activate(ref iid, 23, IntPtr.Zero, out instance);
            IAudioClient client = (IAudioClient)instance;
            Format format = new Format { tag=1, channels=2, rate=48000, bytesPerSecond=192000, alignment=4, bits=16 };
            // Shared loopback with Windows sample-rate and channel conversion.
            client.Initialize(0, 0x80020000, 1000000, 0, ref format, IntPtr.Zero);
            iid = typeof(ICapture).GUID;
            client.GetService(ref iid, out instance);
            ICapture capture = (ICapture)instance;
            Stream output = Console.OpenStandardOutput();
            client.Start();
            Console.Error.WriteLine("ready");
            // Exit on parent pipe EOF, including while the playback endpoint is silent.
            new Thread(delegate() { Console.OpenStandardInput().ReadByte(); Environment.Exit(0); }) { IsBackground=true }.Start();
            byte[] samples = new byte[192000];
            for (;;) {
                uint frames, flags;
                IntPtr data;
                capture.GetNextPacketSize(out frames);
                if (frames == 0) { Thread.Sleep(8); continue; }
                capture.GetBuffer(out data, out frames, out flags, IntPtr.Zero, IntPtr.Zero);
                int length = checked((int)frames * 4);
                if (length > samples.Length) samples = new byte[length];
                if ((flags & 2) != 0) Array.Clear(samples, 0, length);
                else Marshal.Copy(data, samples, 0, length);
                capture.ReleaseBuffer(frames);
                output.Write(samples, 0, length);
            }
        } catch (Exception error) { Console.Error.WriteLine(error.HResult); return 1; }
    }
}
