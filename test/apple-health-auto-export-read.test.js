import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import AdmZip from 'adm-zip';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TZ = 'America/New_York';

let root;
let logs;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'apple-health-auto-export-'));
  logs = path.join(root, 'vault/logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(root, 'config.toml'), `timezone = "${TZ}"\n`);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function day(offset) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

/** An export document: { step_count: { '-3': 1000 } } is 1000 steps 3 days ago. */
function exportJson(metrics) {
  return JSON.stringify({
    data: {
      metrics: Object.entries(metrics).map(([name, readings]) => ({
        name,
        units: 'count',
        data: Object.entries(readings).map(([offset, qty]) => ({ date: `${day(Number(offset))} 00:00:00 -0500`, qty })),
      })),
      workouts: [],
    },
  });
}

/** The .zip the app makes when an export has workout routes. */
function writeZip(name, metrics) {
  const zip = new AdmZip();
  zip.addFile('HealthAutoExport-2026-01-01-2026-01-31.json', Buffer.from(exportJson(metrics)));
  zip.addFile('Outdoor Walk-Route-20260105_070000.gpx', Buffer.from('<gpx/>'));
  fs.writeFileSync(path.join(logs, name), zip.toBuffer());
}

function writeJson(name, metrics) {
  fs.writeFileSync(path.join(logs, name), exportJson(metrics));
}

function read(config = {}) {
  const env = {
    ...process.env,
    PROJECT_ROOT: root,
    VAULT_PATH: 'vault',
    CONFIG_PATH: path.join(root, 'config.toml'),
    PLUGIN_CONFIG: JSON.stringify(config),
    TZ,
  };
  delete env.READ_ONLY;
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'plugins/apple-health-auto-export/read.js')], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

const steps = output => Object.fromEntries(
  output.entries.filter(e => e.metric_name === 'step_count').map(e => [e.date, e.value])
);
const files = () => fs.readdirSync(logs).sort();

describe('apple-health-auto-export read', () => {
  test('loads a .zip export that is newer than the last .json one', () => {
    writeJson('HealthAutoExport-2026-01-01-2026-01-10.json', { step_count: { '-9': 900, '-8': 80 } });
    writeZip('HealthAutoExport_20260118070000.zip', { step_count: { '-9': 900, '-8': 800, '-1': 100 } });

    const output = read();
    expect(steps(output)).toEqual({ [day(-9)]: 900, [day(-8)]: 800, [day(-1)]: 100 });
    expect(output.metadata.message).toBe(`Newest export: HealthAutoExport_20260118070000.zip, readings through ${day(-1)}`);
    expect(output.metadata.warnings).toBeUndefined();
    expect(files()).toEqual(['HealthAutoExport_20260118070000.zip']);
  });

  test('keeps and loads an older export that has readings the newer one lacks', () => {
    writeZip('HealthAutoExport_20260110070000.zip', { step_count: { '-9': 900, '-8': 800 } });
    writeZip('HealthAutoExport_20260118070000.zip', { step_count: { '-2': 200, '-1': 100 } });

    const expected = { [day(-9)]: 900, [day(-8)]: 800, [day(-2)]: 200, [day(-1)]: 100 };
    expect(steps(read())).toEqual(expected);
    // Every sync replaces all the rows, so the next one needs both files too.
    expect(steps(read())).toEqual(expected);
    expect(files()).toEqual(['HealthAutoExport_20260110070000.zip', 'HealthAutoExport_20260118070000.zip']);
  });

  test('a metric only the older export has keeps that export', () => {
    writeZip('HealthAutoExport_20260117070000.zip', { step_count: { '-1': 50 }, dietary_water: { '-1': 3 } });
    writeZip('HealthAutoExport_20260118070000.zip', { step_count: { '-1': 100 } });

    const output = read();
    expect(output.entries.map(e => [e.metric_name, e.value])).toEqual([['dietary_water', 3], ['step_count', 100]]);
    expect(files()).toHaveLength(2);
  });

  test('deletes an older export whose remaining readings are past retention', () => {
    writeZip('HealthAutoExport_20260110070000.zip', { step_count: { '-40': 400 } });
    writeZip('HealthAutoExport_20260118070000.zip', { step_count: { '-1': 100 } });

    expect(steps(read())).toEqual({ [day(-1)]: 100 });
    expect(files()).toEqual(['HealthAutoExport_20260118070000.zip']);
  });

  test('cleanup_old_files = false deletes nothing', () => {
    writeZip('HealthAutoExport_20260117070000.zip', { step_count: { '-1': 50 } });
    writeZip('HealthAutoExport_20260118070000.zip', { step_count: { '-1': 100 } });

    expect(steps(read({ cleanup_old_files: false }))).toEqual({ [day(-1)]: 100 });
    expect(files()).toHaveLength(2);
  });

  test('of two exports ending the same day, the later one wins', () => {
    writeZip('HealthAutoExport_20260118200000.zip', { step_count: { '-1': 9000 } });
    writeZip('HealthAutoExport_20260118070000.zip', { step_count: { '-1': 100 } });
    // No time in its name, so its modification time counts: 6 PM that day.
    writeJson('HealthAutoExport-2026-01-01-2026-01-18.json', { step_count: { '-1': 5000 } });
    const sixPm = new Date('2026-01-18T18:00:00-05:00');
    fs.utimesSync(path.join(logs, 'HealthAutoExport-2026-01-01-2026-01-18.json'), sixPm, sixPm);

    const output = read({ cleanup_old_files: false });
    expect(steps(output)).toEqual({ [day(-1)]: 9000 });
    expect(output.metadata.source_files).toEqual([
      'HealthAutoExport_20260118200000.zip',
      'HealthAutoExport-2026-01-01-2026-01-18.json',
      'HealthAutoExport_20260118070000.zip',
    ]);
  });

  test('names an unreadable newest export, keeps it, and loads the others', () => {
    writeZip('HealthAutoExport_20260117070000.zip', { step_count: { '-2': 200 } });
    fs.writeFileSync(path.join(logs, 'HealthAutoExport_20260118070000.zip'), 'cut off');

    const output = read();
    expect(steps(output)).toEqual({ [day(-2)]: 200 });
    expect(output.metadata.warnings).toEqual([expect.stringMatching(/^HealthAutoExport_20260118070000\.zip was not loaded: /)]);
    expect(files()).toHaveLength(2);
  });

  test('names exports in a format it does not read', () => {
    writeZip('HealthAutoExport_20260117070000.zip', { step_count: { '-2': 200 } });
    fs.writeFileSync(path.join(logs, 'HealthAutoExport_20260118070000.csv'), 'Date,Steps\n');
    fs.mkdirSync(path.join(logs, 'HealthAutoExport_20260118070000'));
    const csvZip = new AdmZip();
    csvZip.addFile('Steps.csv', Buffer.from('Date,Steps\n'));
    fs.writeFileSync(path.join(logs, 'HealthAutoExport_20260118080000.zip'), csvZip.toBuffer());
    writeJson('HealthAutoExport-empty.json', {});

    const output = read();
    expect(steps(output)).toEqual({ [day(-2)]: 200 });
    expect(output.metadata.warnings.sort()).toEqual([
      'HealthAutoExport-empty.json was not loaded: no health readings in it',
      'HealthAutoExport_20260118070000 was not loaded: only .json and .zip exports can be read',
      'HealthAutoExport_20260118070000.csv was not loaded: only .json and .zip exports can be read',
      'HealthAutoExport_20260118080000.zip was not loaded: no .json file in the zip',
    ]);
    expect(files()).toHaveLength(5);
  });

  test('says when the newest export has nothing recent', () => {
    writeZip('HealthAutoExport_20260118070000.zip', { step_count: { '-45': 100 } });

    const output = read();
    expect(output.entries).toEqual([]);
    expect(output.metadata.warnings).toEqual([
      `No readings from the last 30 days: the newest export, HealthAutoExport_20260118070000.zip, ends ${day(-45)}`,
    ]);
  });

  test('fails the sync, which keeps the loaded rows, when no export can be loaded', () => {
    expect(read().error).toBe('No Health Auto Export file could be loaded from vault/logs');

    fs.writeFileSync(path.join(logs, 'HealthAutoExport_20260118070000.zip'), 'cut off');
    expect(read().error).toMatch(/^No Health Auto Export file could be loaded from vault\/logs \| HealthAutoExport_20260118070000\.zip was not loaded: /);
    expect(files()).toHaveLength(1);
  });
});
