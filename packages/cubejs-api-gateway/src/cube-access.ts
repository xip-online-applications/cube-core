import { randomBytes } from 'crypto';
import type { CubeAccessRefusal } from './types/request';

// Made anew by every process, so that nothing a caller writes is taken for a marker
const TOKEN = randomBytes(16).toString('hex');

const MARKER = new RegExp(`/\\*${TOKEN}:([0-9a-f]*)\\*/`, 'g');

/**
 * A comment that names the cubes `sql` reads, in front of it. The SQL API plans a query from the SQL
 * of its parts and may run it much later, when this is all that tells which cubes are in there.
 */
export function markCubes(sql: string, cubes: Iterable<string>): string {
  // In hex, so that no name ends the comment or looks like a placeholder
  return `/*${TOKEN}:${Buffer.from(JSON.stringify([...cubes])).toString('hex')}*/${sql}`;
}

/** `text` without its markers, and the cubes they name: null when there is no marker. */
export function readCubeMarkers(text: string): { text: string, cubes: string[] | null } {
  if (!text.includes(TOKEN)) {
    return { text, cubes: null };
  }
  const cubes = [...text.matchAll(MARKER)].map(([, names]): string[] => JSON.parse(Buffer.from(names, 'hex').toString()));
  return { text: text.replace(MARKER, ''), cubes: cubes.length ? cubes.flat() : null };
}

/** The same for all strings in a JSON value. */
export function readCubeMarkersIn<T>(value: T): { value: T, cubes: string[] } {
  const json = JSON.stringify(value);
  const { text, cubes } = readCubeMarkers(json || '');
  return cubes ? { value: JSON.parse(text), cubes } : { value, cubes: [] };
}

/** A chunk of a response without markers. */
export function withoutCubeMarkers(chunk: Buffer): Buffer {
  return chunk.includes(TOKEN) ? Buffer.from(readCubeMarkers(chunk.toString()).text) : chunk;
}

/**
 * The names in a refusal that are among `cubeNames`, sorted. Throws when there are none: what is
 * refused can't be left out without knowing it, and must not be shown instead.
 */
export function refusedCubeNames(refusal: CubeAccessRefusal | null, cubeNames: string[]): string[] {
  if (refusal === null) {
    return [];
  }
  // A forgotten return value must not grant access
  if (!refusal) {
    throw new Error(`checkCubeAccess must return a refusal or null, but it returned ${refusal}`);
  }
  const refused = Array.isArray(refusal.cubes) ? cubeNames.filter(name => refusal.cubes.includes(name)) : [];
  if (!refused.length) {
    throw new Error('checkCubeAccess must return the refused cubes in `cubes`');
  }
  return refused.sort();
}
