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

/**
 * A whole new name as its parts. The old parts settle what the spaces can't:
 * which words are a first name of two words, a middle name, or a title.
 */
function splitName(name, old) {
  let rest = squash(name);
  const parts = { last: '', first: '', middle: '', prefix: '', suffix: '' };
  if (old.prefix && rest.startsWith(`${old.prefix} `)) {
    parts.prefix = old.prefix;
    rest = rest.slice(old.prefix.length + 1);
  }
  if (old.suffix && rest.endsWith(` ${old.suffix}`)) {
    parts.suffix = old.suffix;
    rest = rest.slice(0, -old.suffix.length - 1).replace(/,$/, '');
  }
  parts.first = old.first && `${rest} `.startsWith(`${old.first} `) ? old.first : rest.split(' ')[0];
  rest = rest.slice(parts.first.length + 1);
  if (old.last && ` ${rest}`.endsWith(` ${old.last}`)) {
    parts.last = old.last;
    parts.middle = rest.slice(0, -old.last.length).trim();
  } else {
    if (old.middle && rest.startsWith(`${old.middle} `)) {
      parts.middle = old.middle;
      rest = rest.slice(old.middle.length + 1);
    }
    parts.last = rest;
  }
  return parts;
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
 * Change a card's fields and nothing else.
 *
 * An email, phone or address replaces the one the contacts table shows and
 * keeps its label; the card's others stay.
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
  const add = (name, value, params = '', before = last(card, 'END')) => {
    const property = { group: '', name, written: name, params, value: null };
    card.splice(card.indexOf(before), 0, property);
    write(property, value);
  };
  const setText = (field, name, property, params, before) => {
    if (wanted[field] === undefined) return;
    const from = property ? clean(property.value) : null;
    note(field, from, wanted[field]);
    if (!property) add(name, escapeText(wanted[field]), params, before);
    else if (from !== wanted[field]) write(property, escapeText(wanted[field]));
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
    let old = before;
    // A card with a display name alone: its parts are in there.
    if (!isCompany && shown && !Object.values(before).some(Boolean)) {
      if (wanted.full_name === undefined && squash(shown).split(' ').length > 2) {
        throw new CardError(`${shown} has only a display name, so which words are the first or last name isn't known. Give the whole name.`);
      }
      old = splitName(shown, before);
    }
    const form = shownParts(shown, old);
    let parts = { ...old };
    if (wanted.full_name !== undefined && squash(wanted.full_name) !== squash(shown) && form && !isCompany) {
      parts = splitName(wanted.full_name, old);
      // A part the display name leaves out isn't changed by a new one.
      for (const part of NAME_PARTS) if (!form.includes(part)) parts[part] ||= old[part];
    }
    if (wanted.first_name !== undefined) parts.first = wanted.first_name;
    if (wanted.last_name !== undefined) parts.last = wanted.last_name;
    for (const part of NAME_PARTS) note(`${part}_name`, before[part], parts[part] || null);
    if (NAME_PARTS.some(part => before[part] !== parts[part])) {
      setParts('N', last(card, 'N'), NAME_PARTS.map(part => parts[part]), NAME_PARTS.length);
    }
    if (!isCompany) wanted.full_name ??= form ? joinName(form, parts) : shown;
  }

  if (wanted.organization !== undefined) {
    // ORG is "Company;Department": the department stays, and may come along
    // from the contacts table, which shows both.
    const department = organizationText(organization?.value ?? '').slice(company.length);
    if (department && wanted.organization.length > department.length && wanted.organization.endsWith(department)) {
      wanted.organization = wanted.organization.slice(0, -department.length);
    }
    note('organization', company, wanted.organization);
    if (company !== wanted.organization) setParts('ORG', organization, [wanted.organization], 1);
    // A company's card shows the company as its name.
    if (isCompany && shown === company) wanted.full_name ??= wanted.organization;
  } else if (isCompany && wanted.full_name !== undefined && organization && shown === company) {
    note('organization', company, wanted.full_name);
    setParts('ORG', organization, [wanted.full_name], 1);
  }

  setText('full_name', 'FN', last(card, 'FN'));
  setText('nickname', 'NICKNAME', last(card, 'NICKNAME'));
  setText('job_title', 'TITLE', last(card, 'TITLE'));
  setText('primary_email', 'EMAIL', primary(card, 'EMAIL'), ';type=INTERNET');

  if (wanted.cell_phone === wanted.primary_phone) delete wanted.cell_phone;
  const phone = primary(card, 'TEL');
  const isCell = property => /\b(?:cell|iphone)\b/i.test(property?.params ?? '');
  const hasPhone = number => all(card, 'TEL').some(property => clean(property.value) === number);
  if (wanted.cell_phone !== undefined && wanted.primary_phone !== undefined && isCell(phone)) {
    // The one shown is the cell: it takes the cell's number, and the other goes ahead of it.
    setText('cell_phone', 'TEL', phone);
    if (!hasPhone(wanted.primary_phone)) setText('primary_phone', 'TEL', undefined, ';type=VOICE', phone);
  } else {
    setText('primary_phone', 'TEL', phone);
    const cell = all(card, 'TEL').find(isCell);
    if (cell || !hasPhone(wanted.cell_phone)) setText('cell_phone', 'TEL', cell, ';type=CELL');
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
