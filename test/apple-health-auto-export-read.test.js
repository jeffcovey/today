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
    writeZip(zipName(-1), { step_count: { '-8': 800, '-1': 100 } });

    const output = read();
    expect(steps(output)).toEqual({ [day(-9)]: 900, [day(-8)]: 800, [day(-1)]: 100 });
    expect(output.metadata.message).toBe(`Newest export loaded: ${zipName(-1)}, readings through ${day(-1)}`);
    expect(output.metadata.warnings).toBeUndefined();
    // No files_processed: the loader replaces the source's rows.
    expect(output.files_processed).toBeUndefined();
    // Every sync replaces all the rows, so the next one needs both files too.
    expect(files()).toEqual([jsonName(-9, -8), zipName(-1)].sort());
  });

  test('the export made last wins, whatever days it covers', () => {
    writeZip(zipName(-1), { step_count: { '-4': 9000 } });
    writeZip(zipName(-2, '200000'), { step_count: { '-4': 100, '-3': 300, '-2': 200 } });
    writeZip(zipName(-2, '070000'), { step_count: { '-2': 20 } });
    writeJson(`HealthAutoExport-${day(-3)}.json`, { step_count: { '-3': 30, '-5': 500 } });
    writeJson('HealthAutoExport.json', { step_count: { '-5': 50, '-6': 600 } });

    const output = read();
    expect(steps(output)).toEqual({ [day(-6)]: 600, [day(-5)]: 500, [day(-4)]: 9000, [day(-3)]: 300, [day(-2)]: 200 });
    expect(output.metadata.source_files).toEqual([
      zipName(-1), zipName(-2, '200000'), zipName(-2, '070000'), `HealthAutoExport-${day(-3)}.json`, 'HealthAutoExport.json',
    ]);
  });

  test('of two exports with the same last day in their names, the one saved later wins', () => {
    writeJson(jsonName(-3, -1), { step_count: { '-1': 500 } });
    writeJson(jsonName(-9, -1), { step_count: { '-1': 9000 } });
    const morning = new Date(Date.now() - 12 * 60 * 60 * 1000);
    fs.utimesSync(path.join(logs, jsonName(-3, -1)), morning, morning);

    expect(steps(read())).toEqual({ [day(-1)]: 9000 });
  });

  test('deletes only .json exports that end before the retention period, unopened', () => {
    fs.writeFileSync(path.join(logs, jsonName(-50, -40)), 'cut off');
    fs.writeFileSync(path.join(logs, zipName(-40)), 'cut off');
    writeJson(jsonName(-3, -2), { step_count: { '-2': 20 } });
    writeZip(zipName(-1), { step_count: { '-2': 200, '-1': 100 } });

    read({ cleanup_old_files: false });
    expect(files()).toHaveLength(4);

    const output = read();
    expect(output.metadata.warnings).toBeUndefined();
    expect(output.metadata.deleted_files).toEqual([jsonName(-50, -40)]);
    expect(files()).toEqual([zipName(-40), jsonName(-3, -2), zipName(-1)].sort());
  });

  test('stops at an unreadable export, whose stored rows stay', () => {
    writeZip(zipName(-3), { step_count: { '-4': 400, '-3': 30 } });
    fs.writeFileSync(path.join(logs, zipName(-2)), 'cut off');
    writeZip(zipName(-1), { step_count: { '-1': 100 } });

    const output = read();
    // The older export's partial readings must not replace the stored ones.
    expect(steps(output)).toEqual({ [day(-1)]: 100 });
    expect(output.files_processed).toEqual([]);
    expect(output.metadata.warnings).toEqual([expect.stringContaining(`${zipName(-2)} could not be read, so it and any older export were not loaded: `)]);
    expect(files()).toHaveLength(3);
  });

  test('fails the sync, which keeps the stored rows, when the newest export is unreadable', () => {
    writeZip(zipName(-2), { step_count: { '-2': 200 } });
    fs.writeFileSync(path.join(logs, zipName(-1)), 'cut off');

    writeZip(zipName(-40), { step_count: { '-40': 400 } });

    const { error } = read();
    expect(error).toContain(`${zipName(-1)} could not be read`);
    expect(error).not.toContain(zipName(-40));
    expect(files()).toHaveLength(3);
  });

  test('fails the sync when there is no recent export', () => {
    const none = 'No Health Auto Export file from the last 30 days could be loaded from vault/logs';
    expect(read().error).toBe(none);

    writeJson(jsonName(-60, -45), { step_count: { '-45': 100 } });
    writeZip(zipName(-40), { step_count: { '-40': 100 } });
    expect(read().error).toBe(`${none} | the newest one is ${zipName(-40)}`);
    expect(files()).toHaveLength(2);
  });

  test('names exports in a format it does not read, and loads the rest', () => {
    writeZip(zipName(-2), { step_count: { '-2': 200 } });
    fs.writeFileSync(path.join(logs, 'HealthAutoExport_a.csv'), 'Date,Steps\n');
    fs.mkdirSync(path.join(logs, 'HealthAutoExport_b'));
    const csvZip = new AdmZip();
    csvZip.addFile('Steps.csv', Buffer.from('Date,Steps\n'));
    fs.writeFileSync(path.join(logs, zipName(-1)), csvZip.toBuffer());
    fs.writeFileSync(path.join(logs, 'HealthAutoExport_d.json'), JSON.stringify({ data: { workouts: [] } }));

    const output = read();
    expect(steps(output)).toEqual({ [day(-2)]: 200 });
    expect(output.files_processed).toBeUndefined();
    expect(output.metadata.warnings.sort()).toEqual([
      `${zipName(-1)} was not loaded: it has no health metrics`,
      'HealthAutoExport_a.csv was not loaded: only .json and .zip exports can be read',
      'HealthAutoExport_b was not loaded: only .json and .zip exports can be read',
      'HealthAutoExport_d.json was not loaded: it has no health metrics',
    ].sort());
  });

  test('says when the exports have nothing to load', () => {
    writeZip(zipName(-1), { step_count: { '-45': 100, '-1': 100 } });
    expect(read({ metrics_filter: 'stepcount' }).metadata.warnings).toEqual(['The exports have no readings that match metrics_filter from the last 30 days']);

    writeZip(zipName(-1), { step_count: { '-45': 100 } });
    const output = read();
    expect(output.entries).toEqual([]);
    expect(output.metadata.warnings).toEqual(['The exports have no readings from the last 30 days']);
  });

  /** A .json export with these readings of one metric, by days from today. */
  function writeReadings(name, metric, readings) {
    fs.writeFileSync(path.join(logs, name), JSON.stringify({
      data: { metrics: [{ name: metric, units: 'count/min', data: Object.entries(readings).map(([offset, r]) => ({ date: `${day(Number(offset))} 00:00:00 -0500`, source: 'Watch', ...r })) }] },
    }));
  }

  test('a reading with Avg, Min and Max keeps all three', () => {
    writeReadings(jsonName(-2, -1), 'heart_rate', { '-2': { Avg: 71.5, Min: 50, Max: 133 }, '-1': { Avg: 70 } });

    const [yesterday, before] = read().entries;
    expect(before).toMatchObject({ metric_name: 'heart_rate', value: 71.5, units: 'count/min' });
    expect(JSON.parse(before.metadata)).toEqual({ source_app: 'Watch', min: 50, max: 133 });
    expect(yesterday.value).toBe(70);
    expect(JSON.parse(yesterday.metadata)).toEqual({ source_app: 'Watch' });
  });

  test('a reading with no value is named and left out, and a real 0 is kept', () => {
    writeReadings(jsonName(-5, -3), 'blood_pressure', { '-3': { qty: 5 } });
    writeReadings(jsonName(-3, -1), 'blood_pressure', { '-3': { systolic: 1 }, '-2': { systolic: 1, diastolic: 1 }, '-1': { qty: 0 } });

    const output = read();
    expect(output.entries.map(e => [e.date, e.value])).toEqual([[day(-1), 0], [day(-3), 5]]);
    expect(output.metadata.warnings).toEqual(['blood_pressure has no value that can be read on 1 day, so nothing was loaded for it']);
  });

  test('when no reading has a value, it does not also say there are no readings', () => {
    writeReadings(jsonName(-2, -1), 'blood_pressure', { '-2': { systolic: 1 }, '-1': { systolic: 1 } });
    expect(read().metadata.warnings).toEqual(['blood_pressure has no value that can be read on 2 days, so nothing was loaded for them']);
  });

  test('says when a loaded day has several readings, unless a newer export has that day', () => {
    const at = (offset, time, qty) => ({ date: `${day(offset)} ${time}:00:00 -0500`, qty });
    fs.writeFileSync(path.join(logs, jsonName(-3, -2)), JSON.stringify({
      data: { metrics: [{ name: 'step_count', units: 'count', data: [at(-2, '08', 100), at(-2, '09', 200)] }] },
    }));

    const output = read();
    expect(steps(output)).toEqual({ [day(-2)]: 200 });
    expect(output.metadata.warnings).toEqual(['Some days have several readings for step_count, and only the last was loaded: check that the app exports data by day']);

    writeZip(zipName(-1), { step_count: { '-2': 300 } });
    const corrected = read();
    expect(steps(corrected)).toEqual({ [day(-2)]: 300 });
    expect(corrected.metadata.warnings).toBeUndefined();
  });

  test('sleep uses the total, and a night without one is left out', () => {
    writeReadings(jsonName(-3, -1), 'sleep_analysis', { '-3': { totalSleep: 7.5, rem: 1.5 }, '-2': { totalSleep: 0 }, '-1': { inBed: 8 } });

    const output = read();
    expect(output.entries.map(e => [e.date, e.value])).toEqual([[day(-2), 0], [day(-3), 7.5]]);
    expect(output.metadata.warnings).toHaveLength(1);
  });
});
