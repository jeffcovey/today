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

/** The name of a .zip made that many days ago, at HHMMSS. */
const zipName = (offset, time = '070000') => `HealthAutoExport_${day(offset).replaceAll('-', '')}${time}.zip`;
/** The name of a .json with that date range. */
const jsonName = (start, end) => `HealthAutoExport-${day(start)}-${day(end)}.json`;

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
    writeJson(jsonName(-9, -8), { step_count: { '-9': 900, '-8': 80 } });
    writeZip(zipName(-1), { step_count: { '-9': 900, '-8': 800, '-1': 100 } });

    const output = read();
    expect(steps(output)).toEqual({ [day(-9)]: 900, [day(-8)]: 800, [day(-1)]: 100 });
    expect(output.metadata.message).toBe(`Newest export loaded: ${zipName(-1)}, readings through ${day(-1)}`);
    expect(output.metadata.warnings).toBeUndefined();
    // No files_processed: the loader replaces the source's rows.
    expect(output.files_processed).toBeUndefined();
    expect(files()).toEqual([zipName(-1)]);
  });

  test('keeps and loads an older .json that has a reading no newer export has', () => {
    writeJson(jsonName(-9, -8), { step_count: { '-9': 900, '-8': 800 } });
    writeJson(jsonName(-3, -2), { step_count: { '-2': 20 }, dietary_water: { '-2': 3 } });
    writeZip(zipName(-1), { step_count: { '-2': 200, '-1': 100 } });

    for (let sync = 0; sync < 2; sync++) {
      const output = read();
      expect(steps(output)).toEqual({ [day(-9)]: 900, [day(-8)]: 800, [day(-2)]: 200, [day(-1)]: 100 });
      expect(output.entries.filter(e => e.metric_name === 'dietary_water').map(e => e.value)).toEqual([3]);
      expect(files()).toHaveLength(3);
    }
  });

  test('metrics_filter limits what is loaded, not what keeps a file', () => {
    writeJson(jsonName(-3, -2), { step_count: { '-2': 20 }, dietary_water: { '-2': 3 } });
    writeZip(zipName(-1), { step_count: { '-2': 200 } });

    expect(read({ metrics_filter: 'step_count' }).entries.map(e => e.metric_name)).toEqual(['step_count']);
    expect(files()).toHaveLength(2);

    const output = read({ metrics_filter: 'stepcount' });
    expect(output.entries).toEqual([]);
    expect(output.metadata.warnings).toEqual(['No export has any of the metrics in metrics_filter']);
    expect(files()).toHaveLength(2);
  });

  test('never deletes a .zip, whose routes may be nowhere else', () => {
    writeZip(zipName(-40), { step_count: { '-40': 400 } });
    writeZip(zipName(-2), { step_count: { '-2': 20 } });
    writeZip(zipName(-1), { step_count: { '-2': 200, '-1': 100 } });

    expect(steps(read())).toEqual({ [day(-2)]: 200, [day(-1)]: 100 });
    expect(files()).toHaveLength(3);
  });

  test('deletes a .json made before the retention period, without opening it', () => {
    fs.writeFileSync(path.join(logs, jsonName(-50, -40)), 'cut off');
    writeZip(zipName(-1), { step_count: { '-1': 100 } });

    expect(read().metadata.warnings).toBeUndefined();
    expect(files()).toEqual([zipName(-1)]);
  });

  test('keeps a .json whose name has no date, since it may be the newer one', () => {
    writeJson('HealthAutoExport.json', { step_count: { '-1': 50 } });
    writeZip(zipName(-1), { step_count: { '-1': 100 } });

    expect(steps(read())).toEqual({ [day(-1)]: 100 });
    expect(files()).toHaveLength(2);
  });

  test('cleanup_old_files = false deletes nothing', () => {
    writeJson(jsonName(-3, -2), { step_count: { '-2': 20 } });
    writeZip(zipName(-1), { step_count: { '-2': 200 } });

    expect(steps(read({ cleanup_old_files: false }))).toEqual({ [day(-2)]: 200 });
    expect(files()).toHaveLength(2);
  });

  test('the export made last wins, whatever days it covers and whatever its modification time', () => {
    writeZip(zipName(-1), { step_count: { '-4': 9000 } });
    writeZip(zipName(-2, '200000'), { step_count: { '-4': 100, '-3': 300, '-2': 200 } });
    writeZip(zipName(-2, '070000'), { step_count: { '-2': 20 } });

    const output = read();
    expect(steps(output)).toEqual({ [day(-4)]: 9000, [day(-3)]: 300, [day(-2)]: 200 });
    expect(output.metadata.source_files).toEqual([zipName(-1), zipName(-2, '200000'), zipName(-2, '070000')]);
  });

  test('names an unreadable export, keeps it, and has the loader keep the stored rows', () => {
    writeZip(zipName(-2), { step_count: { '-2': 200 } });
    fs.writeFileSync(path.join(logs, zipName(-1)), 'cut off');

    const output = read();
    expect(steps(output)).toEqual({ [day(-2)]: 200 });
    expect(output.files_processed).toEqual([]);
    expect(output.metadata.warnings).toEqual([expect.stringContaining(`${zipName(-1)} was not loaded: `)]);
    expect(files()).toHaveLength(2);
  });

  test('names exports in a format it does not read', () => {
    writeZip(zipName(-2), { step_count: { '-2': 200 } });
    fs.writeFileSync(path.join(logs, 'HealthAutoExport_a.csv'), 'Date,Steps\n');
    fs.mkdirSync(path.join(logs, 'HealthAutoExport_b'));
    const csvZip = new AdmZip();
    csvZip.addFile('Steps.csv', Buffer.from('Date,Steps\n'));
    fs.writeFileSync(path.join(logs, 'HealthAutoExport_c.zip'), csvZip.toBuffer());
    fs.writeFileSync(path.join(logs, 'HealthAutoExport_d.json'), JSON.stringify({ data: { workouts: [] } }));

    const output = read();
    expect(steps(output)).toEqual({ [day(-2)]: 200 });
    expect(output.metadata.warnings.sort()).toEqual([
      'HealthAutoExport_a.csv was not loaded: only .json and .zip exports can be read',
      'HealthAutoExport_b was not loaded: only .json and .zip exports can be read',
      'HealthAutoExport_c.zip was not loaded: no .json file in the zip',
      'HealthAutoExport_d.json was not loaded: no health metrics in it',
    ]);
    expect(files()).toHaveLength(5);
  });

  test('says when no export has anything recent', () => {
    writeJson(jsonName(-60, -45), { step_count: { '-45': 100 } });

    const output = read();
    expect(output.entries).toEqual([]);
    expect(output.metadata.warnings).toEqual(['No export has readings from the last 30 days']);
    expect(files()).toHaveLength(1);
  });

  test('an export with an empty metrics list is not a failure', () => {
    writeZip(zipName(-2), { step_count: { '-2': 200 } });
    writeJson(jsonName(-2, -1), {});

    const output = read();
    expect(steps(output)).toEqual({ [day(-2)]: 200 });
    expect(output.metadata.warnings).toBeUndefined();
  });

  test('fails the sync, which keeps the stored rows, when no export can be loaded', () => {
    expect(read().error).toBe('No Health Auto Export file could be loaded from vault/logs');

    fs.writeFileSync(path.join(logs, zipName(-1)), 'cut off');
    expect(read().error).toContain(`No Health Auto Export file could be loaded from vault/logs | ${zipName(-1)} was not loaded: `);
    expect(files()).toHaveLength(1);
  });
});
