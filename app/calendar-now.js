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

function createCalendarEventsSource({
  fetchEvents,
  now = () => Date.now(),
  ttlMs = CALENDAR_EVENTS_TTL_MS,
  staleMs = CALENDAR_EVENTS_STALE_MS,
  noCacheRetryMs = CALENDAR_FAILURE_RETRY_NO_CACHE_MS,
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

  async function load(started) {
    let events;
    try {
      events = await fetchEvents();
    } catch (error) {
      if (started !== generation) return null;
      failure = { error, at: now() };
      return fallback(error);
    }
    if (started !== generation) return null;
    failure = null;
    // null means no calendar is connected: nothing to cache or fall back on.
    cached = events ? { events, fetchedAt: now() } : null;
    return events;
  }

  return {
    async getEvents() {
      if (cached && now() - cached.fetchedAt < ttlMs) return cached.events;
      // After a failure (a 429, an outage) wait out the TTL before asking the
      // provider again, so a burst of mic starts is not a burst of requests.
      if (failure) {
        const usable = cached && now() - cached.fetchedAt < staleMs;
        const cooldown = usable ? ttlMs : Math.min(ttlMs, noCacheRetryMs);
        if (now() - failure.at < cooldown) return fallback(failure.error);
      }
      // Concurrent callers share one request.
      if (!inflight) {
        const started = generation;
        const request = load(started).finally(() => {
          if (inflight === request) inflight = null;
        });
        inflight = request;
      }
      return inflight;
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

// Start (ms) of the earliest event that begins after nowMs and within
// windowMs, or null. Used to judge a browser mic again when its meeting starts.
function nextCalendarEventStart(events, nowMs = Date.now(), windowMs = 30 * 60 * 1000) {
  let next = null;
  for (const event of Array.isArray(events) ? events : []) {
    // Same events pickCurrentCalendarEvent would consider.
    if (!event || typeof event.start !== 'string' || !event.start.includes('T')) continue;
    if (event.is_all_day === true || event.response_status === 'declined') continue;
    const startMs = new Date(event.start).getTime();
    if (!Number.isFinite(startMs) || startMs <= nowMs || startMs - nowMs > windowMs) continue;
    if (next === null || startMs < next) next = startMs;
  }
  return next;
}

module.exports = {
  CALENDAR_FAILURE_RETRY_NO_CACHE_MS,
  CALENDAR_EVENTS_STALE_MS,
  CALENDAR_EVENTS_TTL_MS,
  createCalendarEventsSource,
  isCalendarEventInProgress,
  nextCalendarEventStart,
};
