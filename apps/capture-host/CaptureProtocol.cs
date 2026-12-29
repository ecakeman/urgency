using System.Text.Json;
using System.Text.Json.Serialization;

namespace Urgency.CaptureHost;

internal enum InputRoute
{
    Microphone,
    SystemAudio,
}

internal static class InputRouteExtensions
{
    public static string ToWireName(this InputRoute route) => route switch
    {
        InputRoute.Microphone => "microphone",
        InputRoute.SystemAudio => "systemAudio",
        _ => throw new ArgumentOutOfRangeException(nameof(route)),
    };

    public static InputRoute ParseWireName(string value) => value switch
    {
        "microphone" => InputRoute.Microphone,
        "systemAudio" => InputRoute.SystemAudio,
        _ => throw new InvalidDataException("invalid_control"),
    };
}

internal sealed record CaptureOptions(
    string SessionId,
    long SessionGeneration,
    string PipeId,
    string Source,
    string MicrophoneDeviceId,
    string SystemAudioDeviceId);

internal sealed record CaptureCommand(InputRoute Route, string Command, string? DeviceId);

internal static class CaptureProtocol
{
    public const int FormatVersion = 1;
    public const int MaxControlLineCharacters = 4_096;
    public const int SampleRateHz = 16_000;
    public const int ChannelCount = 1;
    public const int BitsPerSample = 16;
    public const int FrameDurationMs = 100;
    public const int PcmBytesPerFrame = 3_200;
    public const int FrameHeaderBytes = 24;
    public const int RecordPrefixBytes = 4;
    public const int RecordLength = FrameHeaderBytes + PcmBytesPerFrame;
    public const int WireBytes = RecordPrefixBytes + RecordLength;
    public const int MaxInFlightFrames = 2;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.Never,
    };

    public static string PipeName(string pipeId, InputRoute route) =>
        $"urgency-capture-{pipeId}-{route.ToWireName()}";

    public static async Task<CaptureCommand?> ReadCommandAsync(
        TextReader reader,
        CaptureOptions options,
        CancellationToken cancellationToken)
    {
        var line = await ReadBoundedLineAsync(reader, MaxControlLineCharacters, cancellationToken);
        if (line is null)
        {
            return null;
        }

        if (line.Length == 0 || line.Contains('\r') || line.Contains('\n'))
        {
            throw new InvalidDataException("invalid_control");
        }

        using var document = JsonDocument.Parse(line, new JsonDocumentOptions { MaxDepth = 4 });
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidDataException("invalid_control");
        }

        var properties = root.EnumerateObject().ToArray();
        if (properties.Select(property => property.Name).Distinct(StringComparer.Ordinal).Count() != properties.Length)
        {
            throw new InvalidDataException("invalid_control");
        }

        var type = RequiredString(root, "type");
        if (!string.Equals(type, "command", StringComparison.Ordinal))
        {
            throw new InvalidDataException("invalid_control");
        }

        var command = RequiredString(root, "command");
        var expectedKeys = command == "selectDevice"
            ? new[] { "formatVersion", "sessionId", "sessionGeneration", "inputRoute", "type", "command", "deviceId" }
            : new[] { "formatVersion", "sessionId", "sessionGeneration", "inputRoute", "type", "command" };
        if (!HasExactKeys(properties, expectedKeys))
        {
            throw new InvalidDataException("invalid_control");
        }

        if (!root.TryGetProperty("formatVersion", out var formatVersion) ||
            formatVersion.ValueKind != JsonValueKind.Number ||
            !formatVersion.TryGetInt32(out var parsedVersion) ||
            parsedVersion != FormatVersion)
        {
            throw new InvalidDataException("invalid_control");
        }

        var sessionId = RequiredString(root, "sessionId");
        if (!string.Equals(sessionId, options.SessionId, StringComparison.Ordinal))
        {
            throw new InvalidDataException("session_mismatch");
        }

        if (!root.TryGetProperty("sessionGeneration", out var generation) ||
            generation.ValueKind != JsonValueKind.Number ||
            !generation.TryGetInt64(out var parsedGeneration) ||
            parsedGeneration != options.SessionGeneration)
        {
            throw new InvalidDataException("stale_generation");
        }

        var route = InputRouteExtensions.ParseWireName(RequiredString(root, "inputRoute"));
        if (command is not ("start" or "stop" or "pause" or "resume" or "selectDevice" or "exit"))
        {
            throw new InvalidDataException("invalid_control");
        }

        string? deviceId = null;
        if (command == "selectDevice")
        {
            deviceId = RequiredString(root, "deviceId");
            if (!IsValidDeviceSelector(deviceId))
            {
                throw new InvalidDataException("invalid_control");
            }
        }

        return new CaptureCommand(route, command, deviceId);
    }

    public static void WriteStatus(TextWriter writer, CaptureOptions options, InputRoute route, string status)
    {
        var line = JsonSerializer.Serialize(new StatusEnvelope(
            FormatVersion,
            options.SessionId,
            options.SessionGeneration,
            route.ToWireName(),
            "status",
            status), JsonOptions);
        lock (writer)
        {
            writer.Write(line);
            writer.Write('\n');
            writer.Flush();
        }
    }

    public static void WriteFrameHeader(Span<byte> wire, InputRoute route, long generation, ulong monotonicTimeNs)
    {
        if (wire.Length < WireBytes)
        {
            throw new ArgumentException("Frame buffer is too small", nameof(wire));
        }

        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(wire, RecordLength);
        wire[4] = FormatVersion;
        wire[5] = route == InputRoute.Microphone ? (byte)0 : (byte)1;
        System.Buffers.Binary.BinaryPrimitives.WriteUInt64LittleEndian(wire[6..], (ulong)generation);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt64LittleEndian(wire[14..], monotonicTimeNs);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(wire[22..], SampleRateHz);
        wire[26] = ChannelCount;
        wire[27] = BitsPerSample;
    }

    public static ulong MonotonicTimeNanoseconds()
    {
        var ticks = (ulong)System.Diagnostics.Stopwatch.GetTimestamp();
        return (ulong)(((UInt128)ticks * 1_000_000_000UL) / (ulong)System.Diagnostics.Stopwatch.Frequency);
    }

    public static bool IsValidDeviceSelector(string value) =>
        value.Length is > 0 and <= 512 &&
        !string.IsNullOrWhiteSpace(value) &&
        value.All(character => !char.IsControl(character));

    private static bool HasExactKeys(JsonProperty[] properties, string[] expected)
    {
        if (properties.Length != expected.Length)
        {
            return false;
        }

        var keys = properties.Select(property => property.Name).ToHashSet(StringComparer.Ordinal);
        return expected.All(keys.Contains);
    }

    private static string RequiredString(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String)
        {
            throw new InvalidDataException("invalid_control");
        }

        var result = value.GetString();
        if (string.IsNullOrWhiteSpace(result))
        {
            throw new InvalidDataException("invalid_control");
        }

        return result;
    }

    private static async Task<string?> ReadBoundedLineAsync(TextReader reader, int maxLength, CancellationToken cancellationToken)
    {
        var line = new System.Text.StringBuilder(128);
        var character = new char[1];
        while (true)
        {
            var count = await reader.ReadAsync(character.AsMemory(), cancellationToken);
            if (count == 0)
            {
                return line.Length == 0 ? null : throw new InvalidDataException("invalid_control");
            }

            if (character[0] == '\n')
            {
                return line.ToString();
            }

            if (line.Length >= maxLength)
            {
                throw new InvalidDataException("invalid_control");
            }

            line.Append(character[0]);
        }
    }

    private sealed record StatusEnvelope(
        int FormatVersion,
        string SessionId,
        long SessionGeneration,
        string InputRoute,
        string Type,
        string Status);
}
