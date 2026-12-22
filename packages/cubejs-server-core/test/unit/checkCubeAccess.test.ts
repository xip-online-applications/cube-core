import { createRequire } from 'module';
import type { AddressInfo } from 'net';
import { ApiGateway } from '@cubejs-backend/api-gateway';
import type { CheckCubeAccessFn } from '@cubejs-backend/api-gateway';
import { Writable } from 'stream';
import { CompilerApi } from '../../src/core/CompilerApi';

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

// `secret` is the refused cube. It is reached by a join, members, drill members, rollups, a refresh
// key, a lambda rollup, two views, a view group and the join path to `regions`.
const SHOP = `
cubes:
  - name: orders
    sql_table: t_orders
    title: Sold
    refresh_key:
      sql: SELECT MAX(at) FROM secret
    joins:
      - name: secret
        sql: "{CUBE}.secret_id = {secret}.id"
        relationship: many_to_one
      - name: customers
        sql: "{CUBE}.customer_id = {customers}.id"
        relationship: many_to_one
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: status
        sql: status
        type: string
      - name: at
        sql: at
        type: time
      - name: secret_name
        sql: "{secret.name}"
        type: string
      - name: hidden_kind
        case:
          when:
            - sql: "{secret.name} = 'a'"
              label: A
          else:
            label: B
        type: string
      - name: region_name
        sql: "{regions.name}"
        type: string
      - name: customer_name
        sql: "{customers.name}"
        type: string
    segments:
      - name: open
        sql: "{CUBE}.status = 'open'"
      - name: secret_only
        sql: "{secret.name} IS NOT NULL"
    measures:
      - name: count
        type: count
        drill_members: [CUBE.status, secret.name, CUBE.secret_name]
      - name: secret_total
        sql: "{secret.total} / {CUBE.count}"
        type: number
    hierarchies:
      - name: place
        levels: [status, secret_name]
      - name: hidden_place
        levels: [secret_name]
    pre_aggregations:
      - name: plain
        dimensions: [CUBE.status]
        measures: [CUBE.count]
      - name: wide
        dimensions: [CUBE.status, secret.name]
        measures: [CUBE.count]
      - name: calculated
        dimensions: [CUBE.region_name]
        measures: [CUBE.count]
      - name: refreshed
        dimensions: [CUBE.id]
        measures: [CUBE.count]
        refresh_key:
          sql: SELECT MAX(at) FROM secret
  - name: customers
    sql_table: t_customers
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
    measures:
      - name: count
        type: count
  - name: secret
    sql_table: t_secret
    joins:
      - name: regions
        sql: "{CUBE}.region_id = {regions}.id"
        relationship: many_to_one
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
    measures:
      - name: total
        sql: total
        type: sum
    pre_aggregations:
      - name: main
        dimensions: [CUBE.name]
        measures: [CUBE.total]
  - name: regions
    sql_table: t_regions
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
views:
  - name: open_view
    cubes:
      - join_path: orders
        includes: [count, status]
  - name: secret_view
    cubes:
      - join_path: secret
        includes: '*'
  - name: mixed_view
    cubes:
      - join_path: orders
        includes: [count, status]
      - join_path: orders.secret
        prefix: true
        includes: [name]
view_groups:
  - name: all_views
    includes:
      - open_view
      - mixed_view
      - name: nested
        includes: [secret_view]
  - name: hidden_views
    views: [secret_view]
`;

const REFUSAL = { code: 'DATASET_ACCESS_DENIED', message: "You don't have access to this data." };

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
    { logger: () => {}, sqlCache: true, ...options } // eslint-disable-line @typescript-eslint/no-empty-function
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

  describe('pre-aggregations', () => {
    const refreshScheduler = {
      preAggregationsWithRefreshSql: jest.fn(async (_: any, { preAggregations }: any) => {
        const infos = await compilerApi.preAggregations();
        return infos.filter(({ id }) => preAggregations.some((p: any) => p.id === id));
      }),
      preAggregationPartitions: jest.fn(async (): Promise<any[]> => []),
      buildPreAggregations: jest.fn(async () => true),
      postBuildJobs: jest.fn(async () => ['token']),
      getBuildJobsStatus: jest.fn(async (): Promise<any[]> => []),
      getCachedBuildJobs: jest.fn(async (_: any, tokens: string[]) => tokens.map(token => ({
        token,
        job: { preagg: token, context: { securityContext: {} }, status: 'done', target: `t_${token}`, dataSource: 'default' },
      }))),
    };

    const gatewayWithScheduler = (api: CompilerApi, options: object) => Object.assign(
      createGateway(api, {
        ...options,
        refreshScheduler: () => refreshScheduler,
        contextToApiScopes: async () => ['jobs'],
      }), { event: jest.fn() }
    );

    const limitedGateway = () => gatewayWithScheduler(compilerApi, { checkCubeAccess: refuseListed });

    const jobs = async (gateway: any, body: object, securityContext: object = LIMITED) => {
      const json = jest.fn();
      const status = jest.fn();
      await gateway.preAggregationsJobs(
        { body, context: contextOf(securityContext), header: (): undefined => undefined }, { json, status }
      );
      return { message: json.mock.calls[0][0], status: status.mock.calls[0]?.[0] };
    };

    beforeEach(() => Object.values(refreshScheduler).forEach(fn => fn.mockClear()));

    test('the list leaves out those that use a refused cube', async () => {
      const { message, json } = await call(limitedGateway(), 'getPreAggregations', LIMITED);

      expect(message.preAggregations.map((p: any) => p.id)).toEqual(['orders.plain']);
      expect(json).not.toMatch(NAMES_SECRET);
      expect(refuseListed).toHaveBeenCalledTimes(1);

      const plain = await call(gatewayWithScheduler(plainApi, {}), 'getPreAggregations', LIMITED);
      expect(plain.message.preAggregations.map((p: any) => p.id)).toEqual(
        ['orders.plain', 'orders.wide', 'orders.calculated', 'orders.refreshed', 'secret.main']
      );
    });

    const versionEntry = { content_version: 'c', structure_version: 's', table_name: 't', last_updated_at: 1 };
    const endpoints: [string, (id: string) => object][] = [
      ['getPreAggregationPartitions', id => ({ preAggregations: [{ id: 'orders.plain' }, { id }] })],
      ['getPreAggregationPreview', id => ({ preAggregationId: id, timezone: 'UTC', versionEntry })],
      ['buildPreAggregations', id => ({ preAggregations: [{ id: 'orders.plain' }, { id }] })],
    ];

    test.each(endpoints.flatMap(([method, query]) => (
      ['secret.main', 'orders.wide', 'orders.calculated', 'orders.refreshed'].map(id => [method, id, query(id)] as const)
    )))('%s refuses %s', async (method, _, query) => {
      const { message, status } = await call(limitedGateway(), method, LIMITED, { query });

      expect(status).toBe(403);
      expect(message).toMatchObject({ error: REFUSAL.message, code: REFUSAL.code });
      expect(refreshScheduler.preAggregationPartitions).not.toHaveBeenCalled();
      expect(refreshScheduler.buildPreAggregations).not.toHaveBeenCalled();
    });

    test('buildPreAggregations runs an allowed one', async () => {
      const { message } = await call(limitedGateway(), 'buildPreAggregations', LIMITED, { query: { preAggregations: [{ id: 'orders.plain' }] } });

      expect(message).toEqual({ result: true });
    });

    test('an empty list of ids means all, so it is refused', async () => {
      const { status } = await call(limitedGateway(), 'buildPreAggregations', LIMITED, { query: { preAggregations: [] } });

      expect(status).toBe(403);
    });

    test.each([
      ['by id', { preAggregations: ['orders.wide'] }],
      ['by cube', { cubes: ['secret'] }],
      ['by naming none', {}],
    ])('a job is refused when it selects a refused one %s', async (_, selector) => {
      for (const dryRun of [false, true]) {
        const { message, status } = await jobs(limitedGateway(), {
          action: 'post', selector: { contexts: [{ securityContext: {} }], timezones: ['UTC'], dryRun, ...selector },
        });

        expect(status).toBe(403);
        expect(message).toMatchObject({ code: REFUSAL.code });
      }
      expect(refreshScheduler.postBuildJobs).not.toHaveBeenCalled();
      expect(refreshScheduler.getBuildJobsStatus).not.toHaveBeenCalled();
    });

    test('a job on an allowed one is posted, and its status can be read', async () => {
      const selector = { contexts: [{ securityContext: {} }], timezones: ['UTC'], preAggregations: ['orders.plain'] };

      expect((await jobs(limitedGateway(), { action: 'post', selector })).message).toEqual(['token']);
      expect((await jobs(limitedGateway(), { action: 'get', tokens: ['orders.plain'] })).message).toEqual([
        expect.objectContaining({ token: 'orders.plain', status: 'done' }),
      ]);
    });

    test('the status of a job on a refused one is refused', async () => {
      const { message, status } = await jobs(limitedGateway(), { action: 'get', tokens: ['orders.plain', 'orders.wide'] });

      expect(status).toBe(403);
      expect(message).toMatchObject({ code: REFUSAL.code });
    });

    test('the queue and cancelled queries show no SQL of a refused one', async () => {
      const items = ['orders.plain', 'orders.wide'].map(id => ({ queryKey: `key ${id}`, query: { preAggregation: { preAggregationId: id } } }));
      const gateway = limitedGateway();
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

  describe('SQL API with the native layer', () => {
    let gateway: any;

    beforeAll(async () => {
      gateway = createGateway(compilerApi, { checkCubeAccess: refuseListed });
      await gateway.getSQLServer().init({});
    });

    afterAll(() => gateway.getSQLServer().shutdown('fast'));

    const run = async (sql: string, securityContext: object) => {
      let output = '';
      const stream: any = new Writable({
        write(chunk, _, callback) {
          output += chunk;
          callback();
        },
      });
      await gateway.getSQLServer().execSql(sql, stream, securityContext).catch((e: any) => {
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
