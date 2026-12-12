using NivoraPulse.Contracts;

namespace NivoraPulse.Receiver;

/// <summary>
/// Defence in depth: the extension already sanitizes, but the receiver never trusts its input.
/// Rejects malformed events and strips anything that must never be stored (credentials, query, fragment).
/// </summary>
public static class EventValidator
{
    private static readonly DateTimeOffset MinTimestamp = new(2020, 1, 1, 0, 0, 0, TimeSpan.Zero);

    /// <returns>null when valid; otherwise the reason. May normalize <see cref="BrowserEvent.Url"/> / PreviousUrl.</returns>
    public static string? Validate(BrowserEvent e, string instanceId, DateTimeOffset now)
    {
        if (e.SchemaVersion != 1) return "unsupported schemaVersion";
        if (string.IsNullOrWhiteSpace(e.EventId) || e.EventId.Length > 64) return "bad eventId";
        if (e.InstanceId != instanceId) return "instanceId mismatch";
        if (e.Seq <= 0) return "bad seq";
        if (e.EventType is null || !EventTypes.All.Contains(e.EventType)) return "unknown eventType";
        if (string.IsNullOrWhiteSpace(e.Browser) || e.Browser.Length > 32) return "bad browser";
        if (e.Incognito) return "private browsing events are not accepted";
        if (e.Timestamp is not { } ts || ts < MinTimestamp || ts > now.AddDays(1)) return "bad timestamp";
        if (e.DataQuality is not (Contracts.DataQuality.Observed or Contracts.DataQuality.Estimated)) return "bad dataQuality";
        if (e.Domain is { Length: > 253 }) return "domain too long";
        if (e.SessionId is { Length: > 64 } || e.Reason is { Length: > 64 }) return "field too long";
        if (e.DurationMs is < 0 or > 7L * 24 * 3600 * 1000) return "bad durationMs";

        e.Url = SanitizeUrl(e.Url, out var urlError);
        if (urlError) return "bad url";
        e.PreviousUrl = SanitizeUrl(e.PreviousUrl, out urlError);
        if (urlError) return "bad previousUrl";
        return null;
    }

    /// <summary>Keeps scheme://host[:port]/path only.</summary>
    public static string? SanitizeUrl(string? url, out bool error)
    {
        error = false;
        if (string.IsNullOrEmpty(url)) return null;
        if (url.Length > 2048 || !Uri.TryCreate(url, UriKind.Absolute, out var uri) || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            error = true;
            return null;
        }
        // Rebuilt from parts: Authority never contains user:password@, query and fragment are simply not copied.
        return $"{uri.Scheme}://{uri.Authority}{uri.AbsolutePath}";
    }
}
