import { cn } from '@/lib/utils';

/**
 * A draggable strip the height of the Windows caption buttons, for pages that
 * have no MainToolbar to drag the window by. Renders nothing visible and takes
 * no space off Windows (globals.css .title-bar-spacer). `floating` lays it over
 * the top of a page whose content already starts below that height, instead
 * of pushing the content down.
 */
export function TitleBarSpacer({ floating = false }: { floating?: boolean }) {
  return (
    <div
      className={cn('title-bar-spacer', floating && 'fixed inset-x-0 top-0 z-10')}
      aria-hidden="true"
    />
  );
}
