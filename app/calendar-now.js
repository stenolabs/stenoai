'use strict';

// The calendar lookup behind meeting detection (#262). A browser opens the mic
// for dictation and voice search as well as for web meetings, so main.js asks
// the calendar on every browser mic start. Those can come in bursts, and each
// lookup is a live Google/Microsoft Graph request, so the event list is cached
// briefly; when a lookup fails or times out, a recent list is used instead of
// treating the moment as "no meeting".

const CALENDAR_EVENTS_TTL_MS = 60 * 1000;
const CALENDAR_EVENTS_STALE_MS = 15 * 60 * 1000;
// Without a usable older list every lookup in the cooldown answers "no
// meeting", so a failure with nothing to fall back on is retried sooner.
const CALENDAR_FAILURE_RETRY_NO_CACHE_MS = 10 * 1000;
// A "fresh" answer may still come from a list this young: the helper
// processes of one browser start within a second or two of each other.
const CALENDAR_EVENTS_FRESH_MS = 5 * 1000;

function createCalendarEventsSource({
  fetchEvents,
  now = () => Date.now(),
  ttlMs = CALENDAR_EVENTS_TTL_MS,
  staleMs = CALENDAR_EVENTS_STALE_MS,
  noCacheRetryMs = CALENDAR_FAILURE_RETRY_NO_CACHE_MS,
  freshMs = CALENDAR_EVENTS_FRESH_MS,
  log = () => {},
}) {
  let cached = null; // { events, fetchedAt }
  let failure = null; // { error, at }: no live retry within ttlMs of a failure
  let inflight = null;
  // Bumped by clear() (calendar connected, switched or disconnected): a
  // lookup started before it must neither fill the cache nor be answered.
  let generation = 0;

  function fallback(error) {
    const age = cached ? now() - cached.fetchedAt : Infinity;
    if (age < staleMs) {
      log(`calendar lookup failed (${error && error.message}); using the list from ${Math.round(age / 1000)}s ago`);
      return cached.events;
    }
    throw error;
  }

  // Settles with { events } or { error }; never rejects, so each caller
  // decides whether a failure may fall back on the older list.
  async function load(started) {
    let events;
    try {
      events = await fetchEvents();
    } catch (error) {
      if (started !== generation) return { events: null };
      failure = { error, at: now() };
      return { error };
    }
    if (started !== generation) return { events: null };
    failure = null;
    // null means no calendar is connected: nothing to cache or fall back on.
    cached = events ? { events, fetchedAt: now() } : null;
    return { events };
  }

  return {
    // fresh: answer only from a list at most freshMs old or a request made
    // now (or already running), never from the stale fallback. A failure then
    // rejects. Used where a wrong "meeting" would start a recording unasked.
    async getEvents({ fresh = false } = {}) {
      const maxAge = fresh ? Math.min(ttlMs, freshMs) : ttlMs;
      if (cached && now() - cached.fetchedAt < maxAge) return cached.events;
      // After a failure (a 429, an outage) wait out the TTL before asking the
      // provider again, so a burst of mic starts is not a burst of requests.
      if (failure) {
        // Only a caller that may use the older list waits out the full TTL.
        const usable = !fresh && cached && now() - cached.fetchedAt < staleMs;
        const cooldown = usable ? ttlMs : Math.min(ttlMs, noCacheRetryMs);
        if (now() - failure.at < cooldown) {
          if (fresh) throw failure.error;
          return fallback(failure.error);
        }
      }
      // Concurrent callers share one request.
      if (!inflight) {
        const started = generation;
        const request = load(started).finally(() => {
          if (inflight === request) inflight = null;
        });
        inflight = request;
      }
      const outcome = await inflight;
      if (!outcome.error) return outcome.events;
      if (fresh) throw outcome.error;
      return fallback(outcome.error);
    },
    clear() {
      generation += 1;
      cached = null;
      failure = null;
      inflight = null;
    },
  };
}

// Strictly running: started and not yet ended. pickCurrentCalendarEvent also
// matches an event up to five minutes before it starts, which is right for
// naming a recording but too loose for deciding that a browser's mic is a
// meeting.
function isCalendarEventInProgress(event, nowMs = Date.now()) {
  if (!event || typeof event.start !== 'string' || typeof event.end !== 'string') return false;
  const startMs = new Date(event.start).getTime();
  const endMs = new Date(event.end).getTime();
  return Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= nowMs && nowMs < endMs;
}

// How long until an event that has not started yet starts, or null when it
// has no usable start or has already started. A browser that opens the mic in
// the minutes before its meeting is looked at again at that moment.
function msUntilEventStart(event, nowMs = Date.now()) {
  if (!event || typeof event.start !== 'string') return null;
  const startMs = new Date(event.start).getTime();
  if (!Number.isFinite(startMs) || startMs <= nowMs) return null;
  return startMs - nowMs;
}

// Strict lookups (meeting detection) of several calendars: one shared or
// subscribed calendar answering 403/404 must not sink the lookup, but an
// abort, a failed primary calendar or every calendar failing must, rather
// than reading as "no meeting". failures: [{ error, primary }].
function strictCalendarFailure(failures, total, signal) {
  if (signal && signal.aborted) return failures.length ? failures[0].error : new Error('calendar lookup aborted');
  if (failures.length === 0) return null;
  const primary = failures.find((f) => f.primary);
  if (primary) return primary.error;
  if (failures.length >= total) return failures[0].error;
  return null;
}

module.exports = {
  CALENDAR_FAILURE_RETRY_NO_CACHE_MS,
  CALENDAR_EVENTS_STALE_MS,
  CALENDAR_EVENTS_TTL_MS,
  createCalendarEventsSource,
  isCalendarEventInProgress,
  msUntilEventStart,
  strictCalendarFailure,
};
