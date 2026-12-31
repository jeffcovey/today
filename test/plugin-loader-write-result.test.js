import { jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'write-result-stub');

fs.mkdirSync(pluginDir, { recursive: true });
fs.writeFileSync(path.join(pluginDir, 'plugin.toml'), `
name = "write-result-stub"
displayName = "Write Result Stub"
description = "Stub plugin for source choice and failed writes"
type = "contacts"

[commands]
read = "./write.js"
write = "./write.js"
`);
// Always a write whose answer was lost.
fs.writeFileSync(path.join(pluginDir, 'write.js'), `#!/usr/bin/env node
console.log(JSON.stringify({ success: false, error: 'Lost the connection', changes: { notes: { from: 'Old', to: 'New' } } }));
process.exit(1);
`, { mode: 0o755 });

jest.unstable_mockModule('../src/config.js', () => ({
  getFullConfig: jest.fn().mockReturnValue({
    plugins: { 'write-result-stub': { home2: { enabled: true }, home: { enabled: true } } }
  }),
  getConfig: jest.fn(),
  getApiModel: jest.fn(),
  getInteractiveModel: jest.fn(),
  getTimezone: jest.fn().mockReturnValue('America/New_York'),
  getClaudeModel: jest.fn(),
  getVaultPath: jest.fn().mockReturnValue('vault'),
  getAbsoluteVaultPath: jest.fn().mockReturnValue('/tmp/test-vault'),
  getConfigPath: jest.fn().mockReturnValue('config.toml'),
}));

const { getWritableSource, writeEntryAndSync } = await import('../src/plugin-loader.js');

afterAll(() => fs.rmSync(pluginDir, { recursive: true, force: true }));

test('an exact source id wins over ids that only contain it', async () => {
  const { success, source } = await getWritableSource('contacts', 'write-result-stub/home');
  expect(success).toBe(true);
  expect(source.sourceId).toBe('write-result-stub/home');
  // A part that fits several is still refused.
  expect((await getWritableSource('contacts', 'hom')).error).toMatch(/Multiple sources match/);
});

test('a failed write passes on what the plugin said', async () => {
  const result = await writeEntryAndSync('contacts', { action: 'update' }, { sourceFilter: 'write-result-stub/home' });
  expect(result).toMatchObject({
    success: false,
    error: 'Lost the connection',
    writeResult: { success: false, changes: { notes: { from: 'Old', to: 'New' } } },
  });
});
