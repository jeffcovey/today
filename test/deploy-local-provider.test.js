/**
 * Tests for the local deploy provider's checkout path
 */

import { jest, describe, test, expect, beforeEach } from '@jest/globals';

let fullConfig = {};
jest.unstable_mockModule('../src/config.js', () => ({
  getFullConfig: () => fullConfig,
  getConfig: (key) => fullConfig[key],
}));

const { getDeployments } = await import('../src/deploy/config.js');
const { LocalProvider } = await import('../src/deploy/providers/local.js');

describe('local deployment path', () => {
  beforeEach(() => { fullConfig = {}; });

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
    process.env.DEPLOY_DIGITALOCEAN_DROPLET_IP = '192.0.2.1';
    fullConfig = { deployments: { digitalocean: { droplet: {} } } };
    const [deployment] = getDeployments();
    expect(deployment.deployPath).toBe('/opt/today');
    delete process.env.DEPLOY_DIGITALOCEAN_DROPLET_IP;
  });
});
