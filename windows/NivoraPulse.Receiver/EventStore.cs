using Microsoft.Data.Sqlite;
using NivoraPulse.Contracts;

namespace NivoraPulse.Receiver;

/// <summary>One slot of an incoming batch: either a valid event or a rejected one (still consumes its seq).</summary>
public sealed record IncomingEvent(long Seq, BrowserEvent? Event, string? Error);

public sealed record IngestResult(long LastSeq, int Accepted, int Duplicates, int Rejected, long GapEvents);

public sealed record SiteUsageRow(string Day, string Domain, long TotalMs, long EstimatedMs, int Visits);

/// <summary>
/// SQLite persistence plus the delivery-semantics logic (dedupe, ordering, gap accounting).
/// Per instance the stored events are always a gap-free prefix of the sequence, except where the extension
/// explicitly declared events lost (baseSeq jump) - those are recorded in the `gaps` table.
/// </summary>
public sealed class EventStore : IDisposable
{
    private readonly SqliteConnection _db;
    private readonly object _gate = new();

    public EventStore(string path)
    {
        var dir = Path.GetDirectoryName(Path.GetFullPath(path));
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        _db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        _db.Open();
        Exec("PRAGMA journal_mode=WAL;");
        Exec("PRAGMA synchronous=NORMAL;");
        Exec(Schema);
    }

    private const string Schema = """
        CREATE TABLE IF NOT EXISTS instances (
            instance_id TEXT PRIMARY KEY,
            browser TEXT, extension_version TEXT,
            last_seq INTEGER NOT NULL DEFAULT 0,
            first_seen TEXT NOT NULL, last_seen TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS events (
            instance_id TEXT NOT NULL, seq INTEGER NOT NULL,
            event_id TEXT NOT NULL UNIQUE,
            event_type TEXT NOT NULL, browser TEXT NOT NULL,
            domain TEXT, url TEXT,
            ts TEXT NOT NULL, ts_ms INTEGER NOT NULL,
            tab_id INTEGER, window_id INTEGER, session_id TEXT,
            duration_ms INTEGER, previous_domain TEXT, previous_url TEXT,
            reason TEXT, data_quality TEXT NOT NULL, received_at TEXT NOT NULL,
            PRIMARY KEY (instance_id, seq)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ix_events_ts ON events(ts_ms);
        CREATE TABLE IF NOT EXISTS gaps (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            instance_id TEXT NOT NULL, from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, detected_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS rejected (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            instance_id TEXT NOT NULL, seq INTEGER NOT NULL, reason TEXT NOT NULL, received_at TEXT NOT NULL
        );
        -- Time per site per local day. durationMs is the length of the page visit that just ended:
        -- TAB_DEACTIVATED carries it in `domain`; URL_CHANGED carries it in `previous_domain`.
        DROP VIEW IF EXISTS v_site_usage;
        CREATE VIEW v_site_usage AS
            SELECT date(ts_ms / 1000, 'unixepoch', 'localtime') AS day,
                   COALESCE(previous_domain, domain) AS domain,
                   SUM(duration_ms) AS total_ms,
                   SUM(CASE WHEN data_quality = 'ESTIMATED' THEN duration_ms ELSE 0 END) AS estimated_ms,
                   COUNT(*) AS visits
            FROM events
            WHERE event_type IN ('TAB_DEACTIVATED', 'URL_CHANGED') AND duration_ms IS NOT NULL
            GROUP BY day, COALESCE(previous_domain, domain);
        """;

    public long GetLastSeq(string instanceId)
    {
        lock (_gate) return LastSeqUnlocked(instanceId);
    }

    public void RegisterInstance(string instanceId, string? browser, string? version)
    {
        lock (_gate)
        {
            using var cmd = Cmd("""
                INSERT INTO instances(instance_id, browser, extension_version, last_seq, first_seen, last_seen)
                VALUES($id, $b, $v, 0, $now, $now)
                ON CONFLICT(instance_id) DO UPDATE SET browser = COALESCE($b, browser),
                    extension_version = COALESCE($v, extension_version), last_seen = $now;
                """);
            cmd.Parameters.AddWithValue("$id", instanceId);
            cmd.Parameters.AddWithValue("$b", (object?)browser ?? DBNull.Value);
            cmd.Parameters.AddWithValue("$v", (object?)version ?? DBNull.Value);
            cmd.Parameters.AddWithValue("$now", Now());
            cmd.ExecuteNonQuery();
        }
    }

    /// <summary>
    /// Stores the contiguous run of events that continues the instance's sequence; ignores duplicates;
    /// stops at the first hole so the sender retransmits from there (ordering guarantee).
    /// </summary>
    public IngestResult Ingest(string instanceId, long baseSeq, IReadOnlyList<IncomingEvent> incoming)
    {
        lock (_gate)
        {
            using var tx = _db.BeginTransaction();
            RegisterInstanceUnlocked(instanceId, tx);
            var last = LastSeqUnlocked(instanceId, tx);
            long gapEvents = 0;
            int accepted = 0, duplicates = 0, rejected = 0;

            if (baseSeq > last + 1)
            {
                // The extension declared everything below baseSeq lost (its outbox overflowed). Record, don't stall.
                using var gap = Cmd("INSERT INTO gaps(instance_id, from_seq, to_seq, detected_at) VALUES($i,$f,$t,$n)", tx);
                gap.Parameters.AddWithValue("$i", instanceId);
                gap.Parameters.AddWithValue("$f", last + 1);
                gap.Parameters.AddWithValue("$t", baseSeq - 1);
                gap.Parameters.AddWithValue("$n", Now());
                gap.ExecuteNonQuery();
                gapEvents = baseSeq - 1 - last;
                last = baseSeq - 1;
            }

            foreach (var item in incoming.OrderBy(i => i.Seq))
            {
                if (item.Seq <= last) { duplicates++; continue; }
                if (item.Seq != last + 1) break; // hole: wait for retransmission

                if (item.Event is null)
                {
                    rejected++;
                    using var rej = Cmd("INSERT INTO rejected(instance_id, seq, reason, received_at) VALUES($i,$s,$r,$n)", tx);
                    rej.Parameters.AddWithValue("$i", instanceId);
                    rej.Parameters.AddWithValue("$s", item.Seq);
                    rej.Parameters.AddWithValue("$r", item.Error ?? "invalid");
                    rej.Parameters.AddWithValue("$n", Now());
                    rej.ExecuteNonQuery();
                }
                else if (InsertEvent(item.Event, tx)) accepted++;
                else duplicates++; // same eventId already stored
                last = item.Seq;
            }

            using (var upd = Cmd("UPDATE instances SET last_seq = $l, last_seen = $n WHERE instance_id = $i", tx))
            {
                upd.Parameters.AddWithValue("$l", last);
                upd.Parameters.AddWithValue("$n", Now());
                upd.Parameters.AddWithValue("$i", instanceId);
                upd.ExecuteNonQuery();
            }
            tx.Commit();
            return new IngestResult(last, accepted, duplicates, rejected, gapEvents);
        }
    }

    public IReadOnlyList<SiteUsageRow> GetSiteUsage(string? day = null)
    {
        lock (_gate)
        {
            using var cmd = Cmd("SELECT day, domain, total_ms, estimated_ms, visits FROM v_site_usage WHERE ($d IS NULL OR day = $d) ORDER BY day DESC, total_ms DESC");
            cmd.Parameters.AddWithValue("$d", (object?)day ?? DBNull.Value);
            using var r = cmd.ExecuteReader();
            var rows = new List<SiteUsageRow>();
            while (r.Read()) rows.Add(new SiteUsageRow(r.GetString(0), r.GetString(1), r.GetInt64(2), r.GetInt64(3), r.GetInt32(4)));
            return rows;
        }
    }

    public long Count(string table)
    {
        lock (_gate)
        {
            using var cmd = Cmd($"SELECT COUNT(*) FROM {table}"); // table is an internal constant, never user input
            return (long)cmd.ExecuteScalar()!;
        }
    }

    public void Dispose() => _db.Dispose();

    // ---- helpers ----
    private bool InsertEvent(BrowserEvent e, SqliteTransaction tx)
    {
        using var cmd = Cmd("""
            INSERT OR IGNORE INTO events(instance_id, seq, event_id, event_type, browser, domain, url, ts, ts_ms, tab_id, window_id,
                session_id, duration_ms, previous_domain, previous_url, reason, data_quality, received_at)
            VALUES($inst,$seq,$eid,$type,$br,$dom,$url,$ts,$tsms,$tab,$win,$sess,$dur,$pdom,$purl,$reason,$q,$now)
            """, tx);
        cmd.Parameters.AddWithValue("$inst", e.InstanceId);
        cmd.Parameters.AddWithValue("$seq", e.Seq);
        cmd.Parameters.AddWithValue("$eid", e.EventId);
        cmd.Parameters.AddWithValue("$type", e.EventType);
        cmd.Parameters.AddWithValue("$br", e.Browser);
        cmd.Parameters.AddWithValue("$dom", (object?)e.Domain ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$url", (object?)e.Url ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$ts", e.Timestamp!.Value.UtcDateTime.ToString("O"));
        cmd.Parameters.AddWithValue("$tsms", e.Timestamp!.Value.ToUnixTimeMilliseconds());
        cmd.Parameters.AddWithValue("$tab", (object?)e.TabId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$win", (object?)e.WindowId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$sess", (object?)e.SessionId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$dur", (object?)e.DurationMs ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$pdom", (object?)e.PreviousDomain ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$purl", (object?)e.PreviousUrl ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$reason", (object?)e.Reason ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$q", e.DataQuality);
        cmd.Parameters.AddWithValue("$now", Now());
        return cmd.ExecuteNonQuery() == 1;
    }

    private void RegisterInstanceUnlocked(string instanceId, SqliteTransaction tx)
    {
        using var cmd = Cmd("INSERT OR IGNORE INTO instances(instance_id, last_seq, first_seen, last_seen) VALUES($i, 0, $n, $n)", tx);
        cmd.Parameters.AddWithValue("$i", instanceId);
        cmd.Parameters.AddWithValue("$n", Now());
        cmd.ExecuteNonQuery();
    }

    private long LastSeqUnlocked(string instanceId, SqliteTransaction? tx = null)
    {
        using var cmd = Cmd("SELECT last_seq FROM instances WHERE instance_id = $i", tx);
        cmd.Parameters.AddWithValue("$i", instanceId);
        return cmd.ExecuteScalar() is long l ? l : 0;
    }

    private SqliteCommand Cmd(string sql, SqliteTransaction? tx = null)
    {
        var c = _db.CreateCommand();
        c.CommandText = sql;
        c.Transaction = tx;
        return c;
    }

    private void Exec(string sql) { using var c = Cmd(sql); c.ExecuteNonQuery(); }
    private static string Now() => DateTimeOffset.UtcNow.ToString("O");
}
