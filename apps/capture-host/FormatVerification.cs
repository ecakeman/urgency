using System.Buffers.Binary;
using NAudio.Wave;

namespace Urgency.CaptureHost;

internal static class FormatVerification
{
    public static void Run()
    {
        VerifyWaveFormat(new WaveFormatExtensible(48_000, 32, 2, true, 32, 0), isFloat: true, expectAudible: true);
        VerifyWaveFormat(new WaveFormat(44_100, 24, 2), isFloat: false, expectAudible: true);
        VerifyWaveFormat(new WaveFormat(16_000, 16, 1), isFloat: false, expectAudible: false);
    }

    private static void VerifyWaveFormat(WaveFormat format, bool isFloat, bool expectAudible)
    {
        var frames = 0;
        var audibleFrames = 0;
        var sampleCount = 0;
        var converter = new StreamingPcmConverter(format, (pcm, audible) =>
        {
            if (pcm.Length != CaptureProtocol.PcmBytesPerFrame)
            {
                throw new InvalidDataException("format_frame_length");
            }

            frames++;
            if (audible)
            {
                audibleFrames++;
            }

            sampleCount += pcm.Length / sizeof(short);
        });

        var sourceFramesPerChunk = format.SampleRate / 10;
        var bytesPerChunk = sourceFramesPerChunk * format.BlockAlign;
        var input = new byte[bytesPerChunk];
        for (var chunk = 0; chunk < 10; chunk++)
        {
            for (var frame = 0; frame < sourceFramesPerChunk; frame++)
            {
                var sampleIndex = chunk * sourceFramesPerChunk + frame;
                var sample = expectAudible
                    ? (float)(0.2 * Math.Sin(2.0 * Math.PI * 440.0 * sampleIndex / format.SampleRate))
                    : 0f;
                for (var channel = 0; channel < format.Channels; channel++)
                {
                    WriteSourceSample(input.AsSpan(frame * format.BlockAlign + channel * (format.BitsPerSample / 8)), format.BitsPerSample, isFloat, sample);
                }
            }

            converter.Push(input, input.Length);
        }

        if (frames != 10 || sampleCount != CaptureProtocol.SampleRateHz ||
            (expectAudible && audibleFrames != 10) || (!expectAudible && audibleFrames != 0))
        {
            throw new InvalidDataException("format_conversion_failed");
        }
    }

    private static void WriteSourceSample(Span<byte> destination, int bitsPerSample, bool isFloat, float sample)
    {
        if (isFloat)
        {
            BinaryPrimitives.WriteInt32LittleEndian(destination, BitConverter.SingleToInt32Bits(sample));
            return;
        }

        if (bitsPerSample == 16)
        {
            var value = (short)Math.Round(sample * 32_768, MidpointRounding.AwayFromZero);
            BinaryPrimitives.WriteInt16LittleEndian(destination, value);
            return;
        }

        if (bitsPerSample == 24)
        {
            var value = (int)Math.Round(sample * 8_388_607, MidpointRounding.AwayFromZero);
            destination[0] = (byte)value;
            destination[1] = (byte)(value >> 8);
            destination[2] = (byte)(value >> 16);
            return;
        }

        throw new NotSupportedException("test_format_not_supported");
    }
}
