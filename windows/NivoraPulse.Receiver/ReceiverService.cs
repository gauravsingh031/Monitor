using Microsoft.Extensions.Hosting;

namespace NivoraPulse.Receiver;

/// <summary>Hosts the pipe server. Runs identically as a console app (Ctrl+C) and as a Windows service (SCM stop).</summary>
public sealed class ReceiverService(ReceiverOptions options, EventStore store, Action<string> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        log($"Receiver listening on pipe '{options.PipeName}' (access: {(options.AllowedUserSids.Count == 0 ? "current user only" : options.AllowedUserSids.Count + " allowed user(s) + SYSTEM")}).");
        try
        {
            await new PipeServer(options, new RequestHandler(store, log: log), log).RunAsync(stoppingToken);
        }
        catch (OperationCanceledException) { /* normal stop */ }
        catch (Exception ex)
        {
            // e.g. someone else already owns the pipe name. Fail loudly so the service manager's recovery policy restarts us.
            log($"FATAL: {ex.GetType().Name}: {ex.Message}");
            throw;
        }
        log("Stopped.");
    }
}
