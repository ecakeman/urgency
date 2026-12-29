using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;
using NAudio.Wave;

namespace Urgency.CaptureHost;

internal sealed class CaptureHost : IAsyncDisposable
{
    private readonly CaptureOptions _options;
    private readonly CancellationTokenSource _processLifetime = new();
    private readonly MMDeviceEnumerator _deviceEnumerator = new();
    private readonly RouteLane _microphone;
    private readonly RouteLane _systemAudio;

    public CaptureHost(CaptureOptions options)
    {
        _options = options;
        _microphone = new RouteLane(options, InputRoute.Microphone, options.MicrophoneDeviceId, _deviceEnumerator);
        _systemAudio = new RouteLane(options, InputRoute.SystemAudio, options.SystemAudioDeviceId, _deviceEnumerator);
    }

    public async Task RunAsync(CancellationToken cancellationToken)
    {
        using var linkedLifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _processLifetime.Token);
        var token = linkedLifetime.Token;
        var microphonePipeTask = _microphone.RunPipeWriterAsync(token);
        var systemAudioPipeTask = _systemAudio.RunPipeWriterAsync(token);
        var watchdogTask = WatchdogAsync(token);

        CaptureProtocol.WriteStatus(Console.Out, _options, InputRoute.Microphone, "starting");
        CaptureProtocol.WriteStatus(Console.Out, _options, InputRoute.SystemAudio, "starting");

        try
        {
            while (!token.IsCancellationRequested)
            {
                CaptureCommand? command;
                try
                {
                    command = await CaptureProtocol.ReadCommandAsync(Console.In, _options, token);
                }
                catch (InvalidDataException)
                {
                    // Reject stale, mismatched, or malformed control lines without
                    // stopping an unrelated route that is still capturing.
                    continue;
                }
                catch (System.Text.Json.JsonException)
                {
                    continue;
                }
                if (command is null)
                {
                    break;
                }

                if (command.Command == "exit")
                {
                    break;
                }

                var lane = command.Route == InputRoute.Microphone ? _microphone : _systemAudio;
                try
                {
                    switch (command.Command)
                    {
                        case "start":
                            await lane.StartAsync(token);
                            break;
                        case "resume":
                            await lane.ResumeAsync(token);
                            break;
                        case "stop":
                        case "pause":
                            await lane.StopAsync(reportStopped: true);
                            break;
                        case "selectDevice":
                            await lane.SelectDeviceAsync(command.DeviceId!, token);
                            break;
                        default:
                            throw new InvalidDataException("invalid_control");
                    }
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception exception)
                {
                    lane.ReportStartFailure(exception);
                }
            }
        }
        finally
        {
            // Close both production lanes first. StopAsync clears running,
            // advances the source epoch and drains queued frames before the
            // process lifetime cancels the pipe writers/watchdog.
            await Task.WhenAll(
                _microphone.StopAsync(reportStopped: true),
                _systemAudio.StopAsync(reportStopped: true));
            _processLifetime.Cancel();
            await Task.WhenAll(microphonePipeTask, systemAudioPipeTask, watchdogTask);
            _microphone.DisposePipe();
            _systemAudio.DisposePipe();
        }
    }

    public async ValueTask DisposeAsync()
    {
        _processLifetime.Cancel();
        await _microphone.DisposeAsync();
        await _systemAudio.DisposeAsync();
        _deviceEnumerator.Dispose();
        _processLifetime.Dispose();
    }

    private async Task WatchdogAsync(CancellationToken cancellationToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(250));
        try
        {
            while (await timer.WaitForNextTickAsync(cancellationToken))
            {
                _microphone.CheckSilence();
                _systemAudio.CheckSilence();
                _microphone.CheckDeviceChange();
                _systemAudio.CheckDeviceChange();
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
    }

}

internal sealed class RouteLane : IAsyncDisposable
{
    private readonly CaptureOptions _options;
    private readonly InputRoute _route;
    private readonly MMDeviceEnumerator _deviceEnumerator;
    private readonly NamedPipeServerStream _pipe;
    private readonly TaskCompletionSource _pipeConnected = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly ConcurrentQueue<FrameEnvelope> _frames = new();
    private readonly ConcurrentQueue<byte[]> _framePool = new();
    private readonly SemaphoreSlim _frameSignal = new(0);
    private readonly object _sourceGate = new();
    private readonly object _converterGate = new();
    private readonly object _statusGate = new();
    private readonly CancellationTokenSource _sourceLifetime = new();
    private string _selectedDeviceId;
    private IWaveIn? _capture;
    private MMDevice? _activeDevice;
    private string? _activeDeviceId;
    private StreamingPcmConverter? _converter;
    private CancellationTokenSource? _syntheticLifetime;
    private Task? _syntheticTask;
    private long _lastAudibleTimestamp;
    private long _lastDeviceCheckTimestamp;
    private string _status = "starting";
    private int _inFlightFrames;
    private long _sourceEpoch = 1;
    private int _running;
    private int _terminal;
    private int _intentionalStop;

    private readonly record struct FrameEnvelope(byte[] Wire, long Epoch);

    public RouteLane(CaptureOptions options, InputRoute route, string selectedDeviceId, MMDeviceEnumerator deviceEnumerator)
    {
        _options = options;
        _route = route;
        _selectedDeviceId = selectedDeviceId;
        _deviceEnumerator = deviceEnumerator;
        for (var index = 0; index < CaptureProtocol.MaxInFlightFrames; index++)
        {
            _framePool.Enqueue(new byte[CaptureProtocol.WireBytes]);
        }
        var pipeOptions = PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly;
        _pipe = new NamedPipeServerStream(
            CaptureProtocol.PipeName(options.PipeId, route),
            PipeDirection.Out,
            1,
            PipeTransmissionMode.Byte,
            pipeOptions,
            4_096,
            4_096);
    }

    public async Task RunPipeWriterAsync(CancellationToken cancellationToken)
    {
        try
        {
            await _pipe.WaitForConnectionAsync(cancellationToken);
            _pipeConnected.TrySetResult();
            while (true)
            {
                await _frameSignal.WaitAsync(cancellationToken);
                if (!_frames.TryDequeue(out var envelope))
                {
                    continue;
                }

                if (envelope.Epoch != Volatile.Read(ref _sourceEpoch) ||
                    Volatile.Read(ref _running) == 0 || Volatile.Read(ref _terminal) != 0)
                {
                    ReturnFrame(envelope.Wire);
                    Interlocked.Decrement(ref _inFlightFrames);
                    continue;
                }

                try
                {
                    await _pipe.WriteAsync(envelope.Wire.AsMemory(0, CaptureProtocol.WireBytes), cancellationToken);
                }
                finally
                {
                    ReturnFrame(envelope.Wire);
                    Interlocked.Decrement(ref _inFlightFrames);
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        catch (Exception)
        {
            _pipeConnected.TrySetException(new IOException("pipe_unavailable"));
            MarkTerminal("fault");
        }
        finally
        {
            while (_frames.TryDequeue(out var remaining))
            {
                Interlocked.Decrement(ref _inFlightFrames);
                ReturnFrame(remaining.Wire);
            }
        }
    }

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        if (Volatile.Read(ref _terminal) != 0)
        {
            return;
        }

        // Main must connect the route pipe before issuing start.  Do not wait
        // inside the control loop for an absent route: an unconnected route is
        // faulted immediately while the other lane and EOF remain responsive.
        if (!_pipeConnected.Task.IsCompletedSuccessfully)
        {
            ReportStartFailure(new IOException("pipe_unavailable"));
            return;
        }

        if (Interlocked.CompareExchange(ref _running, 1, 0) != 0)
        {
            return;
        }

        try
        {
            await _pipeConnected.Task.WaitAsync(TimeSpan.FromSeconds(10), cancellationToken);
            Volatile.Write(ref _lastAudibleTimestamp, Stopwatch.GetTimestamp());
            SetStatus("starting");
            if (IsSyntheticSource())
            {
                StartSyntheticSource(cancellationToken);
                return;
            }

            StartWasapiSource();
            SetStatus("capturing");
        }
        catch (Exception exception)
        {
            Interlocked.Exchange(ref _running, 0);
            ReportStartFailure(exception);
        }
    }

    public async Task ResumeAsync(CancellationToken cancellationToken)
    {
        await StartAsync(cancellationToken);
    }

    public async Task StopAsync(bool reportStopped)
    {
        Interlocked.Exchange(ref _intentionalStop, 1);
        Interlocked.Exchange(ref _running, 0);
        Interlocked.Increment(ref _sourceEpoch);
        IWaveIn? capture;
        CancellationTokenSource? syntheticLifetime;
        Task? syntheticTask;
        MMDevice? activeDevice;
        lock (_sourceGate)
        {
            capture = _capture;
            _capture = null;
            activeDevice = _activeDevice;
            _activeDevice = null;
            _activeDeviceId = null;
            syntheticLifetime = _syntheticLifetime;
            _syntheticLifetime = null;
            syntheticTask = _syntheticTask;
            _syntheticTask = null;
        }

        syntheticLifetime?.Cancel();
        if (capture is not null)
        {
            try
            {
                capture.StopRecording();
            }
            catch
            {
            }

            capture.Dispose();
        }

        if (syntheticTask is not null && syntheticTask.Id != Task.CurrentId)
        {
            try
            {
                await syntheticTask;
            }
            catch (OperationCanceledException)
            {
            }
        }

        syntheticLifetime?.Dispose();
        activeDevice?.Dispose();
        lock (_converterGate)
        {
            _converter = null;
        }

        while (_frames.TryDequeue(out var stale))
        {
            ReturnFrame(stale.Wire);
            Interlocked.Decrement(ref _inFlightFrames);
        }

        if (reportStopped && Volatile.Read(ref _terminal) == 0)
        {
            SetStatus("stopped");
        }

        Interlocked.Exchange(ref _intentionalStop, 0);
    }

    public async Task SelectDeviceAsync(string deviceId, CancellationToken cancellationToken)
    {
        if (!CaptureProtocol.IsValidDeviceSelector(deviceId))
        {
            throw new InvalidDataException("invalid_control");
        }

        if (Volatile.Read(ref _terminal) != 0)
        {
            return;
        }

        var wasRunning = Volatile.Read(ref _running) != 0;
        await StopAsync(reportStopped: true);
        _selectedDeviceId = deviceId;
        Interlocked.Exchange(ref _terminal, 0);
        if (wasRunning)
        {
            await StartAsync(cancellationToken);
        }
    }

    public void CheckSilence()
    {
        if (Volatile.Read(ref _running) == 0 || Volatile.Read(ref _terminal) != 0)
        {
            return;
        }

        var elapsed = Stopwatch.GetTimestamp() - Volatile.Read(ref _lastAudibleTimestamp);
        if (elapsed >= Stopwatch.Frequency / 2)
        {
            SetStatus("silent");
        }
    }

    public void CheckDeviceChange()
    {
        if (Volatile.Read(ref _running) == 0 || Volatile.Read(ref _terminal) != 0 ||
            IsSyntheticSource())
        {
            return;
        }

        var now = Stopwatch.GetTimestamp();
        var lastCheck = Volatile.Read(ref _lastDeviceCheckTimestamp);
        if (lastCheck != 0 && Stopwatch.GetElapsedTime(lastCheck, now) < TimeSpan.FromSeconds(1))
        {
            return;
        }

        Volatile.Write(ref _lastDeviceCheckTimestamp, now);

        try
        {
            using var currentDevice = DeviceCatalog.Resolve(_deviceEnumerator, _route, _selectedDeviceId);
            string? activeId;
            lock (_sourceGate)
            {
                activeId = _activeDeviceId;
            }

            if (activeId is not null && !string.Equals(activeId, currentDevice.ID, StringComparison.OrdinalIgnoreCase))
            {
                _ = StopForDeviceChangeAsync("device_changed");
            }
        }
        catch (Exception exception)
        {
            _ = StopForDeviceChangeAsync(ClassifyFailure(exception));
        }
    }

    public void ReportStartFailure(Exception exception)
    {
        var status = ClassifyFailure(exception);
        if (status is "device_missing" or "permission_denied" or "fault")
        {
            MarkTerminal(status);
        }
    }

    public void DisposePipe()
    {
        try
        {
            _pipe.Dispose();
        }
        catch
        {
        }
    }

    public async ValueTask DisposeAsync()
    {
        _sourceLifetime.Cancel();
        await StopAsync(reportStopped: false);
        DisposePipe();
        _sourceLifetime.Dispose();
        _frameSignal.Dispose();
    }

    private void StartWasapiSource()
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("wasapi_unavailable");
        }

        var device = DeviceCatalog.Resolve(_deviceEnumerator, _route, _selectedDeviceId);
        IWaveIn? capture = null;
        try
        {
#pragma warning disable CS0618 // C1-A fixes the NAudio WasapiCapture APIs as its capture contract.
            capture = _route == InputRoute.Microphone
                ? new WasapiCapture(device)
                : new WasapiLoopbackCapture(device);
#pragma warning restore CS0618
            var converter = new StreamingPcmConverter(capture.WaveFormat, OnPcmFrame);
            capture.DataAvailable += OnDataAvailable;
            capture.RecordingStopped += OnRecordingStopped;
            lock (_sourceGate)
            {
                _activeDevice = device;
                _activeDeviceId = device.ID;
                _capture = capture;
            }

            lock (_converterGate)
            {
                _converter = converter;
            }

            capture.StartRecording();
        }
        catch
        {
            if (capture is not null)
            {
                capture.Dispose();
            }

            device.Dispose();
            lock (_sourceGate)
            {
                if (ReferenceEquals(_capture, capture))
                {
                    _capture = null;
                    _activeDevice = null;
                    _activeDeviceId = null;
                }
            }

            lock (_converterGate)
            {
                _converter = null;
            }

            throw;
        }
    }

    private void StartSyntheticSource(CancellationToken parentToken)
    {
        if (_route == InputRoute.Microphone &&
            string.Equals(_options.Source, "synthetic-permission-denied", StringComparison.Ordinal))
        {
            throw new UnauthorizedAccessException("synthetic_permission_denied");
        }

        var linked = CancellationTokenSource.CreateLinkedTokenSource(parentToken, _sourceLifetime.Token);
        lock (_sourceGate)
        {
            _syntheticLifetime = linked;
            _syntheticTask = Task.Run(() => RunSyntheticSourceAsync(linked.Token), linked.Token);
        }

        SetStatus("capturing");
    }

    private async Task RunSyntheticSourceAsync(CancellationToken cancellationToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(CaptureProtocol.FrameDurationMs));
        var frequency = _route == InputRoute.Microphone ? 440.0 : 880.0;
        var microphoneRoute = _route == InputRoute.Microphone;
        var silenceRecovery = microphoneRoute && string.Equals(_options.Source, "synthetic-silence-recovery", StringComparison.Ordinal);
        var deviceChange = microphoneRoute && string.Equals(_options.Source, "synthetic-device-change", StringComparison.Ordinal);
        long frameIndex = 0;
        try
        {
            while (await timer.WaitForNextTickAsync(cancellationToken))
            {
                if (deviceChange && frameIndex == 4)
                {
                    MarkTerminal("device_changed");
                    return;
                }

                if (silenceRecovery && frameIndex is >= 3 and < 9)
                {
                    SetStatus("silent");
                    frameIndex++;
                    continue;
                }

                var frame = RentFrame();
                if (frame is null)
                {
                    return;
                }

                var epoch = Volatile.Read(ref _sourceEpoch);
                WriteSyntheticFrame(frame, frequency, frameIndex++);
                Volatile.Write(ref _lastAudibleTimestamp, Stopwatch.GetTimestamp());
                SetStatus("capturing");
                EnqueueFrame(frame, epoch);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
    }

    private void WriteSyntheticFrame(byte[] wire, double frequency, long frameIndex)
    {
        CaptureProtocol.WriteFrameHeader(wire, _route, _options.SessionGeneration, CaptureProtocol.MonotonicTimeNanoseconds());
        var pcm = wire.AsSpan(CaptureProtocol.RecordPrefixBytes + CaptureProtocol.FrameHeaderBytes, CaptureProtocol.PcmBytesPerFrame);
        var firstSample = frameIndex * CaptureProtocol.SampleRateHz * CaptureProtocol.FrameDurationMs / 1_000;
        for (var sampleIndex = 0; sampleIndex < CaptureProtocol.SampleRateHz * CaptureProtocol.FrameDurationMs / 1_000; sampleIndex++)
        {
            var phase = 2.0 * Math.PI * frequency * (firstSample + sampleIndex) / CaptureProtocol.SampleRateHz;
            var value = (short)Math.Round(Math.Sin(phase) * 5_000, MidpointRounding.AwayFromZero);
            System.Buffers.Binary.BinaryPrimitives.WriteInt16LittleEndian(pcm.Slice(sampleIndex * 2, 2), value);
        }

    }

    private void OnDataAvailable(object? sender, WaveInEventArgs args)
    {
        if (Volatile.Read(ref _running) == 0 || Volatile.Read(ref _terminal) != 0)
        {
            return;
        }

        try
        {
            lock (_converterGate)
            {
                _converter?.Push(args.Buffer, args.BytesRecorded);
            }
        }
        catch (Exception exception)
        {
            MarkTerminal(ClassifyFailure(exception));
        }
    }

    private void OnRecordingStopped(object? sender, StoppedEventArgs args)
    {
        if (Volatile.Read(ref _intentionalStop) != 0 || Volatile.Read(ref _terminal) != 0)
        {
            return;
        }

        if (args.Exception is not null)
        {
            MarkTerminal(ClassifyFailure(args.Exception));
        }
        else if (Volatile.Read(ref _running) != 0)
        {
            MarkTerminal("fault");
        }
    }

    private void OnPcmFrame(byte[] pcm, bool audible)
    {
        if (Volatile.Read(ref _running) == 0 || Volatile.Read(ref _terminal) != 0)
        {
            return;
        }

        if (!audible)
        {
            SetStatus("silent");
            return;
        }

        Volatile.Write(ref _lastAudibleTimestamp, Stopwatch.GetTimestamp());
        SetStatus("capturing");
        var wire = RentFrame();
        if (wire is null)
        {
            return;
        }
        var epoch = Volatile.Read(ref _sourceEpoch);
        CaptureProtocol.WriteFrameHeader(wire, _route, _options.SessionGeneration, CaptureProtocol.MonotonicTimeNanoseconds());
        Buffer.BlockCopy(pcm, 0, wire, CaptureProtocol.RecordPrefixBytes + CaptureProtocol.FrameHeaderBytes, CaptureProtocol.PcmBytesPerFrame);
        EnqueueFrame(wire, epoch);
    }

    private byte[]? RentFrame()
    {
        if (_framePool.TryDequeue(out var frame))
        {
            return frame;
        }

        // Stop/EOF closes production before cancelling the source task.  A
        // callback already between its running check and this pool access must
        // be dropped as teardown, not reported as a real overrun.
        if (Volatile.Read(ref _running) == 0 || Volatile.Read(ref _intentionalStop) != 0 || Volatile.Read(ref _terminal) != 0)
        {
            return null;
        }

        MarkTerminal("transport_overrun");
        return null;
    }

    private void EnqueueFrame(byte[] wire, long epoch)
    {
        if (epoch != Volatile.Read(ref _sourceEpoch) || Volatile.Read(ref _running) == 0 || Volatile.Read(ref _terminal) != 0)
        {
            ReturnFrame(wire);
            return;
        }

        var inFlight = Interlocked.Increment(ref _inFlightFrames);
        if (inFlight > CaptureProtocol.MaxInFlightFrames)
        {
            Interlocked.Decrement(ref _inFlightFrames);
            ReturnFrame(wire);
            if (Volatile.Read(ref _running) != 0 && Volatile.Read(ref _intentionalStop) == 0 && Volatile.Read(ref _terminal) == 0)
            {
                MarkTerminal("transport_overrun");
            }
            return;
        }

        _frames.Enqueue(new FrameEnvelope(wire, epoch));
        _frameSignal.Release();
    }

    private void ReturnFrame(byte[] wire)
    {
        Array.Clear(wire);
        _framePool.Enqueue(wire);
    }

    private bool IsSyntheticSource() => _options.Source.StartsWith("synthetic", StringComparison.Ordinal);

    private async Task StopForDeviceChangeAsync(string status)
    {
        if (Interlocked.Exchange(ref _terminal, 1) != 0)
        {
            return;
        }

        Interlocked.Exchange(ref _running, 0);
        SetStatus(status);
        await StopSourceAsync();
    }

    private void MarkTerminal(string status)
    {
        if (Interlocked.Exchange(ref _terminal, 1) != 0)
        {
            return;
        }

        Interlocked.Exchange(ref _running, 0);
        SetStatus(status);
        _ = Task.Run(StopSourceAsync);
    }

    private async Task StopSourceAsync()
    {
        await StopAsync(reportStopped: false);
    }

    private static string ClassifyFailure(Exception exception)
    {
        if (exception is UnauthorizedAccessException)
        {
            return "permission_denied";
        }

        if (exception is DeviceUnavailableException)
        {
            return "device_missing";
        }

        if (exception is COMException comException)
        {
            if (comException.HResult == unchecked((int)0x80070005))
            {
                return "permission_denied";
            }

            if (comException.HResult is unchecked((int)0x80070490) or unchecked((int)0x8889000A) or unchecked((int)0x88890004))
            {
                return "device_missing";
            }
        }

        return "fault";
    }

    private void SetStatus(string status)
    {
        lock (_statusGate)
        {
            if (string.Equals(_status, status, StringComparison.Ordinal))
            {
                return;
            }

            _status = status;
            CaptureProtocol.WriteStatus(Console.Out, _options, _route, status);
        }
    }

}
