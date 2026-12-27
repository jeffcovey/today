#!/usr/bin/env node

// Read diary entries from Day One JSON export
// Input: Config via environment variables (PLUGIN_CONFIG as JSON)
// Output: JSON object with entries array
//
// Outputs the whole journal every time. The export is read whole anyway, and
// an entry's modified date can't say what is new: an entry changed before the
// last sync may only have been exported after it.

import fs from 'fs';
import path from 'path';

// Read config from environment
const config = JSON.parse(process.env.PLUGIN_CONFIG || '{}');
const projectRoot = process.env.PROJECT_ROOT || process.cwd();
const journalFile = config.journal_file || `${process.env.VAULT_PATH}/logs/Journal.json`;

const journalPath = path.join(projectRoot, journalFile);

// Check if journal file exists. "No changes" keeps the entries already stored.
if (!fs.existsSync(journalPath)) {
  console.log(JSON.stringify({
    entries: [],
    files_processed: [],
    incremental: true,
    metadata: { message: `Journal file not found: ${journalFile}` }
  }));
  process.exit(0);
}

// Read and parse JSON
let journalData;
let isRepaired = false;
try {
  const rawJSON = fs.readFileSync(journalPath, 'utf8');
  journalData = JSON.parse(rawJSON);
} catch (error) {
  // Try to repair truncated JSON
  try {
    const rawJSON = fs.readFileSync(journalPath, 'utf8');
    journalData = repairAndParseJSON(rawJSON);
    isRepaired = true;
  } catch (repairError) {
    console.error(JSON.stringify({
      error: `Failed to parse journal JSON: ${error.message}`
    }));
    process.exit(1);
  }
}

// Without the list this isn't a journal export. Read as an empty one, it would
// delete every entry stored.
const rawEntries = journalData?.entries;
if (!Array.isArray(rawEntries)) {
  console.error(JSON.stringify({
    error: `${journalFile} has no list of entries`
  }));
  process.exit(1);
}

// Transform entries to our schema
const entries = [];
let skippedNoText = 0;

for (const entry of rawEntries) {
  // Skip entries without text
  if (!entry.text) {
    skippedNoText++;
    continue;
  }

  // Build metadata object with all the rich Day One data
  const metadata = {};

  if (entry.starred) metadata.starred = true;
  if (entry.isPinned) metadata.isPinned = true;
  if (entry.tags && entry.tags.length > 0) metadata.tags = entry.tags;
  if (entry.timeZone) metadata.timeZone = entry.timeZone;
  if (entry.creationDevice) metadata.creationDevice = entry.creationDevice;
  if (entry.modifiedDate) metadata.modifiedDate = entry.modifiedDate;

  // Location data
  if (entry.location) {
    metadata.location = {
      localityName: entry.location.localityName,
      placeName: entry.location.placeName,
      administrativeArea: entry.location.administrativeArea,
      country: entry.location.country,
      latitude: entry.location.latitude,
      longitude: entry.location.longitude
    };
  }

  // Weather data
  if (entry.weather) {
    metadata.weather = {
      temperatureCelsius: entry.weather.temperatureCelsius,
      conditionsDescription: entry.weather.conditionsDescription,
      weatherCode: entry.weather.weatherCode,
      relativeHumidity: entry.weather.relativeHumidity,
      windSpeedKPH: entry.weather.windSpeedKPH
    };
  }

  // Day One escapes periods, brackets, etc. - unescape them
  const cleanText = entry.text
    .replace(/\\([.\[\](){}*+?^$|#!-])/g, '$1');

  entries.push({
    id: entry.uuid,
    date: entry.creationDate,
    text: cleanText,
    metadata: Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null
  });
}

// Output JSON
console.log(JSON.stringify({
  entries,
  total: rawEntries.length,
  processed: entries.length,
  skipped_no_text: skippedNoText,
  // A truncated export lacks entries, so add its ones and delete none
  ...(isRepaired
    ? { incremental: true, files_processed: [], metadata: { warnings: [`${journalFile} is cut off, so only its first entries were read (${rawEntries.length})`] } }
    : { incremental: false })
}));

/**
 * Attempt to repair truncated JSON
 */
function repairAndParseJSON(jsonString) {
  // Count brackets
  const openBraces = (jsonString.match(/{/g) || []).length;
  const closeBraces = (jsonString.match(/}/g) || []).length;
  const openBrackets = (jsonString.match(/\[/g) || []).length;
  const closeBrackets = (jsonString.match(/]/g) || []).length;

  if (openBraces === closeBraces && openBrackets === closeBrackets) {
    // Not truncated, just invalid
    throw new Error('JSON is invalid but not truncated');
  }

  // Find last complete entry
  let repairedJSON = jsonString;
  const lastCompleteEntry = jsonString.lastIndexOf('},');

  if (lastCompleteEntry > -1) {
    repairedJSON = jsonString.substring(0, lastCompleteEntry + 1);
  }

  // Close arrays and objects
  const missingBrackets = openBrackets - closeBrackets;
  const missingBraces = openBraces - closeBraces;

  for (let i = 0; i < missingBrackets; i++) {
    repairedJSON += ']';
  }
  for (let i = 0; i < missingBraces; i++) {
    repairedJSON += '}';
  }

  return JSON.parse(repairedJSON);
}
