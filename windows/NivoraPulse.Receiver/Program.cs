using System.Security.Principal;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging;
using NivoraPulse.Contracts;
using NivoraPulse.Receiver;

// Nivora Pulse browser-activity receiver. Runs as a console app or as the "NivoraPulseReceiver" Windows service.
//   NivoraPulse.Receiver [--db <file>] [--pipe <name>] [--allow-extension <id>]... [--allow-user <SID>]... [--log <file>]
//   NivoraPulse.Receiver report [--db <file>] [--day yyyy-MM-dd]       print time per site
//
// --allow-user is for service mode: the service account is not the browser user, so the pipe gets an explicit ACL
// (SYSTEM + the listed user SIDs; network access denied). Without it the pipe is restricted to the current user.

var isService = WindowsServiceHelpers.IsWindowsService();
var dataRoot = Path.Combine(Environment.GetFolderPath(isService ? Environment.SpecialFolder.CommonApplicationData : Environment.SpecialFolder.LocalApplicationData), "NivoraPulse");
var dbPath = Path.Combine(dataRoot, "pulse.db");
string? logPath = isService ? Path.Combine(dataRoot, "logs", "receiver.log") : null;
var pipeName = Protocol.DefaultPipeName;
var allowedExtensions = new HashSet<string>();
var allowedSids = new List<string>();
string? day = null;
var dbGiven = false;
var report = args.Length > 0 && args[0] == "report";

for (var i = report ? 1 : 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--db" when i + 1 < args.Length: dbPath = args[++i]; dbGiven = true; break;
        case "--pipe" when i + 1 < args.Length: pipeName = args[++i]; break;
        case "--allow-extension" when i + 1 < args.Length: allowedExtensions.Add(args[++i]); break;
        case "--allow-user" when i + 1 < args.Length:
            try { allowedSids.Add(new SecurityIdentifier(args[++i]).Value); }
            catch (ArgumentException) { Console.Error.WriteLine($"Not a valid SID: {args[i]}"); return 2; }
            break;
        case "--log" when i + 1 < args.Length: logPath = args[++i]; break;
        case "--day" when i + 1 < args.Length: day = args[++i]; break;
        default:
            Console.Error.WriteLine($"Unknown or incomplete argument: {args[i]}");
            return 2;
    }
}

// "report" run by a user: default to the service's database if it exists (the service keeps it in ProgramData).
var serviceDb = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "NivoraPulse", "pulse.db");
if (report && !dbGiven && File.Exists(serviceDb)) dbPath = serviceDb;

using var store = new EventStore(dbPath);

if (report)
{
    Console.WriteLine($"{"Day",-11}{"Domain",-40}{"Time",-12}{"of which est.",-14}Visits");
    foreach (var r in store.GetSiteUsage(day))
        Console.WriteLine($"{r.Day,-11}{r.Domain,-40}{TimeSpan.FromMilliseconds(r.TotalMs):hh\\:mm\\:ss,-12}{TimeSpan.FromMilliseconds(r.EstimatedMs):hh\\:mm\\:ss,-14}{r.Visits}");
    return 0;
}

var file = logPath is null ? null : new FileLog(logPath);
void Log(string m)
{
    var line = $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss} {m}";
    if (!isService) Console.WriteLine(line);
    file?.Write(line);
}

if (allowedExtensions.Count == 0) Log("WARNING: no --allow-extension given; any extension permitted to launch the native host may connect.");
Log($"Database: {dbPath}");

var options = new ReceiverOptions { PipeName = pipeName, AllowedExtensionIds = allowedExtensions, AllowedUserSids = allowedSids };
var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings { Args = [], ContentRootPath = AppContext.BaseDirectory });
builder.Logging.ClearProviders(); // we log ourselves (file); the Event Log provider would need an admin-registered source
builder.Services.AddWindowsService(o => o.ServiceName = NivoraPulse.Contracts.Protocol.ServiceName);
builder.Services.AddHostedService(_ => new ReceiverService(options, store, Log));
await builder.Build().RunAsync();
return 0;
