import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Under AppArmor a program the profile does not allow to execute fails with "Permission denied", and nothing in the
 * unit tests runs under the profile. This is the failure that kept the app from starting once ("tini: exec
 * docker-entrypoint.sh failed: Permission denied"): the node base image's entrypoint is a shell script and the profile
 * only allowed reading /usr/local/bin. So this checks, as text, that whatever the image's Dockerfile starts is
 * something the profile lets execute. A real run under the profile is described in docs/apparmor-testing.md.
 */
const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');
const dockerfile = read('Dockerfile');
const profile = read('zwave_alarm/apparmor.txt');

/** AppArmor path glob -> RegExp: `*` stays within a directory, `**` crosses them, `{a,b}` alternates, `[..]` is a class. */
function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      out += '.*';
      i++;
    } else if (c === '*') {
      out += '[^/]*';
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      out += '(?:';
    } else if (c === '}') {
      out += ')';
    } else if (c === ',') {
      out += '|';
    } else if (c === '[' || c === ']') {
      out += c;
    } else {
      out += c.replace(/[.+^$()|\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

/** The path rules of the profile that grant execute (ix, rix, px, ...). Deny rules are ignored. */
const execRules = profile
  .split('\n')
  .map((line) => /^\s*(\/\S*)\s+([a-zA-Z]+),\s*(?:#.*)?$/.exec(line))
  .filter((match): match is RegExpExecArray => match !== null && /x/i.test(match[2]))
  .map((match) => globToRegExp(match[1]));

const mayExec = (path: string): boolean => execRules.some((rule) => rule.test(path));

/** What the container's init (tini, via `init: true`) finds for a bare program name: the first PATH directory it is in. */
const PATH_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];

describe('exec rules of zwave_alarm/apparmor.txt', () => {
  it('parses the exec rules it is checked against', () => {
    expect(mayExec('/usr/local/bin/node')).toBe(true);
    expect(mayExec('/usr/local/bin/some-other-program')).toBe(false);
    expect(mayExec('/bin/ls')).toBe(false);
  });

  it('lets Docker\'s init and node execute', () => {
    expect(mayExec('/sbin/docker-init')).toBe(true);
    expect(mayExec('/usr/local/bin/node')).toBe(true);
  });

  it('allows the program the Dockerfile starts to execute', () => {
    const entrypoint = /^ENTRYPOINT (\[.*\])$/m.exec(dockerfile);
    expect(entrypoint, 'the Dockerfile must declare ENTRYPOINT in exec form').not.toBeNull();
    const [program] = JSON.parse(entrypoint![1]) as string[];

    const candidates = program.startsWith('/') ? [program] : PATH_DIRS.map((dir) => `${dir}/${program}`);
    expect(candidates.some(mayExec), `${program} must be executable under the profile`).toBe(true);
  });

  it('still lets the base image\'s shell entrypoint run, as a fallback if ENTRYPOINT is ever dropped', () => {
    expect(mayExec('/usr/local/bin/docker-entrypoint.sh')).toBe(true);
    // /bin is a symlink to /usr/bin on the Debian base image and AppArmor checks the resolved path.
    expect(mayExec('/usr/bin/dash')).toBe(true);
    expect(mayExec('/bin/dash')).toBe(true);
  });

  it('does not allow arbitrary programs to run', () => {
    for (const path of ['/bin/bash', '/usr/bin/curl', '/usr/bin/apt', '/bin/sh -c', '/tmp/x', '/data/x', '/app/x']) {
      expect(mayExec(path), path).toBe(false);
    }
  });

  it('does not rely on /proc/self, which never matches (AppArmor checks the resolved /proc/<pid> path)', () => {
    const rules = profile.split('\n').filter((line) => !/^\s*#/.test(line));
    expect(rules.filter((line) => line.includes('/proc/self'))).toEqual([]);
    expect(rules.some((line) => /\/proc\/\[0-9\]\*\/\{[^}]*\bstat\b/.test(line))).toBe(true);
  });
});
