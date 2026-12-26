/** Loading what reads a kind of file, only when there is one to read. */

export class MissingPackageError extends Error {}

export async function loadPackage(name) {
  try {
    return await import(name);
  } catch (error) {
    throw new MissingPackageError(`${name}: ${error.message}`);
  }
}
