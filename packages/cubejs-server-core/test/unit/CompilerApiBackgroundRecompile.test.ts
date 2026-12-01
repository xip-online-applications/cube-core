import { FileContent } from '@cubejs-backend/shared';
import type { Compilers } from '@cubejs-backend/schema-compiler';
import { CompilerApi, CompilerApiOptions } from '../../src/core/CompilerApi';
import { DbTypeInternalFn } from '../../src/core/types';

const dbType: DbTypeInternalFn = async () => 'postgres';

/** `members` measures + `members` dimensions, so a cube counts 2 * members. */
const cubeOf = (name: string, members: number) => `
cube('${name}', {
  sql_table: '${name}_table',
  measures: {
${Array.from({ length: members }, (_, i) => `    m${i}: { type: 'count' },`).join('\n')}
  },
  dimensions: {
    id: { sql: 'id', type: 'number', primaryKey: true },
${Array.from({ length: members - 1 }, (_, i) => `    d${i}: { sql: 'd${i}', type: 'string' },`).join('\n')}
  },
});
`;

class CompilerApiOpen extends CompilerApi {
  /** The background compile in flight, if any, so a test can wait for it to land. */
  public get pending(): Promise<Compilers> | undefined {
    return this.pendingCompilers;
  }
}

const tick = () => new Promise((resolve) => { setImmediate(resolve); });

/**
 * A tenant whose model is `v1` (3 members per kind) until `setVersion` moves it on.
 * Every read after the first waits for `release`, so a test holds a recompile open
 * for as long as it likes. Version `broken` fails to load.
 */
const tenant = (options: Partial<CompilerApiOptions> = {}) => {
  let version = 'v1';
  let reads = 0;
  let release: () => void = () => undefined;
  let gate = Promise.resolve();
  const hold = () => {
    gate = new Promise<void>((resolve) => { release = resolve; });
  };
  const onCompiled = jest.fn();

  const api = new CompilerApiOpen(
    {
      localPath: () => __dirname,
      dataSchemaFiles: async (): Promise<FileContent[]> => {
        const readVersion = version;
        reads += 1;
        await gate;
        if (readVersion === 'broken') {
          throw new Error('Schema could not be fetched');
        }
        return [{ fileName: 'orders.js', content: cubeOf('orders', readVersion === 'v1' ? 3 : 2) }];
      },
    },
    dbType,
    { logger: jest.fn(), onCompiled, backgroundRecompile: true, ...options },
  );
  api.schemaVersion = () => version;

  return {
    api,
    onCompiled,
    hold,
    release: () => release(),
    reads: () => reads,
    setVersion: (v: string) => { version = v; },
  };
};

describe('CompilerApi background recompile', () => {
  test('serves the compiled model while a new version compiles, then switches', async () => {
    const { api, onCompiled, hold, release, setVersion } = tenant();
    const v1 = await api.getCompilers();
    expect(api.compiledMemberCount).toBe(6);

    hold();
    setVersion('v2');

    // Answers right away with v1 rather than waiting for the v2 compile.
    await expect(api.getCompilers()).resolves.toBe(v1);
    await expect(api.getCompilers()).resolves.toBe(v1);
    expect(api.pending).toBeDefined();
    expect(api.compiledMemberCount).toBe(6);

    release();
    await api.pending;
    await tick();

    const v2 = await api.getCompilers();
    expect(v2).not.toBe(v1);
    expect(v2.cubeEvaluator.cubeFromPath('orders').measures).not.toHaveProperty('m2');
    expect(api.compiledMemberCount).toBe(4);
    expect(onCompiled).toHaveBeenCalledTimes(2);
  });

  test('runs one background compile however many requests see the new version', async () => {
    const { api, hold, release, reads, setVersion } = tenant();
    await api.getCompilers();

    hold();
    setVersion('v2');
    await Promise.all([api.getCompilers(), api.getCompilers(), api.getCompilers()]);
    await tick();
    expect(reads()).toBe(2);

    release();
    await api.pending;
  });

  test('keeps the working model when the new version fails, and retries after a pause', async () => {
    const { api, onCompiled, reads, setVersion } = tenant();
    const v1 = await api.getCompilers();
    const now = jest.spyOn(Date, 'now');

    try {
      now.mockReturnValue(1_000_000);
      setVersion('broken');
      await expect(api.getCompilers()).resolves.toBe(v1);
      await api.pending?.catch((): undefined => undefined);
      await tick();
      expect(reads()).toBe(2);

      // Within the retry pause: still v1, no new attempt.
      now.mockReturnValue(1_000_000 + 1000);
      await expect(api.getCompilers()).resolves.toBe(v1);
      expect(api.pending).toBeUndefined();
      expect(reads()).toBe(2);
      expect(api.compiledMemberCount).toBe(6);
      expect(onCompiled).toHaveBeenCalledTimes(1);

      // After it, the version is tried again.
      now.mockReturnValue(1_000_000 + 31 * 1000);
      await expect(api.getCompilers()).resolves.toBe(v1);
      await api.pending?.catch((): undefined => undefined);
      await tick();
      expect(reads()).toBe(3);

      // A fixed version compiles in the background as usual.
      setVersion('v2');
      await expect(api.getCompilers()).resolves.toBe(v1);
      await api.pending;
      await tick();
      await expect(api.getCompilers()).resolves.not.toBe(v1);
    } finally {
      now.mockRestore();
    }
  });

  test('a background compile that lands after dispose does not install its model', async () => {
    const { api, hold, release, setVersion } = tenant();
    const v1 = await api.getCompilers();

    hold();
    setVersion('v2');
    await api.getCompilers();
    const { pending } = api;

    api.dispose();
    release();
    await pending;
    await tick();

    // Disposed: the next request compiles afresh, blocking, rather than reusing either.
    const fresh = await api.getCompilers();
    expect(fresh).not.toBe(v1);
    expect(fresh).not.toBe(await pending);
    expect(api.compiledMemberCount).toBe(4);
  });

  test('the first compile still blocks: there is nothing to serve yet', async () => {
    const { api, hold, release } = tenant();
    hold();

    let resolved = false;
    const first = api.getCompilers().then((c: Compilers): Compilers => { resolved = true; return c; });
    await tick();
    expect(resolved).toBe(false);
    expect(api.pending).toBeUndefined();

    release();
    await first;
    expect(resolved).toBe(true);
  });

  test('when disabled, a version change blocks until the new model compiles', async () => {
    const { api, hold, release, setVersion } = tenant({ backgroundRecompile: false });
    const v1 = await api.getCompilers();

    hold();
    setVersion('v2');
    let resolved = false;
    const next = api.getCompilers().then((c: Compilers): Compilers => { resolved = true; return c; });
    await tick();
    expect(resolved).toBe(false);
    expect(api.pending).toBeUndefined();

    release();
    await expect(next).resolves.not.toBe(v1);
  });
});
