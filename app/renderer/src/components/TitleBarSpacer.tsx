/**
 * A draggable strip the height of the Windows caption buttons, for pages that
 * have no MainToolbar to drag the window by. Renders nothing visible and takes
 * no space off Windows (globals.css .title-bar-spacer). Place it above the
 * page's scroll area, never over scrolling content: a drag region swallows
 * clicks on whatever slides beneath it.
 */
export function TitleBarSpacer() {
  return <div className="title-bar-spacer" aria-hidden="true" />;
}
