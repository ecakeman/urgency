using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using System.Security.Principal;

namespace Urgency.CaptureHostHarness;

internal static class Program
{
    private const int FrameRecordLength = 3_224;
    private const int FrameWireLength = 3_228;
    private const int FrameDurationMs = 100;
    private const int SamplesPerFrame = 1_600;
    private const long MaxSafeInteger = 9_007_199_254_740_991;

    public static async Task<int> Main(string[] args)
    {
        try
        {
            if (!OperatingSystem.IsWindows())
            {
                throw new InvalidOperationException("windows_required");
            }

            var mode = args[0];
            var hostPath = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../apps/capture-host/artifacts/win-x64/urgency-capture-host.exe"));
            if (!File.Exists(hostPath))
            {
                throw new FileNotFoundException("capture_host_missing");
            }

            if (mode == "--self-test" && args.Length == 1)
            {
                await RunFormatVerificationAsync(hostPath);
                await RunDeviceEnumerationAsync(hostPath);
                await RunIndependentControlsAsync(hostPath);
                await RunUnconnectedAndStaleControlAsync(hostPath);
                await RunSlowConsumerAsync(hostPath);
                await RunSyntheticStateInjectionAsync(hostPath);
                await RunInvalidDeviceRestartAsync(hostPath);
                await RunControlEofAsync(hostPath);
                await RunForcedProcessRestartAsync(hostPath);
                Console.WriteLine("self_test=PASS device_enumeration=PASS format_conversion=PASS current_user_pipes=PASS independent_controls=PASS unconnected_route=PASS stale_control=PASS slow_lane_isolation=PASS silence_recovery=PASS permission_injection=PASS device_change_injection=PASS invalid_device=PASS restart_generation=PASS control_eof=PASS process_failure_restart=PASS");
                return 0;
            }

            if (mode == "--sustain" && args.Length == 2 && int.TryParse(args[1], out var seconds) && seconds > 0)
            {
                await RunSustainedAsync(hostPath, seconds);
                return 0;
            }

            throw new ArgumentException("usage: CaptureHostHarness.exe --self-test | --sustain <seconds>");
        }
        catch (Exception exception)
        {
            if (exception is InvalidOperationException or TimeoutException)
            {
                Console.Error.WriteLine($"harness_detail={exception.Message}");
            }
            if (exception is InvalidDataException)
            {
                Console.Error.WriteLine($"contract_error={exception.Message}");
            }
            Console.Error.WriteLine($"harness_failed={SafeErrorCode(exception)}");
            return 1;
        }
    }

    private static async Task RunSlowConsumerAsync(string hostPath)
    {
        await using var host = await HostProcess.StartAsync(hostPath, "synthetic", 1, "default", "default");
        await host.SendCommandAsync("microphone", "start");
        await host.SendCommandAsync("systemAudio", "start");
        await host.WaitForStatusAsync("microphone", "capturing", TimeSpan.FromSeconds(5));
        await host.WaitForStatusAsync("systemAudio", "capturing", TimeSpan.FromSeconds(5));

        var systemFrames = 0;
        using var readerCancellation = new CancellationTokenSource();
        var systemReader = ReadFramesForeverAsync(host.SystemPipe, "systemAudio", host.Generation, () => Interlocked.Increment(ref systemFrames), readerCancellation.Token, expectedFrequency: 880);
        await host.WaitForStatusAsync("microphone", "transport_overrun", TimeSpan.FromSeconds(5));
        var deadline = Stopwatch.StartNew();
        while (Volatile.Read(ref systemFrames) < 8 && deadline.Elapsed < TimeSpan.FromSeconds(5))
        {
            await Task.Delay(25);
        }
        if (Volatile.Read(ref systemFrames) < 8 || host.HasStatus("systemAudio", "transport_overrun"))
        {
            throw new InvalidOperationException($"route_isolation_failed_mic={host.HasStatus("microphone", "transport_overrun")}_systemFrames={Volatile.Read(ref systemFrames)}_systemOverrun={host.HasStatus("systemAudio", "transport_overrun")}");
        }

        readerCancellation.Cancel();
        await IgnoreCancellationAsync(systemReader);
        await host.ExitAsync();
    }

    private static async Task RunIndependentControlsAsync(string hostPath)
    {
        await using var host = await HostProcess.StartAsync(hostPath, "synthetic", 2, "default", "default");
        using var readerCancellation = new CancellationTokenSource();
        var microphoneFrames = 0;
        var systemFrames = 0;
        var microphoneReader = ReadFramesForeverAsync(host.MicrophonePipe, "microphone", host.Generation, () => Interlocked.Increment(ref microphoneFrames), readerCancellation.Token, expectedFrequency: 440);
        var systemReader = ReadFramesForeverAsync(host.SystemPipe, "systemAudio", host.Generation, () => Interlocked.Increment(ref systemFrames), readerCancellation.Token, expectedFrequency: 880);
        await host.SendCommandAsync("microphone", "start");
        await host.SendCommandAsync("systemAudio", "start");
        await WaitForFrameCountAsync(() => Volatile.Read(ref microphoneFrames), 3, TimeSpan.FromSeconds(5));
        await WaitForFrameCountAsync(() => Volatile.Read(ref systemFrames), 3, TimeSpan.FromSeconds(5));

        await host.SendCommandAsync("microphone", "pause");
        await host.WaitForStatusAsync("microphone", "stopped", TimeSpan.FromSeconds(3));
        var microphoneAtPause = Volatile.Read(ref microphoneFrames);
        var systemAtPause = Volatile.Read(ref systemFrames);
        await WaitForFrameCountAsync(() => Volatile.Read(ref systemFrames), systemAtPause + 4, TimeSpan.FromSeconds(5));
        await Task.Delay(300);
        var settledMicrophoneCount = Volatile.Read(ref microphoneFrames);
        await Task.Delay(300);
        if (Volatile.Read(ref microphoneFrames) != settledMicrophoneCount || settledMicrophoneCount > microphoneAtPause + 2)
        {
            throw new InvalidOperationException("paused_route_kept_sending");
        }

        await host.SendCommandAsync("microphone", "resume");
        await WaitForFrameCountAsync(() => Volatile.Read(ref microphoneFrames), settledMicrophoneCount + 3, TimeSpan.FromSeconds(5));
        await host.SendCommandAsync("systemAudio", "stop");
        await host.WaitForStatusAsync("systemAudio", "stopped", TimeSpan.FromSeconds(3));
        var microphoneAfterResume = Volatile.Read(ref microphoneFrames);
        await WaitForFrameCountAsync(() => Volatile.Read(ref microphoneFrames), microphoneAfterResume + 3, TimeSpan.FromSeconds(5));

        await host.SendCommandAsync("microphone", "selectDevice", "synthetic-device-selected");
        var microphoneAfterSelection = Volatile.Read(ref microphoneFrames);
        await WaitForFrameCountAsync(() => Volatile.Read(ref microphoneFrames), microphoneAfterSelection + 3, TimeSpan.FromSeconds(5));
        readerCancellation.Cancel();
        await IgnoreCancellationAsync(microphoneReader);
        await IgnoreCancellationAsync(systemReader);
        await host.ExitAsync();
    }

    private static async Task RunUnconnectedAndStaleControlAsync(string hostPath)
    {
        await using var host = await HostProcess.StartAsync(
            hostPath,
            "synthetic",
            101,
            "default",
            "default",
            connectSystemAudio: false);
        using var cancellation = new CancellationTokenSource();
        var microphoneFrames = 0;
        var microphoneReader = ReadFramesForeverAsync(
            host.MicrophonePipe,
            "microphone",
            host.Generation,
            () => Interlocked.Increment(ref microphoneFrames),
            cancellation.Token,
            expectedFrequency: 440);

        await host.SendCommandAsync("microphone", "start");
        await WaitForFrameCountAsync(() => Volatile.Read(ref microphoneFrames), 3, TimeSpan.FromSeconds(3));
        var beforeStaleExit = Volatile.Read(ref microphoneFrames);
        await host.SendCommandAsync(
            "microphone",
            "exit",
            generationOverride: host.Generation - 1);
        await WaitForFrameCountAsync(
            () => Volatile.Read(ref microphoneFrames),
            beforeStaleExit + 2,
            TimeSpan.FromSeconds(2));
        if (host.Process.HasExited)
        {
            throw new InvalidOperationException("stale_generation_exit_closed_host");
        }

        await host.SendCommandAsync("systemAudio", "start");
        await host.WaitForStatusAsync("systemAudio", "fault", TimeSpan.FromSeconds(2));
        await Task.Delay(600);
        if (host.HasStatus("systemAudio", "silent"))
        {
            throw new InvalidOperationException("unconnected_route_reported_silent");
        }

        var beforeCurrentPause = Volatile.Read(ref microphoneFrames);
        await host.SendCommandAsync("microphone", "pause", generationOverride: host.Generation - 1);
        await Task.Delay(300);
        if (Volatile.Read(ref microphoneFrames) <= beforeCurrentPause)
        {
            throw new InvalidOperationException("stale_generation_pause_changed_route");
        }

        cancellation.Cancel();
        await IgnoreCancellationAsync(microphoneReader);
        host.CloseControlInput();
        await host.WaitForExitAsync(TimeSpan.FromSeconds(2));
        if (host.HasStatus("microphone", "transport_overrun"))
        {
            throw new InvalidOperationException("stale_control_cleanup_reported_overrun");
        }
    }

    private static async Task WaitForFrameCountAsync(Func<int> readCount, int target, TimeSpan timeout)
    {
        var stopwatch = Stopwatch.StartNew();
        while (readCount() < target)
        {
            if (stopwatch.Elapsed >= timeout)
            {
                throw new TimeoutException("frame_count_timeout");
            }

            await Task.Delay(20);
        }
    }

    private static async Task RunFormatVerificationAsync(string hostPath)
    {
        var startInfo = new ProcessStartInfo(hostPath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = Path.GetDirectoryName(hostPath)!,
        };
        startInfo.ArgumentList.Add("--verify-format");
        using var process = Process.Start(startInfo) ?? throw new InvalidOperationException("format_verifier_start_failed");
        var outputTask = process.StandardOutput.ReadToEndAsync();
        _ = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
        var output = await outputTask;
        if (process.ExitCode != 0 || !output.Contains("format_conversion=PASS", StringComparison.Ordinal))
        {
            throw new InvalidOperationException("format_conversion_failed");
        }
    }

    private static async Task RunDeviceEnumerationAsync(string hostPath)
    {
        var startInfo = new ProcessStartInfo(hostPath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = Path.GetDirectoryName(hostPath)!,
        };
        startInfo.ArgumentList.Add("--list-devices");
        startInfo.ArgumentList.Add("--route");
        startInfo.ArgumentList.Add("all");
        using var process = Process.Start(startInfo) ?? throw new InvalidOperationException("device_list_start_failed");
        var outputTask = process.StandardOutput.ReadToEndAsync();
        _ = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
        var output = await outputTask;
        using var document = JsonDocument.Parse(output);
        var root = document.RootElement;
        if (process.ExitCode != 0 || root.GetProperty("type").GetString() != "devices" ||
            root.GetProperty("route").GetString() != "all" ||
            !root.GetProperty("devices").TryGetProperty("microphone", out _) ||
            !root.GetProperty("devices").TryGetProperty("systemAudio", out _))
        {
            throw new InvalidOperationException("device_enumeration_failed");
        }
    }

    private static async Task RunInvalidDeviceRestartAsync(string hostPath)
    {
        await using (var invalid = await HostProcess.StartAsync(
            hostPath,
            "wasapi",
            4,
            "urgency-invalid-microphone-device",
            "urgency-invalid-system-device"))
        {
            await invalid.SendCommandAsync("microphone", "start");
            await invalid.SendCommandAsync("systemAudio", "start");
            await invalid.WaitForStatusAsync("microphone", "device_missing", TimeSpan.FromSeconds(5));
            await invalid.WaitForStatusAsync("systemAudio", "device_missing", TimeSpan.FromSeconds(5));
            await invalid.ExitAsync();
        }

        await using var restarted = await HostProcess.StartAsync(hostPath, "synthetic", 5, "default", "default");
        await restarted.SendCommandAsync("microphone", "start");
        await restarted.SendCommandAsync("systemAudio", "start");
        var microphoneTask = ReadFramesUntilAsync(restarted.MicrophonePipe, "microphone", restarted.Generation, 3, null, CancellationToken.None);
        var systemTask = ReadFramesUntilAsync(restarted.SystemPipe, "systemAudio", restarted.Generation, 3, null, CancellationToken.None);
        await Task.WhenAll(microphoneTask, systemTask).WaitAsync(TimeSpan.FromSeconds(5));
        await restarted.ExitAsync();
    }

    private static async Task RunSyntheticStateInjectionAsync(string hostPath)
    {
        await using (var silence = await HostProcess.StartAsync(hostPath, "synthetic-silence-recovery", 20, "default", "default"))
        {
            using var cancellation = new CancellationTokenSource();
            var systemFrames = 0;
            var microphoneFrames = 0;
            var microphoneReader = ReadFramesForeverAsync(silence.MicrophonePipe, "microphone", silence.Generation, () => Interlocked.Increment(ref microphoneFrames), cancellation.Token, expectedFrequency: 440);
            var systemReader = ReadFramesForeverAsync(silence.SystemPipe, "systemAudio", silence.Generation, () => Interlocked.Increment(ref systemFrames), cancellation.Token, expectedFrequency: 880);
            await silence.SendCommandAsync("microphone", "start");
            await silence.SendCommandAsync("systemAudio", "start");
            await silence.WaitForStatusSequenceAsync("microphone", new[] { "capturing", "silent", "capturing" }, TimeSpan.FromSeconds(5));
            await WaitForFrameCountAsync(() => Volatile.Read(ref systemFrames), 12, TimeSpan.FromSeconds(5));
            await WaitForFrameCountAsync(() => Volatile.Read(ref microphoneFrames), 4, TimeSpan.FromSeconds(5));
            if (silence.HasStatus("microphone", "transport_overrun") || silence.HasStatus("systemAudio", "transport_overrun"))
            {
                throw new InvalidOperationException("silence_recovery_route_overrun");
            }
            cancellation.Cancel();
            await IgnoreCancellationAsync(microphoneReader);
            await IgnoreCancellationAsync(systemReader);
            await silence.ExitAsync();
        }

        await using (var permission = await HostProcess.StartAsync(hostPath, "synthetic-permission-denied", 21, "default", "default"))
        {
            using var cancellation = new CancellationTokenSource();
            var systemFrames = 0;
            var systemReader = ReadFramesForeverAsync(permission.SystemPipe, "systemAudio", permission.Generation, () => Interlocked.Increment(ref systemFrames), cancellation.Token, expectedFrequency: 880);
            await permission.SendCommandAsync("microphone", "start");
            await permission.SendCommandAsync("systemAudio", "start");
            await permission.WaitForStatusAsync("microphone", "permission_denied", TimeSpan.FromSeconds(5));
            await WaitForFrameCountAsync(() => Volatile.Read(ref systemFrames), 8, TimeSpan.FromSeconds(5));
            if (permission.HasStatus("systemAudio", "permission_denied") || permission.HasStatus("systemAudio", "transport_overrun"))
            {
                throw new InvalidOperationException("permission_injection_crossed_routes");
            }
            cancellation.Cancel();
            await IgnoreCancellationAsync(systemReader);
            await permission.ExitAsync();
        }

        await using (var deviceChange = await HostProcess.StartAsync(hostPath, "synthetic-device-change", 22, "default", "default"))
        {
            using var cancellation = new CancellationTokenSource();
            var systemFrames = 0;
            var microphoneFrames = 0;
            var microphoneReader = ReadFramesForeverAsync(deviceChange.MicrophonePipe, "microphone", deviceChange.Generation, () => Interlocked.Increment(ref microphoneFrames), cancellation.Token, expectedFrequency: 440);
            var systemReader = ReadFramesForeverAsync(deviceChange.SystemPipe, "systemAudio", deviceChange.Generation, () => Interlocked.Increment(ref systemFrames), cancellation.Token, expectedFrequency: 880);
            await deviceChange.SendCommandAsync("microphone", "start");
            await deviceChange.SendCommandAsync("systemAudio", "start");
            await deviceChange.WaitForStatusAsync("microphone", "device_changed", TimeSpan.FromSeconds(5));
            await WaitForFrameCountAsync(() => Volatile.Read(ref systemFrames), 8, TimeSpan.FromSeconds(5));
            if (deviceChange.HasStatus("systemAudio", "device_changed") || deviceChange.HasStatus("systemAudio", "transport_overrun"))
            {
                throw new InvalidOperationException("device_change_injection_crossed_routes");
            }
            cancellation.Cancel();
            await IgnoreCancellationAsync(microphoneReader);
            await IgnoreCancellationAsync(systemReader);
            await deviceChange.ExitAsync();
        }
    }

    private static async Task RunControlEofAsync(string hostPath)
    {
        await using var host = await HostProcess.StartAsync(hostPath, "synthetic", 7, "default", "default");
        await host.SendCommandAsync("microphone", "start");
        await ReadFramesUntilAsync(host.MicrophonePipe, "microphone", host.Generation, 2, null, CancellationToken.None);
        host.CloseControlInput();
        await host.WaitForExitAsync(TimeSpan.FromSeconds(5));
        if (!host.Process.HasExited)
        {
            throw new InvalidOperationException("control_eof_did_not_stop_process");
        }
        if (host.HasStatus("microphone", "transport_overrun") || host.HasStatus("systemAudio", "transport_overrun"))
        {
            throw new InvalidOperationException("control_eof_reported_overrun");
        }
    }

    private static async Task RunForcedProcessRestartAsync(string hostPath)
    {
        await using (var failed = await HostProcess.StartAsync(hostPath, "synthetic", 8, "default", "default"))
        {
            await failed.SendCommandAsync("microphone", "start");
            await failed.SendCommandAsync("systemAudio", "start");
            await ReadFramesUntilAsync(failed.MicrophonePipe, "microphone", failed.Generation, 2, null, CancellationToken.None);
            await failed.KillAndWaitAsync(TimeSpan.FromSeconds(5));
        }

        await using var restarted = await HostProcess.StartAsync(hostPath, "synthetic", 9, "default", "default");
        await restarted.SendCommandAsync("microphone", "start");
        await ReadFramesUntilAsync(restarted.MicrophonePipe, "microphone", restarted.Generation, 2, null, CancellationToken.None);
        await restarted.ExitAsync();
    }

    private static async Task RunSustainedAsync(string hostPath, int durationSeconds)
    {
        await using var host = await HostProcess.StartAsync(hostPath, "synthetic", 12, "default", "default");
        await host.SendCommandAsync("microphone", "start");
        await host.SendCommandAsync("systemAudio", "start");
        await host.WaitForStatusAsync("microphone", "capturing", TimeSpan.FromSeconds(5));
        await host.WaitForStatusAsync("systemAudio", "capturing", TimeSpan.FromSeconds(5));

        using var readCancellation = new CancellationTokenSource();
        long microphoneFrames = 0;
        long systemFrames = 0;
        var microphoneReader = ReadFramesForeverAsync(host.MicrophonePipe, "microphone", host.Generation, () => Interlocked.Increment(ref microphoneFrames), readCancellation.Token, expectedFrequency: 440);
        var systemReader = ReadFramesForeverAsync(host.SystemPipe, "systemAudio", host.Generation, () => Interlocked.Increment(ref systemFrames), readCancellation.Token, expectedFrequency: 880);

        var process = host.Process;
        process.Refresh();
        var startPrivate = process.PrivateMemorySize64;
        var startWorkingSet = process.WorkingSet64;
        var peakPrivate = startPrivate;
        var peakWorkingSet = startWorkingSet;
        var startCpu = process.TotalProcessorTime;
        var stopwatch = Stopwatch.StartNew();
        while (stopwatch.Elapsed < TimeSpan.FromSeconds(durationSeconds))
        {
            await Task.Delay(TimeSpan.FromSeconds(Math.Min(5, durationSeconds)));
            if (process.HasExited)
            {
                throw new InvalidOperationException("capture_host_exited_during_sustain");
            }

            process.Refresh();
            peakPrivate = Math.Max(peakPrivate, process.PrivateMemorySize64);
            peakWorkingSet = Math.Max(peakWorkingSet, process.WorkingSet64);
            if (host.HasStatus("microphone", "transport_overrun") || host.HasStatus("systemAudio", "transport_overrun"))
            {
                throw new InvalidOperationException($"sustained_run_overrun_mic={host.HasStatus("microphone", "transport_overrun")}_system={host.HasStatus("systemAudio", "transport_overrun")}_micFrames={Volatile.Read(ref microphoneFrames)}_systemFrames={Volatile.Read(ref systemFrames)}_micReader={microphoneReader.Exception?.GetBaseException().Message ?? "ok"}_systemReader={systemReader.Exception?.GetBaseException().Message ?? "ok"}_seconds={stopwatch.Elapsed.TotalSeconds:F1}");
            }
        }

        stopwatch.Stop();
        process.Refresh();
        var endPrivate = process.PrivateMemorySize64;
        var endWorkingSet = process.WorkingSet64;
        var cpuMs = (process.TotalProcessorTime - startCpu).TotalMilliseconds;
        readCancellation.Cancel();
        await IgnoreCancellationAsync(microphoneReader);
        await IgnoreCancellationAsync(systemReader);
        await host.ExitAsync();

        var expectedFrames = stopwatch.Elapsed.TotalSeconds * 1_000.0 / FrameDurationMs;
        var minimumFrames = (long)Math.Floor(expectedFrames * 0.97);
        var maximumFrames = (long)Math.Ceiling(expectedFrames * 1.03);
        if (microphoneFrames < minimumFrames || systemFrames < minimumFrames ||
            microphoneFrames > maximumFrames || systemFrames > maximumFrames)
        {
            throw new InvalidOperationException($"sustained_frame_rate_out_of_bounds_expected={expectedFrames:F1}_range={minimumFrames}-{maximumFrames}_mic={microphoneFrames}_system={systemFrames}");
        }

        var summary = new
        {
            result = "PASS",
            source = "synthetic",
            durationSeconds = Math.Round(stopwatch.Elapsed.TotalSeconds, 3),
            microphoneFrames,
            systemAudioFrames = systemFrames,
            expectedFramesPerRoute = Math.Round(expectedFrames, 3),
            acceptedFrameRangePerRoute = new { minimum = minimumFrames, maximum = maximumFrames },
            microphoneFramesPerSecond = Math.Round(microphoneFrames / stopwatch.Elapsed.TotalSeconds, 3),
            systemAudioFramesPerSecond = Math.Round(systemFrames / stopwatch.Elapsed.TotalSeconds, 3),
            privateBytesStart = startPrivate,
            privateBytesPeak = peakPrivate,
            privateBytesEnd = endPrivate,
            privateBytesPeakDelta = peakPrivate - startPrivate,
            privateBytesEndDelta = endPrivate - startPrivate,
            workingSetStart = startWorkingSet,
            workingSetPeak = peakWorkingSet,
            workingSetEnd = endWorkingSet,
            workingSetEndDelta = endWorkingSet - startWorkingSet,
            captureHostCpuMs = Math.Round(cpuMs, 3),
            overrun = false,
        };
        Console.WriteLine(JsonSerializer.Serialize(summary));
    }

    private static async Task ReadFramesUntilAsync(
        NamedPipeClientStream pipe,
        string? expectedRoute,
        long expectedGeneration,
        int count,
        Action? onFrame,
        CancellationToken cancellationToken,
        double? expectedFrequency = null)
    {
        for (var index = 0; index < count; index++)
        {
            var frame = await ReadFrameAsync(pipe, expectedRoute, expectedGeneration, cancellationToken, expectedFrequency).WaitAsync(TimeSpan.FromSeconds(5));
            if (frame is null)
            {
                throw new InvalidOperationException("pipe_closed_before_frame");
            }

            onFrame?.Invoke();
        }
    }

    private static async Task ReadFramesForeverAsync(
        NamedPipeClientStream pipe,
        string expectedRoute,
        long expectedGeneration,
        Action onFrame,
        CancellationToken cancellationToken,
        double? expectedFrequency = null)
    {
        ulong? lastTimestamp = null;
        while (!cancellationToken.IsCancellationRequested)
        {
            var timestamp = await ReadFrameAsync(pipe, expectedRoute, expectedGeneration, cancellationToken, expectedFrequency);
            if (timestamp is null)
            {
                return;
            }
            if (lastTimestamp.HasValue && timestamp.Value <= lastTimestamp.Value)
            {
                throw new InvalidDataException($"frame_timestamp_not_strictly_monotonic_route={expectedRoute}");
            }

            lastTimestamp = timestamp.Value;
            onFrame();
        }
    }

    private static async Task<ulong?> ReadFrameAsync(
        Stream pipe,
        string? expectedRoute,
        long expectedGeneration,
        CancellationToken cancellationToken,
        double? expectedFrequency = null)
    {
        var prefix = new byte[4];
        var prefixRead = await ReadExactlyOrEofAsync(pipe, prefix, cancellationToken);
        if (!prefixRead)
        {
            return null;
        }

        if (BinaryPrimitives.ReadUInt32LittleEndian(prefix) != FrameRecordLength)
        {
            throw new InvalidDataException("frame_length_invalid");
        }

        var record = new byte[FrameRecordLength];
        await ReadExactlyAsync(pipe, record, cancellationToken);
        if (record[0] != 1 || (expectedRoute is not null && record[1] != (expectedRoute == "microphone" ? 0 : 1)) ||
            BinaryPrimitives.ReadUInt64LittleEndian(record.AsSpan(2, 8)) != (ulong)expectedGeneration ||
            BinaryPrimitives.ReadUInt64LittleEndian(record.AsSpan(2, 8)) > MaxSafeInteger ||
            BinaryPrimitives.ReadUInt32LittleEndian(record.AsSpan(18, 4)) != 16_000 ||
            record[22] != 1 || record[23] != 16)
        {
            throw new InvalidDataException($"frame_header_invalid_expectedRoute={expectedRoute ?? "any"}_v={record[0]}_route={record[1]}_generation={BinaryPrimitives.ReadUInt64LittleEndian(record.AsSpan(2, 8))}_expected={expectedGeneration}_rate={BinaryPrimitives.ReadUInt32LittleEndian(record.AsSpan(18, 4))}_channels={record[22]}_bits={record[23]}");
        }

        var anySignal = false;
        for (var offset = 24; offset < record.Length; offset += 2)
        {
            if (BinaryPrimitives.ReadInt16LittleEndian(record.AsSpan(offset, 2)) != 0)
            {
                anySignal = true;
                break;
            }
        }

        if (!anySignal)
        {
            throw new InvalidDataException("synthetic_frame_was_silent");
        }

        if (expectedFrequency.HasValue)
        {
            var magnitude440 = FrequencyMagnitude(record, 440.0);
            var magnitude880 = FrequencyMagnitude(record, 880.0);
            var expectedMagnitude = expectedFrequency.Value == 440.0 ? magnitude440 : magnitude880;
            var otherMagnitude = expectedFrequency.Value == 440.0 ? magnitude880 : magnitude440;
            if (expectedMagnitude <= otherMagnitude * 1.2)
            {
                throw new InvalidDataException($"synthetic_frequency_mismatch_expected={expectedFrequency.Value:F0}_m440={magnitude440:F0}_m880={magnitude880:F0}");
            }
        }

        return BinaryPrimitives.ReadUInt64LittleEndian(record.AsSpan(10, 8));
    }

    private static double FrequencyMagnitude(byte[] record, double frequency)
    {
        double sine = 0;
        double cosine = 0;
        for (var sampleIndex = 0; sampleIndex < SamplesPerFrame; sampleIndex++)
        {
            var sample = BinaryPrimitives.ReadInt16LittleEndian(record.AsSpan(24 + sampleIndex * 2, 2));
            var phase = 2.0 * Math.PI * frequency * sampleIndex / 16_000.0;
            sine += sample * Math.Sin(phase);
            cosine += sample * Math.Cos(phase);
        }

        return Math.Sqrt(sine * sine + cosine * cosine);
    }

    private static async Task<bool> ReadExactlyOrEofAsync(Stream stream, byte[] buffer, CancellationToken cancellationToken)
    {
        var offset = 0;
        while (offset < buffer.Length)
        {
            var read = await stream.ReadAsync(buffer.AsMemory(offset), cancellationToken);
            if (read == 0)
            {
                return offset == 0;
            }

            offset += read;
        }

        return true;
    }

    private static async Task ReadExactlyAsync(Stream stream, byte[] buffer, CancellationToken cancellationToken)
    {
        var offset = 0;
        while (offset < buffer.Length)
        {
            var read = await stream.ReadAsync(buffer.AsMemory(offset), cancellationToken);
            if (read == 0)
            {
                throw new EndOfStreamException("partial_capture_frame");
            }

            offset += read;
        }
    }

    private static async Task IgnoreCancellationAsync(Task task)
    {
        try
        {
            await task;
        }
        catch (OperationCanceledException)
        {
        }
        catch (IOException)
        {
        }
    }

    private static string SafeErrorCode(Exception exception) => exception switch
    {
        ArgumentException => "usage",
        FileNotFoundException => "capture_host_missing",
        TimeoutException => "timeout",
        EndOfStreamException => "partial_frame",
        InvalidDataException => "contract_mismatch",
        InvalidOperationException => "verification_failed",
        _ => "unexpected",
    };

    private sealed class HostProcess : IAsyncDisposable
    {
        private readonly Process _process;
        private readonly CancellationTokenSource _statusReaderLifetime = new();
        private readonly Task _statusReaderTask;
        private readonly Task<string> _stderrTask;
        private readonly ConcurrentQueue<(string Route, string Status)> _statuses = new();
        private readonly SemaphoreSlim _statusSignal = new(0);
        private bool _controlClosed;

        private HostProcess(Process process, NamedPipeClientStream microphonePipe, NamedPipeClientStream systemPipe, string sessionId, long generation)
        {
            _process = process;
            MicrophonePipe = microphonePipe;
            SystemPipe = systemPipe;
            _sessionId = sessionId;
            _generation = generation;
            _stderrTask = process.StandardError.ReadToEndAsync();
            _statusReaderTask = ReadStatusesAsync(_statusReaderLifetime.Token);
        }

        public Process Process => _process;
        public long Generation => _generation;
        public NamedPipeClientStream MicrophonePipe { get; }
        public NamedPipeClientStream SystemPipe { get; }

        public static async Task<HostProcess> StartAsync(
            string hostPath,
            string source,
            long generation,
            string microphoneDevice,
            string systemDevice,
            bool connectSystemAudio = true)
        {
            var sessionId = Guid.NewGuid().ToString("N");
            var pipeId = Guid.NewGuid().ToString("N");
            var startInfo = new ProcessStartInfo(hostPath)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardInputEncoding = new UTF8Encoding(false),
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = new UTF8Encoding(false),
                WorkingDirectory = Path.GetDirectoryName(hostPath)!,
            };
            startInfo.ArgumentList.Add("run");
            startInfo.ArgumentList.Add("--session-id");
            startInfo.ArgumentList.Add(sessionId);
            startInfo.ArgumentList.Add("--generation");
            startInfo.ArgumentList.Add(generation.ToString(System.Globalization.CultureInfo.InvariantCulture));
            startInfo.ArgumentList.Add("--pipe-id");
            startInfo.ArgumentList.Add(pipeId);
            startInfo.ArgumentList.Add("--source");
            startInfo.ArgumentList.Add(source);
            startInfo.ArgumentList.Add("--microphone-device");
            startInfo.ArgumentList.Add(microphoneDevice);
            startInfo.ArgumentList.Add("--system-audio-device");
            startInfo.ArgumentList.Add(systemDevice);

            var process = Process.Start(startInfo) ?? throw new InvalidOperationException("capture_host_start_failed");
            var microphonePipe = new NamedPipeClientStream(".", PipeName(pipeId, "microphone"), PipeDirection.In, PipeOptions.Asynchronous);
            var systemPipe = new NamedPipeClientStream(".", PipeName(pipeId, "systemAudio"), PipeDirection.In, PipeOptions.Asynchronous);
            using var connectTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            try
            {
                var connectTasks = new List<Task> { microphonePipe.ConnectAsync(connectTimeout.Token) };
                if (connectSystemAudio)
                {
                    connectTasks.Add(systemPipe.ConnectAsync(connectTimeout.Token));
                }

                await Task.WhenAll(connectTasks);
            }
            catch
            {
                microphonePipe.Dispose();
                systemPipe.Dispose();
                if (!process.HasExited)
                {
                    process.Kill(true);
                }

                process.Dispose();
                throw new TimeoutException("pipe_connect_failed");
            }

            var host = new HostProcess(process, microphonePipe, systemPipe, sessionId, generation);
            ValidateCurrentUserAcl(microphonePipe);
            if (connectSystemAudio)
            {
                ValidateCurrentUserAcl(systemPipe);
            }
            await host.WaitForStatusAsync("microphone", "starting", TimeSpan.FromSeconds(5));
            if (connectSystemAudio)
            {
                await host.WaitForStatusAsync("systemAudio", "starting", TimeSpan.FromSeconds(5));
            }
            return host;
        }

        private static void ValidateCurrentUserAcl(PipeStream pipe)
        {
            var currentSid = WindowsIdentity.GetCurrent().User?.Value ?? throw new InvalidOperationException("current_user_sid_missing");
            var rules = pipe.GetAccessControl().GetAccessRules(true, true, typeof(SecurityIdentifier));
            var currentUserCanRead = false;
            foreach (PipeAccessRule rule in rules)
            {
                var sid = rule.IdentityReference.Value;
                if (sid == currentSid && rule.AccessControlType == System.Security.AccessControl.AccessControlType.Allow)
                {
                    currentUserCanRead = true;
                }

                if (sid is "S-1-1-0" or "S-1-5-11" or "S-1-5-32-545")
                {
                    throw new InvalidOperationException("pipe_acl_is_broad");
                }
            }

            if (!currentUserCanRead)
            {
                throw new InvalidOperationException("pipe_acl_denies_current_user");
            }
        }

        public bool HasStatus(string route, string status) => _statuses.Any(item => item.Route == route && item.Status == status);
        public Task<string> ReadStderrAsync() => _stderrTask;

        public async Task WaitForStatusSequenceAsync(string route, IReadOnlyList<string> expected, TimeSpan timeout)
        {
            using var cancellation = new CancellationTokenSource(timeout);
            try
            {
                while (true)
                {
                    var actual = _statuses.Where(item => item.Route == route).Select(item => item.Status).ToArray();
                    for (var start = 0; start + expected.Count <= actual.Length; start++)
                    {
                        if (expected.SequenceEqual(actual.Skip(start).Take(expected.Count), StringComparer.Ordinal)) return;
                    }
                    await _statusSignal.WaitAsync(cancellation.Token);
                }
            }
            catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
            {
                var seen = string.Join("_", _statuses.Where(item => item.Route == route).Select(item => item.Status));
                throw new TimeoutException($"status_sequence_timeout_{route}_{seen}");
            }
        }

        public async Task SendCommandAsync(
            string route,
            string command,
            string? deviceId = null,
            long? generationOverride = null)
        {
            if (_controlClosed || _process.HasExited)
            {
                throw new InvalidOperationException("host_control_closed");
            }

            var line = new Dictionary<string, object?>
            {
                ["formatVersion"] = 1,
                ["sessionId"] = _sessionId,
                ["sessionGeneration"] = generationOverride ?? _generation,
                ["inputRoute"] = route,
                ["type"] = "command",
                ["command"] = command,
            };
            if (deviceId is not null)
            {
                line["deviceId"] = deviceId;
            }

            var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(line) + "\n");
            await _process.StandardInput.BaseStream.WriteAsync(bytes);
            await _process.StandardInput.BaseStream.FlushAsync();
        }

        public async Task WaitForStatusAsync(string route, string status, TimeSpan timeout)
        {
            using var cancellation = new CancellationTokenSource(timeout);
            try
            {
                while (true)
                {
                    if (_statuses.Any(item => item.Route == route && item.Status == status))
                    {
                        return;
                    }

                    await _statusSignal.WaitAsync(cancellation.Token);
                }
            }
            catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
            {
                var seen = string.Join("_", _statuses.Where(item => item.Route == route).Select(item => item.Status).Distinct());
                throw new TimeoutException($"status_timeout_{route}_{seen}");
            }
        }

        public void CloseControlInput()
        {
            if (_controlClosed)
            {
                return;
            }

            _controlClosed = true;
            _process.StandardInput.Close();
        }

        public async Task ExitAsync()
        {
            if (!_controlClosed && !_process.HasExited)
            {
                await SendCommandAsync("microphone", "exit");
            }

            await WaitForExitAsync(TimeSpan.FromSeconds(5));
        }

        public async Task WaitForExitAsync(TimeSpan timeout)
        {
            if (!_process.HasExited)
            {
                using var cancellation = new CancellationTokenSource(timeout);
                await _process.WaitForExitAsync(cancellation.Token);
            }

            _statusReaderLifetime.Cancel();
            try
            {
                await _statusReaderTask;
            }
            catch (OperationCanceledException)
            {
            }
        }

        public async Task KillAndWaitAsync(TimeSpan timeout)
        {
            if (!_process.HasExited)
            {
                _process.Kill(true);
            }

            await WaitForExitAsync(timeout);
        }

        public async ValueTask DisposeAsync()
        {
            try
            {
                await ExitAsync();
            }
            catch
            {
                if (!_process.HasExited)
                {
                    _process.Kill(true);
                    await _process.WaitForExitAsync();
                }
            }

            _statusReaderLifetime.Cancel();
            MicrophonePipe.Dispose();
            SystemPipe.Dispose();
            _process.Dispose();
            _statusSignal.Dispose();
            _statusReaderLifetime.Dispose();
        }

        private string _sessionId = string.Empty;
        private long _generation;

        private async Task ReadStatusesAsync(CancellationToken cancellationToken)
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                var line = await _process.StandardOutput.ReadLineAsync(cancellationToken);
                if (line is null)
                {
                    return;
                }

                using var document = JsonDocument.Parse(line);
                var root = document.RootElement;
                if (root.GetProperty("formatVersion").GetInt32() != 1 ||
                    root.GetProperty("sessionId").GetString() != _sessionId ||
                    root.GetProperty("sessionGeneration").GetInt64() != _generation ||
                    root.GetProperty("type").GetString() != "status")
                {
                    throw new InvalidDataException("status_envelope_mismatch");
                }

                _statuses.Enqueue((root.GetProperty("inputRoute").GetString()!, root.GetProperty("status").GetString()!));
                _statusSignal.Release();
            }
        }

        private static string PipeName(string pipeId, string route) => $"urgency-capture-{pipeId}-{route}";
    }
}
