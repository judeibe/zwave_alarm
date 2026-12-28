import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guards the Home Assistant app's security rating (https://contributors.home-assistant.io/apps/reference/security-rating/):
 * 5 base + 2 ingress + 1 custom AppArmor profile = 8, with none of the penalised settings. The rules are checked on the
 * files as text because the repository has no YAML parser; a change that lowers the rating has to change this test too.
 */
const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');
const config = read('zwave_alarm/config.yaml');
/** Lines of config.yaml that are not comments, so a comment mentioning `host_network` is not a setting. */
const settings = config.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');

describe('zwave_alarm/config.yaml rating inputs', () => {
  it('turns ingress on, which is worth +2', () => {
    expect(settings).toMatch(/^ingress: true$/m);
    expect(settings).toMatch(/^ingress_port: 8099$/m);
  });

  it.each([
    ['host_network', /^host_network:\s*true\b/m],
    ['host_pid', /^host_pid:\s*true\b/m],
    ['host_uts', /^host_uts:\s*true\b/m],
    ['full_access', /^full_access:\s*true\b/m],
    ['docker_api', /^docker_api:\s*true\b/m],
    ['kernel_modules', /^kernel_modules:\s*true\b/m],
    ['apparmor off', /^apparmor:\s*false\b/m],
    ['privileged capabilities', /^privileged:/m],
    ['an API role other than default', /^hassio_role:/m],
  ])('does not use %s, which lowers the rating', (_label, pattern) => {
    expect(settings).not.toMatch(pattern);
  });

  it('keeps both ports off by default and out of the ingress port', () => {
    expect(settings).toMatch(/^ {2}3000\/tcp: null$/m);
    expect(settings).toMatch(/^ {2}3001\/tcp: null$/m);
    expect(settings).not.toMatch(/^ {2}8099\/tcp:/m);
  });

  it('builds for amd64 only and names the published image', () => {
    expect(settings).toMatch(/^arch:\n {2}- amd64\n/m);
    expect(settings).toMatch(/^image: ghcr\.io\/judeibe\/zwave_alarm$/m);
  });
});

describe('zwave_alarm/apparmor.txt', () => {
  const profile = read('zwave_alarm/apparmor.txt');
  const code = profile.split('\n').filter((line) => !/^\s*#(?!include)/.test(line));

  it('has exactly one top-level profile, named after the slug, as the Supervisor requires', () => {
    const profiles = code.filter((line) => /^profile\s/.test(line));
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatch(/^profile zwave_alarm\b/);
  });

  it('includes the global tunables and closes the profile', () => {
    expect(code[0]).toBe('#include <tunables/global>');
    expect(profile.trimEnd().endsWith('}')).toBe(true);
  });

  it('is not left in complain mode', () => {
    expect(profile.split('\n').filter((line) => /^profile\s/.test(line))[0]).not.toMatch(/\bcomplain\b/);
  });

  it('does not grant the capabilities that lower the rating', () => {
    for (const capability of ['sys_admin', 'sys_module', 'sys_ptrace', 'sys_rawio', 'net_admin', 'net_raw']) {
      expect(code.join('\n')).not.toMatch(new RegExp(`^\\s*capability\\s+${capability}\\b`, 'm'));
    }
  });
});
