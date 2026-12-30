// vCards for the reader and the writer: one parser, and an edit that changes
// only the properties it is given. Every other line of the card (photo, URLs,
// related names, labels, X- properties) goes back exactly as it came.

export class CardError extends Error {}

const NAME_PARTS = ['last', 'first', 'middle', 'prefix', 'suffix'];
const ADDRESS_PARTS = { street: 2, location_city: 3, location_state: 4, postal_code: 5, location_country: 6 };
// TEXT values may hold line breaks; in these fields one is a mistake.
const MULTILINE = new Set(['notes', 'add_to_notes', 'street']);

/** The fields an update may set. */
export const UPDATE_FIELDS = [
  'full_name', 'first_name', 'middle_name', 'last_name', 'nickname', 'organization', 'job_title',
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
const PREF = /(?<=[;=,"])pref(?=[;,"]|$)/i;
/** The email or phone the contacts table calls primary: the last marked "pref", else the first. */
const primary = (card, name) => {
  const filled = all(card, name).filter(property => property.value.trim());
  const found = filled.length > 0 ? filled : all(card, name);
  return found.filter(property => PREF.test(property.params)).at(-1) ?? found[0];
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
const addressText = value => splitParts(value).map(clean).filter(Boolean).join(', ');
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

/** A contact's id: its UID, or one made from its name. */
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
    if (field !== 'add_to_notes' && !UPDATE_FIELDS.includes(field)) throw new CardError(`Can't update "${field}"`);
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

/** Updates with `add_to_notes` made into the whole note: the one on the card, and the new text on a line below. */
function withAddedNote(updates, property) {
  if (updates?.add_to_notes === undefined) return updates;
  const { add_to_notes: given, ...rest } = updates;
  const { add_to_notes: added } = checkUpdates({ add_to_notes: given });
  if (rest.notes !== undefined) throw new CardError('Give notes or add_to_notes, not both');
  const old = property ? clean(property.value) : '';
  // Added already, by a try whose answer was lost.
  const there = old === added || old.endsWith(`\n${added}`);
  return { ...rest, notes: there ? old : [old, added].filter(Boolean).join('\n') };
}

const squash = text => text.replace(/\s+/g, ' ').trim();

/** The words of a name, for comparing: no case, no punctuation, one spelling of an accent. */
export const nameWords = text => text.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const sharesWord = (a, b) => nameWords(a).some(word => nameWords(b).includes(word));
const hasName = (text, part) => ` ${nameWords(text).join(' ')} `.includes(` ${nameWords(part).join(' ')} `);

const DISPLAY_ORDER = ['prefix', 'first', 'middle', 'last', 'suffix'];
const joinName = (form, parts) => squash(form.map(part => parts[part]).join(' '));

/**
 * The display name after its parts change, when it was made of the old ones
 * in the order "First Last"; undefined when it is written any other way.
 */
function displayName(shown, old, parts) {
  const forms = [
    DISPLAY_ORDER, ['prefix', 'first', 'last', 'suffix'],
    ['first', 'middle', 'last', 'suffix'], ['first', 'last', 'suffix'], ['prefix', 'first', 'middle', 'last'],
    ['prefix', 'first', 'last'], ['first', 'middle', 'last'], ['first', 'last'],
  ];
  const form = shown ? forms.find(f => joinName(f, old) === squash(shown).replace(/,(?= )/g, '')) : DISPLAY_ORDER;
  if (!form) return undefined;
  const name = joinName(form, parts);
  const comma = old.suffix && form.includes('suffix') && shown.endsWith(`, ${old.suffix}`);
  return comma ? `${name.slice(0, -old.suffix.length - 1)}, ${old.suffix}` : name;
}

/**
 * A name after an update to it: its parts, and the display name. Which words
 * of a whole name are the first name isn't worked out: where the parts would
 * have to change with it, the edit has to give them.
 * @param {string} shown - The display name now
 * @param {object} old - Its parts now
 */
function rename(shown, old, { full_name: fullName, first_name: first, middle_name: middle, last_name: last }) {
  const given = Object.fromEntries(Object.entries({ first, middle, last }).filter(([, part]) => part !== undefined));
  const parts = { ...old, ...given };
  // A middle name that is now part of the first or last name.
  if (middle === undefined && old.middle && ['first', 'last'].some(part => parts[part] !== old[part] && hasName(parts[part], old.middle))) parts.middle = '';
  const words = text => text && `"${text}"`;
  const oneName = ' For someone with one name, give it as both the whole name and the first name; then, in a second edit, give the whole name as it should be shown with the first name again.';

  if (fullName !== undefined) {
    if (squash(fullName) === squash(shown) && Object.keys(given).length === 0) return { parts, fullName };
    const inParts = joinName(DISPLAY_ORDER, old);
    if (Object.keys(given).length === 0) {
      // "Mom" can become "Mother", and a card with only a display name has no parts to change.
      if (!inParts || (shown && !sharesWord(shown, inParts) && !sharesWord(fullName, inParts))) return { parts, fullName };
      throw new CardError(`${words(fullName)} doesn't say which words are the first and last name. Give those as well, as far as there are any.`);
    }
    const hasParts = Object.values(old).some(Boolean);
    const uncovered = nameWords(fullName).some(word => !nameWords(joinName(DISPLAY_ORDER, parts)).includes(word));
    for (const [part, label] of [['first', 'first name'], ['last', 'last name']]) {
      if (given[part] !== undefined || (old[part] && hasName(fullName, old[part]))) continue;
      if (old[part]) throw new CardError(`The ${label} on the card is ${words(old[part])}, which isn't in ${words(fullName)}. Give the ${label} as well.`);
      if (!hasParts && uncovered) throw new CardError(`Give both the first and the last name with ${words(fullName)}.${oneName}`);
    }
    // What the old display name showed and the new one doesn't is gone.
    for (const part of ['middle', 'prefix', 'suffix']) {
      if (given[part] === undefined && old[part] && hasName(shown, old[part]) && !hasName(fullName, old[part])) parts[part] = '';
    }
    return { parts, fullName };
  }

  if (shown && !Object.values(old).some(Boolean)) {
    // Only a display name: the parts given have to be in it, and account for it.
    const all = Object.values(given);
    if (!all.every(part => hasName(shown, part))) throw new CardError(`This contact is shown as ${words(shown)}. Give the whole name as well.`);
    if ((first === undefined || last === undefined) && nameWords(shown).length > nameWords(all.join(' ')).length) {
      throw new CardError(`This contact is shown as ${words(shown)}. Give both the first and the last name.${oneName}`);
    }
    return { parts, fullName: shown };
  }
  const changed = NAME_PARTS.filter(part => old[part] !== parts[part]);
  if (shown && changed.length === 0) return { parts, fullName: shown };
  const name = displayName(shown, old, parts);
  if (name !== undefined) return { parts, fullName: name };
  // Shown some other way: as "Mom" it stays, as "Smith, John" it needs to be given.
  if (sharesWord(shown, joinName(DISPLAY_ORDER, old))) {
    throw new CardError(`This contact is shown as ${words(shown)}. Give the whole name as well.`);
  }
  return { parts, fullName: shown };
}

/**
 * Change a card's fields and nothing else.
 *
 * An email, phone or address replaces the one the contacts table shows and
 * keeps its label; the card's others stay. An email or phone the card already
 * has on another line is marked as the preferred one instead.
 *
 * @param {string} text - The card
 * @param {object} updates - New values, by UPDATE_FIELDS name. add_to_notes
 *   adds to the note on the card instead of replacing it.
 * @param {object} [options] - maxReplacedNote: refuse to replace a longer note,
 *   for a caller that may have seen only the start of it
 * @returns {{text: string, changes: object}} The new card, and what changed
 *   as { field: { from, to } }. With no changes, text is the card as given.
 */
export function updateCard(text, updates, { maxReplacedNote = Infinity } = {}) {
  const card = parseCard(text);
  const wanted = checkUpdates(withAddedNote(updates, last(card, 'NOTE')));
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
  // Make a line the one shown: it takes the mark from any other.
  const markPrimary = (name, property) => {
    if (primary(card, name) === property) return;
    for (const other of all(card, name)) {
      const unmarked = other.params.replace(/;(?:type=)?(?:pref|"pref")(?=;|$)/gi, '').replace(/(?<=[="])pref,|,pref(?=[;,"]|$)/gi, '');
      write(other, other.value, other === property ? `${unmarked};type=pref` : unmarked);
    }
  };
  // Set the email or phone that is shown: the line that has it already, else
  // the line shown now. The line `kept` is left alone; when the one shown can't
  // be `taken` for a new value, it goes on `spare` or a line of its own.
  const setPrimary = (field, name, sameAs, params, { kept, spare, taken = () => true } = {}) => {
    const value = wanted[field];
    if (value === undefined) return undefined;
    const now = primary(card, name);
    const from = now ? clean(now.value) : null;
    if (from === value && now !== kept) return now;
    note(field, from, value);
    let property = all(card, name).find(p => p !== kept && sameAs(clean(p.value), value)) ?? (now && now !== kept && taken(now) ? now : spare);
    if (property) write(property, escapeText(value));
    else property = add(name, escapeText(value), params);
    markPrimary(name, property);
    return property;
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

  if (['full_name', 'first_name', 'middle_name', 'last_name'].some(field => wanted[field] !== undefined)) {
    const before = nameParts(card);
    const { parts, fullName } = isCompany
      ? {
        parts: { ...before, first: wanted.first_name ?? before.first, middle: wanted.middle_name ?? before.middle, last: wanted.last_name ?? before.last },
        fullName: wanted.full_name,
      }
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
    const before = organization.value;
    setParts('ORG', organization, [wanted.full_name], 1);
    note('organization', organizationText(before), organizationText(organization.value));
  }

  setText('full_name', 'FN', last(card, 'FN'));
  setText('nickname', 'NICKNAME', last(card, 'NICKNAME'));
  setText('job_title', 'TITLE', last(card, 'TITLE'));
  setPrimary('primary_email', 'EMAIL', (a, b) => a.toLowerCase() === b.toLowerCase(), ';type=INTERNET');

  const { primary_phone: phone, cell_phone: cell } = wanted;
  const number = property => clean(property.value);
  const digits = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}+*#]/gu, '') || text;
  const sameNumber = (a, b) => digits(a) === digits(b);
  const phones = all(card, 'TEL');
  const labelled = phones.filter(property => /\b(?:cell|iphone)\b/i.test(property.params));
  const cells = labelled.filter(number); // a blank line is left as it is
  if (cell === undefined || phone === undefined || sameNumber(phone, cell)) {
    setPrimary('primary_phone', 'TEL', sameNumber, ';type=VOICE');
    if (cell !== undefined && !cells.some(property => sameNumber(number(property), cell)) &&
        (cells.length > 0 || !all(card, 'TEL').some(property => sameNumber(number(property), cell)))) {
      setText('cell_phone', 'TEL', cells[0], ';type=CELL');
    }
  } else {
    // A phone and another number for the cell: the cell gets its line first,
    // and a phone that was on it moves, to the line the cell's number leaves.
    const kept = cells.find(property => sameNumber(number(property), cell)) ??
      cells.find(property => !sameNumber(number(property), phone)) ?? cells[0];
    const spare = phones.find(property => !labelled.includes(property) && sameNumber(number(property), cell));
    const line = setPrimary('primary_phone', 'TEL', sameNumber, ';type=VOICE', { kept, spare, taken: property => !labelled.includes(property) });
    if (!(kept ? [kept] : all(card, 'TEL')).some(property => sameNumber(number(property), cell))) setText('cell_phone', 'TEL', kept, ';type=CELL');
    markPrimary('TEL', line);
  }
  setText('notes', 'NOTE', last(card, 'NOTE'));
  if (updates.add_to_notes === undefined && changes.notes?.from?.length > maxReplacedNote) {
    throw new CardError(`The note on the card is ${changes.notes.from.length} characters long, and may not have been seen whole. ` +
      'To add to it, use add_to_notes. To replace all of it, send replace_long_note: true. Nothing was changed.');
  }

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
    const from = home && addressText(home.value);
    setParts('ADR', home, Object.fromEntries(parts.map(([field, i]) => [i, wanted[field]])), 7, ';type=HOME');
    // The whole of it, so an old part that stays is seen.
    note('address', from, addressText((home ?? address(card)).value));
  }

  if (Object.keys(changes).length === 0) return { text, changes };
  return { text: card.flatMap(property => property.raw).join('\r\n'), changes };
}
