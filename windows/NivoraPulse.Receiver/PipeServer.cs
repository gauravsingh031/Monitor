using System.IO.Pipes;
using System.Text.Json;
using NivoraPulse.Contracts;

namespace NivoraPulse.Receiver;

public sealed class ReceiverOptions
{
    public string PipeName { get; init; } = Protocol.DefaultPipeName;
    /// <summary>Extension IDs allowed to talk to us. Empty = accept any extension that the browser lets launch the host.</summary>
    public IReadOnlySet<string> AllowedExtensionIds { get; init; } = new HashSet<string>();
}

/// <summary>
/// Named-pipe server. Pipes are created with CurrentUserOnly, so other Windows accounts cannot connect.
/// Every connection starts with a host-hello frame that carries the extension origin Chrome gave the native host.
/// </summary>
public sealed class PipeServer(ReceiverOptions options, RequestHandler handler, Action<string>? log = null)
{
    public async Task RunAsync(CancellationToken ct)
    {
        var connections = new List<Task>();
        while (!ct.IsCancellationRequested)
        {
            var server = new NamedPipeServerStream(options.PipeName, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances,
                PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            try { await server.WaitForConnectionAsync(ct); }
            catch (OperationCanceledException) { await server.DisposeAsync(); break; }

            connections.RemoveAll(t => t.IsCompleted);
            connections.Add(Task.Run(() => ServeAsync(server, ct), CancellationToken.None));
        }
        await Task.WhenAll(connections);
    }

    private async Task ServeAsync(NamedPipeServerStream pipe, CancellationToken ct)
    {
        await using var _ = pipe;
        try
        {
            var hello = await FrameCodec.ReadFrameAsync(pipe, ct: ct);
            if (hello is null) return;
            if (!OriginAllowed(hello, out var reason))
            {
                log?.Invoke("rejected host connection: " + reason);
                await FrameCodec.WriteFrameAsync(pipe, RequestHandler.Error(null, "FORBIDDEN", reason), ct);
                return;
            }
            await FrameCodec.WriteJsonAsync(pipe, new { type = "host-ok" }, ct);

            while (!ct.IsCancellationRequested)
            {
                var request = await FrameCodec.ReadFrameAsync(pipe, ct: ct);
                if (request is null) break;
                await FrameCodec.WriteFrameAsync(pipe, handler.Handle(request), ct);
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) when (ex is IOException or InvalidDataException or JsonException)
        {
            log?.Invoke("connection closed: " + ex.GetType().Name);
        }
    }

    private bool OriginAllowed(byte[] helloFrame, out string reason)
    {
        reason = "";
        if (options.AllowedExtensionIds.Count == 0) return true;
        string? origin = null;
        try
        {
            using var doc = JsonDocument.Parse(helloFrame);
            if (doc.RootElement.TryGetProperty("origin", out var o)) origin = o.GetString();
        }
        catch (JsonException) { }

        const string prefix = "chrome-extension://";
        var id = origin is not null && origin.StartsWith(prefix, StringComparison.Ordinal) ? origin[prefix.Length..].TrimEnd('/') : null;
        if (id is not null && options.AllowedExtensionIds.Contains(id)) return true;
        reason = "Extension is not allowed to connect to this app.";
        return false;
    }
}
