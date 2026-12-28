'use strict';

// How electron-updater installs an update on Linux, where its own way can lose
// the installed app or surprises the user (electron-updater 6):
//
// - AppImage: it deletes the old file before it has the new one in place. It gives
//   a file with the version in its name a new name, which leaves launch on login
//   and other launchers behind. And after an update on quit, it runs the new
//   version once more and waits for it to exit.
// - .deb: after a password prompt that was cancelled it asks for another one, for
//   `apt-get install -f`. Once that is answered, the update counts as installed.
// - .deb and .rpm: it restarts with the old arguments, so hidden after a login. And
//   it goes back to an older version if the system has installed a newer one since.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// Where the .deb and .rpm install Steno (package.json).
const INSTALLED_EXECUTABLE = '/opt/Steno/stenoai';
// With it, Steno is updated along with the rest of the system (website/public/rpm).
const DNF_REPOSITORY = '/etc/yum.repos.d/steno.repo';

function isUpdatedByDnf(packageType) {
  return packageType === 'rpm' && fs.existsSync(DNF_REPOSITORY);
}

/** Puts the new file in the old one's place, which stays complete until then. */
function replaceFile(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    // On another file system: next to it first.
    const next = `${to}.update`;
    try {
      fs.copyFileSync(from, next, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(next, 0o755);
      fs.renameSync(next, to);
    } catch (e) {
      fs.rmSync(next, { force: true });
      throw e;
    }
    // The update is installed, whether or not this works.
    try { fs.rmSync(from, { force: true }); } catch (_) { /* a leftover in the cache */ }
  }
}

const PACKAGE_VERSION = {
  deb: ['dpkg-query', '--show', '--showformat=${Version}', 'stenoai'],
  rpm: ['rpm', '--query', '--queryformat', '%{VERSION}', 'stenoai'],
};

function installedVersion(packageType) {
  const [command, ...args] = PACKAGE_VERSION[packageType];
  return execFileSync(command, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function isWritable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * @param {object} updater electron-updater's autoUpdater
 * @param {object} o
 * @param {string | null} o.packageType 'deb', 'rpm', or null for an AppImage
 * @param {{ relaunch: (options: object) => void }} o.app Electron's app
 */
function setUpLinuxUpdater(updater, {
  packageType, app, env = process.env, execPath = process.execPath, getInstalledVersion = installedVersion,
  hasRepository = () => isUpdatedByDnf(packageType),
}) {
  const isActive = updater.isUpdaterActive.bind(updater);

  if (packageType) {
    // A copy that was only unpacked is not what the package manager would update.
    updater.isUpdaterActive = () => execPath === INSTALLED_EXECUTABLE && !hasRepository() && isActive();
    updater.app.relaunch = () => app.relaunch({ args: [] });
    if (packageType === 'deb') {
      updater.doInstall = ({ isForceRunAfter }) => {
        // Gets new dependencies too. Throws if it fails or the prompt is cancelled.
        updater.runCommandWithSudoIfNeeded(
          ['env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', 'install', '-y', updater.installerPath]);
        if (isForceRunAfter) updater.app.relaunch();
        return true;
      };
    }
    const install = updater.doInstall.bind(updater);
    updater.doInstall = (options) => {
      // Throws if it cannot tell: dnf would install an older package without asking.
      const installed = getInstalledVersion(packageType);
      const offered = updater.updateInfoAndProvider?.info.version;
      if (!installed || !offered) throw new Error('Could not compare the update with the installed version');
      if (installed.localeCompare(offered, 'en', { numeric: true }) < 0) return install(options);
      if (options.isForceRunAfter) updater.app.relaunch();
      return true;
    };
    return;
  }

  const appImage = env.APPIMAGE;
  updater.isUpdaterActive = () => isActive() && isWritable(path.dirname(appImage));
  updater.doInstall = ({ isForceRunAfter }) => {
    // Not installerPath, which is escaped for a shell.
    replaceFile(updater.downloadedUpdateHelper.file, appImage);
    if (isForceRunAfter) void updater.spawnLog(appImage, [], { ...env, APPIMAGE_SILENT_INSTALL: 'true' });
    return true;
  };
}

module.exports = { INSTALLED_EXECUTABLE, isUpdatedByDnf, setUpLinuxUpdater };
