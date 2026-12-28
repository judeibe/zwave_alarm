// Sets the version where it is recorded.
//   node scripts/set-version.mjs 1.2.3          package.json and package-lock.json (run by semantic-release)
//   node scripts/set-version.mjs 1.2.3 --app    zwave_alarm/config.yaml only (run by CI after the image is published)
// The Home Assistant app's version is separate on purpose: the Supervisor offers an update as soon as config.yaml on
// main names a new version, and then pulls the image with that tag, so it may only move once that image exists.
import { readFileSync, writeFileSync } from 'node:fs';

const APP_CONFIG = 'zwave_alarm/config.yaml';
const VERSION_LINE = /^version: "(\d+\.\d+\.\d+)"[ \t]*$/m;

const args = process.argv.slice(2);
const appOnly = args.includes('--app');
const version = args.find((arg) => !arg.startsWith('--'));
if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || args.some((arg) => arg.startsWith('--') && arg !== '--app')) {
  console.error('usage: node scripts/set-version.mjs <major.minor.patch> [--app]');
  process.exit(1);
}

/** True when a is a newer major.minor.patch than b. */
function newer(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i];
  }
  return false;
}

function update(path, edit) {
  const json = JSON.parse(readFileSync(path, 'utf8'));
  edit(json);
  writeFileSync(path, JSON.stringify(json, null, 2) + '\n');
}

if (appOnly) {
  const text = readFileSync(APP_CONFIG, 'utf8');
  const match = VERSION_LINE.exec(text);
  if (!match) {
    console.error(`${APP_CONFIG} has no line of the form: version: "x.y.z"`);
    process.exit(1);
  }
  // Two releases can finish out of order; an app never goes back to an older version.
  if (!newer(version, match[1])) {
    console.log(`${APP_CONFIG} is already at ${match[1]}, not changing it to ${version}`);
  } else {
    writeFileSync(APP_CONFIG, text.replace(VERSION_LINE, `version: "${version}"`));
    console.log(`${APP_CONFIG} version set to ${version}`);
  }
} else {
  update('package.json', (j) => (j.version = version));
  update('package-lock.json', (j) => {
    j.version = version;
    j.packages[''].version = version;
  });
  console.log(`version set to ${version}`);
}
