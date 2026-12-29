// vCards for the reader and the writer: one parser, and an edit that changes
// only the properties it is given. Every other line of the card (photo, URLs,
// related names, labels, X- properties) goes back exactly as it came.

export class CardError extends Error {}

const NAME_PARTS = ['last', 'first', 'middle', 'prefix', 'suffix'];
const ADDRESS_PARTS = { street: 2, location_city: 3, location_state: 4, postal_code: 5, location_country: 6 };
// TEXT values may hold line breaks; in these fields one is a mistake.
const MULTILINE = new Set(['notes', 'street']);

/** The fields an update may set. */
export const UPDATE_FIELDS = [
  'full_name', 'first_name', 'last_name', 'nickname', 'organization', 'job_title',
  'primary_email', 'primary_phone', 'cell_phone', 'birthday', 'notes', ...Object.keys(ADDRESS_PARTS),
];

/** Escape text for a vCard value (RFC 2426, 4). */
export function escapeText(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/[,;]/g, c => `\\${c}`);
}

export function unescapeText(value) {
  return value.replace(/\\([\s\S])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));
}

/** Split a structured value (N, ADR, ORG) at the semicolons that aren't escaped. */
function splitParts(value) {
  const parts = [''];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === ';') parts.push('');
    else parts[parts.length - 1] += value[i] === '\\' ? value.slice(i, ++i + 1) : value[i];
  }
  return parts;
}

const clean = value => unescapeText(value).trim();

/** Fold a content line at 75 octets, never inside a character (RFC 2426, 2.6). */
export function foldLine(line) {
  const folded = [];
  let current = '';
  let size = 0;
  for (const char of line) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > 75) {
      folded.push(current);
      current = ' ';
      size = 1;
    }
    current += char;
    size += bytes;
  }
  return [...folded, current];
}

/**
 * A card as its properties, in order. `raw` holds each one's lines as they
 * came, folds included; a line that isn't a property has no name.
 */
export function parseCard(text) {
  const properties = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (/^[ \t]/.test(line) && properties.length > 0) properties.at(-1).raw.push(line);
    else properties.push({ raw: [line] });
  }
  for (const property of properties) {
    const line = property.raw.map((part, i) => (i === 0 ? part : part.slice(1))).join('');
    const match = /^(?:([\w-]+)\.)?([\w-]+)((?:;(?:"[^"]*"|[^":;])*)*):([\s\S]*)$/.exec(line);
    if (match) {
      Object.assign(property, { group: match[1] || '', name: match[2].toUpperCase(), written: match[2], params: match[3], value: match[4] });
    }
  }
  return properties;
}

const all = (card, name) => card.filter(property => property.name === name);
/** The one the contacts table shows: for a property that repeats, the last. */
const last = (card, name) => all(card, name).at(-1);
/** The email or phone the contacts table calls primary: the last marked PREF, else the first. */
const primary = (card, name) => {
  const filled = all(card, name).filter(property => property.value.trim());
  const found = filled.length > 0 ? filled : all(card, name);
  return found.filter(property => property.params.includes('PREF')).at(-1) ?? found[0];
};
const address = card => all(card, 'ADR').filter(property => splitParts(property.value).length >= 6).at(-1);
const birthdayOf = property => {
  const value = clean(property.value);
  try {
    return parseBirthday(value.replace(/T.*/, ''));
  } catch {
    return value; // not a date we know: as it is
  }
};
const nameParts = card => {
  const parts = splitParts(last(card, 'N')?.value ?? '').map(clean);
  return Object.fromEntries(NAME_PARTS.map((part, i) => [part, parts[i] ?? '']));
};
const organizationText = value => splitParts(value).map(clean).join(';').replace(/;+$/, '');

/** A card as a row of the contacts table, with every email and phone. */
export function readContact(text) {
  const card = parseCard(text);
  const contact = {};
  const set = (field, value) => { if (value !== undefined) contact[field] = value; };
  const textOf = name => { const found = last(card, name); return found && clean(found.value); };

  set('id', last(card, 'UID')?.value.trim());
  set('full_name', textOf('FN'));
  set('nickname', textOf('NICKNAME'));
  set('notes', textOf('NOTE'));
  set('job_title', textOf('TITLE'));
  if (last(card, 'BDAY')) contact.birthday = birthdayOf(last(card, 'BDAY'));
  const organization = last(card, 'ORG');
  if (organization) contact.organization = organizationText(organization.value);
  if (last(card, 'N')) {
    const parts = nameParts(card);
    contact.last_name = parts.last;
    contact.first_name = parts.first;
  }
  for (const [name, list, field] of [['EMAIL', 'emails', 'primary_email'], ['TEL', 'phones', 'primary_phone']]) {
    if (all(card, name).length === 0) continue;
    contact[list] = all(card, name).map(property => clean(property.value));
    contact[field] = clean(primary(card, name).value);
  }
  const home = address(card);
  if (home) {
    const parts = splitParts(home.value).map(clean);
    for (const [field, i] of Object.entries(ADDRESS_PARTS)) contact[field] = parts[i] ?? '';
  }
  return contact;
}

/** The id the contacts table gives a contact: its UID, or one made from its name. */
export function contactId(contact) {
  return contact.id || `icloud:${(contact.full_name || '').replace(/\s+/g, '_').toLowerCase()}`;
}

/**
 * A birthday as YYYY-MM-DD, or --MM-DD with no year, from either with or
 * without dashes. Apple writes 1604 for no year.
 */
export function parseBirthday(text) {
  const match = /^(?:(\d{4})-?|--)(\d{2})-?(\d{2})$/.exec(String(text).trim());
  if (match) {
    const [, year = '1604', month, day] = match;
    const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
    if (!Number.isNaN(date.getTime()) && date.getUTCDate() === Number(day)) return `${year === '1604' ? '-' : year}-${month}-${day}`;
  }
  throw new CardError(`Birthday "${text}" is not a date. Use YYYY-MM-DD, or --MM-DD without the year.`);
}

/** A birthday's parameters and value as Apple writes them. */
export function birthdayProperty(birthday, params = '') {
  const kept = params.replace(/;(?:VALUE|X-APPLE-OMIT-YEAR)=(?:"[^"]*"|[^;"])*/gi, '');
  return birthday.startsWith('--')
    ? { params: `${kept};X-APPLE-OMIT-YEAR=1604;VALUE=date`, value: `1604${birthday.slice(1)}` }
    : { params: `${kept};VALUE=date`, value: birthday };
}

function checkUpdates(updates) {
  const checked = {};
  for (const [field, given] of Object.entries(updates ?? {})) {
    if (!UPDATE_FIELDS.includes(field)) throw new CardError(`Can't update "${field}"`);
    const text = typeof given === 'string' ? given.trim().replace(/\r\n|\r/g, '\n') : '';
    if (!text) throw new CardError(`${field} is empty; an edit can't clear a field`);
    // eslint-disable-next-line no-control-regex
    if ((MULTILINE.has(field) ? /[\x00-\x08\x0b-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(text)) {
      throw new CardError(`${field} has a line break or control character in it`);
    }
    checked[field] = field === 'birthday' ? parseBirthday(text) : text;
  }
  if (Object.keys(checked).length === 0) throw new CardError('No updates given');
  return checked;
}

const squash = text => text.replace(/\s+/g, ' ').trim();

/** The words of a name, for comparing: no case, no punctuation, one spelling of an accent. */
export const nameWords = text => text.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const sharesWord = (a, b) => nameWords(a).some(word => nameWords(b).includes(word));

/**
 * A whole name as its parts. Given or old parts settle which words belong
 * together ("Mary Ann" Lee, Ann "Van Dyke"); where they don't, it refuses
 * rather than guess.
 */
function splitName(name, old, given = {}) {
  let rest = squash(name);
  const take = (part, atEnd) => {
    if (!part || !(atEnd ? ` ${rest}`.endsWith(` ${part}`) : `${rest} `.startsWith(`${part} `))) return false;
    rest = (atEnd ? rest.slice(0, -part.length) : rest.slice(part.length)).trim();
    return true;
  };
  const prefix = take(old.prefix) ? old.prefix : '';
  const suffix = take(old.suffix, true) ? old.suffix : '';
  if (suffix) rest = rest.replace(/,$/, '');
  const tookFirst = take(given.first ?? old.first);
  const tookLast = take(given.last ?? old.last, true);
  let first = given.first ?? (tookFirst ? old.first : undefined);
  let last = given.last ?? (tookLast ? old.last : undefined);
  let middle = '';
  if (first !== undefined && last !== undefined) {
    if (tookFirst && tookLast) middle = rest;
    else if (old.middle && ` ${rest} `.includes(` ${old.middle} `)) middle = old.middle;
  } else {
    // An old middle name, next to the part that is known.
    const before = rest;
    if ((tookFirst || tookLast) && take(old.middle, tookLast) && rest) middle = old.middle;
    else rest = before;
    const words = rest ? rest.split(' ') : [];
    if (words.length > (first === undefined && last === undefined ? 2 : 1)) {
      throw new CardError(`Can't tell the first name from the last in "${name}". Give the first name and the last name too.`);
    }
    if (first !== undefined) last = rest;
    else if (last !== undefined) first = rest;
    else if (words.length === 1 && !old.first && old.last) [first, last] = ['', rest];
    else [first = '', last = ''] = words;
  }
  return { last, first, middle, prefix, suffix };
}

const joinName = (form, parts) => squash(form.map(part => parts[part]).join(' '));

/**
 * Which parts of a name its display name is made of, in order. None for
 * someone shown as "Mom".
 */
function shownParts(shown, parts) {
  const forms = [
    ['prefix', 'first', 'middle', 'last', 'suffix'], ['prefix', 'first', 'last', 'suffix'],
    ['first', 'middle', 'last', 'suffix'], ['first', 'last', 'suffix'], ['prefix', 'first', 'middle', 'last'],
    ['prefix', 'first', 'last'], ['first', 'middle', 'last'], ['first', 'last'],
  ];
  return shown ? forms.find(form => joinName(form, parts) === squash(shown).replace(/,(?= )/g, '')) : forms[0];
}

/**
 * A name after an update to it: its parts, and the display name.
 * @param {string} shown - The display name now
 * @param {object} old - Its parts now
 */
function rename(shown, old, { full_name: fullName, first_name: first, last_name: last }) {
  const given = { ...(first !== undefined && { first }), ...(last !== undefined && { last }) };
  const hasParts = Object.values(old).some(Boolean);

  if (fullName !== undefined) {
    const inParts = joinName(NAME_PARTS, old);
    const same = squash(fullName) === squash(shown);
    // The same name again, or one that has nothing to do with the parts ("Mom").
    if ((same && Object.keys(given).length < 2) || (hasParts && !sharesWord(shown, inParts) && !sharesWord(fullName, inParts))) {
      return { parts: { ...old, ...given }, fullName };
    }
    const parts = splitName(fullName, old, given);
    // A part the display name leaves out isn't changed by a new one.
    for (const part of ['middle', 'prefix', 'suffix']) {
      if (!parts[part] && old[part] && !sharesWord(shown, old[part])) parts[part] = old[part];
    }
    return { parts, fullName };
  }

  if (!hasParts && shown) {
    // A display name alone has the parts in it.
    if (first !== undefined && last !== undefined) {
      const fits = `${squash(shown)} `.startsWith(`${first} `) && ` ${squash(shown)}`.endsWith(` ${last}`);
      return { parts: fits ? splitName(shown, old, given) : { ...old, ...given }, fullName: fits ? shown : `${first} ${last}` };
    }
    old = splitName(shown, old);
  }
  const parts = { ...old, ...given };
  const form = shownParts(shown, old);
  if (form) return { parts, fullName: joinName(form, parts) };
  // Shown another way ("Example, Ada", "Ada E. (work)"): the old part in it gives way to the new.
  const swaps = Object.keys(given).filter(part => old[part] && old[part] !== parts[part]);
  if (swaps.length === 0) return { parts, fullName: shown };
  const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${swaps.map(part => literal(old[part])).join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'giu');
  return {
    parts,
    fullName: shown.replace(pattern, found => parts[swaps.find(part => old[part].toLowerCase() === found.toLowerCase()) ?? swaps[0]]),
  };
}

/**
 * Change a card's fields and nothing else.
 *
 * An email, phone or address replaces the one the contacts table shows and
 * keeps its label; the card's others stay. An email or phone the card already
 * has is made the one shown instead.
 *
 * @param {string} text - The card
 * @param {object} updates - New values, by UPDATE_FIELDS name
 * @returns {{text: string, changes: object}} The new card, and what changed
 *   as { field: { from, to } }. With no changes, text is the card as given.
 */
export function updateCard(text, updates) {
  const wanted = checkUpdates(updates);
  const card = parseCard(text);
  const version = last(card, 'VERSION')?.value.trim();
  if (all(card, 'BEGIN').length !== 1 || all(card, 'END').length !== 1 || version !== '3.0') {
    throw new CardError(`This contact's card (vCard ${version || 'of no version'}) can't be edited safely`);
  }

  const changes = {};
  const note = (field, from, to) => { if ((from || null) !== to) changes[field] = { from: from || null, to }; };
  const write = (property, value, params = property.params) => {
    if (value === property.value && params === property.params) return;
    Object.assign(property, { value, params });
    property.raw = foldLine(`${property.group && `${property.group}.`}${property.written}${params}:${value}`);
  };
  const add = (name, value, params = '') => {
    const property = { group: '', name, written: name, params, value: null };
    card.splice(card.findIndex(p => p.name === 'END'), 0, property);
    write(property, value);
    return property;
  };
  const setText = (field, name, property, params) => {
    if (wanted[field] === undefined) return;
    const from = property ? clean(property.value) : null;
    note(field, from, wanted[field]);
    if (!property) add(name, escapeText(wanted[field]), params);
    else if (from !== wanted[field]) write(property, escapeText(wanted[field]));
  };
  // Set the email or phone that is shown: the line shown takes the new value,
  // unless the card has it on another line or `keep` says to leave the line.
  const setPrimary = (field, name, params, keep = () => false) => {
    const value = wanted[field];
    const now = primary(card, name);
    if (value === undefined || (now && clean(now.value) === value)) return;
    note(field, now && clean(now.value), value);
    let property = all(card, name).find(p => clean(p.value) === value);
    if (!property && now && !keep(now)) return write(now, escapeText(value));
    property ??= add(name, escapeText(value), params);
    if (!now) return;
    // Shown is the last one marked PREF, else the first.
    const marked = now.params.includes('PREF');
    if (marked && !property.params.includes('PREF')) write(property, property.value, `${property.params};TYPE=PREF`);
    card.splice(card.indexOf(property), 1);
    card.splice(marked ? card.indexOf(all(card, name).at(-1)) + 1 : card.indexOf(all(card, name)[0]), 0, property);
  };
  // Set some parts of a structured value; the others stay as they were written.
  const setParts = (name, property, values, length, params) => {
    const parts = splitParts(property?.value ?? '');
    while (parts.length < length) parts.push('');
    for (const [i, value] of Object.entries(values)) {
      if (clean(parts[i]) !== value) parts[i] = escapeText(value);
    }
    if (property) write(property, parts.join(';'));
    else add(name, parts.join(';'), params);
  };

  const shown = last(card, 'FN') ? clean(last(card, 'FN').value) : '';
  const isCompany = last(card, 'X-ABSHOWAS')?.value.trim().toUpperCase() === 'COMPANY';
  const organization = last(card, 'ORG');
  const company = organization ? clean(splitParts(organization.value)[0]) : '';

  if (wanted.full_name !== undefined || wanted.first_name !== undefined || wanted.last_name !== undefined) {
    const before = nameParts(card);
    const { parts, fullName } = isCompany
      ? { parts: { ...before, first: wanted.first_name ?? before.first, last: wanted.last_name ?? before.last }, fullName: wanted.full_name }
      : rename(shown, before, wanted);
    if (fullName !== undefined) wanted.full_name = fullName;
    for (const part of NAME_PARTS) note(`${part}_name`, before[part], parts[part] || null);
    if (NAME_PARTS.some(part => before[part] !== parts[part])) {
      setParts('N', last(card, 'N'), NAME_PARTS.map(part => parts[part]), NAME_PARTS.length);
    }
  }

  if (wanted.organization !== undefined) {
    // "Company", or "Company;Department" as the contacts table shows it. A
    // department that isn't given stays.
    const from = organizationText(organization?.value ?? '');
    if (from !== wanted.organization) {
      const given = wanted.organization.split(';').map(part => part.trim());
      setParts('ORG', organization, Object.fromEntries(Object.entries(given).filter(([, part]) => part)), given.length);
      note('organization', from, organizationText(last(card, 'ORG').value));
    }
    // A company's card shows the company as its name.
    if (isCompany && shown === company) wanted.full_name ??= clean(splitParts(last(card, 'ORG').value)[0]);
  } else if (isCompany && wanted.full_name !== undefined && organization && shown === company) {
    setParts('ORG', organization, [wanted.full_name], 1);
    note('organization', company, wanted.full_name);
  }

  setText('full_name', 'FN', last(card, 'FN'));
  setText('nickname', 'NICKNAME', last(card, 'NICKNAME'));
  setText('job_title', 'TITLE', last(card, 'TITLE'));
  setPrimary('primary_email', 'EMAIL', ';type=INTERNET');

  // The cell number's line is the cell's when both are given.
  const isCell = property => /\b(?:cell|iphone)\b/i.test(property.params);
  const cell = wanted.cell_phone;
  setPrimary('primary_phone', 'TEL', ';type=VOICE', property => isCell(property) && cell !== undefined && cell !== wanted.primary_phone);
  if (cell !== undefined) {
    const has = property => clean(property.value) === cell;
    const cells = all(card, 'TEL').filter(isCell);
    const line = cells.find(property => clean(property.value) !== wanted.primary_phone);
    if (!cells.some(has) && (line || !all(card, 'TEL').some(has))) setText('cell_phone', 'TEL', line, ';type=CELL');
  }
  setText('notes', 'NOTE', last(card, 'NOTE'));

  if (wanted.birthday !== undefined) {
    const property = last(card, 'BDAY');
    const from = property ? birthdayOf(property) : null;
    note('birthday', from, wanted.birthday);
    if (from !== wanted.birthday) {
      const { params, value } = birthdayProperty(wanted.birthday, property?.params);
      if (property) write(property, value, params);
      else add('BDAY', value, params);
    }
  }

  const parts = Object.entries(ADDRESS_PARTS).filter(([field]) => wanted[field] !== undefined);
  if (parts.length > 0) {
    const home = address(card);
    const old = home ? splitParts(home.value).map(clean) : [];
    for (const [field, i] of parts) note(field, old[i], wanted[field]);
    setParts('ADR', home, Object.fromEntries(parts.map(([field, i]) => [i, wanted[field]])), 7, ';type=HOME');
  }

  if (Object.keys(changes).length === 0) return { text, changes };
  return { text: card.flatMap(property => property.raw).join('\r\n'), changes };
}
