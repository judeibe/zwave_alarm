import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../scripts/set-version.mjs', import.meta.url));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'set-version-'));
  mkdirSync(join(dir, 'zwave_alarm'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ version: '1.0.0', packages: { '': { version: '1.0.0' } } }));
  writeFileSync(
    join(dir, 'zwave_alarm', 'config.yaml'),
    '# version: "9.9.9" in a comment must not be touched\nname: Zwave Alarm\nversion: "1.0.0"\nslug: zwave_alarm\nimage: ghcr.io/x/y\n',
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });
const read = (path: string) => readFileSync(join(dir, path), 'utf8');

describe('scripts/set-version.mjs', () => {
  it('sets package.json and package-lock.json, and leaves the app version alone', () => {
    expect(run('1.2.3').status).toBe(0);

    expect(JSON.parse(read('package.json')).version).toBe('1.2.3');
    const lock = JSON.parse(read('package-lock.json'));
    expect([lock.version, lock.packages[''].version]).toEqual(['1.2.3', '1.2.3']);
    expect(read('zwave_alarm/config.yaml')).toContain('version: "1.0.0"');
  });

  describe('--app', () => {
    it('sets only the version line of zwave_alarm/config.yaml', () => {
      const result = run('1.2.3', '--app');

      expect(result.status).toBe(0);
      expect(read('zwave_alarm/config.yaml')).toBe(
        '# version: "9.9.9" in a comment must not be touched\nname: Zwave Alarm\nversion: "1.2.3"\nslug: zwave_alarm\nimage: ghcr.io/x/y\n',
      );
      expect(JSON.parse(read('package.json')).version).toBe('1.0.0');
    });

    it('accepts the flag before the version', () => {
      expect(run('--app', '1.2.3').status).toBe(0);
      expect(read('zwave_alarm/config.yaml')).toContain('version: "1.2.3"');
    });

    it.each([['1.0.0'], ['0.9.9'], ['0.99.99']])('does not move the app to %s, which is not newer', (version) => {
      const before = read('zwave_alarm/config.yaml');

      const result = run(version, '--app');

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('already at 1.0.0');
      expect(read('zwave_alarm/config.yaml')).toBe(before);
    });

    it('compares numerically, so 1.10.0 is newer than 1.9.0', () => {
      writeFileSync(join(dir, 'zwave_alarm', 'config.yaml'), 'version: "1.9.0"\n');

      expect(run('1.10.0', '--app').status).toBe(0);
      expect(read('zwave_alarm/config.yaml')).toBe('version: "1.10.0"\n');
    });

    it('fails when config.yaml has no quoted version line', () => {
      writeFileSync(join(dir, 'zwave_alarm', 'config.yaml'), 'name: x\nversion: 1.0.0\n');

      const result = run('1.2.3', '--app');

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('version: "x.y.z"');
    });
  });

  it.each([[[]], [['1.2']], [['v1.2.3']], [['1.2.3', '--nope']], [['--app']]])('rejects the arguments %j', (args) => {
    const result = run(...args);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('usage:');
    expect(JSON.parse(read('package.json')).version).toBe('1.0.0');
  });
});
