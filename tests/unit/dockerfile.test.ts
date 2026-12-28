import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dockerfile = readFileSync(fileURLToPath(new URL('../../Dockerfile', import.meta.url)), 'utf8');

describe('Dockerfile', () => {
  it('starts the entry point, which prepares a Home Assistant app environment and then the service', () => {
    expect(dockerfile).toMatch(/^ENTRYPOINT \["node", "dist\/entrypoint\.js"\]$/m);
  });

  it('replaces the base image\'s shell entrypoint rather than relying on CMD (docker-entrypoint.sh needs /bin/sh)', () => {
    expect(dockerfile).not.toMatch(/^CMD\b/m);
  });

  it('labels the image the way the Home Assistant Supervisor expects, with build-time values', () => {
    expect(dockerfile).toMatch(/^ARG BUILD_VERSION=dev$/m);
    expect(dockerfile).toMatch(/^ARG BUILD_ARCH=amd64$/m);
    expect(dockerfile).toMatch(/io\.hass\.type="app"/);
    expect(dockerfile).toMatch(/io\.hass\.arch="\$\{BUILD_ARCH\}"/);
    expect(dockerfile).toMatch(/io\.hass\.version="\$\{BUILD_VERSION\}"/);
  });

  it('declares the labels in the runtime stage, the one that becomes the image', () => {
    const runtime = dockerfile.slice(dockerfile.lastIndexOf('FROM '));
    expect(runtime).toContain('io.hass.type="app"');
  });
});
