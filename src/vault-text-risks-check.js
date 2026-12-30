/** The program that `riskOfNewText` starts: a new file's bytes come in, and what is wrong with them goes out as JSON. */

import { constants, isUtf8 } from 'buffer';
import { addedRisk } from './vault-text-risks.js';

const chunks = [];
let size = 0;
for await (const chunk of process.stdin) {
  size += chunk.length;
  if (size > constants.MAX_STRING_LENGTH) process.exit(1);
  chunks.push(chunk);
}
const bytes = Buffer.concat(chunks);
const risk = isUtf8(bytes) ? addedRisk('', bytes.toString()) : 'A note has to be UTF-8 text';
process.stdout.write(JSON.stringify({ risk }));
