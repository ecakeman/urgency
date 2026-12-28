using System;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace Urgency.A7
{
    public static class WindowsBaseline
    {
        private const int FrameBytes = 3200;
        private const int PipePeriodMs = 100;
        private const int ProbePeriodMs = 50;
        private const int TimeoutMs = 2000;
        private const uint PipeAccessOutbound = 0x00000002;
        private const uint FirstPipeInstance = 0x00080000;
        private const uint Overlapped = 0x40000000;
        private const uint RejectRemoteClients = 0x00000008;
        private static readonly long Frequency = Stopwatch.Frequency;

        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityAttributes
        {
            public int Length;
            public IntPtr Descriptor;
            public int InheritHandle;
        }

        [DllImport("kernel32.dll", EntryPoint = "CreateNamedPipeW", CharSet = CharSet.Unicode,
            ExactSpelling = true, SetLastError = true)]
        private static extern SafePipeHandle CreateNamedPipe(
            string path, uint openMode, uint pipeMode, uint maxInstances,
            uint outBufferSize, uint inBufferSize, uint defaultTimeout, ref SecurityAttributes security);

        private sealed class Lane : IDisposable
        {
            public readonly NamedPipeServerStream Server;
            public readonly NamedPipeClientStream Client;
            public readonly byte[] Payload = new byte[FrameBytes];
            public readonly byte[] Received = new byte[FrameBytes];

            public Lane(byte testValue, SecurityIdentifier sid)
            {
                for (int i = 0; i < Payload.Length; i++) Payload[i] = testValue;
                string name = "urgency-a7-" + Guid.NewGuid().ToString("N");
                Server = CreateServer(name, sid);
                try
                {
                    Client = new NamedPipeClientStream(".", name, PipeDirection.In, PipeOptions.Asynchronous);
                    Task ready = Server.WaitForConnectionAsync();
                    Client.Connect(TimeoutMs);
                    if (!ready.Wait(TimeoutMs)) throw new TimeoutException("Local pipe accept timed out.");
                }
                catch
                {
                    Dispose();
                    throw;
                }
            }

            public void Dispose()
            {
                if (Client != null) Client.Dispose();
                Server.Dispose();
            }
        }

        private static NamedPipeServerStream CreateServer(string name, SecurityIdentifier sid)
        {
            var acl = new PipeSecurity();
            acl.SetOwner(sid);
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.FullControl, AccessControlType.Allow));
            var pin = GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(), GCHandleType.Pinned);
            SafePipeHandle handle;
            try
            {
                var attributes = new SecurityAttributes {
                    Length = Marshal.SizeOf(typeof(SecurityAttributes)),
                    Descriptor = pin.AddrOfPinnedObject()
                };
                handle = CreateNamedPipe(@"\\.\pipe\" + name, PipeAccessOutbound | FirstPipeInstance | Overlapped,
                    RejectRemoteClients, 1, FrameBytes, 0, TimeoutMs, ref attributes);
                if (handle.IsInvalid)
                {
                    int error = Marshal.GetLastWin32Error();
                    handle.Dispose();
                    throw new Win32Exception(error, "Could not create a restricted local pipe.");
                }
            }
            finally { pin.Free(); }

            NamedPipeServerStream stream = null;
            try
            {
                stream = new NamedPipeServerStream(PipeDirection.Out, true, false, handle);
                PipeSecurity actual = stream.GetAccessControl();
                AuthorizationRuleCollection rules = actual.GetAccessRules(true, true, typeof(SecurityIdentifier));
                var rule = rules.Count == 1 ? rules[0] as PipeAccessRule : null;
                if (!actual.AreAccessRulesProtected || rule == null || rule.IsInherited ||
                    !sid.Equals(rule.IdentityReference) || rule.AccessControlType != AccessControlType.Allow ||
                    rule.PipeAccessRights != PipeAccessRights.FullControl)
                    throw new InvalidOperationException("Local pipe DACL did not match the current-user rule.");
                return stream;
            }
            catch
            {
                if (stream != null) stream.Dispose();
                else handle.Dispose();
                throw;
            }
        }

        private struct ProbeEvent
        {
            public int Slot;
            public long PostedAt;
        }

        private struct Snapshot
        {
            public long At;
            public double CpuMs;
            public long PrivateBytes;
        }

        public sealed class RoundMetrics
        {
            public int MicSamples { get; set; }
            public int SystemSamples { get; set; }
            public int ProbeSamples { get; set; }
            public int MemorySamples { get; set; }
            public double WallMs { get; set; }
            public double CpuMs { get; set; }
            public double CpuHostPercent { get; set; }
            public long PrivateBytesBefore { get; set; }
            public long PrivateBytesAfter { get; set; }
            public long PrivateBytesSampledPeak { get; set; }
            public long PrivateBytesDelta { get; set; }
            public double MicP95Ms { get; set; }
            public double SystemP95Ms { get; set; }
            public double ProbeP95Ms { get; set; }
        }

        private static long Ticks(int ms) { return ms * Frequency / 1000; }
        private static double Ms(long ticks) { return ticks * 1000.0 / Frequency; }

        private static void WaitUntil(long deadline, CancellationToken token)
        {
            while (true)
            {
                token.ThrowIfCancellationRequested();
                long remaining = deadline - Stopwatch.GetTimestamp();
                if (remaining <= 0) return;
                token.WaitHandle.WaitOne((int)Math.Ceiling(Ms(remaining)));
            }
        }

        private static void CheckSlotEnd(long origin, int slot, int periodMs, long finish)
        {
            if (finish >= origin + Ticks((slot + 1) * periodMs))
                throw new TimeoutException("A scheduled sample slot was missed.");
        }

        private static long AwaitSlot(long origin, int slot, int periodMs, CancellationToken token)
        {
            long due = origin + Ticks(slot * periodMs + periodMs / 2);
            WaitUntil(due, token);
            long now = Stopwatch.GetTimestamp();
            CheckSlotEnd(origin, slot, periodMs, now);
            return now;
        }

        private static async Task<long> ReadFrame(Lane lane, CancellationToken token)
        {
            int offset = 0;
            while (offset < lane.Received.Length)
            {
                int count = await lane.Client.ReadAsync(lane.Received, offset,
                    lane.Received.Length - offset, token).ConfigureAwait(false);
                if (count == 0) throw new EndOfStreamException("Synthetic frame ended before all bytes arrived.");
                offset += count;
            }
            return Stopwatch.GetTimestamp();
        }

        private static void MeasurePipe(Lane lane, long origin, int warmSlots, long[] samples, CancellationToken token)
        {
            for (int slot = 0; slot < warmSlots + samples.Length; slot++)
            {
                AwaitSlot(origin, slot, PipePeriodMs, token);
                Task<long> read = ReadFrame(lane, token);
                long sentAt = Stopwatch.GetTimestamp();
                Task write = lane.Server.WriteAsync(lane.Payload, 0, lane.Payload.Length, token);
                // One write and one full-record read at a time; no wire ACK or extra record fields.
                if (!Task.WaitAll(new Task[] { write, read }, TimeoutMs, token))
                    throw new TimeoutException("Synthetic pipe I/O timed out.");
                for (int i = 0; i < lane.Received.Length; i++)
                    if (lane.Received[i] != lane.Payload[i]) throw new InvalidDataException("Synthetic payload changed.");
                CheckSlotEnd(origin, slot, PipePeriodMs, Stopwatch.GetTimestamp());
                if (slot >= warmSlots) samples[slot - warmSlots] = read.Result - sentAt;
            }
        }

        private static void SubmitProbes(BlockingCollection<ProbeEvent> queue, long origin,
            int totalSlots, CancellationToken token)
        {
            try
            {
                for (int slot = 0; slot < totalSlots; slot++)
                {
                    long timestamp = AwaitSlot(origin, slot, ProbePeriodMs, token);
                    if (!queue.TryAdd(new ProbeEvent { Slot = slot, PostedAt = timestamp }))
                        throw new InvalidOperationException("Synthetic response queue overrun.");
                }
            }
            finally { queue.CompleteAdding(); }
        }

        private static void HandleProbes(BlockingCollection<ProbeEvent> queue, long origin, int warmSlots,
            long[] samples, CancellationToken token)
        {
            for (int slot = 0; slot < warmSlots + samples.Length; slot++)
            {
                ProbeEvent probe;
                if (!queue.TryTake(out probe, TimeoutMs, token) || probe.Slot != slot)
                    throw new InvalidOperationException("Synthetic response event missing or out of order.");
                long handledAt = Stopwatch.GetTimestamp();
                CheckSlotEnd(origin, slot, ProbePeriodMs, handledAt);
                if (slot >= warmSlots) samples[slot - warmSlots] = handledAt - probe.PostedAt;
            }
        }

        private static Task Start(Action action, CancellationToken token)
        {
            return Task.Factory.StartNew(action, token, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        }

        private static Snapshot Sample(Process process)
        {
            long from = Stopwatch.GetTimestamp();
            process.Refresh();
            double cpuMs = process.TotalProcessorTime.TotalMilliseconds;
            long privateBytes = process.PrivateMemorySize64;
            long to = Stopwatch.GetTimestamp();
            return new Snapshot { At = from + (to - from) / 2, CpuMs = cpuMs, PrivateBytes = privateBytes };
        }

        private static double P95(long[] samples)
        {
            Array.Sort(samples);
            if (samples[0] < 0) throw new InvalidOperationException("Monotonic sample was invalid.");
            return Math.Round(Ms(samples[(int)Math.Ceiling(0.95 * samples.Length) - 1]), 4);
        }

        public static RoundMetrics Run(int warmupSeconds, int measureSeconds)
        {
            int warmPipe = warmupSeconds * (1000 / PipePeriodMs);
            int warmProbe = warmupSeconds * (1000 / ProbePeriodMs);
            var micSamples = new long[measureSeconds * (1000 / PipePeriodMs)];
            var systemSamples = new long[micSamples.Length];
            var probeSamples = new long[measureSeconds * (1000 / ProbePeriodMs)];

            using (var identity = WindowsIdentity.GetCurrent())
            using (var mic = new Lane(0x24, identity.User))
            using (var system = new Lane(0x68, identity.User))
            using (var probeQueue = new BlockingCollection<ProbeEvent>(1))
            using (var process = Process.GetCurrentProcess())
            using (var stop = new CancellationTokenSource())
            {
                CancellationToken token = stop.Token;
                long origin = Stopwatch.GetTimestamp() + Ticks(250);
                long measureFrom = origin + Ticks(warmupSeconds * 1000);
                Task[] workers = {
                    Start(() => MeasurePipe(mic, origin, warmPipe, micSamples, token), token),
                    Start(() => MeasurePipe(system, origin, warmPipe, systemSamples, token), token),
                    Start(() => SubmitProbes(probeQueue, origin, warmProbe + probeSamples.Length, token), token),
                    Start(() => HandleProbes(probeQueue, origin, warmProbe, probeSamples, token), token)
                };

                try
                {
                    Snapshot first = default(Snapshot), last = default(Snapshot);
                    long peak = 0;
                    for (int second = 0; second <= measureSeconds; second++)
                    {
                        long due = measureFrom + Ticks(second * 1000);
                        WaitUntil(due, token);
                        foreach (Task worker in workers)
                            if (worker.IsFaulted) worker.GetAwaiter().GetResult();
                        last = Sample(process);
                        if (last.At >= due + Ticks(second == 0 ? ProbePeriodMs / 2 : PipePeriodMs))
                            throw new TimeoutException("Resource snapshot exceeded its scheduling tolerance.");
                        if (second == 0) first = last;
                        peak = Math.Max(peak, last.PrivateBytes);
                    }
                    if (!Task.WaitAll(workers, TimeoutMs)) throw new TimeoutException("Synthetic jobs did not finish.");

                    double wallMs = Ms(last.At - first.At);
                    double cpuMs = last.CpuMs - first.CpuMs;
                    return new RoundMetrics {
                        MicSamples = micSamples.Length, SystemSamples = systemSamples.Length,
                        ProbeSamples = probeSamples.Length, MemorySamples = measureSeconds + 1,
                        WallMs = Math.Round(wallMs, 3), CpuMs = Math.Round(cpuMs, 3),
                        CpuHostPercent = Math.Round(100.0 * cpuMs / (wallMs * Environment.ProcessorCount), 4),
                        PrivateBytesBefore = first.PrivateBytes, PrivateBytesAfter = last.PrivateBytes,
                        PrivateBytesSampledPeak = peak, PrivateBytesDelta = last.PrivateBytes - first.PrivateBytes,
                        MicP95Ms = P95(micSamples), SystemP95Ms = P95(systemSamples), ProbeP95Ms = P95(probeSamples)
                    };
                }
                finally
                {
                    stop.Cancel();
                    mic.Dispose();
                    system.Dispose();
                    try { Task.WaitAll(workers, TimeoutMs); }
                    catch (AggregateException) { /* The original fault or timeout is reported above. */ }
                }
            }
        }
    }
}
