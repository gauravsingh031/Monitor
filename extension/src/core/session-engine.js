// Pure, synchronous state machine that turns "what is in the foreground now" into events + closed segments.
// It never reads a clock or calls chrome.*: callers pass `now` (epoch ms). Durations are always end - start.
//
// Vocabulary
//   target  : {tabId, windowId, domain, url} of the tab the user is actually looking at, or null.
//   segment : one continuous stretch on one tab+page (domain/url). This is the unit of "time spent".
//   session : a continuous period in which *some* tracked tab was in the foreground
//             (SESSION_STARTED .. SESSION_ENDED). It survives tab switches and tab closes.

export const EventType = Object.freeze({
  TAB_ACTIVATED: 'TAB_ACTIVATED',
  TAB_DEACTIVATED: 'TAB_DEACTIVATED',
  URL_CHANGED: 'URL_CHANGED',
  WINDOW_FOCUSED: 'WINDOW_FOCUSED',
  WINDOW_BLURRED: 'WINDOW_BLURRED',
  TAB_CLOSED: 'TAB_CLOSED',
  SESSION_STARTED: 'SESSION_STARTED',
  SESSION_ENDED: 'SESSION_ENDED',
  IDLE_STARTED: 'IDLE_STARTED',
  IDLE_ENDED: 'IDLE_ENDED',
});

export const Quality = Object.freeze({ OBSERVED: 'OBSERVED', ESTIMATED: 'ESTIMATED' });

/** If we have not "seen" the foreground state for longer than this (heartbeat is 30 s) we assume sleep/crash/shutdown. */
export const MAX_GAP_MS = 75_000;

const emptyOut = () => ({ events: [], segments: [] });
const merge = (a, b) => ({ events: [...a.events, ...b.events], segments: [...a.segments, ...b.segments] });

export class SessionEngine {
  /** @param {{session: object|null, segment: object|null}} [state] previously persisted snapshot */
  constructor({ state = null, newId = () => crypto.randomUUID() } = {}) {
    this.state = state ? structuredClone(state) : { session: null, segment: null };
    this.newId = newId;
  }

  snapshot() { return structuredClone(this.state); }
  get segment() { return this.state.segment; }
  get session() { return this.state.session; }
  get hasOpenState() { return !!(this.state.segment || this.state.session); }

  /**
   * Move to `target` (null = nothing tracked is in the foreground).
   * opts.endAt     : when the previous state really ended (e.g. backdated for idle). Defaults to now.
   * opts.estimated : true when `endAt` was inferred rather than observed.
   * opts.keepSession: do not end the session even if target is null (used for tab close).
   */
  apply(target, now, cause, opts = {}) {
    const out = emptyOut();
    const st = this.state;
    const seg = st.segment;
    const endAt = opts.endAt ?? now;
    const estimated = opts.estimated ?? endAt !== now;

    if (seg && target && seg.tabId === target.tabId) {
      seg.windowId = target.windowId;
      if (seg.url !== target.url || seg.domain !== target.domain) {
        // Same tab navigated: close the previous page's segment, start a new one. No TAB_ACTIVATED.
        const closed = this.#close(out, endAt, estimated);
        out.events.push({
          eventType: EventType.URL_CHANGED, at: now, tabId: target.tabId, windowId: target.windowId,
          domain: target.domain, url: target.url, previousDomain: seg.domain, previousUrl: seg.url,
          durationMs: closed.durationMs, sessionId: st.session?.id ?? null, reason: cause, dataQuality: closed.quality,
        });
        st.segment = this.#open(target, now);
      }
      return this.#touch(now, out);
    }

    if (seg) {
      const closed = this.#close(out, endAt, estimated);
      out.events.push({
        eventType: EventType.TAB_DEACTIVATED, at: closed.endedAt, tabId: seg.tabId, windowId: seg.windowId,
        domain: seg.domain, url: seg.url, durationMs: closed.durationMs, sessionId: st.session?.id ?? null,
        reason: cause, dataQuality: closed.quality,
      });
      st.segment = null;
    }

    if (target) {
      if (!st.session) {
        st.session = { id: this.newId(), startedAt: now, lastSeenAt: now };
        out.events.push({
          eventType: EventType.SESSION_STARTED, at: now, tabId: target.tabId, windowId: target.windowId,
          domain: null, url: null, sessionId: st.session.id, reason: cause, dataQuality: Quality.OBSERVED,
        });
      }
      st.segment = this.#open(target, now);
      out.events.push({
        eventType: EventType.TAB_ACTIVATED, at: now, tabId: target.tabId, windowId: target.windowId,
        domain: target.domain, url: target.url, sessionId: st.session.id, reason: cause, dataQuality: Quality.OBSERVED,
      });
    } else if (st.session && !opts.keepSession) {
      const at = Math.max(endAt, st.session.startedAt);
      out.events.push({
        eventType: EventType.SESSION_ENDED, at, tabId: null, windowId: null, domain: null, url: null,
        durationMs: at - st.session.startedAt, sessionId: st.session.id, reason: cause,
        dataQuality: estimated ? Quality.ESTIMATED : Quality.OBSERVED,
      });
      st.session = null;
    }
    return this.#touch(now, out);
  }

  /** The tracked tab was closed. Untracked tabs are ignored on purpose (we report nothing about them). */
  tabClosed(tabId, now) {
    const seg = this.state.segment;
    if (!seg || seg.tabId !== tabId) return emptyOut();
    const out = emptyOut();
    out.events.push({
      eventType: EventType.TAB_CLOSED, at: now, tabId: seg.tabId, windowId: seg.windowId, domain: seg.domain,
      url: seg.url, sessionId: this.state.session?.id ?? null, reason: 'tab_closed', dataQuality: Quality.OBSERVED,
    });
    return merge(out, this.apply(null, now, 'tab_closed', { keepSession: true }));
  }

  /**
   * Heartbeat / startup / worker-restart reconciliation against the true foreground state.
   * Time we could not observe is never counted: when the gap since lastSeenAt is too large (sleep, crash, shutdown,
   * browser restart) the open state is closed at lastSeenAt and flagged ESTIMATED, and a fresh one begins at `now`.
   */
  reconcile(target, now, cause, { forceClose = false } = {}) {
    const st = this.state;
    const last = st.segment?.lastSeenAt ?? st.session?.lastSeenAt;
    if (last === undefined) return this.apply(target, now, cause);

    const gap = now - last;
    if (forceClose || gap > MAX_GAP_MS || gap < 0) {
      // gap < 0 means the clock moved backwards: treat the same way, never produce negative time.
      const closeCause = forceClose ? 'browser_restart' : 'time_gap';
      const closed = this.apply(null, now, closeCause, { endAt: Math.min(last, now), estimated: true });
      return merge(closed, this.apply(target, now, 'resumed'));
    }
    const seg = st.segment;
    const matches = !!seg && !!target && target.tabId === seg.tabId && target.domain === seg.domain && target.url === seg.url;
    if (seg && !matches) return this.apply(target, now, cause, { estimated: true }); // a change we did not witness
    return this.apply(target, now, cause);
  }

  // ---- internals ----
  #open(target, now) {
    return { tabId: target.tabId, windowId: target.windowId, url: target.url, domain: target.domain, startedAt: now, lastSeenAt: now };
  }

  #close(out, endAt, estimated) {
    const seg = this.state.segment;
    const endedAt = Math.max(endAt, seg.startedAt);
    const isEstimated = estimated || !!seg.estimated;
    out.segments.push({ domain: seg.domain, startedAt: seg.startedAt, endedAt, estimated: isEstimated });
    return { endedAt, durationMs: endedAt - seg.startedAt, quality: isEstimated ? Quality.ESTIMATED : Quality.OBSERVED };
  }

  #touch(now, out) {
    if (this.state.session) this.state.session.lastSeenAt = now;
    if (this.state.segment) this.state.segment.lastSeenAt = now;
    return out;
  }
}
