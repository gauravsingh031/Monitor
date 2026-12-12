using NivoraPulse.Contracts;
using NivoraPulse.Receiver;

// Nivora Pulse browser-activity receiver.
//   NivoraPulse.Receiver [--db <file>] [--pipe <name>] [--allow-extension <id>]...     run the receiver
//   NivoraPulse.Receiver report [--db <file>] [--day yyyy-MM-dd]                       print time per site

var dbPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NivoraPulse", "pulse.db");
var pipeName = Protocol.DefaultPipeName;
var allowed = new HashSet<string>();
string? day = null;
var report = args.Length > 0 && args[0] == "report";

for (var i = report ? 1 : 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--db" when i + 1 < args.Length: dbPath = args[++i]; break;
        case "--pipe" when i + 1 < args.Length: pipeName = args[++i]; break;
        case "--allow-extension" when i + 1 < args.Length: allowed.Add(args[++i]); break;
        case "--day" when i + 1 < args.Length: day = args[++i]; break;
        default:
            Console.Error.WriteLine($"Unknown or incomplete argument: {args[i]}");
            return 2;
    }
}

using var store = new EventStore(dbPath);

if (report)
{
    var rows = store.GetSiteUsage(day);
    Console.WriteLine($"{"Day",-11}{"Domain",-40}{"Time",-12}{"of which est.",-14}Visits");
    foreach (var r in rows)
        Console.WriteLine($"{r.Day,-11}{r.Domain,-40}{TimeSpan.FromMilliseconds(r.TotalMs):hh\\:mm\\:ss,-12}{TimeSpan.FromMilliseconds(r.EstimatedMs):hh\\:mm\\:ss,-14}{r.Visits}");
    return 0;
}

using var cts = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) => { e.Cancel = true; cts.Cancel(); };

void Log(string m) => Console.WriteLine($"{DateTimeOffset.Now:HH:mm:ss} {m}");
var options = new ReceiverOptions { PipeName = pipeName, AllowedExtensionIds = allowed };
Log($"Nivora Pulse receiver listening on pipe '{pipeName}'. Database: {dbPath}");
if (allowed.Count == 0) Log("WARNING: no --allow-extension given; any extension permitted to launch the native host may connect.");

await new PipeServer(options, new RequestHandler(store, log: Log), Log).RunAsync(cts.Token);
Log("Stopped.");
return 0;
