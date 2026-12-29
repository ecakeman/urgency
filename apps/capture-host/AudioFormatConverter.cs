using System.Buffers.Binary;
using NAudio.Wave;

namespace Urgency.CaptureHost;

internal sealed class StreamingPcmConverter
{
    private static readonly Guid PcmSubFormat = new("00000001-0000-0010-8000-00aa00389b71");
    private static readonly Guid IeeeFloatSubFormat = new("00000003-0000-0010-8000-00aa00389b71");
    private readonly int _channels;
    private readonly int _bytesPerSample;
    private readonly int _blockAlign;
    private readonly bool _isFloat;
    private readonly double _sourceSamplesPerOutputSample;
    private readonly byte[] _partialBlock;
    private readonly byte[] _pcmFrame = new byte[CaptureProtocol.PcmBytesPerFrame];
    private readonly Action<byte[], bool> _onFrame;
    private int _partialBlockLength;
    private int _frameSampleCount;
    private double _frameSumSquares;
    private bool _hasPreviousSample;
    private float _previousSample;
    private double _nextOutputPosition;

    public StreamingPcmConverter(WaveFormat format, Action<byte[], bool> onFrame)
    {
        ArgumentNullException.ThrowIfNull(format);
        ArgumentNullException.ThrowIfNull(onFrame);
        _channels = format.Channels;
        _blockAlign = format.BlockAlign;
        _bytesPerSample = format.BitsPerSample / 8;
        _onFrame = onFrame;

        var encoding = format.Encoding;
        if (encoding == WaveFormatEncoding.Extensible)
        {
            if (format is not WaveFormatExtensible extensible)
            {
                throw new NotSupportedException("unsupported_format");
            }

            if (extensible.SubFormat == IeeeFloatSubFormat)
            {
                _isFloat = true;
            }
            else if (extensible.SubFormat != PcmSubFormat)
            {
                throw new NotSupportedException("unsupported_format");
            }
        }
        else if (encoding == WaveFormatEncoding.IeeeFloat)
        {
            _isFloat = true;
        }
        else if (encoding != WaveFormatEncoding.Pcm)
        {
            throw new NotSupportedException("unsupported_format");
        }

        if (_channels is < 1 or > 8 || _blockAlign != _channels * _bytesPerSample ||
            format.SampleRate is < 8_000 or > 192_000 ||
            (_isFloat && format.BitsPerSample is not (32 or 64)) ||
            (!_isFloat && format.BitsPerSample is not (8 or 16 or 24 or 32)))
        {
            throw new NotSupportedException("unsupported_format");
        }

        _partialBlock = new byte[_blockAlign];
        _sourceSamplesPerOutputSample = format.SampleRate / (double)CaptureProtocol.SampleRateHz;
    }

    public void Push(byte[] source, int bytesRecorded)
    {
        if (bytesRecorded < 0 || bytesRecorded > source.Length)
        {
            throw new InvalidDataException("invalid_audio_buffer");
        }

        var offset = 0;
        if (_partialBlockLength > 0)
        {
            var copyLength = Math.Min(_blockAlign - _partialBlockLength, bytesRecorded);
            Buffer.BlockCopy(source, 0, _partialBlock, _partialBlockLength, copyLength);
            _partialBlockLength += copyLength;
            offset += copyLength;
            if (_partialBlockLength == _blockAlign)
            {
                ProcessBlock(_partialBlock);
                _partialBlockLength = 0;
            }
        }

        while (offset + _blockAlign <= bytesRecorded)
        {
            ProcessBlock(source.AsSpan(offset, _blockAlign));
            offset += _blockAlign;
        }

        var trailing = bytesRecorded - offset;
        if (trailing > 0)
        {
            Buffer.BlockCopy(source, offset, _partialBlock, 0, trailing);
            _partialBlockLength = trailing;
        }
    }

    private void ProcessBlock(ReadOnlySpan<byte> block)
    {
        double mono = 0;
        for (var channel = 0; channel < _channels; channel++)
        {
            mono += ReadSample(block.Slice(channel * _bytesPerSample, _bytesPerSample));
        }

        AddSourceSample((float)(mono / _channels));
    }

    private float ReadSample(ReadOnlySpan<byte> bytes)
    {
        if (_isFloat)
        {
            var sample = _bytesPerSample switch
            {
                4 => BitConverter.Int32BitsToSingle(BinaryPrimitives.ReadInt32LittleEndian(bytes)),
                8 => (float)BitConverter.Int64BitsToDouble(BinaryPrimitives.ReadInt64LittleEndian(bytes)),
                _ => 0f,
            };
            return float.IsFinite(sample) ? Math.Clamp(sample, -1f, 1f) : 0f;
        }

        return _bytesPerSample switch
        {
            1 => (bytes[0] - 128) / 128f,
            2 => BinaryPrimitives.ReadInt16LittleEndian(bytes) / 32768f,
            3 => ReadInt24(bytes) / 8_388_608f,
            4 => BinaryPrimitives.ReadInt32LittleEndian(bytes) / 2_147_483_648f,
            _ => 0f,
        };
    }

    private static int ReadInt24(ReadOnlySpan<byte> bytes)
    {
        var value = bytes[0] | (bytes[1] << 8) | (bytes[2] << 16);
        return (value & 0x0080_0000) != 0 ? value | unchecked((int)0xff00_0000) : value;
    }

    private void AddSourceSample(float sample)
    {
        if (!_hasPreviousSample)
        {
            _previousSample = sample;
            _hasPreviousSample = true;
            _nextOutputPosition = _sourceSamplesPerOutputSample;
            AddOutputSample(sample);
            return;
        }

        while (_nextOutputPosition <= 1.0 + 1e-12)
        {
            var position = Math.Clamp(_nextOutputPosition, 0, 1);
            var interpolated = _previousSample + (sample - _previousSample) * (float)position;
            AddOutputSample(interpolated);
            _nextOutputPosition += _sourceSamplesPerOutputSample;
        }

        _nextOutputPosition -= 1.0;
        _previousSample = sample;
    }

    private void AddOutputSample(float sample)
    {
        var limited = Math.Clamp((double)sample, -1.0, 0.999969482421875);
        var pcm = (short)Math.Round(limited * 32_768.0, MidpointRounding.AwayFromZero);
        var offset = _frameSampleCount * sizeof(short);
        BinaryPrimitives.WriteInt16LittleEndian(_pcmFrame.AsSpan(offset, sizeof(short)), pcm);
        var normalized = pcm / 32_768.0;
        _frameSumSquares += normalized * normalized;
        _frameSampleCount++;

        if (_frameSampleCount == CaptureProtocol.SampleRateHz * CaptureProtocol.FrameDurationMs / 1_000)
        {
            var rms = Math.Sqrt(_frameSumSquares / _frameSampleCount);
            _onFrame(_pcmFrame, rms > 0.0001);
            _frameSampleCount = 0;
            _frameSumSquares = 0;
        }
    }
}
