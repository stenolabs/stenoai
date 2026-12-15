/**
 * Linux registers launch on login only on an explicit choice (main.js never
 * re-applies it at startup there). Leaving the first setup screen counts as
 * choosing whatever the switch shows, but only if the user never touched it:
 * a touch already sent its own write, and sending a second one on the way out
 * could race it with a stale value (toggle, then Continue in the same tick,
 * before the optimistic update lands) and turn autostart back on.
 *
 * Returns the value to write when leaving, or null to write nothing.
 */
export function launchOnLoginToApplyOnLeave({
  isLinux,
  touched,
  persisted,
}: {
  isLinux: boolean;
  touched: boolean;
  persisted: boolean | undefined;
}): boolean | null {
  if (!isLinux || touched || persisted === undefined) return null;
  return persisted;
}

/**
 * The switch's pending choice after one of its writes failed. useToggleSetting
 * rolls the switch back on failure, so the failed choice no longer stands and
 * leaving setup must apply what the switch shows again (return null). A
 * failure of an older write, superseded by a later toggle, changes nothing.
 */
export function launchChoiceAfterFailedWrite(
  current: boolean | null,
  failed: boolean
): boolean | null {
  return current === failed ? null : current;
}
