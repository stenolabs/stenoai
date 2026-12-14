'use strict';

// The calendar lookup behind meeting detection (#262). A browser opens the mic
// for dictation and voice search as well as for web meetings, so main.js asks
// the calendar on every browser mic start. Those can come in bursts, and each
// lookup is a live Google/Microsoft Graph request, so the event list is cached
// briefly; when a lookup fails or times out, a recent list is used instead of
// treating the moment as "no meeting".

const CALENDAR_EVENTS_TTL_MS = 60 * 1000;
const CALENDAR_EVENTS_STALE_MS = 15 * 60 * 1000;

function createCalendarEventsSource({
  fetchEvents,
  now = () => Date.now(),
  ttlMs = CALENDAR_EVENTS_TTL_MS,
  staleMs = CALENDAR_EVENTS_STALE_MS,
  log = () => {},
}) {
  let cached = null; // { events, fetchedAt }
  let inflight = null;

  async function load() {
    const fetchedAt = now();
    try {
      const events = await fetchEvents();
      // null means no calendar is connected: nothing to cache or fall back on.
      cached = events ? { events, fetchedAt } : null;
      return events;
    } catch (err) {
      if (cached && fetchedAt - cached.fetchedAt < staleMs) {
        log(`calendar lookup failed (${err && err.message}); using the list from ${Math.round((fetchedAt - cached.fetchedAt) / 1000)}s ago`);
        return cached.events;
      }
      throw err;
    }
  }

  return {
    async getEvents() {
      if (cached && now() - cached.fetchedAt < ttlMs) return cached.events;
      // Concurrent callers share one request.
      if (!inflight) inflight = load().finally(() => { inflight = null; });
      return inflight;
    },
    clear() {
      cached = null;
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

module.exports = {
  CALENDAR_EVENTS_STALE_MS,
  CALENDAR_EVENTS_TTL_MS,
  createCalendarEventsSource,
  isCalendarEventInProgress,
};
