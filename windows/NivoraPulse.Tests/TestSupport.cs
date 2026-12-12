using System.Text.Json;
using System.Text.Json.Nodes;
using NivoraPulse.Contracts;
using NivoraPulse.Receiver;

namespace NivoraPulse.Tests;

internal sealed class TempDb : IDisposable
{
    public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "pulse-test-" + Guid.NewGuid().ToString("N") + ".db");
    public EventStore Open() => new(Path);
    public void Dispose()
    {
        foreach (var f in new[] { Path, Path + "-wal", Path + "-shm" })
            try { File.Delete(f); } catch { /* best effort */ }
    }
}

internal static class Json
{
    public static readonly DateTimeOffset T0 = new(2026, 12, 12, 10, 0, 0, TimeSpan.Zero);

    public static JsonObject Event(string instance, long seq, string type = "TAB_ACTIVATED", string domain = "github.com",
        long? durationMs = null, string? previousDomain = null, string? url = null, string quality = "OBSERVED", bool incognito = false) => new()
    {
        ["schemaVersion"] = 1, ["eventId"] = $"{instance}-{seq}", ["instanceId"] = instance, ["seq"] = seq,
        ["eventType"] = type, ["browser"] = "Chrome", ["domain"] = domain, ["url"] = url,
        ["timestamp"] = T0.AddSeconds(seq).ToString("O"), ["tabId"] = 1, ["windowId"] = 1, ["sessionId"] = "s1",
        ["durationMs"] = durationMs, ["previousDomain"] = previousDomain, ["previousUrl"] = null, ["reason"] = "test",
        ["dataQuality"] = quality, ["incognito"] = incognito,
    };

    public static byte[] Batch(string instance, long baseSeq, params JsonObject[] events) =>
        JsonSerializer.SerializeToUtf8Bytes(new JsonObject
        {
            ["type"] = "batch", ["id"] = "b1", ["instanceId"] = instance, ["baseSeq"] = baseSeq,
            ["events"] = new JsonArray(events.Select(e => (JsonNode?)e.DeepClone()).ToArray()),
        });

    public static byte[] Hello(string instance) =>
        JsonSerializer.SerializeToUtf8Bytes(new { type = "hello", id = "h1", protocol = 1, instanceId = instance, browser = "Chrome", extensionVersion = "0.1.0" });

    public static JsonElement Parse(byte[] reply) => JsonDocument.Parse(reply).RootElement.Clone();
}
