/** Loading what reads a kind of file, only when there is one to read. */

import { createRequire } from 'module';

export class MissingPackageError extends Error {}

const require = createRequire(import.meta.url);

/** @param {{old?: boolean}} [options] `old` for what an import gives only in part. */
export async function loadPackage(name, { old = false } = {}) {
  try {
    return old ? require(name) : await import(name);
  } catch (error) {
    throw new MissingPackageError(`${name}: ${error.message}`);
  }
}
