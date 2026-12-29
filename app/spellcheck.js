'use strict';

// Chromium's spell checker on Linux and Windows. It needs a dictionary, which it
// downloads from Google, for each session and without being asked. Turning it off
// does not stop that; having no languages does. So there are none until the user
// turns the setting on. macOS brings its own spell checker, which nothing here
// touches.

/** The dictionaries for the languages the user has set up, in their order. */
function pickLanguages(preferred, available) {
  const baseOf = (language) => language.split('-')[0];
  const picked = [];
  for (const wanted of preferred) {
    const base = baseOf(wanted);
    // Systems list "de" after "de-DE": the same language once more.
    if (wanted === base && picked.some((p) => baseOf(p) === base)) continue;
    const found = available.find((a) => a.toLowerCase() === wanted.toLowerCase())
      || available.find((a) => a === base)
      || available.find((a) => baseOf(a) === base);
    if (found && !picked.includes(found)) picked.push(found);
  }
  return picked;
}

/**
 * @param {{ app: Electron.App, isEnabled: () => boolean, platform?: string }} deps
 * @returns {{ apply: () => void }} apply: the setting has changed
 */
function setUpSpellcheck({ app, isEnabled, platform = process.platform }) {
  if (platform === 'darwin') return { apply() {} };
  const sessions = new Set();
  const applyTo = (session, enabled) => {
    const languages = enabled
      ? pickLanguages(app.getPreferredSystemLanguages(), session.availableSpellCheckerLanguages) : [];
    session.setSpellCheckerLanguages(languages);
    session.setSpellCheckerEnabled(languages.length > 0);
  };
  // Right when a session is created, before it looks for its dictionary.
  app.on('session-created', (session) => {
    sessions.add(session);
    applyTo(session, isEnabled());
  });
  return {
    apply() {
      const enabled = isEnabled();
      for (const session of sessions) applyTo(session, enabled);
    },
  };
}

module.exports = { pickLanguages, setUpSpellcheck };
