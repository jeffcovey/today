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
import { TZDate } from '@date-fns/tz';
import AdmZip from 'adm-zip';
import { getConfiguredTimezone } from '../../src/date-utils.js';

// Read config from environment
const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const projectRoot = process.env.PROJECT_ROOT || process.cwd();
const logsDirectory = config.logs_directory || `${process.env.VAULT_PATH}/logs`;
const retentionDays = config.retention_days || 30;
const cleanupOldFiles = config.cleanup_old_files !== false;
// READ_ONLY=true (an MCP server's pre-read sync): read the exports and leave
// the older ones in place for the next full sync to clean up.
const readOnly = process.env.READ_ONLY === 'true';

// Metrics to include (if specified, otherwise include all)
const metricsFilter = config.metrics_filter
  ? config.metrics_filter.split(',').map(m => m.trim())
  : null;

/**
 * The app's exports in the logs directory: a .json file, or a .zip holding that
 * .json with workout routes. Anything else that carries the app's name is
 * returned as skipped, so a format this reader doesn't know is reported.
 */
function listExportFiles() {
  const logsDir = path.join(projectRoot, logsDirectory);
  const exports = [];
  const skipped = [];
  if (!fs.existsSync(logsDir)) return { exports, skipped };

  for (const dirent of fs.readdirSync(logsDir, { withFileTypes: true })) {
    if (!/HealthAutoExport/i.test(dirent.name)) continue;
    const readable = !dirent.isDirectory() && /^HealthAutoExport.*\.(json|zip)$/i.test(dirent.name);
    (readable ? exports : skipped).push(dirent.name);
  }
  return { exports: exports.map(name => ({ name, path: path.join(logsDir, name) })), skipped };
}

/**
 * When an export was made, in epoch ms: the time in its name
 * (HealthAutoExport_YYYYMMDDHHMMSS.zip, the phone's local time), or else the
 * file's modification time.
 */
function exportedAt(file) {
  const stamp = file.name.match(/_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
  if (stamp) {
    const [year, month, day, hour, minute, second] = stamp.slice(1).map(Number);
    return new TZDate(year, month - 1, day, hour, minute, second, getConfiguredTimezone()).getTime();
  }
  return fs.statSync(file.path).mtimeMs;
}

/**
 * The metrics in one export. Throws when it can't be read.
 */
function readMetrics(file) {
  const documents = /\.zip$/i.test(file.name)
    ? new AdmZip(file.path).getEntries()
      .filter(entry => !entry.isDirectory && /\.json$/i.test(entry.entryName) && !entry.entryName.startsWith('__MACOSX/'))
      .map(entry => entry.getData().toString('utf8'))
    : [fs.readFileSync(file.path, 'utf8')];
  if (documents.length === 0) throw new Error('no .json file in the zip');

  return documents.flatMap(text => {
    const metrics = JSON.parse(text)?.data?.metrics;
    return Array.isArray(metrics) ? metrics : [];
  });
}

/**
 * Read one export: its entries inside the retention period, by ID, and the
 * last day it has any reading for. Throws when it can't be read or has none.
 */
function readExport(file, cutoffDate) {
  const entries = new Map();
  let through = '';
  for (const metric of readMetrics(file)) {
    for (const reading of Array.isArray(metric.data) ? metric.data : []) {
      const date = parseDate(reading.date);
      if (date > through) through = date;
    }
    for (const entry of processMetric(metric, cutoffDate)) entries.set(entry.id, entry);
  }
  if (!through) throw new Error('no health readings in it');
  return { ...file, entries, through, exportedAt: exportedAt(file) };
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
 * Process a single metric and return entries
 */
function processMetric(metric, cutoffDate) {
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

    // For most metrics, qty is the value
    let value = reading.qty;

    // Build metadata object
    const metadata = {};
    if (reading.source) {
      metadata.source_app = reading.source;
    }

    // Special handling for sleep_analysis - has additional fields
    if (metricName === 'sleep_analysis') {
      value = reading.totalSleep || reading.qty || 0;
      if (reading.rem !== undefined) metadata.rem = reading.rem;
      if (reading.deep !== undefined) metadata.deep = reading.deep;
      if (reading.core !== undefined) metadata.core = reading.core;
      if (reading.awake !== undefined) metadata.awake = reading.awake;
      if (reading.inBed !== undefined) metadata.inBed = reading.inBed;
      if (reading.sleepStart) metadata.sleepStart = reading.sleepStart;
      if (reading.sleepEnd) metadata.sleepEnd = reading.sleepEnd;
    }

    entries.push({
      id: generateId(metricName, date),
      date,
      metric_name: metricName,
      value: typeof value === 'number' ? value : parseFloat(value) || 0,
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

  const cutoffDate = getCutoffDate();
  const loaded = [];
  for (const file of exports) {
    try {
      loaded.push(readExport(file, cutoffDate));
    } catch (error) {
      warnings.push(`${file.name} was not loaded: ${error.message}`);
    }
  }

  // A top-level error fails the sync and keeps the rows already loaded.
  if (loaded.length === 0) {
    const error = [`No Health Auto Export file could be loaded from ${logsDirectory}`, ...warnings].join(' | ');
    console.log(JSON.stringify({ error, entries: [] }));
    return;
  }

  // Newest first: the last day of an export is only part of a day, so the
  // export that runs furthest has the fullest readings.
  loaded.sort((a, b) =>
    b.through.localeCompare(a.through) || b.exportedAt - a.exportedAt || b.name.localeCompare(a.name));

  // Load every export, the newest one's reading winning. A sync replaces all of
  // the source's rows, so an older export that still holds a reading no newer
  // one has must stay; the rest have nothing left to load.
  const merged = new Map();
  const superseded = [];
  for (const file of loaded) {
    const sizeBefore = merged.size;
    for (const [id, entry] of file.entries) {
      if (!merged.has(id)) merged.set(id, entry);
    }
    if (merged.size === sizeBefore && file !== loaded[0]) superseded.push(file);
  }

  // Sort by date descending, then by metric name
  const allEntries = [...merged.values()].sort((a, b) =>
    b.date.localeCompare(a.date) || a.metric_name.localeCompare(b.metric_name));

  const metricCounts = {};
  for (const { metric_name: name } of allEntries) metricCounts[name] = (metricCounts[name] || 0) + 1;

  const deletedFiles = [];
  if (cleanupOldFiles && !readOnly) {
    for (const file of superseded) {
      try {
        fs.unlinkSync(file.path);
        deletedFiles.push(file.name);
      } catch (error) {
        warnings.push(`${file.name} could not be deleted: ${error.message}`);
      }
    }
  }

  const newest = loaded[0];
  if (allEntries.length === 0) {
    warnings.push(`No readings from the last ${retentionDays} days: the newest export, ${newest.name}, ends ${newest.through}`);
  }

  console.log(JSON.stringify({
    entries: allEntries,
    metadata: {
      message: `Newest export: ${newest.name}, readings through ${newest.through}`,
      warnings: warnings.length > 0 ? warnings : undefined,
      source_files: loaded.map(file => file.name),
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
