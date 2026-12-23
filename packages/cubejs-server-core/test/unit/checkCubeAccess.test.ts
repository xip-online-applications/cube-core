import { createRequire } from 'module';
import type { AddressInfo } from 'net';
import { ApiGateway, UserError } from '@cubejs-backend/api-gateway';
import type { CheckCubeAccessFn } from '@cubejs-backend/api-gateway';
import { Writable } from 'stream';
import { markCubes } from '@cubejs-backend/api-gateway/dist/src/cube-access';
import { CompilerApi } from '../../src/core/CompilerApi';
import { REFUSAL, SHOP } from './cubeAccessShop';

// A rollup, drill members and time dimensions that reach a cube the query itself doesn't
const MODEL = `
cubes:
  - name: jobs
    sql_table: jobs
    joins:
      - name: secret
        sql: "{CUBE}.secret_id = {secret}.id"
        relationship: many_to_one
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
      - name: at
        sql: at
        type: time
    measures:
      - name: count
        type: count
        drill_members: [CUBE.name, secret.name]
      - name: total
        sql: total
        type: sum
        drill_members: [CUBE.name, secret.name]
    pre_aggregations:
      - name: wide
        dimensions: [CUBE.name, secret.name]
        measures: [CUBE.total]
        time_dimension: CUBE.at
        granularity: day
  - name: secret
    sql_table: secret
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
      - name: at
        sql: at
        type: time
views:
  - name: jobs_view
    cubes:
      - join_path: jobs
        includes: [total, name, at]
`;

/** The gateway with the real compiler: a mock can't show what a response names. */
describe('checkCubeAccess with a compiled model', () => {
  let compilerApi: CompilerApi;

  beforeAll(async () => {
    compilerApi = new CompilerApi(
      { localPath: () => '/mock/path', dataSchemaFiles: async () => [{ fileName: 'model.yml', content: MODEL }] },
      async () => 'postgres',
      { logger: () => {}, sqlCache: true } // eslint-disable-line @typescript-eslint/no-empty-function
    );
    await compilerApi.getCompilers();
  }, 60000);

  afterAll(() => compilerApi.dispose());

  const responseOf = async (endpoint: string, query: any, extraContext: object, options: object) => {
    const adapterApi = {
      executeQuery: async () => ({
        data: [{ jobs__total: 1 }],
        usedPreAggregations: { jobs_wide: { preAggregationId: 'jobs.wide', type: 'rollup', targetTableName: 'jobs_wide_1' } },
      }),
    };
    const gateway: any = new ApiGateway('secret', async () => compilerApi, async () => adapterApi, jest.fn(), { emit: jest.fn() } as any, {
      standalone: true,
      dataSourceStorage: {},
      basePath: '/cubejs-api',
      refreshScheduler: {},
      ...options,
    } as any);
    const res = jest.fn();
    await gateway[endpoint]({ query, res, context: { requestId: 'request-1', securityContext: {}, ...extraContext } });
    const [message] = res.mock.calls[0];

    return JSON.parse(JSON.stringify(message.isWrapper ? message.getRootResultObject()[0] : message));
  };

  const at = [{ dimension: 'jobs.at', granularity: 'day' }];
  const queries: [string, any][] = [
    ['a rollup serves', { measures: ['jobs.total'], dimensions: ['jobs.name'] }],
    ['a rollup serves by day', { measures: ['jobs.total'], timeDimensions: at }],
    ['no rollup serves', { measures: ['jobs.count'], timeDimensions: at }],
    ['uses a view', { measures: ['jobs_view.total'], timeDimensions: [{ dimension: 'jobs_view.at', granularity: 'day' }] }],
  ];

  describe.each([
    ['a client', {}],
    ['the Playground', { signedWithPlaygroundAuthSecret: true }],
  ])('for %s', (_, extraContext) => {
    test.each(['sql', 'dryRun', 'load'].flatMap(endpoint => queries.map(([name, query]) => [endpoint, name, query] as const)))(
      '%s names no other cube in a query that %s',
      async (endpoint, name, query) => {
        const checkCubeAccess = jest.fn(async (): Promise<null> => null);
        const open = await responseOf(endpoint, query, extraContext, {});
        const response = await responseOf(endpoint, query, extraContext, { checkCubeAccess });

        expect(checkCubeAccess).toHaveBeenCalledWith(expect.not.arrayContaining(['secret']), expect.anything(), expect.anything());
        expect(response.error).toBeUndefined();
        expect(JSON.stringify(response)).not.toContain('secret');
        // Without the option the other names are still there, so the check above can fail. Only a
        // result over a view has none: it lists the drill members of the view itself.
        expect(JSON.stringify(open).includes('secret')).toBe(endpoint !== 'load' || name !== 'uses a view');
      }
    );
  });
});

/** Refuses the cubes that the security context lists. */
const refuseListed = jest.fn(async (cubes: string[], { securityContext }: any) => {
  const refused = cubes.filter(cube => (securityContext?.refused || []).includes(cube));
  return refused.length ? { cubes: refused, ...REFUSAL } : null;
}) as jest.Mock<ReturnType<CheckCubeAccessFn>, [string[], any]>;

describe('checkCubeAccess outside of queries', () => {
  const LIMITED = { refused: ['secret'] };
  const NAMES_SECRET = /secret|hidden|mixed_view/;

  const createApi = (options: object = {}) => new CompilerApi(
    { localPath: () => '/mock/path', dataSchemaFiles: async () => [{ fileName: 'model.yml', content: SHOP }] },
    async () => 'postgres',
    { logger: () => {}, sqlCache: true, allowUngroupedWithoutPrimaryKey: true, ...options } // eslint-disable-line @typescript-eslint/no-empty-function
  );

  const executeQuery = jest.fn(async (_query: any) => ({ data: [{ orders__count: 1 }] }));

  const createGateway = (compilerApi: CompilerApi, options: object = {}): any => new ApiGateway(
    'secret', async () => compilerApi, async () => ({ executeQuery, streamQuery: executeQuery }) as any, jest.fn(), { emit: jest.fn(), on: jest.fn() } as any, {
      standalone: true,
      dataSourceStorage: {},
      basePath: '/cubejs-api',
      refreshScheduler: {},
      ...options,
    } as any
  );

  const contextOf = (securityContext: object) => ({ requestId: 'request-1', securityContext });

  const call = async (gateway: any, method: string, securityContext: object, props: object = {}) => {
    const res = jest.fn();
    await gateway[method]({ ...props, context: contextOf(securityContext), res });
    const [message, extra] = res.mock.calls[0];
    return { message, status: extra?.status, json: JSON.stringify(message) };
  };

  let compilerApi: CompilerApi;

  let plainApi: CompilerApi;

  beforeAll(async () => {
    compilerApi = createApi({ checkCubeAccess: refuseListed });
    plainApi = createApi();
    await Promise.all([compilerApi.getCompilers(), plainApi.getCompilers()]);
  }, 60000);

  afterAll(() => {
    compilerApi.dispose();
    plainApi.dispose();
  });

  beforeEach(() => {
    refuseListed.mockClear();
    executeQuery.mockClear();
  });

  describe.each([{ devServer: false }, { devServer: true }])('metadata with devServer $devServer', ({ devServer }) => {
    test.each(['meta', 'metaExtended'])('%s names nothing of a refused cube', async (method) => {
      const gateway = createGateway(compilerApi, { checkCubeAccess: refuseListed, devServer });

      const { message, json } = await call(gateway, method, LIMITED);

      expect(json).not.toMatch(NAMES_SECRET);
      expect(message.cubes.map((c: any) => c.name).sort()).toEqual(['customers', 'open_view', 'orders', 'regions']);
      const orders = message.cubes.find((c: any) => c.name === 'orders');
      expect(orders.dimensions.map((d: any) => d.name)).toEqual(expect.arrayContaining(['orders.status', 'orders.customer_name']));
      // Reached through `secret`, which a query on it is refused for
      expect(json).not.toContain('region_name');
      expect(refuseListed).toHaveBeenCalledTimes(1);
      expect(refuseListed.mock.calls[0][0].sort()).toEqual(
        ['customers', 'mixed_view', 'open_view', 'orders', 'regions', 'secret', 'secret_view']
      );
    });

    test('keeps what is left of the definitions', async () => {
      const gateway = createGateway(compilerApi, { checkCubeAccess: refuseListed, devServer });

      const { message } = await call(gateway, 'metaExtended', LIMITED);
      const orders = message.cubes.find((c: any) => c.name === 'orders');

      expect(orders.joins.map((j: any) => j.name)).toEqual(['customers']);
      expect(orders.preAggregations.map((p: any) => p.name)).toEqual(['plain']);
      expect(orders.measures).toEqual([expect.objectContaining({
        name: 'orders.count',
        drillMembers: ['orders.status'],
        drillMembersGrouped: { measures: [], dimensions: ['orders.status'] },
      })]);
      expect(orders.segments).toEqual([expect.objectContaining({ name: 'orders.open', sql: expect.stringContaining('status') })]);
      expect(orders.hierarchies).toEqual([expect.objectContaining({ name: 'orders.place', levels: ['orders.status'] })]);
    });
  });

  test('meta leaves refused views out of the view groups', async () => {
    const { viewGroups } = await compilerApi.metaConfig(contextOf(LIMITED), { includeViewGroups: true });

    expect(viewGroups).toEqual([{ name: 'all_views', views: ['open_view'], includes: ['open_view'] }]);
  });

  test.each(['meta', 'metaExtended'])('%s is the same without the option, and for a caller without refusals', async (method) => {
    const expected = await call(createGateway(plainApi), method, LIMITED);
    const allowed = await call(createGateway(compilerApi, { checkCubeAccess: refuseListed }), method, {});

    expect(expected.json).toMatch(NAMES_SECRET);
    expect(allowed.json).toBe(expected.json);
  });

  test('metadata offers exactly the members a query allows', async () => {
    for (const refused of ['secret', 'customers', 'regions', 'orders', 'mixed_view']) {
      const { cubes } = (await call(createGateway(compilerApi), 'meta', { refused: [refused] })).message;
      const { cubes: all } = (await call(createGateway(plainApi, { devServer: true }), 'meta', {})).message;
      const offered = new Set(cubes.flatMap((c: any) => ['measures', 'dimensions', 'segments'].flatMap(type => c[type].map((m: any) => m.name))));

      for (const cube of all) {
        for (const type of ['measures', 'dimensions', 'segments']) {
          for (const { name, isVisible } of cube[type]) {
            const touched = await compilerApi.getQueryCubeNames({ timezone: 'UTC', [type]: [name] } as any);
            expect([refused, name, offered.has(name)]).toEqual([refused, name, isVisible && !touched.includes(refused)]);
          }
        }
      }
    }
  });

  test('the compiler id tells callers with different refusals apart', async () => {
    const idOf = async (api: CompilerApi, securityContext: object) => (
      await api.metaConfig(contextOf(securityContext), { includeCompilerId: true })
    ).compilerId;
    const { compilerId } = await compilerApi.getCompilers();

    const limited = await idOf(compilerApi, LIMITED);

    expect(limited).not.toBe(compilerId);
    expect(await idOf(compilerApi, { ...LIMITED, user: 'other' })).toBe(limited);
    expect(await idOf(compilerApi, { refused: ['customers'] })).not.toBe(limited);
    expect(await idOf(compilerApi, { refused: ['customers', 'secret'] })).toBe(await idOf(compilerApi, { refused: ['secret', 'customers'] }));
    expect(await idOf(compilerApi, {})).toBe(compilerId);
    expect(await idOf(plainApi, LIMITED)).toBe((await plainApi.getCompilers()).compilerId);
  });

  test.each([
    ['undefined', undefined, /must return a refusal or null/],
    ['a refusal without cubes', { ...REFUSAL }, /cubes/],
    ['a refusal of no known cube', { ...REFUSAL, cubes: ['other'] }, /cubes/],
  ])('metadata fails when the option returns %s', async (_, answer, message) => {
    refuseListed.mockResolvedValueOnce(answer as any);

    await expect(compilerApi.metaConfig(contextOf({}), {})).rejects.toThrow(message);
  });

  test('a query asks the option once', async () => {
    const gateway = createGateway(compilerApi, { checkCubeAccess: refuseListed });

    const { status } = await call(gateway, 'load', LIMITED, { query: { measures: ['orders.count'] } });

    expect(status).toBeUndefined();
    expect(refuseListed).toHaveBeenCalledTimes(1);
  });

  test('a view is refused with any cube it includes', async () => {
    const gateway = createGateway(compilerApi, { checkCubeAccess: refuseListed });
    const statusOf = async (measure: string) => (await call(gateway, 'load', LIMITED, { query: { measures: [measure] } })).status;

    expect(await statusOf('mixed_view.count')).toBe(403);
    expect(await statusOf('open_view.count')).toBeUndefined();
  });

  test('the queue and cancelled queries show no SQL of a refused rollup', async () => {
    const items = ['orders.plain', 'orders.wide', 'orders.gone'].map(id => ({ queryKey: `key ${id}`, query: { preAggregation: { preAggregationId: id } } }));
    const gateway = createGateway(compilerApi, { checkCubeAccess: refuseListed });
    gateway.getAdapterApi = async () => ({
      getPreAggregationQueueStates: async () => items,
      cancelPreAggregationQueriesFromQueue: async () => items,
      cancelQueryByRequestId: async () => [...items, { queryKey: 'key SELECT 1', query: { query: 'SELECT 1' } }],
    });

    expect((await call(gateway, 'getPreAggregationsInQueue', LIMITED)).message).toEqual({ result: [items[0]] });
    expect((await call(gateway, 'cancelPreAggregationsFromQueue', LIMITED, { query: { queryKeys: ['a'], dataSource: 'default' } })).message)
      .toEqual({ result: [items[0]] });
    expect((await call(gateway, 'cancelQuery', LIMITED, { requestId: 'request-1' })).json).not.toContain('wide');
  });

  describe('the index of the model', () => {
    const buildsOf = (api: CompilerApi) => jest.spyOn(api as any, 'buildCubeAccessIndex');

    test('is built once for concurrent callers, and not while nothing is refused', async () => {
      const api = createApi({ checkCubeAccess: refuseListed });
      const builds = buildsOf(api);

      try {
        await api.metaConfig(contextOf({}), {});
        expect(builds).not.toHaveBeenCalled();

        await Promise.all([1, 2, 3].map(user => api.metaConfig(contextOf({ ...LIMITED, user }), {})));
        expect(builds).toHaveBeenCalledTimes(1);
      } finally {
        api.dispose();
      }
    });

    test('lets other work run while it is built', async () => {
      const api = createApi({ checkCubeAccess: refuseListed });
      await api.getCompilers();
      // Each look at the clock is one slice later
      let now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => {
        now += 20;
        return now;
      });
      let turns = 0;
      let timer: NodeJS.Immediate;
      const count = () => {
        turns += 1;
        timer = setImmediate(count);
      };
      timer = setImmediate(count);

      try {
        await api.metaConfig(contextOf(LIMITED), {});
        expect(turns).toBeGreaterThan(5);
      } finally {
        clock.mockRestore();
        clearImmediate(timer);
        api.dispose();
      }
    });

    test('is of one model when the model changes while it is built', async () => {
      let version = '1';
      const content = () => (version === '1' ? SHOP : SHOP.replace(/sql: "\{customers\.name\}"/, 'sql: "{secret.name}"'));
      const api = new CompilerApi(
        { localPath: () => '/mock/path', dataSchemaFiles: async () => [{ fileName: 'model.yml', content: content() }] },
        async () => 'postgres',
        { logger: () => {}, sqlCache: true, checkCubeAccess: refuseListed, schemaVersion: () => version } as any // eslint-disable-line @typescript-eslint/no-empty-function
      );
      const namesOf = (cubes: any[]) => cubes.find(({ config }) => config.name === 'orders').config.dimensions.map((d: any) => d.name);

      try {
        await api.getCompilers();
        const before = api.metaConfig(contextOf(LIMITED), {});
        await new Promise(resolve => setImmediate(resolve));
        version = '2';
        const after = api.metaConfig(contextOf(LIMITED), {});

        expect(namesOf(await before)).toContain('orders.customer_name');
        expect(namesOf(await after)).not.toContain('orders.customer_name');
      } finally {
        api.dispose();
      }
    });
  });

  test('metadata is filtered once per set of refused cubes', async () => {
    const cubesOf = async (securityContext: object) => compilerApi.metaConfig(contextOf(securityContext), {});

    expect(await cubesOf({ ...LIMITED, user: 1 })).toBe(await cubesOf({ ...LIMITED, user: 2 }));
    expect(await cubesOf({ refused: ['customers'] })).not.toBe(await cubesOf(LIMITED));
  });

  test('a rollup without a refresh key of its own counts for those of all its cubes', async () => {
    const model = `
cubes:
  - name: visits
    sql_table: visits
    joins:
      - name: shops
        sql: "{CUBE}.shop_id = {shops}.id"
        relationship: many_to_one
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
    measures:
      - name: count
        type: count
    pre_aggregations:
      - name: keyless
        dimensions: [shops.name]
        measures: [CUBE.count]
      - name: keyed
        dimensions: [shops.name]
        measures: [CUBE.count]
        refresh_key:
          every: 1 hour
  - name: shops
    sql_table: shops
    refresh_key:
      sql: SELECT MAX(at) FROM secret
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
  - name: secret
    sql_table: secret
`;
    const api = new CompilerApi(
      { localPath: () => '/mock/path', dataSchemaFiles: async () => [{ fileName: 'model.yml', content: model }] },
      async () => 'postgres',
      { logger: () => {}, sqlCache: true } // eslint-disable-line @typescript-eslint/no-empty-function
    );

    try {
      const [keyless, keyed, unknown] = await api.getPreAggregationCubeNames(['visits.keyless', 'visits.keyed', '__proto__']);
      expect(keyless.sort()).toEqual(['secret', 'shops', 'visits']);
      expect(keyed.sort()).toEqual(['shops', 'visits']);
      expect(unknown).toBeUndefined();
    } finally {
      api.dispose();
    }
  });

  test('a GraphQL query on a refused cube fails, also after an allowed caller ran it', async () => {
    const express = createRequire(require.resolve('@cubejs-backend/api-gateway'))('express');
    const gateway = createGateway(compilerApi, {
      checkCubeAccess: refuseListed,
      checkAuth: async (req: any, authorization: string) => {
        req.securityContext = JSON.parse(authorization);
      },
    });
    const app = express();
    gateway.initApp(app);
    const server = app.listen(0, '127.0.0.1');

    try {
      await new Promise(resolve => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      const run = async (securityContext: object, query: string) => (await fetch(`http://127.0.0.1:${port}/cubejs-api/graphql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: JSON.stringify(securityContext) },
        body: JSON.stringify({ query }),
      })).json() as any;
      const secretQuery = '{ cube { secret { total } } }';

      executeQuery.mockResolvedValueOnce({ data: [{ secret__total: 7 }] } as any);
      expect(await run({}, secretQuery)).toMatchObject({ data: { cube: [{ secret: { total: 7 } }] } });
      executeQuery.mockClear();

      const refused = await run(LIMITED, secretQuery);
      expect(refused.errors).toHaveLength(1);
      expect(refused.data).toBeUndefined();
      expect(executeQuery).not.toHaveBeenCalled();
      expect(JSON.stringify(await run(LIMITED, '{ __schema { types { name fields { name } } } }'))).not.toMatch(NAMES_SECRET);
      expect((await run(LIMITED, '{ cube { orders { count } } }')).errors).toBeUndefined();
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  const B = SHOP.replace(/t_orders/g, 't_orders_b');
  const BROKEN = SHOP.replace('relationship: many_to_one', 'relationship: nope');
  const QUERY = { measures: ['orders.count'] };

  type Files = { content: string, version?: string };

  /** A model whose files can be replaced; `hold` keeps the next compile waiting for `release`. */
  const createVersioned = async (first: Files, options: object = {}) => {
    let files = first;
    let schemaVersion = 1;
    let release = () => {}; // eslint-disable-line @typescript-eslint/no-empty-function
    let gate = Promise.resolve();
    const versions: (string | undefined)[] = [];
    const check = jest.fn(async (cubes: string[], context: any, { modelVersion }: any) => {
      versions.push(modelVersion);
      return refuseListed(cubes, context);
    });
    const filesOf = ({ content }: Files) => [{ fileName: 'model.yml', content }];
    const repository = {
      localPath: () => '/mock/path',
      dataSchemaFiles: async () => filesOf(files),
      versionedDataSchemaFiles: async () => {
        const { version } = files;
        const result = { files: filesOf(files), version };
        await gate;
        return result;
      },
    };
    const compiled = jest.fn();
    const api = new CompilerApi(repository, async () => 'postgres', {
      logger: (message: string) => compiled(message),
      sqlCache: true,
      allowUngroupedWithoutPrimaryKey: true,
      backgroundRecompile: true,
      schemaVersion: () => `${schemaVersion}`,
      checkCubeAccess: check,
      ...options,
    } as any);
    await api.getCompilers();

    return {
      api,
      check,
      gateway: createGateway(api, { checkCubeAccess: check }),
      hold: () => {
        gate = new Promise<void>(resolve => {
          release = resolve;
        });
      },
      release: () => release(),
      replace: (next: Files) => {
        files = next;
        schemaVersion += 1;
      },
      /** Until the compile that a request started is over */
      settled: async () => {
        await api.getCompilers();
        await (api as any).pendingCompilers?.catch((): undefined => undefined);
        await new Promise(resolve => {
          setImmediate(resolve);
        });
      },
      asked: () => versions.splice(0),
      modelFiles: () => ({ files: filesOf(files), version: files.version }),
    };
  };

  const requests: [string, string, object][] = [
    ['load', 'load', { query: QUERY }],
    ['sql', 'sql', { query: QUERY }],
    ['dry-run', 'dryRun', { query: QUERY }],
    ['a pre-aggregation match', 'preAggregationMatch', { queries: [QUERY] }],
    ['a load of the SQL API', 'sqlApiLoad', { query: QUERY, apiType: 'sql' }],
    ['subscribe', 'subscribe', {
      query: QUERY, apiType: 'ws', subscribe: async (): Promise<void> => undefined, subscriptionState: async (): Promise<null> => null,
    }],
    ['meta', 'meta', {}],
    ['extended meta', 'metaExtended', {}],
  ];

  describe('the version of the model', () => {
    test.each(requests)('%s names the model that answers while a new one compiles', async (_, method, props) => {
      const model = await createVersioned({ content: SHOP, version: 'A' });

      try {
        model.hold();
        model.replace({ content: B, version: 'version B' });
        await call(model.gateway, method, {}, props);
        await call(model.gateway, method, {}, props);
        expect(model.asked()).toEqual(['A', 'A']);

        model.release();
        await model.settled();
        const { json } = await call(model.gateway, method, {}, props);
        expect(model.asked()).toEqual(['version B']);
        expect(json).not.toMatch(/modelVersion|version B/);
      } finally {
        model.api.dispose();
      }
    });

    test('stays that of the model that answers when the new one does not compile', async () => {
      const model = await createVersioned({ content: SHOP, version: 'A' });

      try {
        model.replace({ content: BROKEN, version: 'B' });
        await model.settled();
        expect((model.api as any).failedCompilerVersion).toBe('2');

        const { status } = await call(model.gateway, 'load', {}, { query: QUERY });
        expect(status).toBeUndefined();
        await call(model.gateway, 'meta', {});
        expect(model.asked()).toEqual(['A', 'A']);
      } finally {
        model.api.dispose();
      }
    });

    test('is of the files, whatever schemaVersion says', async () => {
      const model = await createVersioned({ content: SHOP, version: 'A' });

      try {
        const before = await model.api.getCompilers();
        model.replace({ content: SHOP, version: 'A' });
        await model.settled();
        expect(await model.api.getCompilers()).not.toBe(before);

        await call(model.gateway, 'load', {}, { query: QUERY });
        await call(model.gateway, 'meta', {});
        expect(model.asked()).toEqual(['A', 'A']);
      } finally {
        model.api.dispose();
      }
    });

    test.each([['', ''], [undefined, undefined]])('%j is handed over as it is', async (version, expected) => {
      const model = await createVersioned({ content: SHOP, version });

      try {
        await call(model.gateway, 'load', {}, { query: QUERY });
        await call(model.gateway, 'meta', {});
        expect(model.asked()).toEqual([expected, expected]);
      } finally {
        model.api.dispose();
      }
    });

    test('is undefined for a repository without it', async () => {
      await call(createGateway(compilerApi, { checkCubeAccess: refuseListed }), 'load', {}, { query: QUERY });
      await call(createGateway(compilerApi, { checkCubeAccess: refuseListed }), 'meta', {});

      expect(refuseListed.mock.calls.map((args: any[]) => args[2])).toEqual([{ sqlApi: false }, { sqlApi: false }]);
    });

    test('changes nothing without the option', async () => {
      const model = await createVersioned({ content: SHOP, version: 'A' }, { checkCubeAccess: undefined });
      const versioned = jest.spyOn((model.api as any).repository, 'versionedDataSchemaFiles');

      try {
        model.replace({ content: B, version: 'B' });
        await model.settled();
        const [actual, expected] = await Promise.all(
          [model.api, createApi({ schemaVersion: () => '2' })].map(api => call(createGateway(api), 'meta', {}, { includeCompilerId: true }))
        );

        expect(versioned).not.toHaveBeenCalled();
        expect(actual.message.cubes).toEqual(expected.message.cubes);
      } finally {
        model.api.dispose();
      }
    });

    test.each([true, false])('the SQL is of the model that was checked, with backgroundRecompile %s', async (backgroundRecompile) => {
      // By no rollup, whose SQL doesn't show the model
      const unserved = { ...QUERY, dimensions: ['orders.customer_name'] };
      const model = await createVersioned({ content: SHOP, version: 'A' }, { backgroundRecompile });

      try {
        model.check.mockImplementationOnce(async (_cubes, _context, { modelVersion }) => {
          expect(modelVersion).toBe('A');
          model.replace({ content: B, version: 'B' });
          await model.settled();
          return null;
        });
        await call(model.gateway, 'load', {}, { query: { ...unserved, total: true } });

        expect(executeQuery).toHaveBeenCalledTimes(2);
        executeQuery.mock.calls.forEach(([{ query }]) => expect(query).not.toContain('t_orders_b'));

        await call(model.gateway, 'load', {}, { query: unserved });
        expect(executeQuery.mock.calls[2][0].query).toContain('t_orders_b');
        expect(model.asked()).toEqual(['B']);
      } finally {
        model.api.dispose();
      }
    });

    test('an error of the model that was checked names none of its other cubes', async () => {
      const model = await createVersioned({ content: SHOP, version: 'A' });

      try {
        const getSql = jest.spyOn(CompilerApi.prototype, 'getSql').mockImplementation(async () => {
          // The new model doesn't have the cube
          model.replace({ content: B.replace(/secret/g, 'other'), version: 'B' });
          await model.settled();
          throw new UserError('Can not join secret');
        });
        const { json } = await call(model.gateway, 'sql', {}, { query: QUERY }).finally(() => getSql.mockRestore());

        expect(json).toContain('could not be run');
        expect(json).not.toContain('secret');
      } finally {
        model.api.dispose();
      }
    });
  });

  describe('an option that answers "Continue wait" for an old model', () => {
    const WAIT = 'Continue wait';
    const all = [
      ...requests,
      ['the compiler id', 'meta', { onlyCompilerId: true }] as [string, string, object],
    ];

    /** `tooOld` are the versions that the option has no answer for. */
    const createWaiting = async (tooOld: string[] = ['A'], options: object = {}) => {
      const model = await createVersioned({ content: SHOP, version: 'A' }, options);
      const answer = model.check.getMockImplementation()!;
      model.check.mockImplementation(async (cubes, context, props) => {
        const refusal = await answer(cubes, context, props);
        if (tooOld.includes(props.modelVersion)) {
          throw Object.assign(new Error(WAIT), { error: WAIT });
        }
        return refusal;
      });
      const compiles = jest.spyOn((model.api as any).repository, 'versionedDataSchemaFiles');
      return { ...model, compiles };
    };

    const tick = (ms = 50) => new Promise(resolve => {
      setTimeout(resolve, ms);
    });

    test.each(all)('%s waits for the new model, and is answered by it', async (_, method, props) => {
      const model = await createWaiting();

      try {
        model.hold();
        model.replace({ content: B, version: 'B' });
        const answer = call(model.gateway, method, {}, props);
        await tick();
        expect(model.asked()).toEqual(['A']);
        expect(executeQuery).not.toHaveBeenCalled();

        model.release();
        const { status, json } = await answer;
        expect(status).toBeUndefined();
        expect(json).not.toContain(WAIT);
        expect(model.asked()).toEqual(['B']);
        expect(model.compiles).toHaveBeenCalledTimes(1);
      } finally {
        model.api.dispose();
      }
    });

    test('the cubes and the SQL are of the new model', async () => {
      const model = await createWaiting();
      const query = { measures: ['orders.count'], dimensions: ['orders.customer_name'] };

      try {
        model.replace({ content: B.replace('sql: "{customers.name}"', 'sql: "{secret.name}"'), version: 'B' });
        await call(model.gateway, 'load', {}, { query });

        expect(model.check.mock.calls.map(([cubes]) => [...cubes].sort())).toEqual([['customers', 'orders'], ['orders', 'secret']]);
        expect(executeQuery.mock.calls[0][0].query).toContain('secret__name');
      } finally {
        model.api.dispose();
      }
    });

    test.each([['load', 403], ['sql', 403], ['meta', undefined]])('%s of who is refused in the new model gives no data', async (method, expected) => {
      const model = await createWaiting();

      try {
        model.replace({ content: B, version: 'B' });
        const { status, json } = await call(model.gateway, method, LIMITED, { query: { measures: ['secret.total'] } });

        expect(status).toBe(expected);
        expect(json).not.toMatch(NAMES_SECRET);
        expect(executeQuery).not.toHaveBeenCalled();
        expect(model.asked()).toEqual(['A', 'B']);
      } finally {
        model.api.dispose();
      }
    });

    test('a refusal does not wait, also next to a version that would', async () => {
      const model = await createWaiting();
      const marked = markCubes('SELECT 1', [{ cubes: ['orders'], modelVersion: 'A' }]);

      try {
        model.replace({ content: B, version: 'B' });
        await model.settled();
        const { status } = await call(model.gateway, 'sqlApiLoad', LIMITED, {
          query: { measures: ['secret.total'] }, sqlQuery: [marked, []], apiType: 'sql',
        });

        expect(status).toBe(403);
        expect(model.asked().sort()).toEqual(['A', 'B']);
      } finally {
        model.api.dispose();
      }
    });

    test('SQL that was planned with the old model keeps its version, so the answer stays', async () => {
      const model = await createWaiting();
      const marked = markCubes('SELECT 1', [{ cubes: ['orders'], modelVersion: 'A' }]);

      try {
        model.replace({ content: B, version: 'B' });
        const { message } = await call(model.gateway, 'sqlApiLoad', {}, { query: QUERY, sqlQuery: [marked, []], apiType: 'sql' });

        expect(message).toMatchObject({ error: WAIT });
        // Each time the query and the SQL, and then there is nothing newer to wait for
        expect(model.check.mock.calls.map(([, , { modelVersion, isPlannedSql }]) => [modelVersion, isPlannedSql])).toEqual([
          ['A', undefined], ['A', true], ['B', undefined], ['A', true],
        ]);
        expect(executeQuery).not.toHaveBeenCalled();
      } finally {
        model.api.dispose();
      }
    });

    test('without a newer model the answer comes at once', async () => {
      const model = await createWaiting();

      try {
        for (const method of ['load', 'meta']) {
          expect((await call(model.gateway, method, {}, { query: QUERY })).message).toMatchObject({ error: WAIT });
        }
        expect(model.asked()).toEqual(['A', 'A']);
        expect(model.compiles).not.toHaveBeenCalled();
      } finally {
        model.api.dispose();
      }
    });

    test('a new model that landed during the check is used without waiting', async () => {
      const model = await createWaiting();

      try {
        model.check.mockImplementationOnce(async () => {
          model.replace({ content: B, version: 'B' });
          await model.settled();
          throw Object.assign(new Error(WAIT), { error: WAIT });
        });
        const { json } = await call(model.gateway, 'load', {}, { query: QUERY });

        expect(json).not.toContain(WAIT);
        expect(model.asked()).toEqual(['B']);
      } finally {
        model.api.dispose();
      }
    });

    test('a new model that does not compile leaves the answer as it is', async () => {
      const model = await createWaiting();

      try {
        for (const method of ['load', 'meta']) {
          model.replace({ content: BROKEN, version: 'B' });
          expect((await call(model.gateway, method, {}, { query: QUERY })).message).toMatchObject({ error: WAIT });
          expect(model.asked()).toEqual(['A']);
        }
        expect(model.compiles).toHaveBeenCalledTimes(2);
        expect(executeQuery).not.toHaveBeenCalled();
      } finally {
        model.api.dispose();
      }
    });

    test('waits 20 seconds at most, and leaves no timer behind', async () => {
      const model = await createWaiting();
      const originalSetTimeout = global.setTimeout;
      const waits: number[] = [];
      const timers: NodeJS.Timeout[] = [];
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((run: () => void, ms: number) => {
        if (ms !== 20000) {
          return originalSetTimeout(run, ms);
        }
        waits.push(ms);
        const timer = originalSetTimeout(run, 100);
        timers.push(timer);
        return timer;
      }) as any);
      const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');

      try {
        model.hold();
        model.replace({ content: B, version: 'B' });

        for (const method of ['load', 'meta']) {
          expect((await call(model.gateway, method, {}, { query: QUERY })).message).toMatchObject({ error: WAIT });
        }
        expect(model.asked()).toEqual(['A', 'A']);
        expect(waits).toEqual([20000, 20000]);

        // One that doesn't run out is cleared
        const answer = call(model.gateway, 'load', {}, { query: QUERY });
        await tick(20);
        model.release();
        await answer;
        expect(timers).toHaveLength(3);
        timers.forEach(timer => expect(clearTimeoutSpy).toHaveBeenCalledWith(timer));
      } finally {
        setTimeoutSpy.mockRestore();
        clearTimeoutSpy.mockRestore();
        model.release();
        model.api.dispose();
      }
    });

    test('the waits of one request share the 20 seconds', async () => {
      const model = await createWaiting();
      const context = contextOf({});
      const originalSetTimeout = global.setTimeout;
      const waits: number[] = [];
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((run: () => void, ms: number) => {
        if (ms > 1000) {
          waits.push(ms);
        }
        return originalSetTimeout(run, Math.min(ms, 20));
      }) as any);
      const now = Date.now();
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
      const ask = async (method: string) => {
        const res = jest.fn();
        await (model.gateway as any)[method]({ query: QUERY, context, res });
        return res.mock.calls[0][0];
      };

      try {
        model.hold();
        model.replace({ content: B, version: 'B' });
        expect(await ask('meta')).toMatchObject({ error: WAIT });
        nowSpy.mockReturnValue(now + 12000);
        expect(await ask('load')).toMatchObject({ error: WAIT });
        nowSpy.mockReturnValue(now + 25000);
        expect(await ask('load')).toMatchObject({ error: WAIT });
        expect(waits).toEqual([20000, 8000]);

        // Out of time, but the new model is there by now
        model.release();
        await model.settled();
        model.asked();
        expect(await ask('load')).not.toHaveProperty('error');
        expect(model.asked()).toEqual(['B']);
      } finally {
        setTimeoutSpy.mockRestore();
        nowSpy.mockRestore();
        model.release();
        model.api.dispose();
      }
    });

    test.each(['load', 'meta'])('%s gets past two changes shortly after each other, not three', async (method) => {
      for (const [changes, expected] of [[2, ['A', 'B', 'C']], [3, ['A', 'B', 'C']]] as const) {
        const versions = ['B', 'C', 'D'].slice(0, changes);
        const model = await createWaiting(['A', 'B', 'C'].slice(0, changes));

        try {
          // Each change comes while the one before it is compiled
          const next = () => {
            const version = versions.shift();
            if (version) {
              model.replace({ content: B, version });
            }
          };
          model.compiles.mockImplementation(async () => {
            const { modelFiles } = model;
            const files = modelFiles();
            next();
            return files;
          });
          next();
          const { message } = await call(model.gateway, method, {}, { query: QUERY });

          expect(model.asked()).toEqual(expected);
          expect(message.error).toBe(changes === 3 ? WAIT : undefined);
        } finally {
          await model.settled();
          model.api.dispose();
        }
      }
    });

    test('ten requests wait for one compile', async () => {
      const model = await createWaiting();

      try {
        model.hold();
        model.replace({ content: B, version: 'B' });
        const answers = Array.from({ length: 10 }, (_, i) => call(model.gateway, i % 2 ? 'meta' : 'load', {}, { query: QUERY }));
        await tick();
        model.release();

        expect((await Promise.all(answers)).filter(({ json }) => json.includes(WAIT))).toEqual([]);
        expect(model.compiles).toHaveBeenCalledTimes(1);
        expect(model.asked().sort()).toEqual([...Array(10).fill('A'), ...Array(10).fill('B')]);
      } finally {
        model.api.dispose();
      }
    });

    test('waits for the new model without backgroundRecompile as well', async () => {
      const model = await createWaiting(['A'], { backgroundRecompile: false });

      try {
        model.check.mockImplementationOnce(async () => {
          model.replace({ content: B, version: 'B' });
          throw Object.assign(new Error(WAIT), { error: WAIT });
        });
        expect((await call(model.gateway, 'load', {}, { query: QUERY })).json).not.toContain(WAIT);
        expect(model.asked()).toEqual(['B']);
      } finally {
        model.api.dispose();
      }
    });

    test('other errors do not wait', async () => {
      const model = await createWaiting([]);

      try {
        model.hold();
        model.replace({ content: B, version: 'B' });
        model.check.mockImplementation(async () => {
          throw new Error('rules down');
        });
        expect((await call(model.gateway, 'load', {}, { query: QUERY })).status).toBe(500);
        expect((await call(model.gateway, 'meta', {})).status).toBe(500);
        expect(model.check).toHaveBeenCalledTimes(2);
      } finally {
        model.release();
        model.api.dispose();
      }
    });
  });

  describe('SQL API with the native layer', () => {
    let gateway: any;

    beforeAll(async () => {
      gateway = createGateway(compilerApi, { checkCubeAccess: refuseListed });
      await gateway.getSQLServer().init({});
    });

    afterAll(() => gateway.getSQLServer().shutdown('fast'));

    const run = async (sql: string, securityContext: object, server = gateway) => {
      let output = '';
      const stream: any = new Writable({
        write(chunk, _, callback) {
          output += chunk;
          callback();
        },
      });
      await server.getSQLServer().execSql(sql, stream, securityContext).catch((e: any) => {
        output += e.message;
      });
      return output;
    };

    // Pushed down: the SQL around the cubes is one the planner can't turn into a query of Cube
    const PUSHED = 'SELECT LOWER(CASE WHEN status = \'a\' THEN \'b\' ELSE status END) AS s, MEASURE(count) AS c FROM orders GROUP BY 1';

    test('runs pushed-down SQL of an allowed cube', async () => {
      await run(PUSHED, LIMITED);

      expect(executeQuery).toHaveBeenCalled();
    });

    test.each([
      ['alone', 'SELECT MEASURE(total) FROM secret'],
      ['pushed down', 'SELECT LOWER(CASE WHEN name = \'a\' THEN \'b\' ELSE name END), MEASURE(total) FROM secret GROUP BY 1'],
      ['in a join', 'SELECT o.status, s.name FROM orders o CROSS JOIN secret s GROUP BY 1, 2'],
      ['in a grouped join', 'SELECT o.status, MEASURE(o.count) FROM orders o INNER JOIN (SELECT name FROM secret GROUP BY 1) s ON o.status = s.name GROUP BY 1'],
      ['in a subquery', 'SELECT status, MEASURE(count) FROM orders WHERE status IN (SELECT name FROM secret GROUP BY 1) GROUP BY 1'],
      ['in a union', 'SELECT status FROM orders GROUP BY 1 UNION ALL SELECT name FROM secret GROUP BY 1'],
    ])('refuses a cube %s, also right after an allowed caller', async (_, sql) => {
      await run(sql, {});
      const allowedCubes = refuseListed.mock.calls.map(([cubes]) => cubes).filter(cubes => cubes.length < 7).flat();
      expect(allowedCubes).toContain('secret');
      executeQuery.mockClear();

      const output = await run(sql, LIMITED);

      expect(output).toMatch(/secret.*not found|Invalid identifier|don't have access/i);
      expect(executeQuery).not.toHaveBeenCalled();
    });

    // The metadata is of before access was withdrawn, so only the check of each query is left
    test.each([
      ['alone', 'SELECT MEASURE(total) FROM secret'],
      ['in a grouped join', 'SELECT o.status, MEASURE(o.count) FROM orders o INNER JOIN (SELECT name FROM secret GROUP BY 1) s ON o.status = s.name GROUP BY 1'],
      ['in a subquery', 'SELECT status, MEASURE(count) FROM orders WHERE status IN (SELECT name FROM secret GROUP BY 1) GROUP BY 1'],
      ['in a union', 'SELECT status FROM orders GROUP BY 1 UNION ALL SELECT name FROM secret GROUP BY 1'],
    ])('checks every query of the SQL, with a cube %s, and shows the message of the option', async (_, sql) => {
      const metaAccess = jest.spyOn(compilerApi as any, 'metaAccess').mockResolvedValue(null);

      try {
        const output = await run(sql, LIMITED);

        expect(output).toContain(REFUSAL.message);
        expect(executeQuery).not.toHaveBeenCalled();
      } finally {
        metaAccess.mockRestore();
      }
    });

    // The SQL that runs is part of the cache keys
    test.each([
      ['a pushed-down query', PUSHED],
      ['a grouped join', 'SELECT o.status, MEASURE(o.count) FROM orders o INNER JOIN (SELECT name FROM secret GROUP BY 1) s ON o.status = s.name GROUP BY 1'],
      ['an ungrouped join', 'SELECT o.status, LOWER(s.name) AS n FROM orders o INNER JOIN (SELECT name FROM secret GROUP BY 1) s ON o.status = s.name'],
      ['an IN subquery', 'SELECT status, MEASURE(count) FROM orders WHERE status IN (SELECT name FROM secret GROUP BY 1) GROUP BY 1'],
      ['a union', 'SELECT status FROM orders GROUP BY 1 UNION ALL SELECT name FROM secret GROUP BY 1'],
      ['an ungrouped query', 'SELECT LOWER(CASE WHEN status = \'a\' THEN \'b\' ELSE status END) AS s FROM orders'],
      ['nested queries', 'SELECT LOWER(n) AS n, COUNT(*) AS c FROM (SELECT name AS n, MEASURE(total) AS t FROM secret GROUP BY 1) q WHERE t > 1 GROUP BY 1'],
      ['a comment and a literal like a marker', `/*cube:00*/ ${PUSHED.replace('\'b\'', '\'/*cube:00*/\'')}`],
    ])('runs the same queries as without the option: %s', async (_, sql) => {
      const plain = createGateway(plainApi);
      await plain.getSQLServer().init({});

      try {
        const ranBy = async (server: any) => {
          executeQuery.mockClear();
          const output = await run(sql, {}, server);
          return { output, queries: executeQuery.mock.calls.map(([query]) => JSON.stringify({ ...query, requestId: undefined, context: undefined })) };
        };
        const checked = await ranBy(gateway);

        expect(checked.queries.length).toBeGreaterThan(0);
        expect(checked).toEqual(await ranBy(plain));
      } finally {
        await plain.getSQLServer().shutdown('fast');
      }
    });

    test('sql4sql answers as without the option', async () => {
      const plain = createGateway(plainApi);
      await plain.getSQLServer().init({});

      try {
        const query = 'SELECT status FROM orders GROUP BY 1 UNION ALL SELECT name FROM secret GROUP BY 1';
        const answers = await Promise.all([gateway, plain].map(server => call(server, 'sql4sql', {}, { query, disablePostProcessing: true })));

        expect(answers[0].json).toContain('t_secret');
        expect(answers[0]).toEqual(answers[1]);
      } finally {
        await plain.getSQLServer().shutdown('fast');
      }
    });

    test.each([
      ['getSqlFilters', {}], ['modifySqlFilters', { set: [] }], ['sql4sql', {}],
    ])('%s refuses SQL on a refused cube with the message and the code', async (method, props) => {
      const query = 'SELECT MEASURE(total) FROM secret';

      const refused = await call(gateway, method, LIMITED, { query, disablePostProcessing: false, ...props });
      expect(refused).toMatchObject({ status: 403, message: { error: REFUSAL.message, code: REFUSAL.code } });

      const allowed = await call(gateway, method, {}, { query, disablePostProcessing: false, ...props });
      expect(allowed.status).toBeUndefined();
    });
  });
});
