using NAudio.CoreAudioApi;

namespace Urgency.CaptureHost;

internal sealed record AudioDevice(string DeviceId, string Name, string State, bool IsDefault);

internal static class DeviceCatalog
{
    public static IReadOnlyList<AudioDevice> List(InputRoute route)
    {
        EnsureWindows();
        using var enumerator = new MMDeviceEnumerator();
        var flow = FlowFor(route);
        string? defaultId = null;
        try
        {
            using var defaultDevice = enumerator.GetDefaultAudioEndpoint(flow, Role.Multimedia);
            defaultId = defaultDevice.ID;
        }
        catch (Exception exception) when (IsNoDevice(exception))
        {
            // An empty default is represented by IsDefault=false in the returned list.
        }

        var devices = new List<AudioDevice>();
        foreach (var device in enumerator.EnumerateAudioEndPoints(flow, DeviceState.Active))
        {
            using (device)
            {
                devices.Add(new AudioDevice(device.ID, device.FriendlyName, device.State.ToString(),
                    string.Equals(device.ID, defaultId, StringComparison.OrdinalIgnoreCase)));
            }
        }

        return devices;
    }

    public static MMDevice Resolve(MMDeviceEnumerator enumerator, InputRoute route, string selector)
    {
        EnsureWindows();
        MMDevice device;
        try
        {
            device = string.Equals(selector, "default", StringComparison.OrdinalIgnoreCase)
                ? enumerator.GetDefaultAudioEndpoint(FlowFor(route), Role.Multimedia)
                : enumerator.GetDevice(selector);
        }
        catch (UnauthorizedAccessException)
        {
            throw;
        }
        catch (System.Runtime.InteropServices.COMException exception) when (exception.HResult == unchecked((int)0x80070005))
        {
            throw;
        }
        catch (Exception exception) when (exception is ArgumentException or System.Runtime.InteropServices.COMException or InvalidOperationException)
        {
            throw new DeviceUnavailableException("device_missing");
        }

        if (device.State != DeviceState.Active)
        {
            device.Dispose();
            throw new DeviceUnavailableException("device_missing");
        }

        return device;
    }

    public static DataFlow FlowFor(InputRoute route) => route == InputRoute.Microphone
        ? DataFlow.Capture
        : DataFlow.Render;

    public static bool IsNoDevice(Exception exception) =>
        exception is DeviceUnavailableException ||
        exception is UnauthorizedAccessException ||
        exception is System.Runtime.InteropServices.COMException comException &&
        (comException.HResult == unchecked((int)0x80070490) ||
         comException.HResult == unchecked((int)0x80070005) ||
         comException.HResult == unchecked((int)0x8889000A) ||
         comException.HResult == unchecked((int)0x88890004));

    private static void EnsureWindows()
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("WASAPI capture requires Windows");
        }
    }
}

internal sealed class DeviceUnavailableException(string code) : Exception(code);
