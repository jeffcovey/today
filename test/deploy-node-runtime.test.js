/**
 * Tests for the Node.js install step that server setup runs, and for the
 * local provider's compose start command.
 */

import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { NODE_MAJOR, nodeInstallScript } from '../src/deploy/node-runtime.js';
import { GenericVpsProvider } from '../src/deploy/providers/generic-vps.js';
import { DigitalOceanProvider } from '../src/deploy/providers/digitalocean.js';
import { HetznerProvider } from '../src/deploy/providers/hetzner.js';
import { LocalProvider } from '../src/deploy/providers/local.js';

const BASH = fs.existsSync('/bin/bash') ? '/bin/bash' : '/usr/bin/bash';

function writeStub(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${BASH}\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

function fakeNode(dir, version) {
  writeStub(dir, 'node', `echo ${version}`);
}

/**
 * Run the install fragment with PATH limited to a directory of stubs, so
 * only the package managers the test provides are visible.
 */
function runInstall(binDir, logFile) {
  return spawnSync(BASH, ['-c', `set -e\n${nodeInstallScript()}`], {
    env: { PATH: binDir, LOG: logFile },
    encoding: 'utf8',
  });
}

describe('nodeInstallScript', () => {
  let tmp, bin, log;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'node-runtime-test-'));
    bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    log = path.join(tmp, 'calls.log');
    fs.writeFileSync(log, '');
    fs.symlinkSync(BASH, path.join(bin, 'bash'));
    const chmod = ['/bin/chmod', '/usr/bin/chmod'].find(p => fs.existsSync(p));
    fs.symlinkSync(chmod, path.join(bin, 'chmod'));
    writeStub(bin, 'npm', 'echo 10.0.0');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('NODE_MAJOR matches package.json engines', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.engines.node).toBe(`>=${NODE_MAJOR}.0.0`);
  });

  test('leaves a new enough Node alone', () => {
    fakeNode(bin, `v${NODE_MAJOR}.3.0`);
    writeStub(bin, 'apt-get', 'echo "apt-get $*" >> "$LOG"');
    const r = runInstall(bin, log);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(log, 'utf8')).toBe('');
  });

  test('upgrades an existing older Node on apt systems', () => {
    fakeNode(bin, 'v20.11.0');
    writeStub(bin, 'curl', `echo "curl $*" >> "$LOG"; echo true`);
    writeStub(bin, 'apt-get', `echo "apt-get $*" >> "$LOG"
printf '#!${BASH}\\necho v${NODE_MAJOR}.1.0\\n' > "\${0%/*}/node"`);
    const r = runInstall(bin, log);
    expect(r.status).toBe(0);
    const calls = fs.readFileSync(log, 'utf8');
    expect(calls).toContain(`setup_${NODE_MAJOR}.x`);
    expect(calls).toContain('apt-get install -y nodejs');
    expect(r.stdout).toContain(`v${NODE_MAJOR}.1.0`);
  });

  test('installs Node when missing', () => {
    writeStub(bin, 'curl', 'echo true');
    writeStub(bin, 'apt-get', `printf '#!${BASH}\\necho v${NODE_MAJOR}.0.0\\n' > "\${0%/*}/node"; chmod +x "\${0%/*}/node"`);
    const r = runInstall(bin, log);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`Installing Node.js ${NODE_MAJOR}.x`);
  });

  test(`enables the nodejs:${NODE_MAJOR} module on dnf systems`, () => {
    writeStub(bin, 'rpm', 'exit 1');
    writeStub(bin, 'dnf', `echo "dnf $*" >> "$LOG"
if [ "$1" = install ]; then printf '#!${BASH}\\necho v${NODE_MAJOR}.0.0\\n' > "\${0%/*}/node"; chmod +x "\${0%/*}/node"; fi`);
    const r = runInstall(bin, log);
    expect(r.status).toBe(0);
    const calls = fs.readFileSync(log, 'utf8');
    expect(calls).toContain(`dnf module enable -y nodejs:${NODE_MAJOR}`);
    expect(calls).not.toMatch(/nodejs:20/);
  });

  test('fails setup when the package manager leaves an old Node', () => {
    fakeNode(bin, 'v20.11.0');
    writeStub(bin, 'apk', 'echo "apk $*" >> "$LOG"');
    const r = runInstall(bin, log);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`Node.js ${NODE_MAJOR} or newer is required`);
    expect(fs.readFileSync(log, 'utf8')).toContain('apk add --upgrade nodejs npm');
  });

  test('fails setup when no known package manager exists', () => {
    fakeNode(bin, 'v18.0.0');
    const r = runInstall(bin, log);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Could not install Node.js automatically');
  });
});

describe('provider setup scripts', () => {
  beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { jest.restoreAllMocks(); });

  const config = { name: 'test', ip: '192.0.2.1', sshKeyPath: '/nonexistent/key' };

  test.each([
    ['digitalocean', DigitalOceanProvider],
    ['hetzner', HetznerProvider],
    ['generic-vps', GenericVpsProvider],
  ])('%s setup uses the version-checked Node install', async (provider, Provider) => {
    const server = new Provider({ ...config, provider });
    const scripts = [];
    server.sshScript = (script) => { scripts.push(script); return { returncode: 0 }; };
    server.sshCmd = () => ({ returncode: 0, stdout: 'ubuntu\n', stderr: '' });
    await server.setup();
    const script = scripts.join('\n');
    expect(script).toContain(nodeInstallScript());
    expect(script).not.toMatch(/if ! command -v node/);
  });
});

describe('LocalProvider start', () => {
  test('renews anonymous volumes so node_modules matches the rebuilt image', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-provider-test-'));
    try {
      const server = new LocalProvider({ name: 'test', provider: 'local', deployPath: tmp });
      const cmds = [];
      server.sshCmd = (cmd) => { cmds.push(cmd); return { returncode: 0 }; };
      server.systemctl('start', 'today-scheduler');
      expect(cmds).toHaveLength(1);
      expect(cmds[0]).toMatch(/^docker compose up -d --build --renew-anon-volumes \S+$/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
