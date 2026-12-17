using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Text;
using System.Web.Script.Serialization;

// Win7 ships with PowerShell 2, without Get-NetAdapter, Get-CimInstance or ConvertTo-Json.
internal static class FlashWin7
{
    private static IEnumerable<ManagementBaseObject> Query(string query)
    {
        using (var search = new ManagementObjectSearcher(query))
        using (var rows = search.Get())
            foreach (ManagementBaseObject row in rows)
                using (row) yield return row;
    }

    private static int Prefix(string mask)
    {
        int bits;
        if (int.TryParse(mask, out bits)) return bits;
        IPAddress address;
        if (!IPAddress.TryParse(mask, out address)) return 0;
        var binary = string.Concat(address.GetAddressBytes().Select(b => Convert.ToString(b, 2).PadLeft(8, '0')));
        return binary.Contains("01") ? 0 : binary.TrimEnd('0').Length;
    }

    private static object Networks()
    {
        var active = new HashSet<uint>(Query("SELECT Index FROM Win32_NetworkAdapter WHERE PhysicalAdapter=True AND NetConnectionStatus=2")
            .Select(row => (uint)row["Index"]));
        var results = new List<object>();
        foreach (var row in Query("SELECT Index,IPAddress,IPSubnet FROM Win32_NetworkAdapterConfiguration WHERE IPEnabled=True"))
        {
            var index = (uint)row["Index"];
            if (!active.Contains(index)) continue;
            var addresses = row["IPAddress"] as string[];
            var masks = row["IPSubnet"] as string[];
            if (addresses == null || masks == null) continue;
            for (int i = 0; i < Math.Min(addresses.Length, masks.Length); i++)
                results.Add(new { IPAddress = addresses[i], PrefixLength = Prefix(masks[i]), InterfaceIndex = index });
        }
        return results;
    }

    private static object Details()
    {
        var adapters = Query("SELECT Name,MACAddress,AdapterTypeID,NetConnectionStatus FROM Win32_NetworkAdapter WHERE PhysicalAdapter=True")
            .Select(row => new { name = row["Name"], mac = row["MACAddress"], connected = Convert.ToInt32(row["NetConnectionStatus"]) == 2,
                wired = row["AdapterTypeID"] != null && Convert.ToInt32(row["AdapterTypeID"]) == 0 })
            .OrderByDescending(item => item.connected).ToList();
        var network = adapters.FirstOrDefault();
        var wired = adapters.FirstOrDefault(item => item.wired);
        return new {
            motherboard = Query("SELECT Manufacturer,Product FROM Win32_BaseBoard")
                .Select(row => row["Manufacturer"] + " " + row["Product"]).FirstOrDefault(),
            os = Query("SELECT Caption,OSArchitecture FROM Win32_OperatingSystem")
                .Select(row => row["Caption"] + " " + row["OSArchitecture"]).FirstOrDefault(),
            gpu = string.Join(" / ", Query("SELECT Name FROM Win32_VideoController").Select(row => (string)row["Name"])),
            network = network == null ? null : network.name, networkMac = network == null ? null : network.mac,
            mac = wired == null ? null : wired.mac
        };
    }

    private static object Drives()
    {
        var result = new List<object>();
        foreach (var drive in DriveInfo.GetDrives())
        {
            try
            {
                if (drive.IsReady) result.Add(new { name = drive.Name.Substring(0, 2), dir = true,
                    total = drive.TotalSize, free = drive.AvailableFreeSpace });
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        return result;
    }

    public static int Main(string[] args)
    {
        if (args.Length != 1 || !Console.IsOutputRedirected) return 1;
        try
        {
            object result;
            switch (args[0])
            {
                case "networks": result = Networks(); break;
                case "details": result = Details(); break;
                case "drives": result = Drives(); break;
                default: return 1;
            }
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.Write(new JavaScriptSerializer().Serialize(result));
            return 0;
        }
        catch (Exception) { return 2; }
    }
}
