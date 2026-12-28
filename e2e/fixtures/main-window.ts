import type { ElectronApplication, JSHandle, Page } from '@playwright/test';
import type { BrowserWindow } from 'electron';

const handles = new WeakMap<ElectronApplication, { page: Page; window: JSHandle<BrowserWindow> }>();

/**
 * The app's main BrowserWindow, as a handle to `.evaluate()` in the main process.
 *
 * Do not use `BrowserWindow.getAllWindows()[0]` for this. Electron documents no
 * order for that list, and with a toast open (for example "Recording mic-only")
 * the toast window comes first. The main window is the first page the app opens,
 * the same `page` the launch fixture hands out, so resolve the window that owns it.
 *
 * One handle per app, reused while its page is open, so helpers called in a
 * tight loop (the live-transcript perf harness) neither pile up handles nor add
 * round trips per call.
 */
export async function mainWindow(app: ElectronApplication): Promise<JSHandle<BrowserWindow>> {
  const cached = handles.get(app);
  if (cached && !cached.page.isClosed()) return cached.window;
  const page = await app.firstWindow();
  const window = (await app.browserWindow(page)) as JSHandle<BrowserWindow>;
  handles.set(app, { page, window });
  return window;
}
