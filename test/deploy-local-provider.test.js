/**
 * Tests for the local deploy provider's checkout path
 */

import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals';

let fullConfig = {};
jest.unstable_mockModule('../src/config.js', () => ({
  getFullConfig: () => fullConfig,
  getConfig: (key) => fullConfig[key],
}));

const {
  getDeployments,
  describeDeployPath,
  newDeploymentConfig,
  unisonTargetVaultPath,
} = await import('../src/deploy/config.js');
const { LocalProvider } = await import('../src/deploy/providers/local.js');

const IP_VAR = 'DEPLOY_DIGITALOCEAN_DROPLET_IP';

describe('local deployment path', () => {
  let savedIp;

  beforeEach(() => {
    fullConfig = {};
    savedIp = process.env[IP_VAR];
  });

  afterEach(() => {
    if (savedIp === undefined) delete process.env[IP_VAR];
    else process.env[IP_VAR] = savedIp;
  });

  test('a local deployment without deploy_path runs from the current checkout', () => {
    fullConfig = { deployments: { local: { mini: { enabled: true } } } };
    const [deployment] = getDeployments();
    expect(deployment.deployPath).toBeNull();
    expect(new LocalProvider(deployment).deployPath).toBe(process.cwd());
  });

  test('a local deployment keeps an explicit deploy_path', () => {
    fullConfig = { deployments: { local: { mini: { deploy_path: '/Users/someone/src/today' } } } };
    const [deployment] = getDeployments();
    expect(new LocalProvider(deployment).deployPath).toBe('/Users/someone/src/today');
  });

  test('a remote deployment without deploy_path still defaults to /opt/today', () => {
    process.env[IP_VAR] = '192.0.2.1';
    fullConfig = { deployments: { digitalocean: { droplet: {} } } };
    const [deployment] = getDeployments();
    expect(deployment.deployPath).toBe('/opt/today');
  });

  test('the configure UI creates a local deployment without a deploy_path', () => {
    expect(newDeploymentConfig('local')).toEqual({ enabled: true });
    expect(newDeploymentConfig('digitalocean')).toEqual({ enabled: true, deploy_path: '/opt/today' });
  });

  test('an unset local deploy_path is described as this checkout, not /opt/today', () => {
    expect(describeDeployPath('local', undefined)).toBe('(this checkout)');
    expect(describeDeployPath('local', '/srv/today')).toBe('/srv/today');
    expect(describeDeployPath('hetzner', undefined)).toBe('/opt/today');
  });

  test('a local deployment cannot be a Unison target, even with a deploy_path', () => {
    fullConfig = { deployments: { local: { mini: { deploy_path: '/Users/someone/src/today' } } } };
    const [withPath] = getDeployments();
    expect(() => unisonTargetVaultPath(withPath)).toThrow('Unison target "local/mini" is a local deployment');

    fullConfig = { deployments: { local: { mini: { enabled: true } } } };
    const [withoutPath] = getDeployments();
    expect(() => unisonTargetVaultPath(withoutPath)).toThrow('Unison target "local/mini" is a local deployment');
  });

  test('a remote Unison target resolves its vault under deploy_path', () => {
    process.env[IP_VAR] = '192.0.2.1';
    fullConfig = { deployments: { digitalocean: { droplet: {} } } };
    const [remote] = getDeployments();
    expect(unisonTargetVaultPath(remote)).toBe('/opt/today/vault');
  });
});
