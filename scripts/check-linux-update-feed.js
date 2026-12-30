#!/usr/bin/env node
// Checks latest-linux.yml against the packages next to it. Installed apps update
// from it: a wrong name or checksum would leave all of them on the old version.
//
// Usage: node scripts/check-linux-update-feed.js DIRECTORY

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const yaml = require('../app/node_modules/js-yaml');

const dir = process.argv[2];
const feed = yaml.load(fs.readFileSync(path.join(dir, 'latest-linux.yml'), 'utf8'));

async function sha512(file) {
  const hash = crypto.createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('base64');
}

async function problems() {
  const { version } = require('../app/package.json');
  const found = [];
  if (feed.version !== version) found.push(`version ${feed.version}, expected ${version}`);
  for (const ext of ['.AppImage', '.deb', '.rpm']) {
    const entries = feed.files.filter(({ url }) => url.endsWith(ext));
    if (entries.length !== 1) {
      found.push(`${entries.length} entries for ${ext}, expected 1`);
      continue;
    }
    const [{ url, size, sha512: expected }] = entries;
    const file = path.join(dir, url);
    if (!fs.existsSync(file)) found.push(`${url} was not built`);
    else if (fs.statSync(file).size !== size) found.push(`${url} has another size`);
    else if (await sha512(file) !== expected) found.push(`${url} has another checksum`);
  }
  return found;
}

problems().then((found) => {
  for (const problem of found) console.error(`::error::latest-linux.yml: ${problem}`);
  if (found.length > 0) process.exit(1);
  console.log(`latest-linux.yml matches the packages of ${feed.version}`);
});
