import { createRequire } from 'module';
import { createServer } from 'net';
import type { AddressInfo, Server } from 'net';
import { Writable } from 'stream';
import { BaseDriver } from '@cubejs-backend/query-orchestrator';
import type { CheckCubeAccessFn } from '@cubejs-backend/api-gateway';
import { CubejsServerCore } from '../../src';
import { REFUSAL, SHOP } from './cubeAccessShop';

const { Client } = createRequire(require.resolve('@cubejs-backend/native'))('pg');
const ofGateway = createRequire(require.resolve('@cubejs-backend/api-gateway'));
const express = ofGateway('express');
const jwt = ofGateway('jsonwebtoken');

// The driver stands in for one database, not for Cube Store
const MODEL = SHOP.replace(/( +)- name: (plain|inherited|wide|calculated|refreshed|main)\n/g, '$&$1  external: false\n');

const NAMES_SECRET = /secret|hidden|mixed_view/i;

class ShopDriver extends BaseDriver {
  public ran: string[] = [];

  private readonly tables: string[] = [];

  public async testConnection() {
    // Nothing to connect to
  }

  public readOnly() {
    return false;
  }

  public async query(sql: string): Promise<any[]> {
    // Those of refresh keys also run in the background, for an earlier query
    if (!/refresh_key/.test(sql)) {
      this.ran.push(sql);
    }
    if (/count\(\*\) "orders__count"|sum\("orders__count"\) "orders__count"/.test(sql) && !/ x\b|"c"/.test(sql)) {
      return [{ orders__count: 1 }];
    }
    if (/secret_main/.test(sql)) {
      return [{ secret__total: 1 }];
    }
    return /MAX\(at\)|refresh_key/i.test(sql) ? [{ refresh_key: 'KEY' }] : [{ c: 1, x: 'row' }];
  }

  public async createSchemaIfNotExists() {
    // Tables live in memory
  }

  public async loadPreAggregationIntoTable(table: string, sql: string): Promise<unknown[]> {
    this.ran.push(sql);
    this.tables.push(table.split('.').pop()!);
    return [];
  }

  public async getTablesQuery() {
    return this.tables.map(name => ({ table_name: name })) as any;
  }

  public async dropTable() {
    // Kept, as nothing reads the list afterwards
  }

  public async tableColumnTypes() {
    return [{ name: 'x', type: 'text' }];
  }
}

const freePort = () => new Promise<number>(resolve => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(port));
  });
});

/** The gateway, scheduler, orchestrator, native layer and Postgres port of a server; only the database is a fake. */
describe('checkCubeAccess with a server', () => {
  const LIMITED = { refused: ['secret'] };
  const REFUSED_ALL = { refused: ['orders', 'customers', 'secret', 'regions', 'open_view', 'secret_view', 'mixed_view'] };
  const versionEntry = { content_version: 'c', structure_version: 's', table_name: 't', last_updated_at: 1 };

  let driver: ShopDriver;
  let core: any;
  let gateway: any;
  let server: Server;
  let pgPort: number;
  // What users of the Postgres port are refused; the others have it in their security context
  let refusedOnPort: string[];
  let logged: string;

  const models = new Map<string, { content: string, version: string }>();
  // Compiles that started, and what they wait for
  let compiles: string[] = [];
  let gate = Promise.resolve();
  // An app for the port and for each tenant, so that replacing the model of one leaves the others
  const appOf = ({ securityContext }: any): string => securityContext?.tenant || (securityContext?.port ? 'port' : 'main');
  const modelOf = (context: any) => models.get(appOf(context)) || { content: MODEL, version: `first of ${appOf(context)}` };

  const check: jest.Mock<ReturnType<CheckCubeAccessFn>, Parameters<CheckCubeAccessFn>> = jest.fn();
  const refuseListed: CheckCubeAccessFn = async (cubes, { securityContext }: any) => {
    const list = securityContext?.port ? refusedOnPort : securityContext?.refused || [];
    const refused = cubes.filter(cube => list.includes(cube));
    return refused.length ? { cubes: refused, ...REFUSAL } : null;
  };

  beforeAll(async () => {
    process.env.CUBEJS_CACHE_AND_QUEUE_DRIVER = 'memory';
    process.env.CUBEJS_DB_TYPE = 'postgres';
    process.env.CUBEJS_PRE_AGGREGATIONS_BUILDER = 'true';
    process.env.CUBEJS_COMPILER_BACKGROUND_RECOMPILE = 'true';
    driver = new ShopDriver();
    pgPort = await freePort();
    core = new CubejsServerCore({
      apiSecret: 'secret',
      driverFactory: () => driver,
      contextToAppId: appOf,
      schemaVersion: (context: any) => modelOf(context).version,
      repositoryFactory: (context: any) => ({
        localPath: () => '/mock/path',
        dataSchemaFiles: async () => [{ fileName: 'model.yml', content: modelOf(context).content }],
        versionedDataSchemaFiles: async () => {
          const { content, version } = modelOf(context);
          compiles.push(version);
          await gate;
          return { files: [{ fileName: 'model.yml', content }], version };
        },
      }),
      logger: (message: string, params: any) => {
        logged += `${message} ${JSON.stringify(params)}\n`;
      },
      checkCubeAccess: check,
      contextToApiScopes: async () => ['graphql', 'meta', 'data', 'sql', 'jobs'],
      scheduledRefreshTimer: false,
      telemetry: false,
      devServer: false,
    } as any);
    gateway = core.apiGateway();
    const app = express();
    app.use(express.json());
    await core.initApp(app);
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    await gateway.getSQLServer().init({
      pgSqlPort: pgPort,
      checkSqlAuth: async () => ({ password: 'password', securityContext: { port: true } }),
    });
  }, 60000);

  afterAll(async () => {
    await gateway.getSQLServer().shutdown('fast');
    await new Promise(resolve => server.close(resolve));
    delete process.env.CUBEJS_CACHE_AND_QUEUE_DRIVER;
    delete process.env.CUBEJS_DB_TYPE;
    delete process.env.CUBEJS_PRE_AGGREGATIONS_BUILDER;
    delete process.env.CUBEJS_COMPILER_BACKGROUND_RECOMPILE;
  });

  beforeEach(() => {
    check.mockReset().mockImplementation(refuseListed);
    refusedOnPort = [];
    logged = '';
    driver.ran = [];
    compiles = [];
  });

  /** Until the model of the app that serves this security context is the newest */
  const settled = async (securityContext: object) => {
    const api = await core.getCompilerApi({ securityContext });
    await api.getCompilers();
    await api.pendingCompilers;
    await new Promise(resolve => {
      setImmediate(resolve);
    });
  };

  const contextOf = (securityContext: object) => ({ requestId: 'request-1', securityContext });

  const call = async (method: string, securityContext: object, props: object = {}) => {
    const res = jest.fn();
    await gateway[method]({ ...props, context: contextOf(securityContext), res });
    const [message, extra] = res.mock.calls[0];
    return { message, status: extra?.status, json: JSON.stringify(message) };
  };

  const jobs = async (body: object, securityContext: object = LIMITED) => {
    const json = jest.fn();
    const status = jest.fn();
    await gateway.preAggregationsJobs(
      { body, context: contextOf(securityContext), header: (): undefined => undefined }, { json, status }
    );
    return { message: json.mock.calls[0][0], status: status.mock.calls[0]?.[0] };
  };

  /** The versions the option was asked about, with the cubes */
  const askedOf = () => check.mock.calls.map(([cubes, , { modelVersion }]: any) => [modelVersion, [...cubes].sort()]);

  /** The same, of the questions about SQL that was planned before */
  const plannedOf = () => askedOf().filter((_, i) => check.mock.calls[i][2].isPlannedSql === true);
  const unplannedOf = () => askedOf().filter((_, i) => !('isPlannedSql' in check.mock.calls[i][2]));

  const idsOf = (infos: any[]) => infos.map(({ id }) => id);

  describe('pre-aggregations', () => {
    test('the list leaves out those that use a refused cube', async () => {
      const { message, json } = await call('getPreAggregations', LIMITED);

      expect(idsOf(message.preAggregations)).toEqual(['orders.plain']);
      expect(json).not.toMatch(NAMES_SECRET);
      expect(check).toHaveBeenCalledTimes(1);
      expect(idsOf((await call('getPreAggregations', {})).message.preAggregations)).toHaveLength(6);
    });

    test.each([{}, { metaOnly: true }, { cacheOnly: true }])('the list is empty for who may see none, with %j', async (props) => {
      expect((await call('getPreAggregations', REFUSED_ALL, props)).message).toEqual({ preAggregations: [] });
    });

    test('partitions of an allowed one name no refused cube', async () => {
      const { message, json } = await call('getPreAggregationPartitions', LIMITED, { query: { preAggregations: [{ id: 'orders.plain' }] } });

      expect(message.preAggregationPartitions).toHaveLength(1);
      expect(message.preAggregationPartitions[0].partitions).toHaveLength(1);
      expect(json).not.toMatch(NAMES_SECRET);
    });

    const UNKNOWN = ['__proto__', 'constructor', 'orders.nope', 'secret.nope', 'nope'];
    const endpoints: [string, (id: string) => object][] = [
      ['getPreAggregationPartitions', id => ({ preAggregations: [{ id }] })],
      ['getPreAggregationPreview', id => ({ preAggregationId: id, timezone: 'UTC', versionEntry })],
      ['buildPreAggregations', id => ({ preAggregations: [{ id }] })],
    ];

    test.each(endpoints)('%s refuses unknown ids like those of a refused cube', async (method, query) => {
      const refused = await call(method, LIMITED, { query: query('secret.main') });

      expect(refused).toMatchObject({ status: 403, message: { error: REFUSAL.message, code: REFUSAL.code } });
      // The last one has a refresh key of its cube, which reads the refused one

      for (const id of [...UNKNOWN, 'orders.wide', 'orders.calculated', 'orders.refreshed', 'orders.inherited']) {
        expect([id, await call(method, LIMITED, { query: query(id) })]).toEqual([id, refused]);
      }
      expect(driver.ran).toEqual([]);
    });

    test.each(endpoints)('%s refuses unknown ids also to who may use every cube', async (method, query) => {
      for (const id of UNKNOWN) {
        const { status } = await call(method, {}, { query: query(id) });
        expect([id, status]).toEqual([id, 403]);
      }
      expect(driver.ran).toEqual([]);
    });

    test('an allowed one is built, and its preview read', async () => {
      const query = { preAggregations: [{ id: 'orders.plain' }] };
      expect((await call('buildPreAggregations', LIMITED, { query })).message).toEqual({ result: true });

      const { message } = await call('getPreAggregationPartitions', LIMITED, { query });
      const { status } = await call('getPreAggregationPreview', LIMITED, {
        query: {
          preAggregationId: 'orders.plain',
          timezone: 'UTC',
          versionEntry: { ...versionEntry, table_name: message.preAggregationPartitions[0].partitions[0].tableName },
        },
      });
      expect(status).toBeUndefined();
    });

    test('an empty list of ids means all, so it is refused', async () => {
      expect((await call('buildPreAggregations', LIMITED, { query: { preAggregations: [] } })).status).toBe(403);
      expect((await call('getPreAggregationPartitions', LIMITED, { query: { preAggregations: [] } })).status).toBe(403);
      expect((await call('getPreAggregationPartitions', {}, { query: { preAggregations: [] } })).message.preAggregationPartitions).toHaveLength(6);
    });

    const jobOn = (selector: object) => ({
      action: 'post', selector: { contexts: [{ securityContext: {} }], timezones: ['UTC'], ...selector },
    });

    test.each([
      ['a refused id', { preAggregations: ['secret.main'] }],
      ['a refused id outside of its data source', { preAggregations: ['secret.main'], dataSources: ['other'] }],
      ['a refused cube', { cubes: ['secret'] }],
      ['all by naming none', {}],
      ['the id __proto__', { preAggregations: ['__proto__'] }],
      ['an unknown id', { preAggregations: ['orders.nope'] }],
      ['an unknown id with an allowed one', { preAggregations: ['orders.plain', 'secret.nope'] }],
      ['an unknown cube', { cubes: ['nope'] }],
    ])('a job on %s is refused', async (_, selector) => {
      for (const dryRun of [false, true]) {
        expect(await jobs(jobOn({ dryRun, ...selector }))).toMatchObject({
          status: 403, message: { error: REFUSAL.message, code: REFUSAL.code },
        });
      }
      expect(driver.ran).toEqual([]);
    });

    test('a job on an allowed one is posted, and its status can be read', async () => {
      const { message: tokens } = await jobs(jobOn({ preAggregations: ['orders.plain'] }));
      expect(tokens).toHaveLength(1);

      const { message } = await jobs({ action: 'get', tokens });
      expect(message).toEqual([expect.objectContaining({ token: tokens[0], selector: expect.objectContaining({ preAggregations: ['orders.plain'] }) })]);
      expect(JSON.stringify(message)).not.toMatch(NAMES_SECRET);
      expect((await jobs({ action: 'get', tokens }, REFUSED_ALL)).status).toBe(403);
    });

    test('run-scheduled-refresh names no refused cube, also when it fails', async () => {
      const queryingOptions = { timezones: ['UTC'], concurrency: 1, workerIndices: [0] };
      const { message } = await call('runScheduledRefresh', LIMITED, { queryingOptions });
      expect(JSON.stringify(message)).not.toMatch(NAMES_SECRET);

      const query = jest.spyOn(driver, 'query').mockRejectedValue(new Error('relation "t_secret" does not exist'));

      try {
        const failed = await call('runScheduledRefresh', LIMITED, { queryingOptions: { ...queryingOptions, timezones: ['Europe/Paris'] } });
        expect(failed.json).not.toMatch(NAMES_SECRET);
      } finally {
        query.mockRestore();
      }
    });
  });

  const JOIN = 'SELECT o.status, MEASURE(o.count) FROM orders o INNER JOIN (SELECT name FROM secret GROUP BY 1) s ON o.status = s.name GROUP BY 1';
  const SHAPES = [
    ['a join', JOIN],
    ['an IN subquery', 'SELECT status, MEASURE(count) FROM orders WHERE status IN (SELECT name FROM secret GROUP BY 1) GROUP BY 1'],
    ['a union', 'SELECT status FROM orders GROUP BY 1 UNION ALL SELECT name FROM secret GROUP BY 1'],
    ['a cube alone', 'SELECT MEASURE(total) FROM secret'],
  ];

  describe('/v1/cubesql', () => {
    const cubesql = async (query: string, securityContext: object) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/cubejs-api/v1/cubesql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: jwt.sign(securityContext, 'secret') },
        body: JSON.stringify({ query }),
      });
      const text = await response.text();
      return { status: response.status, text, rows: text.split('\n').filter(line => line.startsWith('{"data"')) };
    };

    test.each([
      ...SHAPES,
      ['a view that includes it', 'SELECT LOWER(CASE WHEN status = \'a\' THEN \'b\' ELSE status END), MEASURE(count) FROM mixed_view GROUP BY 1'],
    ])('answers with the refusal when the SQL names a hidden cube in %s', async (_, sql) => {
      const { status, text } = await cubesql(sql, LIMITED);

      expect(status).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ error: REFUSAL.message, code: REFUSAL.code });
      expect(driver.ran).toEqual([]);

      const allowed = await cubesql(sql, {});
      expect(allowed.status).toBe(200);
      expect(allowed.rows.length).toBeGreaterThan(0);
    });

    test('keeps other errors as they are', async () => {
      const { status, text } = await cubesql('SELECT nope FROM orders', LIMITED);

      expect(status).toBe(200);
      expect(JSON.parse(text).error).toContain('nope');
    });

    test('gives no data when the option throws', async () => {
      check.mockRejectedValue(new Error('rules down'));

      const { text, rows } = await cubesql('SELECT MEASURE(count) FROM orders', {});

      expect(JSON.parse(text).error).toBeTruthy();
      expect(rows).toEqual([]);
      expect(driver.ran).toEqual([]);
    });

    test.each(['EXPLAIN', 'EXPLAIN ANALYZE'])('%s shows the SQL without its markers', async (explain) => {
      const { text } = await cubesql(`${explain} ${JOIN}`, {});

      expect(text).toContain('INNER JOIN');
      expect(text).not.toContain('/*');
    });
  });

  describe('Postgres port', () => {
    /** Sends messages of the extended protocol one by one, which the client itself doesn't. */
    const connect = async () => {
      const client = new Client({ host: '127.0.0.1', port: pgPort, user: 'user', password: 'password', database: 'db' });
      await client.connect();
      const { connection } = client;
      const events = ['parseComplete', 'bindComplete', 'errorMessage', 'dataRow', 'commandComplete', 'readyForQuery', 'portalSuspended', 'rowDescription'];
      events.forEach(event => connection.removeAllListeners(event));
      const seen = { rows: 0, error: undefined as string | undefined };
      connection.on('dataRow', () => {
        seen.rows += 1;
      });
      connection.on('errorMessage', (e: any) => {
        seen.error = e.message;
      });
      const until = (...names: string[]) => new Promise<void>(resolve => {
        const done = () => {
          names.forEach(name => connection.removeListener(name, done));
          resolve();
        };
        names.forEach(name => connection.once(name, done));
      });

      return {
        bind: async (text: string) => {
          connection.parse({ name: '', text });
          connection.bind({ portal: 'portal', statement: '', values: [] });
          const bound = until('bindComplete', 'errorMessage');
          connection.flush();
          await bound;
        },
        execute: async () => {
          Object.assign(seen, { rows: 0, error: undefined });
          connection.execute({ portal: 'portal', rows: 0 });
          const executed = until('readyForQuery');
          // The server sends an error only with the answer to this
          connection.sync();
          await executed;
          return { ...seen };
        },
        close: () => client.end(),
      };
    };

    test.each(SHAPES)('a portal with %s follows the access at the time it runs', async (_, sql) => {
      const session = await connect();

      try {
        await session.bind(sql);
        refusedOnPort = ['secret'];
        const refused = await session.execute();

        expect(refused.rows).toBe(0);
        expect(refused.error).toContain(REFUSAL.message);
        expect(driver.ran).toEqual([]);
      } finally {
        await session.close();
      }

      const restored = await connect();

      try {
        refusedOnPort = [];
        await restored.bind(sql);
        const { rows, error } = await restored.execute();

        expect(error).toBeUndefined();
        expect(rows).toBeGreaterThan(0);
        expect(driver.ran.join('\n')).not.toContain('/*');
      } finally {
        await restored.close();
      }
    });

    test.each([
      ['pushed down', JOIN, 2],
      ['alone', 'SELECT MEASURE(total) FROM secret', 1],
    ])('SQL of an older model is checked with the version of that model, %s', async (_, sql, count) => {
      const session = await connect();
      const old = modelOf({ securityContext: { port: true } });

      try {
        await session.bind(sql);
        models.set('port', { content: MODEL.replace(/t_customers/g, 't_customers_b'), version: `after ${old.version}` });
        await settled({ port: true });
        check.mockClear();
        const { error, rows } = await session.execute();

        expect(error).toBeUndefined();
        expect(rows).toBeGreaterThan(0);
        const asked = askedOf();
        expect(asked).toHaveLength(count);
        expect(asked).toContainEqual([`after ${old.version}`, [count === 2 ? 'orders' : 'secret']]);
        if (count === 2) {
          expect(asked).toContainEqual([old.version, ['orders', 'secret']]);
        }
        expect(driver.ran.join('\n')).not.toContain('/*');
      } finally {
        await session.close();
      }
    });

    test.each([
      ['a changed model', true],
      ['the same model', false],
    ])('only SQL that was planned before is called planned, with %s', async (_, isChanged) => {
      const session = await connect();
      const old = modelOf({ securityContext: { port: true } });

      try {
        await session.bind(JOIN);
        // Planning the join takes in the SQL of the subquery, which was planned just before
        expect(plannedOf()).toEqual([[old.version, ['secret']]]);
        expect(unplannedOf()).toContainEqual([old.version, ['orders']]);

        if (isChanged) {
          models.set('port', { ...old, version: `changed ${old.version}` });
          await settled({ port: true });
        }
        check.mockClear();
        expect((await session.execute()).error).toBeUndefined();

        expect(plannedOf()).toEqual([[old.version, ['orders', 'secret']]]);
        expect(unplannedOf()).toEqual([[isChanged ? `changed ${old.version}` : old.version, ['orders']]]);
      } finally {
        await session.close();
      }
    });

    // It is planned anew, so the cube isn't there any more
    test('a cursor follows the access at the time of its first fetch', async () => {
      const client = new Client({ host: '127.0.0.1', port: pgPort, user: 'user', password: 'password', database: 'db' });
      await client.connect();

      try {
        await client.query('BEGIN');
        await client.query(`DECLARE cur CURSOR WITH HOLD FOR ${JOIN}`);
        refusedOnPort = ['secret'];

        await expect(client.query('FETCH 5 FROM cur')).rejects.toThrow(/not found/);
        expect(driver.ran).toEqual([]);
      } finally {
        await client.end();
      }
    });
  });

  describe('the version of the model', () => {
    test('is that of each tenant', async () => {
      for (const tenant of ['one', 'two', 'one']) {
        check.mockClear();
        await call('load', { tenant }, { query: { measures: ['orders.count'] } });
        await call('meta', { tenant });
        await call('getPreAggregations', { tenant });

        expect(askedOf().map(([version]) => version)).toEqual(Array(3).fill(`first of ${tenant}`));
      }
    });

    test('is asked for once per model of the jobs, and a refusal in any refuses all', async () => {
      const body = {
        action: 'post',
        selector: {
          contexts: ['one', 'two', 'one'].map(tenant => ({ securityContext: { tenant } })), timezones: ['UTC'], preAggregations: ['orders.plain'],
        },
      };
      const { message: tokens } = await jobs(body, { tenant: 'one' });
      expect(tokens).toHaveLength(3);
      await jobs({ action: 'get', tokens }, { tenant: 'one' });
      const versions = askedOf().map(([version]) => version);
      expect(versions.sort()).toEqual(['first of one', 'first of one', 'first of two', 'first of two']);

      check.mockImplementation(async (cubes, _, { modelVersion }: any) => (
        modelVersion === 'first of two' ? { cubes: ['orders'], ...REFUSAL } : null
      ));
      expect((await jobs(body, { tenant: 'one' })).status).toBe(403);
      expect((await jobs({ action: 'get', tokens }, { tenant: 'one' })).status).toBe(403);
    });

    test('of SQL that /v1/cubesql planned before a change is called planned', async () => {
      const securityContext = { tenant: 'one' };
      await settled(securityContext);
      const old = modelOf({ securityContext });
      const next = { ...old, version: `changed ${old.version}` };
      check.mockImplementation(async (cubes) => {
        // While the first part is planned
        if (cubes.length < 3 && modelOf({ securityContext }).version === old.version) {
          models.set('one', next);
          await settled(securityContext);
        }
        return null;
      });
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/cubejs-api/v1/cubesql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: jwt.sign(securityContext, 'secret') },
        body: JSON.stringify({ query: JOIN }),
      });

      expect(await response.text()).not.toContain('error');
      expect(plannedOf().map(([version]) => version)).toContain(old.version);
      // The load of the query itself
      expect(unplannedOf().pop()).toEqual([next.version, ['orders']]);
    });

    test('is not called planned for what is not SQL of before', async () => {
      const query = { measures: ['orders.count'] };

      for (const [method, props] of [
        ['load', { query }], ['meta', {}], ['metaExtended', {}], ['dryRun', { query }], ['sql', { query }], ['getPreAggregations', {}],
        ['subscribe', { query, apiType: 'ws', subscribe: async (): Promise<void> => undefined, subscriptionState: async (): Promise<null> => null }],
        ['sql4sql', { query: 'SELECT MEASURE(count) FROM orders', disablePostProcessing: false }],
      ] as [string, object][]) {
        check.mockClear();
        await call(method, {}, props);

        expect(check).toHaveBeenCalled();
        check.mock.calls.forEach(([, , options]) => expect(options).not.toHaveProperty('isPlannedSql'));
      }
    });

    test('is not in an answer or a log line', async () => {
      const answers = [
        await call('meta', LIMITED, { includeCompilerId: true }),
        await call('sql', LIMITED, { query: { measures: ['secret.total'] } }),
        await call('sql4sql', {}, { query: JOIN, disablePostProcessing: false }),
      ];

      expect(check).toHaveBeenCalled();
      expect(answers.map(({ json }) => json).join()).not.toContain('first of');
      expect(logged).not.toContain('modelVersion');
    });
  });

  test('EXPLAIN on the Postgres port shows markers that tell nothing', async () => {
    const client = new Client({ host: '127.0.0.1', port: pgPort, user: 'user', password: 'password', database: 'db' });
    await client.connect();

    try {
      const text = JSON.stringify((await client.query(`EXPLAIN ${JOIN}`)).rows);
      const markers = [...text.matchAll(/\/\*[0-9a-f]{32}:([0-9a-f]*)\*\//g)].map(([, hex]) => Buffer.from(hex, 'hex').toString());

      expect(markers.length).toBeGreaterThan(0);
      expect(markers.join()).not.toMatch(/orders|secret|first of|after/);
    } finally {
      await client.end();
    }
  });

  describe('an option that answers "Continue wait" for an old model', () => {
    const WAIT = 'Continue wait';
    const COUNT = { measures: ['orders.count'] };
    let release: () => void;
    let changes = 0;

    /** Replaces the model of the app, for which the option has no answer any more, with a compile until `release`. */
    const change = async (securityContext: object, message = WAIT) => {
      await settled(securityContext);
      const old = modelOf({ securityContext }).version;
      changes += 1;
      const version = `change ${changes}`;
      models.set(appOf({ securityContext }), { content: MODEL.replace(/t_customers/g, `t_customers_${changes}`), version });
      check.mockImplementation(async (cubes, context, options: any) => {
        if (options.modelVersion === old) {
          throw Object.assign(new Error(message), { error: WAIT });
        }
        return refuseListed(cubes, context, options);
      });
      gate = new Promise<void>(resolve => {
        release = resolve;
      });
      compiles = [];
      return { old, version };
    };

    const tick = (ms = 100) => new Promise(resolve => {
      setTimeout(resolve, ms);
    });

    const versionsAsked = () => [...new Set(askedOf().map(([version]) => version))];

    afterEach(() => {
      release();
      gate = Promise.resolve();
    });

    const http = async (path: string, body: object, securityContext: object) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/cubejs-api/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: jwt.sign(securityContext, 'secret') },
        body: JSON.stringify(body),
      });
      return { status: response.status, text: await response.text() };
    };

    test.each([
      ['/v1/load', 'v1/load', { query: COUNT }],
      ['GraphQL', 'graphql', { query: '{ cube { orders { count } } }' }],
      ['/v1/cubesql', 'v1/cubesql', { query: 'SELECT MEASURE(count) FROM orders' }],
      ['/v1/cubesql on no cube', 'v1/cubesql', { query: 'SELECT 1' }],
      ['/v1/cubesql/params', 'v1/cubesql/params', { query: 'SELECT MEASURE(count) FROM orders' }],
    ])('%s waits for the new model', async (_, path, body) => {
      const securityContext = { tenant: 'one' };
      const { old, version } = await change(securityContext);
      let answered = false;
      const answer = http(path, body, securityContext).finally(() => {
        answered = true;
      });
      await tick();
      expect(answered).toBe(false);
      expect(versionsAsked()).toEqual([old]);
      release();

      const { status, text } = await answer;
      expect(status).toBe(200);
      expect(text).not.toMatch(/Continue wait|"error"/i);
      expect(versionsAsked()).toEqual([old, version]);
      expect(compiles).toEqual([version]);
    });

    test.each([
      ['getPreAggregations', {}],
      ['getPreAggregationsInQueue', {}],
      ['getPreAggregationPartitions', { query: { preAggregations: [{ id: 'orders.plain' }] } }],
      ['buildPreAggregations', { query: { preAggregations: [{ id: 'orders.plain' }] } }],
    ])('%s waits for the new model', async (method, props) => {
      const { old, version } = await change({ tenant: 'one' });
      const answer = call(method, { tenant: 'one' }, props);
      await tick();
      release();

      const { status, json } = await answer;
      expect(status).toBeUndefined();
      expect(json).not.toContain(WAIT);
      expect(versionsAsked()).toEqual([old, version]);
    });

    test('jobs over two tenants wait for the one that changes', async () => {
      await settled({ tenant: 'two' });
      const { version } = await change({ tenant: 'one' });
      const body = {
        action: 'post',
        selector: { contexts: ['one', 'two'].map(tenant => ({ securityContext: { tenant } })), timezones: ['UTC'], preAggregations: ['orders.plain'] },
      };
      const answer = jobs(body, { tenant: 'two' });
      await tick();
      release();

      const { status, message } = await answer;
      expect(status).toBe(200);
      expect(message).toHaveLength(2);
      expect(versionsAsked()).toContain(version);
    });

    test('jobs do not wait for a tenant whose model is answered', async () => {
      await settled({ tenant: 'two' });
      await change({ tenant: 'one' });
      const two = { securityContext: { tenant: 'two' } };
      const apiOf = (tenant: string) => core.getCompilerApi({ securityContext: { tenant } });
      await (await apiOf('one')).getCompilers();
      await tick();
      const releaseOne = release;
      gate = new Promise<void>(resolve => {
        release = resolve;
      });
      models.set('two', { ...modelOf(two), version: `slow of ${modelOf(two).version}` });
      await (await apiOf('two')).getCompilers();
      await tick();
      expect(compiles).toHaveLength(2);
      const selector = {
        contexts: ['one', 'two'].map(tenant => ({ securityContext: { tenant } })), timezones: ['UTC'], preAggregations: ['orders.plain'],
      };
      const answer = jobs({ action: 'post', selector }, { tenant: 'two' });
      await tick();
      releaseOne();

      expect((await answer).status).toBe(200);
      expect((await apiOf('two')).pendingCompilers).toBeDefined();
    });

    test('jobs that are refused for one tenant do not wait for another', async () => {
      await settled({ tenant: 'two' });
      const { old } = await change({ tenant: 'one' });
      const answer = check.getMockImplementation()!;
      check.mockImplementation(async (cubes, context, options: any) => (
        options.modelVersion === modelOf({ securityContext: { tenant: 'two' } }).version
          ? { cubes: ['orders'], ...REFUSAL }
          : answer(cubes, context, options)
      ));
      const selector = {
        contexts: ['one', 'two'].map(tenant => ({ securityContext: { tenant } })), timezones: ['UTC'], preAggregations: ['orders.plain'],
      };

      // While the compile is held
      expect((await jobs({ action: 'post', selector }, { tenant: 'two' })).status).toBe(403);
      expect(versionsAsked()).toContain(old);
    });

    test('another tenant does not wait', async () => {
      await settled({ tenant: 'two' });
      await change({ tenant: 'one' });
      const waiting = call('load', { tenant: 'one' }, { query: COUNT });
      await tick();

      const { json } = await call('load', { tenant: 'two' }, { query: COUNT });
      expect(json).not.toContain(WAIT);
      expect(compiles).toHaveLength(1);
      release();
      expect((await waiting).json).not.toContain(WAIT);
    });

    describe('over a websocket', () => {
      const socket = async (securityContext: object) => {
        const sent: any[] = [];
        const subscriptions = core.initSubscriptionServer(async (_: string, message: any) => {
          sent.push(message);
        });
        const send = (message: object) => subscriptions.processMessage('connection', JSON.stringify(message));
        await send({ authorization: jwt.sign(securityContext, 'secret') });
        return {
          subscriptions, send, answers: () => sent.filter(({ messageId, message }) => messageId === '1' && message),
        };
      };

      test('a subscription gets its data without asking again', async () => {
        const securityContext = { tenant: 'one' };
        const { subscriptions, send, answers } = await socket(securityContext);

        try {
          const { version } = await change(securityContext);
          const done = send({ messageId: '1', method: 'subscribe', params: { query: COUNT, queryType: 'multi' } });
          await tick();
          expect(answers()).toEqual([]);
          release();
          await done;

          expect(answers()).toHaveLength(1);
          expect(answers()[0]).toMatchObject({ status: 200 });
          expect(answers()[0].message.isWrapper).toBe(true);
          expect(versionsAsked()).toContain(version);
        } finally {
          await subscriptions.disconnect('connection');
          subscriptions.close();
        }
      });

      test('one that disconnects meanwhile leaves nothing behind', async () => {
        const securityContext = { tenant: 'one' };
        const { subscriptions, send } = await socket(securityContext);
        const set = jest.spyOn(global, 'setTimeout');
        const clear = jest.spyOn(global, 'clearTimeout');

        try {
          await change(securityContext);
          const done = send({ messageId: '1', method: 'subscribe', params: { query: COUNT } });
          await tick();
          await subscriptions.disconnect('connection');
          release();
          await done;

          const timers = set.mock.results.filter((_, i) => set.mock.calls[i][1] === 20000).map(({ value }) => value);
          expect(timers).toHaveLength(1);
          expect(clear).toHaveBeenCalledWith(timers[0]);
          expect(subscriptions.subscriptionStore.getAllSubscriptions()).toEqual([]);
          expect(subscriptions.subscribeLoads.size).toBe(0);
        } finally {
          set.mockRestore();
          clear.mockRestore();
          subscriptions.close();
        }
      });
    });

    describe('on the Postgres port', () => {
      const READABLE = 'The data model is being updated. Try again in a moment.';

      const connected = async (run: (client: any) => Promise<void>) => {
        const client = new Client({ host: '127.0.0.1', port: pgPort, user: 'user', password: 'password', database: 'db' });
        await client.connect();

        try {
          await run(client);
        } finally {
          await client.end();
        }
      };

      test.each([
        ['SELECT 1', 'SELECT 1'],
        ['a query', 'SELECT MEASURE(count) FROM orders'],
        ['a pushed-down join', JOIN],
      ])('%s waits for the new model', async (_, sql) => {
        await connected(async (client) => {
          const { old, version } = await change({ port: true }, READABLE);
          const answer = client.query(sql);
          await tick();
          release();

          expect((await answer).rows.length).toBeGreaterThan(0);
          expect(versionsAsked()).toEqual([old, version]);
          expect(compiles).toEqual([version]);
        });
      });

      test.each([
        ['SELECT 1', 'SELECT 1', 0],
        ['a query', 'SELECT MEASURE(count) FROM orders', 0],
        // The metadata is answered, and the load is not
        ['the load of a query', 'SELECT MEASURE(count) FROM orders', 1],
        ['the load of a pushed-down join', JOIN, 1],
      ])('%s shows the message of the option when there is no newer model', async (_, sql, answered) => {
        await connected(async (client) => {
          await settled({ port: true });
          check.mockImplementation(async (cubes) => {
            if (answered && cubes.length > 2) {
              return null;
            }
            throw Object.assign(new Error(READABLE), { error: WAIT });
          });
          const error = await client.query(sql).then((): undefined => undefined, (e: any) => e);

          expect(error?.message).toContain(READABLE);
          expect(error.message).not.toContain(WAIT);
          expect(driver.ran).toEqual([]);
        });
      });

      test('a query on a cube that is refused in the new model gives no data', async () => {
        await connected(async (client) => {
          const { version } = await change({ port: true });
          refusedOnPort = ['secret'];
          const answer = client.query('SELECT MEASURE(total) FROM secret').catch((e: any) => e);
          await tick();
          release();

          expect((await answer).message).toMatch(/not found/);
          expect(versionsAsked()).toContain(version);
          expect(driver.ran).toEqual([]);
        });
      });
    });
  });

  test('no marker is logged', async () => {
    for (const [, sql] of SHAPES) {
      await call('sql4sql', {}, { query: sql, disablePostProcessing: false });
      const output = new Writable({ write: (_chunk, _, done) => done() });
      await gateway.getSQLServer().execSql(sql, output, {});
    }

    expect(logged).toContain('t_secret');
    expect(logged).not.toMatch(/\/\*[0-9a-f]{32}/);
  });
});
