import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { getSqlColumns } from '../src/plugin-schemas.js';

// bin/health against a temporary .data/today.db, with no health plugin enabled.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TZ = 'America/New_York';
const localDay = offset => {
  const d = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: TZ })}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

let root;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'health-cli-'));
  fs.mkdirSync(path.join(root, '.data'));
  fs.writeFileSync(path.join(root, 'config.toml'), `timezone = "${TZ}"\n`);
  const db = new Database(path.join(root, '.data/today.db'));
  db.exec(`CREATE TABLE health_metrics (${getSqlColumns('health')})`);
  const add = (metric, offset, value, units, metadata = null) => db.prepare(
    'INSERT INTO health_metrics (id, source, date, metric_name, value, units, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(`${metric}:${offset}`, 'watch/default', localDay(offset), metric, value, units, metadata && JSON.stringify(metadata));
  add('heart_rate', 0, 72, 'count/min', { min: 50, max: 133 });
  add('heart_rate', -1, 76, 'count/min', { min: 48, max: 120 });
  add('resting_heart_rate', 0, 58, 'count/min');
  add('made_up_metric', 0, 3, 'widgets', { min: 1, max: 5 });
  db.close();
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function health(...args) {
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'bin/health'), ...args], {
    cwd: root,
    env: { ...process.env, CONFIG_PATH: path.join(root, 'config.toml'), TZ, NO_COLOR: '1', NODE_OPTIONS: '' },
    encoding: 'utf8',
  });
  expect({ status: result.status, stderr: result.status === 0 ? '' : result.stderr }).toEqual({ status: 0, stderr: '' });
  return result.stdout;
}

describe('bin/health', () => {
  const shown = 'Heart Rate: 72 bpm (low 50 bpm, high 133 bpm)';

  test('today, list and --date show a day\'s low and high', () => {
    expect(health('today')).toContain(shown);
    expect(health('--date', localDay(0))).toContain(shown);
    const list = health('list');
    expect(list).toContain(shown);
    expect(list).toContain('made_up_metric: 3 widgets (low 1 widgets, high 5 widgets)');
    expect(list).toContain('Resting HR: 58 bpm\n');
  });

  test('summary: the average, and the lowest and highest of any day', () => {
    expect(health('summary')).toMatch(/Heart Rate:\s+avg: 74 bpm {2}min: 48 bpm {2}max: 133 bpm/);
  });

  test('metric: a full name shows that metric alone, part of one still searches', () => {
    const own = health('metric', 'heart_rate');
    expect(own).toContain('76 bpm (low 48 bpm, high 120 bpm)');
    expect(own).not.toContain('58 bpm');
    expect(health('metric', 'resting')).toContain('58 bpm');
  });
});
