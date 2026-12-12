using System.Buffers.Binary;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace NivoraPulse.Contracts;

/// <summary>Constants shared by the extension, the native host and the receiver.</summary>
public static class Protocol
{
    public const int Version = 1;
    public const string HostName = "com.nivora.pulse.monitor";
    public const string DefaultPipeName = "NivoraPulse.Monitor.v1";
    public const string ServiceName = "NivoraPulseReceiver";
    /// <summary>Upper bound for a single frame. Chrome itself limits host-to-browser messages to 1 MiB.</summary>
    public const int MaxFrameBytes = 1024 * 1024;
}

public static class JsonDefaults
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
}

/// <summary>
/// Chrome Native Messaging framing: 4-byte little-endian length, then UTF-8 JSON.
/// The receiver pipe uses the very same framing, so the native host is a plain byte relay.
/// </summary>
public static class FrameCodec
{
    /// <returns>The payload, or null on clean end-of-stream.</returns>
    public static async Task<byte[]?> ReadFrameAsync(Stream stream, int maxBytes = Protocol.MaxFrameBytes, CancellationToken ct = default)
    {
        var header = new byte[4];
        var n = await ReadExactAsync(stream, header, ct);
        if (n == 0) return null;
        if (n < 4) throw new EndOfStreamException("Truncated frame header.");
        var length = BinaryPrimitives.ReadUInt32LittleEndian(header);
        if (length > maxBytes) throw new InvalidDataException($"Frame of {length} bytes exceeds the {maxBytes} byte limit.");
        var payload = new byte[length];
        if (await ReadExactAsync(stream, payload, ct) < length) throw new EndOfStreamException("Truncated frame payload.");
        return payload;
    }

    public static async Task WriteFrameAsync(Stream stream, ReadOnlyMemory<byte> payload, CancellationToken ct = default)
    {
        if (payload.Length > Protocol.MaxFrameBytes) throw new InvalidDataException("Frame too large.");
        var buffer = new byte[4 + payload.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(buffer, (uint)payload.Length);
        payload.CopyTo(buffer.AsMemory(4));
        await stream.WriteAsync(buffer, ct); // single write => frames never interleave
        await stream.FlushAsync(ct);
    }

    public static Task WriteJsonAsync<T>(Stream stream, T value, CancellationToken ct = default) =>
        WriteFrameAsync(stream, JsonSerializer.SerializeToUtf8Bytes(value, JsonDefaults.Options), ct);

    private static async Task<int> ReadExactAsync(Stream stream, byte[] buffer, CancellationToken ct)
    {
        var total = 0;
        while (total < buffer.Length)
        {
            var read = await stream.ReadAsync(buffer.AsMemory(total), ct);
            if (read == 0) break;
            total += read;
        }
        return total;
    }
}
