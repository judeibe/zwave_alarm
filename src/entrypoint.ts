import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from './config/logger.js';

/**
 * Container entry point (Dockerfile `CMD`). When the image runs as a Home Assistant app, the Supervisor
 * writes the user's options to `/data/options.json` and exports none of them, so this maps them to the
 * environment variables `src/config` reads, makes sure a session secret exists and imports a database
 * left in the share folder. It then starts the service. Outside an app (Docker Compose, bare metal) there
 * is no options file and it starts the service untouched.
 *
 * It sets the environment first and only then imports `./index.js`, because `src/config` reads
 * `process.env` the moment it is imported.
 */

export const OPTIONS_PATH = '/data/options.json';
/** Where a database from a previous install is dropped (the app maps the `share` folder read-write). */
export const SHARE_IMPORT_PATH = '/share/zwave_alarm/alarm.db';

const logger = createLogger('entrypoint');

/** Home Assistant option name -> environment variable. Keep in step with `schema` in zwave_alarm/config.yaml. */
export const OPTION_ENV = {
  serial_port: 'SERIAL_PORT',
  log_level: 'LOG_LEVEL',
  quick_exit_on_heartbeat: 'QUICK_EXIT_ON_HEARTBEAT',
  zwave_soft_reset: 'ZWAVE_SOFT_RESET',
  require_api_auth: 'API_AUTH_REQUIRED',
  s0_legacy_key: 'ZWAVE_KEY_S0_LEGACY',
  s2_unauthenticated_key: 'ZWAVE_KEY_S2_UNAUTHENTICATED',
  s2_authenticated_key: 'ZWAVE_KEY_S2_AUTHENTICATED',
  s2_access_control_key: 'ZWAVE_KEY_S2_ACCESS_CONTROL',
  lr_s2_authenticated_key: 'ZWAVE_LR_KEY_S2_AUTHENTICATED',
  lr_s2_access_control_key: 'ZWAVE_LR_KEY_S2_ACCESS_CONTROL',
} as const;

const MIN_SESSION_SECRET_LENGTH = 32;
const SESSION_SECRET_PLACEHOLDER_PREFIX = 'change-me';

/**
 * Maps the app's options to environment variables. Unknown options are ignored, and an option that is
 * unset or blank (an optional key the user left empty) produces no variable, so the service falls back
 * to its own default for it.
 */
export function optionsToEnv(options: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  if (typeof options !== 'object' || options === null) {
    return env;
  }
  for (const [option, name] of Object.entries(OPTION_ENV)) {
    const value = (options as Record<string, unknown>)[option];
    if (typeof value === 'boolean') {
      env[name] = value ? 'true' : 'false';
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      env[name] = String(value);
    } else if (typeof value === 'string' && value.trim() !== '') {
      env[name] = value.trim();
    }
  }
  return env;
}

/**
 * The session-cookie secret, kept in a file under the app's private `/data` so it survives restarts and
 * is part of the app's backups. A missing, short or placeholder value is replaced by a fresh random one.
 * The file is owner-only (0600). Delete it to rotate the secret.
 */
export function loadSessionSecret(path: string, generate: () => string = () => randomBytes(32).toString('hex')): string {
  if (existsSync(path)) {
    const stored = readFileSync(path, 'utf8').trim();
    if (stored.length >= MIN_SESSION_SECRET_LENGTH && !stored.startsWith(SESSION_SECRET_PLACEHOLDER_PREFIX)) {
      chmodSync(path, 0o600);
      return stored;
    }
  }
  const secret = generate();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${secret}\n`, { mode: 0o600 });
  chmodSync(path, 0o600); // writeFileSync's mode only applies when the file is created
  return secret;
}

export type ImportResult = 'imported' | 'no-source' | 'target-exists';

/**
 * One-shot import of a database from a previous install. Only when no database exists yet, so a running
 * install is never overwritten. The source is renamed with an `.imported` suffix afterwards so the next
 * start does not look at it again. SQLite's `-wal`/`-shm` side files travel with it if present.
 */
export function importDatabase(source: string, target: string): ImportResult {
  if (!existsSync(source)) {
    return 'no-source';
  }
  if (existsSync(target)) {
    return 'target-exists';
  }
  mkdirSync(dirname(target), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(source + suffix)) {
      copyFileSync(source + suffix, target + suffix);
      renameSync(source + suffix, `${source}${suffix}.imported`);
    }
  }
  return 'imported';
}

export interface AppPaths {
  optionsPath: string;
  shareImportPath: string;
}

/**
 * Prepares `env` for the service. Returns false (touching nothing) when there is no options file, i.e.
 * the image is not running as a Home Assistant app.
 */
export function prepareAppEnvironment(
  env: NodeJS.ProcessEnv,
  paths: AppPaths = { optionsPath: OPTIONS_PATH, shareImportPath: SHARE_IMPORT_PATH },
): boolean {
  if (!existsSync(paths.optionsPath)) {
    return false;
  }

  let options: unknown;
  try {
    options = JSON.parse(readFileSync(paths.optionsPath, 'utf8'));
  } catch (err) {
    throw new Error(`${paths.optionsPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  Object.assign(env, optionsToEnv(options));

  const dataDir = dirname(paths.optionsPath);
  env.DB_PATH ??= join(dataDir, 'alarm.db');
  env.SESSION_SECRET ??= loadSessionSecret(join(dataDir, 'session-secret'));

  const result = importDatabase(paths.shareImportPath, env.DB_PATH);
  if (result === 'imported') {
    logger.info('imported database from the share folder', { from: paths.shareImportPath, to: env.DB_PATH });
  } else if (result === 'target-exists') {
    logger.warn('database import skipped: a database already exists; remove the file from the share folder', {
      source: paths.shareImportPath,
      target: env.DB_PATH,
    });
  }
  return true;
}

async function main(): Promise<void> {
  try {
    prepareAppEnvironment(process.env);
  } catch (err) {
    logger.error('could not prepare the app environment', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  }
  await import('./index.js');
}

// Run only when started directly (`node dist/entrypoint.js`), not when a test imports the helpers above.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
