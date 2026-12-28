import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  importDatabase,
  loadSessionSecret,
  OPTION_ENV,
  optionsToEnv,
  prepareAppEnvironment,
} from '../../src/entrypoint.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'zwave-alarm-entrypoint-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('optionsToEnv', () => {
  it('maps every documented option to its environment variable', () => {
    const env = optionsToEnv({
      serial_port: '/dev/serial/by-id/usb-Zooz_ZST39-if00',
      log_level: 'debug',
      quick_exit_on_heartbeat: true,
      zwave_soft_reset: false,
      require_api_auth: true,
      s0_legacy_key: 'a'.repeat(32),
      s2_unauthenticated_key: 'b'.repeat(32),
      s2_authenticated_key: 'c'.repeat(32),
      s2_access_control_key: 'd'.repeat(32),
      lr_s2_authenticated_key: 'e'.repeat(32),
      lr_s2_access_control_key: 'f'.repeat(32),
    });

    expect(env).toEqual({
      SERIAL_PORT: '/dev/serial/by-id/usb-Zooz_ZST39-if00',
      LOG_LEVEL: 'debug',
      QUICK_EXIT_ON_HEARTBEAT: 'true',
      ZWAVE_SOFT_RESET: 'false',
      API_AUTH_REQUIRED: 'true',
      ZWAVE_KEY_S0_LEGACY: 'a'.repeat(32),
      ZWAVE_KEY_S2_UNAUTHENTICATED: 'b'.repeat(32),
      ZWAVE_KEY_S2_AUTHENTICATED: 'c'.repeat(32),
      ZWAVE_KEY_S2_ACCESS_CONTROL: 'd'.repeat(32),
      ZWAVE_LR_KEY_S2_AUTHENTICATED: 'e'.repeat(32),
      ZWAVE_LR_KEY_S2_ACCESS_CONTROL: 'f'.repeat(32),
    });
  });

  it('leaves out options that are unset, blank or null, so the service default applies', () => {
    expect(optionsToEnv({ serial_port: '/dev/ttyACM0', s0_legacy_key: '', s2_authenticated_key: '   ', log_level: null })).toEqual({
      SERIAL_PORT: '/dev/ttyACM0',
    });
  });

  it('ignores options it does not know and anything that is not an object', () => {
    expect(optionsToEnv({ something_else: 'x' })).toEqual({});
    expect(optionsToEnv(null)).toEqual({});
    expect(optionsToEnv('text')).toEqual({});
  });

  it('keeps every mapped option declared in the app schema', () => {
    const config = readFileSync(fileURLToPath(new URL('../../zwave_alarm/config.yaml', import.meta.url)), 'utf8');
    const schema = config.slice(config.indexOf('\nschema:'));
    for (const option of Object.keys(OPTION_ENV)) {
      expect(schema, `${option} is missing from schema in zwave_alarm/config.yaml`).toMatch(new RegExp(`^  ${option}: `, 'm'));
    }
  });
});

describe('loadSessionSecret', () => {
  it('generates a secret into a new owner-only file', () => {
    const path = join(dir, 'data', 'session-secret');

    const secret = loadSessionSecret(path);

    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(path, 'utf8').trim()).toBe(secret);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('reuses the stored secret on the next start', () => {
    const path = join(dir, 'session-secret');
    const first = loadSessionSecret(path);

    expect(loadSessionSecret(path, () => 'x'.repeat(64))).toBe(first);
  });

  it.each([
    ['too short', 'short'],
    ['the example placeholder', 'change-me-' + 'x'.repeat(40)],
    ['empty', ''],
  ])('replaces a stored secret that is %s', (_label, stored) => {
    const path = join(dir, 'session-secret');
    writeFileSync(path, stored, { mode: 0o644 });

    expect(loadSessionSecret(path, () => 'n'.repeat(64))).toBe('n'.repeat(64));
    expect(readFileSync(path, 'utf8').trim()).toBe('n'.repeat(64));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('tightens the permissions of an existing valid file', () => {
    const path = join(dir, 'session-secret');
    writeFileSync(path, `${'k'.repeat(64)}\n`, { mode: 0o644 });

    expect(loadSessionSecret(path)).toBe('k'.repeat(64));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe('importDatabase', () => {
  it('copies the database in and renames the source so it is imported once', () => {
    const source = join(dir, 'share', 'alarm.db');
    const target = join(dir, 'data', 'alarm.db');
    mkdirSync(join(dir, 'share'));
    writeFileSync(source, 'sqlite-bytes');

    expect(importDatabase(source, target)).toBe('imported');

    expect(readFileSync(target, 'utf8')).toBe('sqlite-bytes');
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(`${source}.imported`, 'utf8')).toBe('sqlite-bytes');
    expect(importDatabase(source, target)).toBe('no-source');
  });

  it('brings SQLite side files along', () => {
    const source = join(dir, 'alarm.db');
    const target = join(dir, 'data', 'alarm.db');
    writeFileSync(source, 'db');
    writeFileSync(`${source}-wal`, 'wal');

    importDatabase(source, target);

    expect(readFileSync(`${target}-wal`, 'utf8')).toBe('wal');
    expect(existsSync(`${source}-wal.imported`)).toBe(true);
  });

  it('never overwrites an existing database and leaves the source in place', () => {
    const source = join(dir, 'alarm.db');
    const target = join(dir, 'target.db');
    writeFileSync(source, 'old install');
    writeFileSync(target, 'running install');

    expect(importDatabase(source, target)).toBe('target-exists');

    expect(readFileSync(target, 'utf8')).toBe('running install');
    expect(readFileSync(source, 'utf8')).toBe('old install');
  });

  it('does nothing when there is no source', () => {
    expect(importDatabase(join(dir, 'missing.db'), join(dir, 'target.db'))).toBe('no-source');
    expect(existsSync(join(dir, 'target.db'))).toBe(false);
  });
});

describe('prepareAppEnvironment', () => {
  function paths() {
    return { optionsPath: join(dir, 'data', 'options.json'), shareImportPath: join(dir, 'share', 'alarm.db') };
  }

  it('does nothing outside a Home Assistant app (no options file)', () => {
    const env: NodeJS.ProcessEnv = { SERIAL_PORT: '/dev/ttyACM0' };

    expect(prepareAppEnvironment(env, paths())).toBe(false);

    expect(env).toEqual({ SERIAL_PORT: '/dev/ttyACM0' });
    expect(existsSync(join(dir, 'data'))).toBe(false);
  });

  it('maps the options, creates the session secret and defaults the database path under /data', () => {
    const { optionsPath } = paths();
    mkdirSync(join(dir, 'data'));
    writeFileSync(optionsPath, JSON.stringify({ serial_port: '/dev/ttyACM0', require_api_auth: true, log_level: 'info' }));
    const env: NodeJS.ProcessEnv = {};

    expect(prepareAppEnvironment(env, paths())).toBe(true);

    expect(env).toMatchObject({
      SERIAL_PORT: '/dev/ttyACM0',
      API_AUTH_REQUIRED: 'true',
      LOG_LEVEL: 'info',
      DB_PATH: join(dir, 'data', 'alarm.db'),
    });
    expect(env.SESSION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(dir, 'data', 'session-secret'), 'utf8').trim()).toBe(env.SESSION_SECRET);
  });

  it('keeps a database path and session secret that the environment already provides', () => {
    const { optionsPath } = paths();
    mkdirSync(join(dir, 'data'));
    writeFileSync(optionsPath, '{}');
    const env: NodeJS.ProcessEnv = { DB_PATH: '/elsewhere/alarm.db', SESSION_SECRET: 's'.repeat(40) };

    prepareAppEnvironment(env, paths());

    expect(env.DB_PATH).toBe('/elsewhere/alarm.db');
    expect(env.SESSION_SECRET).toBe('s'.repeat(40));
    expect(existsSync(join(dir, 'data', 'session-secret'))).toBe(false);
  });

  it('imports a database dropped in the share folder on first start only', () => {
    const { optionsPath, shareImportPath } = paths();
    mkdirSync(join(dir, 'data'));
    mkdirSync(join(dir, 'share'));
    writeFileSync(optionsPath, '{}');
    writeFileSync(shareImportPath, 'previous install');

    prepareAppEnvironment({}, paths());

    expect(readFileSync(join(dir, 'data', 'alarm.db'), 'utf8')).toBe('previous install');
    expect(existsSync(`${shareImportPath}.imported`)).toBe(true);
  });

  it('fails with a clear message when the options file is not JSON', () => {
    const { optionsPath } = paths();
    mkdirSync(join(dir, 'data'));
    writeFileSync(optionsPath, '{not json');

    expect(() => prepareAppEnvironment({}, paths())).toThrow(/options\.json is not valid JSON/);
  });
});
