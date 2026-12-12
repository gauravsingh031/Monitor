using System.Text.Json;
using NivoraPulse.Contracts;

namespace NivoraPulse.Receiver;

/// <summary>Transport-independent protocol logic: one request frame in, one reply frame out.</summary>
public sealed class RequestHandler(EventStore store, Func<DateTimeOffset>? clock = null, Action<string>? log = null)
{
    private readonly Func<DateTimeOffset> _clock = clock ?? (() => DateTimeOffset.UtcNow);

    public byte[] Handle(byte[] frame)
    {
        string? id = null;
        try
        {
            using var doc = JsonDocument.Parse(frame);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return Error(null, "BAD_REQUEST", "Expected a JSON object.");
            id = root.TryGetProperty("id", out var idEl) ? idEl.ToString() : null;
            var type = root.TryGetProperty("type", out var t) ? t.GetString() : null;

            return type switch
            {
                "hello" => HandleHello(id, root),
                "batch" => HandleBatch(id, root),
                _ => Error(id, "BAD_REQUEST", $"Unknown message type '{type}'."),
            };
        }
        catch (JsonException ex) { return Error(id, "BAD_REQUEST", "Invalid JSON: " + ex.Message); }
        catch (Exception ex)
        {
            log?.Invoke("internal error: " + ex.GetType().Name);
            return Error(id, "INTERNAL", "Receiver failed to process the request.");
        }
    }

    private byte[] HandleHello(string? id, JsonElement root)
    {
        var instanceId = Str(root, "instanceId");
        if (!ValidInstanceId(instanceId)) return Error(id, "BAD_REQUEST", "Missing or invalid instanceId.");
        store.RegisterInstance(instanceId!, Str(root, "browser", 32), Str(root, "extensionVersion", 32));
        return Serialize(new { type = "welcome", id, protocol = Protocol.Version, lastSeq = store.GetLastSeq(instanceId!) });
    }

    private byte[] HandleBatch(string? id, JsonElement root)
    {
        var instanceId = Str(root, "instanceId");
        if (!ValidInstanceId(instanceId)) return Error(id, "BAD_REQUEST", "Missing or invalid instanceId.");
        if (!root.TryGetProperty("events", out var events) || events.ValueKind != JsonValueKind.Array || events.GetArrayLength() > 500)
            return Error(id, "BAD_REQUEST", "events must be an array of at most 500 items.");
        var baseSeq = root.TryGetProperty("baseSeq", out var b) && b.TryGetInt64(out var bs) ? bs : 0;

        var now = _clock();
        var incoming = new List<IncomingEvent>();
        foreach (var el in events.EnumerateArray())
        {
            long seq = el.ValueKind == JsonValueKind.Object && el.TryGetProperty("seq", out var s) && s.TryGetInt64(out var sv) ? sv : 0;
            if (seq <= 0) continue; // cannot be ordered, cannot be acknowledged: ignore (the extension never sends these)
            BrowserEvent? ev = null;
            string? error;
            try
            {
                ev = el.Deserialize<BrowserEvent>(JsonDefaults.Options);
                error = ev is null ? "empty event" : EventValidator.Validate(ev, instanceId!, now);
            }
            catch (JsonException ex) { error = "malformed: " + ex.Message; }
            incoming.Add(error is null ? new IncomingEvent(seq, ev, null) : new IncomingEvent(seq, null, error));
        }

        var result = store.Ingest(instanceId!, baseSeq, incoming);
        if (result.Rejected > 0 || result.GapEvents > 0)
            log?.Invoke($"instance {instanceId![..8]}: accepted={result.Accepted} dup={result.Duplicates} rejected={result.Rejected} gapEvents={result.GapEvents}");
        return Serialize(new { type = "ack", id, ackedSeq = result.LastSeq, accepted = result.Accepted, duplicates = result.Duplicates, rejected = result.Rejected });
    }

    private static bool ValidInstanceId(string? v) => v is { Length: >= 8 and <= 64 } && v.All(c => char.IsAsciiLetterOrDigit(c) || c == '-');
    private static string? Str(JsonElement root, string name, int max = 64) =>
        root.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.String && p.GetString() is { } s && s.Length <= max ? s : null;
    private static byte[] Serialize<T>(T value) => JsonSerializer.SerializeToUtf8Bytes(value, JsonDefaults.Options);
    public static byte[] Error(string? id, string code, string message) => Serialize(new { type = "error", id, code, message });
}
