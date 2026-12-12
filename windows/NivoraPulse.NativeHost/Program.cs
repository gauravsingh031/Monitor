using System.IO.Pipes;
using System.Text.Json;
using NivoraPulse.Contracts;

// Native Messaging host. Chrome/Edge start this process and talk to it over stdin/stdout.
// It does no business logic: it relays each framed request to the receiver's named pipe and relays the reply back.
// If the receiver is not running, it answers APP_UNAVAILABLE so the extension keeps buffering and retries later.
// NOTHING else may be written to stdout (it is the protocol channel); diagnostics go to stderr.

var pipeName = Environment.GetEnvironmentVariable("NIVORA_PULSE_PIPE") ?? Protocol.DefaultPipeName;
var origin = args.FirstOrDefault(a => a.StartsWith("chrome-extension://", StringComparison.Ordinal)) ?? "";

await using var stdin = Console.OpenStandardInput();
await using var stdout = Console.OpenStandardOutput();
NamedPipeClientStream? pipe = null;

try
{
    while (true)
    {
        var request = await FrameCodec.ReadFrameAsync(stdin);
        if (request is null) break; // browser closed the port

        try
        {
            pipe ??= await ConnectAsync();
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await FrameCodec.WriteFrameAsync(pipe, request, timeout.Token);
            var reply = await FrameCodec.ReadFrameAsync(pipe, ct: timeout.Token)
                        ?? throw new IOException("Receiver closed the connection.");
            await FrameCodec.WriteFrameAsync(stdout, reply);
        }
        catch (Exception ex) when (ex is IOException or TimeoutException or OperationCanceledException or UnauthorizedAccessException or InvalidDataException or HostRejectedException)
        {
            if (pipe is not null) await pipe.DisposeAsync();
            pipe = null;
            var code = ex is HostRejectedException ? "FORBIDDEN" : "APP_UNAVAILABLE";
            await FrameCodec.WriteJsonAsync(stdout, new { type = "error", id = TryGetId(request), code, message = ex.Message });
            Console.Error.WriteLine($"[NativeHost] {code}: {ex.Message}");
        }
    }
}
finally
{
    if (pipe is not null) await pipe.DisposeAsync();
}
return 0;

async Task<NamedPipeClientStream> ConnectAsync()
{
    var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
    try
    {
        await client.ConnectAsync(1500);
        // Tell the receiver which extension launched us; it checks the origin against its allow-list.
        await FrameCodec.WriteJsonAsync(client, new { type = "host-hello", origin, pid = Environment.ProcessId });
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var reply = await FrameCodec.ReadFrameAsync(client, ct: cts.Token) ?? throw new IOException("Receiver closed the connection.");
        using var doc = JsonDocument.Parse(reply);
        if (doc.RootElement.GetProperty("type").GetString() != "host-ok")
            throw new HostRejectedException(doc.RootElement.TryGetProperty("message", out var m) ? m.GetString() ?? "Rejected" : "Rejected");
        return client;
    }
    catch
    {
        await client.DisposeAsync();
        throw;
    }
}

static string? TryGetId(byte[] frame)
{
    try
    {
        using var doc = JsonDocument.Parse(frame);
        return doc.RootElement.TryGetProperty("id", out var id) ? id.ToString() : null;
    }
    catch (JsonException) { return null; }
}

sealed class HostRejectedException(string message) : Exception(message);
