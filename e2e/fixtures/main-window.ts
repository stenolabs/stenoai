import type { ElectronApplication, JSHandle } from '@playwright/test';
import type { BrowserWindow } from 'electron';

/**
 * The app's main BrowserWindow, as a handle to `.evaluate()` in the main process.
 *
 * Do not use `BrowserWindow.getAllWindows()[0]` for this. Electron documents no
 * order for that list, and with a toast open (for example "Recording mic-only")
 * the toast window comes first. The main window is the first page the app opens,
 * the same `page` the launch fixture hands out, so resolve the window that owns it.
 */
export async function mainWindow(app: ElectronApplication): Promise<JSHandle<BrowserWindow>> {
  return (await app.browserWindow(await app.firstWindow())) as JSHandle<BrowserWindow>;
}
