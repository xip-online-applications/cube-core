import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import { CubejsHandlerError } from './cubejs-handler-error';
import type { CubeAccessRefusal } from './types/request';

// Made anew by every process, so that nothing a caller writes is taken for a marker
const TOKEN = randomBytes(16).toString('hex');

const MARKER = new RegExp(`/\\*${TOKEN}:([0-9a-f]*)\\*/`, 'g');

const CIPHER = 'aes-256-gcm';
const KEY = randomBytes(32);

/** Cubes, and the version of the compiled model they were collected from. */
export type ModelCubes = { cubes: string[], modelVersion?: string };

/** One item per version, with every cube once. */
export function mergeModelCubes(models: ModelCubes[]): ModelCubes[] {
  const versions = [...new Set(models.map(({ modelVersion }) => modelVersion))];
  return versions.map(modelVersion => ({
    cubes: [...new Set(models.filter(model => model.modelVersion === modelVersion).flatMap(({ cubes }) => cubes))],
    modelVersion,
  }));
}

/** Encrypted, as EXPLAIN on the Postgres port shows the SQL with its markers. */
function seal(models: ModelCubes[]): string {
  const json = JSON.stringify(models);
  // By the content, for the same query to give the same SQL
  const iv = createHmac('sha256', KEY).update(json).digest().subarray(0, 12);
  const cipher = createCipheriv(CIPHER, KEY, iv);
  return Buffer.concat([iv, cipher.update(json), cipher.final(), cipher.getAuthTag()]).toString('hex');
}

/** Throws a 403 for what this process didn't seal. */
function unseal(hex: string): ModelCubes[] {
  const sealed = Buffer.from(hex, 'hex');

  try {
    const decipher = createDecipheriv(CIPHER, KEY, sealed.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(sealed.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString());
  } catch (e: any) {
    throw new CubejsHandlerError(403, 'Forbidden', 'The query could not be run.', e);
  }
}

/**
 * A comment that names the cubes `sql` reads, in front of it. The SQL API plans a query from the SQL
 * of its parts and may run it much later, when this is all that tells which cubes are in there.
 */
export function markCubes(sql: string, models: ModelCubes[]): string {
  return `/*${TOKEN}:${seal(models)}*/${sql}`;
}

/** `text` without its markers, and the cubes they name: null when there is no marker. */
export function readCubeMarkers(text: string): { text: string, models: ModelCubes[] | null } {
  if (!text.includes(TOKEN)) {
    return { text, models: null };
  }
  const models = [...text.matchAll(MARKER)].map(([, sealed]) => unseal(sealed));
  return { text: text.replace(MARKER, ''), models: models.length ? models.flat() : null };
}

/** The same for all strings in a JSON value. */
export function readCubeMarkersIn<T>(value: T): { value: T, models: ModelCubes[] } {
  const json = JSON.stringify(value);
  const { text, models } = readCubeMarkers(json || '');
  return models ? { value: JSON.parse(text), models } : { value, models: [] };
}

/** A chunk of a response without markers. */
export function withoutCubeMarkers(chunk: Buffer): Buffer {
  return chunk.includes(TOKEN) ? Buffer.from(chunk.toString().replace(MARKER, '')) : chunk;
}

const NEWER_MODEL_ROUNDS = 2;

/** Whether an error is the "Continue wait" that the `checkCubeAccess` option may reject with. */
const isContinueWait = (e: any) => [e?.error, e?.message].includes('Continue wait');

/**
 * Runs `check` on the models that `pin` gives, and again on newer ones when the option has no answer
 * for these yet. All of `check` runs again, as the option must judge the model that will answer.
 */
export async function checkOnNewestModel<M extends { waitForNewerModel: () => Promise<boolean> }, T>(
  pin: () => Promise<M[]>,
  check: (models: M[]) => Promise<T>
): Promise<T> {
  for (let round = 0; ; round += 1) {
    const models = await pin();

    try {
      return await check(models);
    } catch (e) {
      const isNewer = round < NEWER_MODEL_ROUNDS && isContinueWait(e) &&
        (await Promise.all(models.map(model => model.waitForNewerModel()))).includes(true);
      if (!isNewer) {
        throw e;
      }
    }
  }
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
