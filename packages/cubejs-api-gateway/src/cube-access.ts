import type { CubeAccessRefusal } from './types/request';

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
