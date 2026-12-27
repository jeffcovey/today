#!/usr/bin/env node

/**
 * Apple Health Auto Export Plugin - Read Command
 *
 * Reads health data exported from the iOS "Health Auto Export" app: the
 * HealthAutoExport*.json and HealthAutoExport*.zip files in the logs directory.
 *
 * Output: JSON with entries array matching the health schema:
 *   { id, date, metric_name, value, units, metadata }
 */

import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';

// Read config from environment
const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const projectRoot = process.env.PROJECT_ROOT || process.cwd();
const logsDirectory = config.logs_directory || `${process.env.VAULT_PATH}/logs`;
const retentionDays = config.retention_days || 30;
const cleanupOldFiles = config.cleanup_old_files !== false;
// READ_ONLY=true (an MCP server's pre-read sync): read the exports and leave
// the old ones in place for the next full sync to clean up.
const readOnly = process.env.READ_ONLY === 'true';

// Metrics to include (if specified, otherwise include all)
const metricsFilter = config.metrics_filter
  ? config.metrics_filter.split(',').map(m => m.trim())
  : null;

/**
 * When an export was made, from its name and on the phone's clock, as
 * YYYYMMDDHHMMSS. HealthAutoExport_<that>.zip gives it. A name with dates only
 * is taken as made at the end of its last day. '' for any other name.
 */
function exportedAt(name) {
  const time = name.match(/^HealthAutoExport_(\d{14})/i);
  if (time) return time[1];
  const lastDay = [...name.matchAll(/\d{4}-\d{2}-\d{2}/g)].pop();
  return lastDay ? `${lastDay[0].replaceAll('-', '')}240000` : '';
}

/**
 * The app's exports in the logs directory, newest first: a .json file, or a .zip
 * holding that .json with workout routes. Anything else that carries the app's
 * name is returned as skipped, so a format this reader doesn't know is reported.
 */
function listExportFiles() {
  const logsDir = path.join(projectRoot, logsDirectory);
  const exports = [];
  const skipped = [];
  if (!fs.existsSync(logsDir)) return { exports, skipped };

  for (const dirent of fs.readdirSync(logsDir, { withFileTypes: true })) {
    const { name } = dirent;
    if (!/HealthAutoExport/i.test(name)) continue;
    if (!dirent.isDirectory() && /^HealthAutoExport.*\.(json|zip)$/i.test(name)) {
      const file = path.join(logsDir, name);
      const modifiedAt = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      exports.push({ name, path: file, madeAt: exportedAt(name), modifiedAt });
    } else {
      skipped.push(name);
    }
  }
  // A copy or restore changes the modification time, so it only breaks ties.
  exports.sort((a, b) =>
    b.madeAt.localeCompare(a.madeAt) || b.modifiedAt - a.modifiedAt || b.name.localeCompare(a.name));
  return { exports, skipped };
}

/**
 * The metrics in one export, or null when it has no list of them. Throws when
 * the file can't be read.
 */
function readMetrics(file) {
  const documents = /\.zip$/i.test(file.name)
    ? new AdmZip(file.path).getEntries()
      .filter(entry => !entry.isDirectory && /\.json$/i.test(entry.entryName) && !entry.entryName.startsWith('__MACOSX/'))
      .map(entry => entry.getData().toString('utf8'))
    : [fs.readFileSync(file.path, 'utf8')];
  const metrics = documents.map(text => JSON.parse(text)?.data?.metrics).filter(Array.isArray);
  return metrics.length > 0 ? metrics.flat() : null;
}

/**
 * Parse a date string from Health Auto Export format
 * Input: "2025-12-29 00:00:00 -0500"
 * Output: "2025-12-29"
 */
function parseDate(dateStr) {
  if (!dateStr) return null;
  // Extract just the date portion
  const match = dateStr.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

/**
 * Calculate the cutoff date based on retention
 */
function getCutoffDate() {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - retentionDays);
  return cutoff.toISOString().slice(0, 10);
}

/**
 * Generate a unique ID for a health metric entry
 */
function generateId(metricName, date) {
  return `${metricName}:${date}`;
}

/**
 * The first of these that is a number, or null. The app leaves out what it
 * doesn't have, which must not turn into a reading of 0.
 */
function firstNumber(...candidates) {
  return candidates.map(parseFloat).find(Number.isFinite) ?? null;
}

/**
 * Process a single metric and return entries. The IDs of readings with no value
 * go into noValue.
 */
function processMetric(metric, cutoffDate, noValue) {
  const entries = [];
  const { name: metricName, units, data } = metric;

  if (!data || !Array.isArray(data)) {
    return entries;
  }

  // Skip if metrics filter is set and this metric isn't included
  if (metricsFilter && !metricsFilter.includes(metricName)) {
    return entries;
  }

  for (const reading of data) {
    const date = parseDate(reading.date);
    if (!date || date < cutoffDate) {
      continue;
    }

    // For most metrics, qty is the value. Heart rate has the day's Avg, Min and
    // Max instead.
    let value = firstNumber(reading.qty, reading.Avg);

    // Build metadata object
    const metadata = {};
    if (reading.source) {
      metadata.source_app = reading.source;
    }
    const min = firstNumber(reading.Min);
    const max = firstNumber(reading.Max);
    if (min !== null && max !== null) Object.assign(metadata, { min, max });

    // Special handling for sleep_analysis - has additional fields
    if (metricName === 'sleep_analysis') {
      value = firstNumber(reading.totalSleep, reading.qty);
      if (reading.rem !== undefined) metadata.rem = reading.rem;
      if (reading.deep !== undefined) metadata.deep = reading.deep;
      if (reading.core !== undefined) metadata.core = reading.core;
      if (reading.awake !== undefined) metadata.awake = reading.awake;
      if (reading.inBed !== undefined) metadata.inBed = reading.inBed;
      if (reading.sleepStart) metadata.sleepStart = reading.sleepStart;
      if (reading.sleepEnd) metadata.sleepEnd = reading.sleepEnd;
    }

    const id = generateId(metricName, date);
    if (value === null) {
      noValue.add(id);
      continue;
    }

    entries.push({
      id,
      date,
      metric_name: metricName,
      value,
      units: units || null,
      metadata: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null
    });
  }

  return entries;
}

/**
 * Main function
 */
function main() {
  const { exports, skipped } = listExportFiles();
  const warnings = skipped.map(name => `${name} was not loaded: only .json and .zip exports can be read`);

  // An export made before the retention period has nothing left to load.
  const cutoffDate = getCutoffDate();
  const cutoff = cutoffDate.replaceAll('-', '');
  const isExpired = file => file.madeAt !== '' && file.madeAt.slice(0, 8) < cutoff;
  const expired = exports.filter(isExpired);
  const recent = exports.filter(file => !isExpired(file));

  // Newest first, and the first reading for a day stays: the last day in an
  // export is only part of a day.
  const byId = new Map();
  const noValue = new Set();
  const repeated = new Set();
  const loaded = [];
  let unreadable = false;
  for (const file of recent) {
    try {
      const metrics = readMetrics(file);
      if (!metrics) {
        warnings.push(`${file.name} was not loaded: it has no health metrics`);
        continue;
      }
      const entries = metrics.flatMap(metric => processMetric(metric, cutoffDate, noValue));
      // Of several readings for one day in the same file, the last is used.
      const inFile = new Map();
      for (const entry of entries) {
        if (byId.has(entry.id)) continue;
        if (inFile.has(entry.id)) repeated.add(entry.metric_name);
        inFile.set(entry.id, entry);
      }
      for (const [id, entry] of inFile) byId.set(id, entry);
      loaded.push(file.name);
    } catch (error) {
      // Stop here: an older export could put its partial readings over the ones
      // already stored from this file.
      warnings.push(`${file.name} could not be read, so it and any older export were not loaded: ${error.message}`);
      unreadable = true;
      break;
    }
  }

  // A top-level error fails the sync and keeps the stored rows.
  if (loaded.length === 0) {
    const lastExpired = recent.length === 0 && expired.length > 0 ? `the newest one is ${expired[0].name}` : null;
    const error = [
      `No Health Auto Export file from the last ${retentionDays} days could be loaded from ${logsDirectory}`,
      ...warnings,
      lastExpired
    ].filter(Boolean).join(' | ');
    console.log(JSON.stringify({ error, entries: [] }));
    return;
  }

  // Sort by date descending, then by metric name
  const allEntries = [...byId.values()].sort((a, b) =>
    b.date.localeCompare(a.date) || a.metric_name.localeCompare(b.metric_name));

  const metricCounts = {};
  for (const { metric_name: name } of allEntries) metricCounts[name] = (metricCounts[name] || 0) + 1;

  const noValueNames = [...noValue].filter(id => !byId.has(id)).map(id => id.slice(0, id.lastIndexOf(':')));
  for (const name of new Set(noValueNames)) {
    const days = noValueNames.filter(other => other === name).length;
    warnings.push(`${name} has no value that can be read on ${days} ${days === 1 ? 'day' : 'days'}, so nothing was loaded for ${days === 1 ? 'it' : 'them'}`);
  }

  if (repeated.size > 0) {
    warnings.push(`Some days have several readings for ${[...repeated].join(', ')}, and only the last was loaded: check that the app exports data by day`);
  }

  // .zip files stay: they also have workout routes, which aren't loaded.
  const deletedFiles = [];
  if (cleanupOldFiles && !readOnly) {
    for (const file of expired.filter(({ name }) => /\.json$/i.test(name))) {
      try {
        fs.unlinkSync(file.path);
        deletedFiles.push(file.name);
      } catch (error) {
        warnings.push(`${file.name} could not be deleted: ${error.message}`);
      }
    }
  }

  if (allEntries.length === 0 && noValue.size === 0) {
    warnings.push(`The exports have no ${metricsFilter ? 'readings that match metrics_filter' : 'readings'} from the last ${retentionDays} days`);
  }

  const through = allEntries.length > 0 ? `, readings through ${allEntries[0].date}` : '';
  console.log(JSON.stringify({
    entries: allEntries,
    // An empty list makes the loader add and update rows without clearing the
    // source first, so rows that only an unreadable export had stay.
    files_processed: unreadable ? [] : undefined,
    metadata: {
      message: `Newest export loaded: ${loaded[0]}${through}`,
      warnings: warnings.length > 0 ? warnings : undefined,
      source_files: loaded,
      entries_count: allEntries.length,
      metrics_count: Object.keys(metricCounts).length,
      retention_days: retentionDays,
      cutoff_date: cutoffDate,
      metrics: metricCounts,
      deleted_files: deletedFiles.length > 0 ? deletedFiles : undefined
    }
  }));
}

main();
