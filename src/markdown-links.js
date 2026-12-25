/**
 * Markdown links [text](address "title") in a task's text, as HTML.
 *
 * The address comes from the vault, and the task reader has already taken
 * dates and priority marks out of it, so it is checked here, in the form that
 * reaches the page: it can't end its attribute, and a script isn't linked.
 */

const REFERENCES = { colon: ':', tab: '\t', newline: '\n' };

/** The address as a browser would read it: references decoded, controls gone. */
function decoded(address) {
  return address
    .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (_, hex, dec) => {
      const code = parseInt(hex || dec, hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&(colon|tab|newline);/gi, (_, name) => REFERENCES[name.toLowerCase()])
    .replace(/[\p{Cc}\s]/gu, '');
}

export function renderMarkdownLinks(text) {
  return text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (whole, label, target) => {
    const [, address, inDouble, inSingle] = /^\s*(\S+?)(?:\s+"([^"]*)"|\s+'([^']*)')?\s*$/.exec(target) || [null, target.trim()];
    if (/^(?:javascript|vbscript|data):/i.test(decoded(address))) return label;
    const title = inDouble ?? inSingle;
    const titleAttr = title ? ` title="${title.replace(/"/g, '&quot;')}"` : '';
    return `<a href="${address.replace(/"/g, '%22')}" target="_blank" rel="noopener noreferrer"${titleAttr}>${label}</a>`;
  });
}
