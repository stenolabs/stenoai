// Which platforms the version in app/package.json is released without:
//   "releaseHold": { "version": "0.10.0", "platforms": ["windows"] }
// It is part of the tagged commit, so a repeated run of a release workflow cannot
// publish a package that was held back. macOS cannot be listed: its workflow creates
// the release. See "Holding back Windows or Linux" in CLAUDE.md.
// A patch number from 90 makes the version a beta, see "Publishing a beta" there.
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NAMES = { windows: 'Windows', linux: 'Linux' };

export function heldPlatforms(pkg) {
  const { version, releaseHold } = pkg;
  const misspelled = Object.keys(pkg).find((key) => key !== 'releaseHold' && /hold/i.test(key));
  if (misspelled) throw new Error(`"${misspelled}" in package.json must be spelled releaseHold.`);
  if (releaseHold === undefined) return [];
  const platforms = releaseHold?.platforms;
  if (releaseHold?.version !== version) {
    throw new Error(`releaseHold is for version ${releaseHold?.version}, but this is ${version}. Update or remove it.`);
  }
  if (!Array.isArray(platforms) || platforms.length === 0) {
    throw new Error('releaseHold.platforms must list at least one platform. Remove releaseHold to release all of them.');
  }
  const unknown = platforms.filter((platform) => typeof platform !== 'string' || !Object.hasOwn(NAMES, platform));
  if (unknown.length > 0) {
    throw new Error(`releaseHold.platforms has unknown entries: ${JSON.stringify(unknown)}. Use windows or linux.`);
  }
  return Object.keys(NAMES).filter((platform) => platforms.includes(platform));
}

// 0.9.90 is a beta of 0.10.0. A version like 0.10.0-beta.1 would not do:
// compareVersions takes it for newer than 0.10.0.
export function isBeta({ version }) {
  return Number(version.split('.')[2]) >= 90;
}

export function workflowOutputs(pkg) {
  const held = heldPlatforms(pkg);
  const names = held.map((platform) => NAMES[platform]).join(' and ');
  const notes = [
    isBeta(pkg) && 'This is a beta of the next version. Steno does not offer it as an update.',
    names && `This version is not available for ${names}. The previous version stays available there until a fix is released.`,
  ];
  return [
    ...Object.keys(NAMES).map((platform) => `${platform}=${held.includes(platform)}`),
    // Empty and not false: the release action would clear the mark of a release that was pulled back.
    `prerelease=${isBeta(pkg) ? 'true' : ''}`,
    `note=${notes.filter(Boolean).join(' ')}`,
  ];
}

// A tag on the wrong commit would publish another version, without its releaseHold.
export function checkTag({ version }, { GITHUB_REF_TYPE, GITHUB_REF_NAME }) {
  if (GITHUB_REF_TYPE === 'tag' && GITHUB_REF_NAME !== `v${version}`) {
    throw new Error(`The tag is ${GITHUB_REF_NAME}, but app/package.json has version ${version}.`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  checkTag(pkg, process.env);
  const lines = workflowOutputs(pkg);
  console.log(lines.join('\n'));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}
