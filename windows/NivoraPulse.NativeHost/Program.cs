using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;
using NivoraPulse.Contracts;

// Native Messaging host. Chrome/Edge start this process and talk to it over stdin/stdout.
// It does no business logic: it relays each framed request to the receiver's named pipe and relays the reply back.
// If the receiver is not running, it answers APP_UNAVAILABLE so the extension keeps buffering and retries later.
// NOTHING else may be written to stdout (it is the protocol channel); diagnostics go to stderr.

// NIVORA_PULSE_PIPE is a development/test switch: it selects a private pipe served by a same-user console receiver.
// In production the pipe is served by the installed Windows service, whose identity we verify instead (see VerifyServer).
var devPipe = Environment.GetEnvironmentVariable("NIVORA_PULSE_PIPE");
var pipeName = devPipe ?? Protocol.DefaultPipeName;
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
    // CurrentUserOnly would make the client insist that the SERVER runs as the same user, which a service never does.
    // Anonymous impersonation level: the receiver can never act as us.
    var options = devPipe is not null ? PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly : PipeOptions.Asynchronous;
    var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, options, TokenImpersonationLevel.Anonymous);
    try
    {
        await client.ConnectAsync(1500);
        if (devPipe is null) VerifyServer(client);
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

// Refuse to talk to anything but the installed receiver (defends against a process that created the pipe name first).
// A standard user cannot open service processes (OpenProcess is denied), so we cannot inspect the server's image.
// Instead we ask the Service Control Manager, which any user may query: the pipe server must be the process that
// currently hosts the NivoraPulseReceiver service. Only an administrator can create or alter that service.
void VerifyServer(NamedPipeClientStream client)
{
    if (!Native.GetNamedPipeServerProcessId(client.SafePipeHandle, out var pid))
        throw new HostRejectedException("Cannot identify the process serving the pipe.");
    var servicePid = Native.GetServiceProcessId(Protocol.ServiceName);
    if (servicePid is null)
        throw new HostRejectedException("The Nivora Pulse receiver service is not installed or not running.");
    if (servicePid.Value != pid)
        throw new HostRejectedException("The pipe is not served by the installed Nivora Pulse receiver service.");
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

static class Native
{
    [DllImport("kernel32.dll", SetLastError = true)]
    internal static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint serverProcessId);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenSCManagerW(string? machine, string? database, uint access);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr OpenServiceW(IntPtr scm, string name, uint access);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool QueryServiceStatusEx(IntPtr service, int infoLevel, byte[] buffer, uint size, out uint needed);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool CloseServiceHandle(IntPtr handle);

    private const uint ScManagerConnect = 0x0001;
    private const uint ServiceQueryStatus = 0x0004;

    // SERVICE_STATUS_PROCESS: dwCurrentState is the 2nd DWORD, dwProcessId the 8th.
    internal static uint? GetServiceProcessId(string serviceName)
    {
        var scm = OpenSCManagerW(null, null, ScManagerConnect);
        if (scm == IntPtr.Zero) return null;
        try
        {
            var svc = OpenServiceW(scm, serviceName, ServiceQueryStatus);
            if (svc == IntPtr.Zero) return null;
            try
            {
                var buffer = new byte[36];
                if (!QueryServiceStatusEx(svc, 0, buffer, (uint)buffer.Length, out _)) return null;
                var state = BitConverter.ToUInt32(buffer, 4);
                var pid = BitConverter.ToUInt32(buffer, 28);
                return state == 4 /* SERVICE_RUNNING */ && pid != 0 ? pid : null;
            }
            finally { CloseServiceHandle(svc); }
        }
        finally { CloseServiceHandle(scm); }
    }
}
