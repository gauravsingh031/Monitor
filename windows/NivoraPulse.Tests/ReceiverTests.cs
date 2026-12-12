using NivoraPulse.Receiver;
using static NivoraPulse.Tests.Json;

namespace NivoraPulse.Tests;

public class ReceiverTests
{
    private const string A = "11111111-aaaa-bbbb-cccc-000000000001";
    private const string B = "22222222-aaaa-bbbb-cccc-000000000002";

    private static RequestHandler Handler(EventStore s) => new(s, () => T0.AddHours(1));

    [Fact]
    public void Hello_reports_zero_for_new_instance_and_last_seq_afterwards()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        Assert.Equal(0, Parse(h.Handle(Hello(A))).GetProperty("lastSeq").GetInt64());
        h.Handle(Batch(A, 1, Event(A, 1), Event(A, 2)));
        Assert.Equal(2, Parse(h.Handle(Hello(A))).GetProperty("lastSeq").GetInt64());
    }

    [Fact]
    public void In_order_batch_is_stored_and_acked()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        var r = Parse(h.Handle(Batch(A, 1, Event(A, 1), Event(A, 2), Event(A, 3))));
        Assert.Equal("ack", r.GetProperty("type").GetString());
        Assert.Equal(3, r.GetProperty("ackedSeq").GetInt64());
        Assert.Equal(3, r.GetProperty("accepted").GetInt32());
        Assert.Equal(3, store.Count("events"));
    }

    [Fact]
    public void Retransmitted_events_are_not_processed_twice()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        h.Handle(Batch(A, 1, Event(A, 1), Event(A, 2)));
        var r = Parse(h.Handle(Batch(A, 1, Event(A, 1), Event(A, 2), Event(A, 3))));
        Assert.Equal(3, r.GetProperty("ackedSeq").GetInt64());
        Assert.Equal(2, r.GetProperty("duplicates").GetInt32());
        Assert.Equal(1, r.GetProperty("accepted").GetInt32());
        Assert.Equal(3, store.Count("events"));
    }

    [Fact]
    public void Out_of_order_batch_is_reordered_by_seq()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        var r = Parse(h.Handle(Batch(A, 1, Event(A, 3), Event(A, 1), Event(A, 2))));
        Assert.Equal(3, r.GetProperty("ackedSeq").GetInt64());
        Assert.Equal(3, store.Count("events"));
    }

    [Fact]
    public void A_hole_stops_ingestion_so_the_sender_retransmits_in_order()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        var r = Parse(h.Handle(Batch(A, 1, Event(A, 1), Event(A, 3), Event(A, 4))));
        Assert.Equal(1, r.GetProperty("ackedSeq").GetInt64()); // seq 2 missing: 3 and 4 are NOT stored
        Assert.Equal(1, store.Count("events"));
        r = Parse(h.Handle(Batch(A, 2, Event(A, 2), Event(A, 3), Event(A, 4))));
        Assert.Equal(4, r.GetProperty("ackedSeq").GetInt64());
        Assert.Equal(4, store.Count("events"));
    }

    [Fact]
    public void Declared_loss_via_baseSeq_is_recorded_and_does_not_stall()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        h.Handle(Batch(A, 1, Event(A, 1)));
        var r = Parse(h.Handle(Batch(A, 50, Event(A, 50), Event(A, 51)))); // extension overflowed: 2..49 gone
        Assert.Equal(51, r.GetProperty("ackedSeq").GetInt64());
        Assert.Equal(1, store.Count("gaps"));
        Assert.Equal(3, store.Count("events"));
    }

    [Fact]
    public void Invalid_events_are_rejected_but_consume_their_seq()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        var bad = Event(A, 2, type: "KEYSTROKE");
        var priv = Event(A, 3, incognito: true);
        var r = Parse(h.Handle(Batch(A, 1, Event(A, 1), bad, priv, Event(A, 4))));
        Assert.Equal(4, r.GetProperty("ackedSeq").GetInt64());
        Assert.Equal(2, r.GetProperty("rejected").GetInt32());
        Assert.Equal(2, store.Count("events"));
        Assert.Equal(2, store.Count("rejected"));
    }

    [Fact]
    public void Url_query_fragment_and_credentials_are_stripped_even_if_the_sender_forgot()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        h.Handle(Batch(A, 1, Event(A, 1, url: "https://user:pw@example.com/path/x?token=SECRET#frag")));
        using var cmd = typeof(EventStore).GetField("_db", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
            .GetValue(store) as Microsoft.Data.Sqlite.SqliteConnection ?? throw new InvalidOperationException();
        using var q = cmd.CreateCommand(); q.CommandText = "SELECT url FROM events";
        Assert.Equal("https://example.com/path/x", q.ExecuteScalar());
    }

    [Theory]
    [InlineData("ftp://example.com/")]
    [InlineData("not a url")]
    public void Non_http_urls_are_rejected(string url)
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        var r = Parse(h.Handle(Batch(A, 1, Event(A, 1, url: url))));
        Assert.Equal(1, r.GetProperty("rejected").GetInt32());
    }

    [Fact]
    public void Multiple_browser_instances_have_independent_sequences()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        h.Handle(Batch(A, 1, Event(A, 1), Event(A, 2)));
        h.Handle(Batch(B, 1, Event(B, 1)));
        Assert.Equal(2, store.GetLastSeq(A));
        Assert.Equal(1, store.GetLastSeq(B));
        Assert.Equal(3, store.Count("events"));
    }

    [Fact]
    public void State_survives_receiver_restart()
    {
        using var db = new TempDb();
        using (var s1 = db.Open()) Handler(s1).Handle(Batch(A, 1, Event(A, 1), Event(A, 2)));
        using var s2 = db.Open();
        var r = Parse(Handler(s2).Handle(Batch(A, 1, Event(A, 1), Event(A, 2), Event(A, 3))));
        Assert.Equal(2, r.GetProperty("duplicates").GetInt32());
        Assert.Equal(3, r.GetProperty("ackedSeq").GetInt64());
    }

    [Fact]
    public void Site_usage_sums_each_ended_visit_exactly_once()
    {
        using var db = new TempDb(); using var store = db.Open(); var h = Handler(store);
        h.Handle(Batch(A, 1,
            Event(A, 1, "TAB_ACTIVATED", "github.com"),
            Event(A, 2, "URL_CHANGED", "docs.rs", durationMs: 60_000, previousDomain: "github.com"),  // 60 s on github.com
            Event(A, 3, "TAB_DEACTIVATED", "docs.rs", durationMs: 30_000),                              // 30 s on docs.rs
            Event(A, 4, "TAB_ACTIVATED", "github.com"),
            Event(A, 5, "TAB_DEACTIVATED", "github.com", durationMs: 15_000, quality: "ESTIMATED"),     // +15 s (estimated)
            Event(A, 6, "SESSION_ENDED", "github.com", durationMs: 200_000)));                          // must NOT be summed
        var rows = store.GetSiteUsage().ToDictionary(r => r.Domain);
        Assert.Equal(75_000, rows["github.com"].TotalMs);
        Assert.Equal(15_000, rows["github.com"].EstimatedMs);
        Assert.Equal(30_000, rows["docs.rs"].TotalMs);
    }

    [Theory]
    [InlineData("{not json")]
    [InlineData("[]")]
    [InlineData("{\"type\":\"nope\",\"id\":\"1\"}")]
    [InlineData("{\"type\":\"batch\",\"id\":\"1\",\"instanceId\":\"x\"}")]
    public void Malformed_requests_get_an_error_reply_not_a_crash(string json)
    {
        using var db = new TempDb(); using var store = db.Open();
        var r = Parse(Handler(store).Handle(System.Text.Encoding.UTF8.GetBytes(json)));
        Assert.Equal("error", r.GetProperty("type").GetString());
    }
}
