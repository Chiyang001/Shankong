using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

internal static class FlashDirectSocket
{
    private const int UnicastInterface = 31;
    private const ushort DnsTypeA = 1;
    private const ushort DnsTypeAAAA = 28;
    private const ulong DnsQueryWireOnly = 0x100;
#if !WIN7
    private static readonly int DnsRecordHeaderSize = Marshal.SizeOf(typeof(DnsRecordHeader));
#endif

    public static int Main(string[] args)
    {
        int port;
        if (args.Length != 2 || Uri.CheckHostName(args[0]) == UriHostNameType.Unknown ||
            !Int32.TryParse(args[1], NumberStyles.None, CultureInfo.InvariantCulture, out port) ||
            port < 1 || port > 65535 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return 1;

        try
        {
            using (Socket socket = Connect(args[0], port))
            {
                if (socket == null) return 2;
                using (var upstream = new NetworkStream(socket))
                {
                    Console.Error.WriteLine("ready");
                    var send = Send(upstream, socket);
                    var receive = upstream.CopyToAsync(Console.OpenStandardOutput());
                    Task.WaitAny(send, receive);
                    if (send.IsFaulted) return 2;
                    receive.GetAwaiter().GetResult();
                    return 0;
                }
            }
        }
        catch (IOException) { return 2; }
        catch (SocketException) { return 2; }
        catch (NetworkInformationException) { return 2; }
    }

    private static async Task Send(Stream upstream, Socket socket)
    {
        await Console.OpenStandardInput().CopyToAsync(upstream).ConfigureAwait(false);
        socket.Shutdown(SocketShutdown.Send);
    }

    private static Socket Connect(string host, int port)
    {
        // Ethernet and Wi-Fi/WWAN can have usable gateways while a tunnel is the system default.
        var links = NetworkInterface.GetAllNetworkInterfaces().Where(link => link.OperationalStatus == OperationalStatus.Up &&
            (link.NetworkInterfaceType == NetworkInterfaceType.Wireless80211 || link.NetworkInterfaceType == NetworkInterfaceType.Ethernet ||
             link.NetworkInterfaceType == NetworkInterfaceType.GigabitEthernet || link.NetworkInterfaceType == NetworkInterfaceType.FastEthernetT ||
             link.NetworkInterfaceType == NetworkInterfaceType.FastEthernetFx || link.NetworkInterfaceType == NetworkInterfaceType.Wwanpp ||
             link.NetworkInterfaceType == NetworkInterfaceType.Wwanpp2));
        var attempts = new List<Task>();
        var winner = new TaskCompletionSource<Socket>();
        using (var deadline = new CancellationTokenSource())
        {
            foreach (NetworkInterface link in links)
            {
                IPInterfaceProperties properties = link.GetIPProperties();
                foreach (AddressFamily family in new[] { AddressFamily.InterNetwork, AddressFamily.InterNetworkV6 })
                {
                    if (!properties.GatewayAddresses.Any(gateway => gateway.Address.AddressFamily == family &&
                        !gateway.Address.Equals(IPAddress.Any) && !gateway.Address.Equals(IPAddress.IPv6Any))) continue;
                    int index;
                    try
                    {
                        index = family == AddressFamily.InterNetwork ? properties.GetIPv4Properties().Index : properties.GetIPv6Properties().Index;
                    }
                    catch (NetworkInformationException) { continue; }
                    CancellationToken token = deadline.Token;
                    attempts.Add(Task.Factory.StartNew(() => ConnectOne(host, port, family, index, token, winner)));
                }
            }
            Task.WaitAny(new[] { winner.Task, Task.WhenAll(attempts) }, 4000);
            deadline.Cancel();
            if (winner.Task.Status == TaskStatus.RanToCompletion) return winner.Task.Result;
            winner.TrySetResult(null);
            return winner.Task.Result;
        }
    }

    private static void ConnectOne(string host, int port, AddressFamily family, int index, CancellationToken token,
        TaskCompletionSource<Socket> winner)
    {
        foreach (IPAddress address in Resolve(host, family, index))
        {
            if (token.IsCancellationRequested) return;
            var socket = new Socket(family, SocketType.Stream, ProtocolType.Tcp);
            bool accepted = false;
            try
            {
                // Winsock takes an IPv4 interface index in network order and an IPv6 index in host order.
                bool ipv4 = family == AddressFamily.InterNetwork;
                socket.SetSocketOption(ipv4 ? SocketOptionLevel.IP : SocketOptionLevel.IPv6, (SocketOptionName)UnicastInterface,
                    ipv4 ? IPAddress.HostToNetworkOrder(index) : index);
                var pending = socket.BeginConnect(address, port, null, null);
                using (WaitHandle handle = pending.AsyncWaitHandle)
                {
                    if (!handle.WaitOne(1500)) continue;
                    socket.EndConnect(pending);
                    socket.NoDelay = true;
                    if (!token.IsCancellationRequested) accepted = winner.TrySetResult(socket);
                }
            }
            catch (SocketException) { }
            finally { if (!accepted) socket.Dispose(); }
            if (accepted) return;
        }
    }

    private static IEnumerable<IPAddress> Resolve(string host, AddressFamily family, int interfaceIndex)
    {
        IPAddress address;
        if (IPAddress.TryParse(host, out address))
        {
            if (address.AddressFamily == family) yield return address;
            yield break;
        }

#if WIN7
        // DnsQueryEx was introduced in Windows 8.
        IPAddress[] addresses;
        try { addresses = Dns.GetHostAddresses(host); }
        catch (SocketException) { yield break; }
        foreach (var item in addresses)
            if (item.AddressFamily == family) yield return item;
#else
        ushort type = family == AddressFamily.InterNetwork ? DnsTypeA : DnsTypeAAAA;
        var request = new DnsQueryRequest { Version = 1, Name = host, Type = type, Options = DnsQueryWireOnly, InterfaceIndex = (uint)interfaceIndex };
        var result = new DnsQueryResult { Version = 1 };
        try
        {
            if (DnsQueryEx(ref request, ref result, IntPtr.Zero) != 0) yield break;
            for (IntPtr record = result.Records; record != IntPtr.Zero; )
            {
                var header = (DnsRecordHeader)Marshal.PtrToStructure(record, typeof(DnsRecordHeader));
                int length = type == DnsTypeA ? 4 : 16;
                if (header.Type == type && header.DataLength == length)
                {
                    var bytes = new byte[length];
                    Marshal.Copy(IntPtr.Add(record, DnsRecordHeaderSize), bytes, 0, length);
                    yield return new IPAddress(bytes);
                }
                record = header.Next;
            }
        }
        finally { if (result.Records != IntPtr.Zero) DnsRecordListFree(result.Records, 1); }
#endif
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DnsQueryRequest
    {
        public uint Version;
        public string Name;
        public ushort Type;
        public ulong Options;
        public IntPtr ServerList;
        public uint InterfaceIndex;
        public IntPtr Callback, Context;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DnsQueryResult
    {
        public uint Version;
        public int Status;
        public ulong Options;
        public IntPtr Records, Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DnsRecordHeader
    {
        public IntPtr Next, Name;
        public ushort Type, DataLength;
        public uint Flags, Ttl, Reserved;
    }

    [DllImport("dnsapi.dll")]
    private static extern int DnsQueryEx(ref DnsQueryRequest request, ref DnsQueryResult result, IntPtr cancel);

    [DllImport("dnsapi.dll")]
    private static extern void DnsRecordListFree(IntPtr records, int kind);
}
