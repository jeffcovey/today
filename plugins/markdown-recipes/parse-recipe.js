// Parses a recipe markdown file: schema.org Recipe properties in YAML
// frontmatter, then a body with `# Name`, a description, and `## Ingredients`,
// `## Instructions` (optionally split by `###` sections) and `## Notes`.

import * as yaml from 'js-yaml';

export function parseDuration(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return value;
  const text = String(value);
  const n = '(\\d+(?:\\.\\d+)?)';
  const iso = text.match(new RegExp(`^P(?:${n}D)?(?:T(?:${n}H)?(?:${n}M)?(?:${n}S)?)?$`, 'i'));
  if (iso && (iso[1] || iso[2] || iso[3] || iso[4])) {
    const seconds = (+iso[1] || 0) * 86400 + (+iso[2] || 0) * 3600 + (+iso[3] || 0) * 60 + (+iso[4] || 0);
    return Math.round(seconds / 60);
  }
  const hours = text.match(new RegExp(`${n}\\s*h`, 'i'));
  const minutes = text.match(new RegExp(`${n}\\s*m`, 'i'));
  if (!hours && !minutes) return null;
  return Math.round((hours ? +hours[1] * 60 : 0) + (minutes ? +minutes[1] : 0));
}

function toList(value) {
  if (value == null || value === '') return [];
  const items = Array.isArray(value) ? value : String(value).split(',');
  return items.map(item => String(item).trim()).filter(Boolean);
}

// The first number in a value like "1,250 kcal" or "approx. 8 g". A comma is
// read as a thousands separator only in groups of three digits.
function leadingNumber(value) {
  const match = value == null ? null : String(value).match(/(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+/);
  return match ? parseFloat(match[0].replace(/,/g, '')) : null;
}

// schema.org lets a value be text, a Thing ({name} or {url}) or an array of
// either.
function names(value, key) {
  const items = Array.isArray(value) ? value : [value];
  return items
    .map(item => (item && typeof item === 'object' ? item[key] ?? (key === 'url' ? item.contentUrl : undefined) : item))
    .filter(item => item != null && item !== '')
    .map(item => String(item).trim())
    .filter(Boolean);
}

// List sections (ingredients, instructions): a line indented deeper than the
// item before it continues that item (a wrapped line or a nested sub-item), as
// does an unindented line with no list marker right after a list item (a lazy
// continuation); `###` headings label the items under them.
function listItems(lines) {
  const items = [];
  let last = null;
  let blank = false;
  for (const { line, subsection } of lines) {
    if (!line.trim()) {
      blank = true;
      continue;
    }
    const indent = line.match(/^\s*/)[0].replace(/\t/g, '    ').length;
    const text = stripMarker(line.trim());
    const marked = text !== line.trim();
    const sameGroup = last && last.subsection === subsection;
    if (sameGroup && indent > last.indent) {
      const nested = marked && !last.text.endsWith(':');
      last.text += (nested ? '; ' : ' ') + text;
    } else if (sameGroup && !marked && last.marked && !blank) {
      last.text += ' ' + text;
    } else {
      last = { text, subsection, indent, marked };
      items.push(last);
    }
    blank = false;
  }
  return items.map(item => (item.subsection ? `${item.subsection}: ${item.text}` : item.text));
}

// Prose sections (notes) keep their paragraphs and headings.
function proseText(lines) {
  const text = lines.map(({ line }) => line.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return text || null;
}

function splitFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  if (!match) return { data: {}, body: content, error: null };
  try {
    const data = yaml.load(match[1], { schema: yaml.JSON_SCHEMA });
    return { data: data && typeof data === 'object' ? data : {}, body: content.slice(match[0].length), error: null };
  } catch (error) {
    return { data: {}, body: content.slice(match[0].length), error: error.message };
  }
}

function stripMarker(line) {
  return line.replace(/^(?:[*+-]|\d+[.)])\s+/, '');
}

export function parseRecipe(content, fallbackTitle) {
  const { data, body, error } = splitFrontmatter(content.replace(/\r\n/g, '\n'));

  let heading = null;
  const intro = [];
  const sections = {};
  let current = null;
  let subsection = null;

  for (const line of body.split('\n')) {
    const h = line.match(/^(#{1,6})\s+(.*?)\s*$/);
    if (h && h[1] === '#' && heading === null && current === null) {
      heading = h[2];
    } else if (h && h[1] === '##') {
      current = h[2].trim().toLowerCase();
      sections[current] = [];
      subsection = null;
    } else if (h && current) {
      subsection = h[2];
      sections[current].push({ line, subsection: null, heading: true });
    } else if (current) {
      sections[current].push({ line, subsection });
    } else {
      intro.push(line);
    }
  }

  const description = intro
    .filter(line => !/^\s*!\[[^\]]*\]\([^)]*\)\s*$/.test(line))
    .join('\n').trim();

  const listSection = name => listItems((sections[name] || []).filter(entry => !entry.heading));
  const images = names(data.image, 'url');
  const nutrition = data.nutrition && typeof data.nutrition === 'object' ? data.nutrition : {};
  const author = names(data.author, 'name').join(', ');
  const servings = names(data.recipeYield, 'name')[0];

  return {
    title: String(data.name || heading || fallbackTitle),
    description: description || (data.description ? String(data.description) : null),
    categories: toList(data.recipeCategory),
    cuisines: toList(data.recipeCuisine),
    keywords: toList(data.keywords),
    prep_time_minutes: parseDuration(data.prepTime),
    cook_time_minutes: parseDuration(data.cookTime),
    total_time_minutes: parseDuration(data.totalTime),
    servings: servings || null,
    url: data.url ? String(data.url) : null,
    author: author ? String(author) : null,
    image_url: images[0] || null,
    rating: leadingNumber(data.aggregateRating?.ratingValue),
    ingredients: listSection('ingredients'),
    instructions: listSection('instructions'),
    nutrition,
    calories: leadingNumber(nutrition.calories),
    protein_grams: leadingNumber(nutrition.proteinContent),
    notes: proseText(sections.notes || []),
    date_added: data.dateAdded ? String(data.dateAdded) : null,
    extra: {
      ...(data.aggregateRating?.ratingCount != null ? { rating_count: data.aggregateRating.ratingCount } : {}),
      ...(data.datePublished ? { date_published: String(data.datePublished) } : {}),
      ...(data.identifier ? { identifier: String(data.identifier) } : {}),
      ...(data.video ? { video: data.video } : {}),
      ...(error ? { frontmatter_error: error } : {})
    }
  };
}
