namespace NivoraPulse.Contracts;

public static class EventTypes
{
    public const string TabActivated = "TAB_ACTIVATED";
    public const string TabDeactivated = "TAB_DEACTIVATED";
    public const string UrlChanged = "URL_CHANGED";
    public const string WindowFocused = "WINDOW_FOCUSED";
    public const string WindowBlurred = "WINDOW_BLURRED";
    public const string TabClosed = "TAB_CLOSED";
    public const string SessionStarted = "SESSION_STARTED";
    public const string SessionEnded = "SESSION_ENDED";
    public const string IdleStarted = "IDLE_STARTED";
    public const string IdleEnded = "IDLE_ENDED";

    public static readonly IReadOnlySet<string> All = new HashSet<string>
    {
        TabActivated, TabDeactivated, UrlChanged, WindowFocused, WindowBlurred, TabClosed,
        SessionStarted, SessionEnded, IdleStarted, IdleEnded,
    };
}

public static class DataQuality
{
    /// <summary>Both edges of the interval were seen by the extension.</summary>
    public const string Observed = "OBSERVED";
    /// <summary>An edge was inferred (idle back-dating, sleep/crash recovery, unwitnessed change).</summary>
    public const string Estimated = "ESTIMATED";
}

/// <summary>Wire model of one activity event (schema/event.schema.json).</summary>
public sealed class BrowserEvent
{
    public int SchemaVersion { get; set; }
    public string? EventId { get; set; }
    public string? InstanceId { get; set; }
    public long Seq { get; set; }
    public string? EventType { get; set; }
    public string? Browser { get; set; }
    public string? Domain { get; set; }
    public string? Url { get; set; }
    public DateTimeOffset? Timestamp { get; set; }
    public long? TabId { get; set; }
    public long? WindowId { get; set; }
    public string? SessionId { get; set; }
    /// <summary>For TAB_DEACTIVATED / URL_CHANGED: length of the page visit that just ended. For SESSION_ENDED: session length.</summary>
    public long? DurationMs { get; set; }
    public string? PreviousDomain { get; set; }
    public string? PreviousUrl { get; set; }
    public string? Reason { get; set; }
    public string? DataQuality { get; set; }
    public bool Incognito { get; set; }
}
