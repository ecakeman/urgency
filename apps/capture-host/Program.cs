using System.Text.Json;
using System.Text.RegularExpressions;

namespace Urgency.CaptureHost;

internal static partial class Program
{
    private const long MaxSafeInteger = 9_007_199_254_740_991;
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase,
    };

    public static async Task<int> Main(string[] args)
    {
        try
        {
            if (args.Length == 0)
            {
                return UsageError();
            }

            if (string.Equals(args[0], "--list-devices", StringComparison.Ordinal))
            {
                return ListDevices(args[1..]);
            }

            if (string.Equals(args[0], "--verify-format", StringComparison.Ordinal) && args.Length == 1)
            {
                FormatVerification.Run();
                Console.Out.WriteLine("format_conversion=PASS");
                return 0;
            }

            if (!string.Equals(args[0], "run", StringComparison.Ordinal))
            {
                return UsageError();
            }

            var options = ParseRunOptions(args[1..]);
            Console.InputEncoding = new System.Text.UTF8Encoding(false, true);
            Console.OutputEncoding = new System.Text.UTF8Encoding(false, true);
            using var cancellation = new CancellationTokenSource();
            Console.CancelKeyPress += (_, eventArgs) =>
            {
                eventArgs.Cancel = true;
                cancellation.Cancel();
            };

            await using var host = new CaptureHost(options);
            await host.RunAsync(cancellation.Token);
            return 0;
        }
        catch (ArgumentException)
        {
            return UsageError();
        }
        catch (Exception)
        {
            Console.Error.WriteLine("capture_host_failed");
            return 1;
        }
    }

    private static CaptureOptions ParseRunOptions(string[] args)
    {
        var values = ParseArguments(args);
        RejectUnknownOptions(values, "--session-id", "--generation", "--pipe-id", "--source", "--microphone-device", "--system-audio-device");
        var sessionId = Required(values, "--session-id");
        var generationText = Required(values, "--generation");
        var pipeId = Required(values, "--pipe-id");
        var source = values.GetValueOrDefault("--source", "wasapi");
        var microphoneDeviceId = values.GetValueOrDefault("--microphone-device", "default");
        var systemAudioDeviceId = values.GetValueOrDefault("--system-audio-device", "default");

        if (sessionId.Length > 128 || string.IsNullOrWhiteSpace(sessionId) ||
            !long.TryParse(generationText, out var generation) || generation < 0 || generation > MaxSafeInteger ||
            !PipeIdRegex().IsMatch(pipeId) || source is not ("wasapi" or "synthetic" or "synthetic-silence-recovery" or "synthetic-permission-denied" or "synthetic-device-change") ||
            !CaptureProtocol.IsValidDeviceSelector(microphoneDeviceId) ||
            !CaptureProtocol.IsValidDeviceSelector(systemAudioDeviceId))
        {
            throw new ArgumentException("invalid_options");
        }

        return new CaptureOptions(sessionId, generation, pipeId, source, microphoneDeviceId, systemAudioDeviceId);
    }

    private static int ListDevices(string[] args)
    {
        var values = ParseArguments(args);
        RejectUnknownOptions(values, "--route");
        var route = values.GetValueOrDefault("--route", "all");
        if (route is not ("all" or "microphone" or "systemAudio"))
        {
            return UsageError();
        }

        if (!OperatingSystem.IsWindows())
        {
            Console.Error.WriteLine("wasapi_requires_windows");
            return 2;
        }

        object result = route switch
        {
            "microphone" => new DeviceListEnvelope(1, "devices", "microphone", DeviceCatalog.List(InputRoute.Microphone)),
            "systemAudio" => new DeviceListEnvelope(1, "devices", "systemAudio", DeviceCatalog.List(InputRoute.SystemAudio)),
            _ => new DeviceListEnvelope(1, "devices", "all", new DeviceLists(
                DeviceCatalog.List(InputRoute.Microphone), DeviceCatalog.List(InputRoute.SystemAudio))),
        };
        Console.Out.Write(JsonSerializer.Serialize(result, JsonOptions));
        Console.Out.Write('\n');
        Console.Out.Flush();
        return 0;
    }

    private static Dictionary<string, string> ParseArguments(string[] args)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        for (var index = 0; index < args.Length; index++)
        {
            var name = args[index];
            if (!name.StartsWith("--", StringComparison.Ordinal) || index + 1 >= args.Length ||
                !values.TryAdd(name, args[++index]))
            {
                throw new ArgumentException("invalid_options");
            }
        }

        return values;
    }

    private static void RejectUnknownOptions(IReadOnlyDictionary<string, string> values, params string[] allowed)
    {
        var known = allowed.ToHashSet(StringComparer.Ordinal);
        if (values.Keys.Any(key => !known.Contains(key)))
        {
            throw new ArgumentException("unknown_option");
        }
    }

    private static string Required(IReadOnlyDictionary<string, string> values, string key) =>
        values.TryGetValue(key, out var value) ? value : throw new ArgumentException("missing_option");

    private static int UsageError()
    {
        Console.Error.WriteLine("usage: urgency-capture-host run --session-id <id> --generation <n> --pipe-id <32-hex> [--source wasapi|synthetic|synthetic-silence-recovery|synthetic-permission-denied|synthetic-device-change] [--microphone-device default|<id>] [--system-audio-device default|<id>]");
        Console.Error.WriteLine("       urgency-capture-host --list-devices [--route all|microphone|systemAudio]");
        return 2;
    }

    [GeneratedRegex("^[0-9a-f]{32}$", RegexOptions.CultureInvariant)]
    private static partial Regex PipeIdRegex();

    private sealed record DeviceListEnvelope(int FormatVersion, string Type, string Route, object Devices);
    private sealed record DeviceLists(IReadOnlyList<AudioDevice> Microphone, IReadOnlyList<AudioDevice> SystemAudio);
}
