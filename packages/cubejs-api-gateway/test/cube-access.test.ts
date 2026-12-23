import express from 'express';
import request from 'supertest';
import { DefaultEventEmitter } from '@cubejs-backend/event-emitter';
import type { Request as NativeRequest, LoadRequestMeta } from '@cubejs-backend/native';

import { ApiGateway, CheckCubeAccessFn, CubejsHandlerError, SQLServer, SubscriptionServer, UserError } from '../src';
import { markCubes, readCubeMarkers } from '../src/cube-access';
import type { ApiGatewayOptions } from '../src/types/gateway';
import type { Query } from '../src/types/query';
import { AdapterApiMock, compilerApi as compilerApiMock, DataSourceStorageMock } from './mocks';

const AUTHORIZATION = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.e30.t-IDcSemACt8x4iTMCda8Yhe3iZaWbvV5XKSTbuAn0M';
const REFUSAL = { error: "You don't have access to this data.", code: 'DATASET_ACCESS_DENIED' };

const OPEN_QUERY = { measures: ['Foo.bar'] };
const SECRET_QUERY: Query = { measures: ['Foo.bar'], filters: [{ member: 'secret.name', operator: 'set' }] };

const refuseSecret: CheckCubeAccessFn = async (cubes) => (cubes.includes('secret') ? {
  cubes: ['secret'], code: REFUSAL.code, message: REFUSAL.error,
} : null);

class TestSQLServer extends SQLServer {
  public contextByNativeReq(req: NativeRequest<LoadRequestMeta>, securityContext: any, requestId: string) {
    return super.contextByNativeReq(req, securityContext, requestId);
  }
}

async function setup(options: Partial<ApiGatewayOptions> = {}) {
  const adapterApi = new AdapterApiMock();
  const executeQuery = jest.spyOn(adapterApi, 'executeQuery');
  const streamQuery = jest.fn(async () => 'stream');
  Object.assign(adapterApi, { streamQuery });

  // Stands in for the compiled query: the cubes its members name, whatever the depth of the path
  const getQueryCubeNames = jest.fn(async (query: any): Promise<string[]> => {
    const names = JSON.stringify(query).match(/\b(Foo|orders|secret)\b/g) || [];
    return [...new Set<string>(names)];
  });
  const compilerApi: any = {
    ...await compilerApiMock({} as any),
    getQueryCubeNames,
    getGraphQLSchema: (): null => null,
    setGraphQLSchema: jest.fn(),
    pinModel: async () => ({ compilerApi, modelVersion: 'B' }),
  };
  const getSql = jest.spyOn(compilerApi, 'getSql');
  const applyRowLevelSecurity = jest.spyOn(compilerApi, 'applyRowLevelSecurity');
  const queryRewrite = jest.fn(async (query: any) => query);
  const logger = jest.fn();

  const apiGateway = new ApiGateway('secret', async () => compilerApi, async () => adapterApi, logger, new DefaultEventEmitter(), {
    standalone: true,
    dataSourceStorage: new DataSourceStorageMock(),
    basePath: '/cubejs-api',
    refreshScheduler: {},
    enforceSecurityChecks: true,
    queryRewrite,
    ...options,
  });

  const app = express();
  app.use(express.json());
  apiGateway.initApp(app);

  const expectNothingRan = () => {
    expect(executeQuery).not.toHaveBeenCalled();
    expect(streamQuery).not.toHaveBeenCalled();
    expect(getSql).not.toHaveBeenCalled();
    expect(applyRowLevelSecurity).not.toHaveBeenCalled();
    expect(queryRewrite).not.toHaveBeenCalled();
  };

  const post = (endpoint: string, body: object) => request(app)
    .post(`/cubejs-api/v1/${endpoint}`)
    .set('Authorization', AUTHORIZATION)
    .send(body);

  return {
    apiGateway, app, adapterApi, compilerApi, executeQuery, streamQuery, getQueryCubeNames, queryRewrite, logger, expectNothingRan, post,
  };
}

const context: any = { requestId: 'request-1', securityContext: { sub: 'user' } };

/** Runs a gateway method the way the SQL server does and returns what it responds with */
async function respond(run: (res: (message: any, extra?: any) => void) => Promise<unknown>) {
  const res = jest.fn();
  await run(res);
  expect(res).toHaveBeenCalledTimes(1);
  const [message, extra] = res.mock.calls[0];
  return { message, status: extra?.status };
}

describe('checkCubeAccess', () => {
  describe.each(['load', 'subscribe', 'sql', 'dry-run'])('/v1/%s', (endpoint) => {
    test.each([
      ['a query that touches a refused cube', SECRET_QUERY],
      ['a blended query with one refused part', [
        { ...OPEN_QUERY, timeDimensions: [{ dimension: 'Foo.time', granularity: 'day' }] },
        { ...SECRET_QUERY, timeDimensions: [{ dimension: 'Foo.time', granularity: 'day' }] },
      ]],
      ['a compare date range query', {
        ...SECRET_QUERY,
        timeDimensions: [{
          dimension: 'Foo.time', granularity: 'day', compareDateRange: [['2026-01-01', '2026-01-31'], ['2026-02-01', '2026-02-28']],
        }],
      }],
      ['a long member path through a refused cube', { dimensions: ['orders.secret.name'] }],
    ])('refuses %s before anything runs', async (_, query) => {
      const { post, expectNothingRan } = await setup({ checkCubeAccess: refuseSecret });

      const res = await post(endpoint, { query, queryType: 'multi' });

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject(REFUSAL);
      expect(JSON.stringify(res.body)).not.toContain('secret');
      expectNothingRan();
    });

    test('answers an allowed query as without the option', async () => {
      const plain = await setup();
      const checked = await setup({ checkCubeAccess: refuseSecret });
      const withoutRequestId = ({ body }: any) => ({ ...body, requestId: undefined });

      const expected = await plain.post(endpoint, { query: OPEN_QUERY });
      const actual = await checked.post(endpoint, { query: OPEN_QUERY });

      expect(expected.status).toBe(200);
      expect(actual.status).toBe(200);
      expect(withoutRequestId(actual)).toEqual(withoutRequestId(expected));
      expect(plain.getQueryCubeNames).not.toHaveBeenCalled();
      expect(checked.queryRewrite).toHaveBeenCalledTimes(1);
    });

    test('fails without data when the option throws', async () => {
      const { post, expectNothingRan } = await setup({
        checkCubeAccess: async () => {
          throw new Error('rules are not available');
        },
      });

      const res = await post(endpoint, { query: OPEN_QUERY });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Error: rules are not available' });
      expectNothingRan();
    });
  });

  test('refuses when the option returns neither a refusal nor null', async () => {
    const { post, expectNothingRan } = await setup({ checkCubeAccess: (async () => undefined) as any });

    const res = await post('load', { query: OPEN_QUERY });

    expect(res.status).toBe(500);
    expect(res.body.error).toContain('checkCubeAccess must return');
    expectNothingRan();
  });

  test.each(['stale-if-slow', 'stale-while-revalidate', 'must-revalidate', 'no-cache'])('refuses with cache mode %s', async (cache) => {
    const { post, expectNothingRan } = await setup({ checkCubeAccess: refuseSecret });

    expect((await post('load', { query: SECRET_QUERY, cache })).status).toBe(403);
    expectNothingRan();
  });

  test('is asked once for all queries of a request, with every cube once', async () => {
    const checkCubeAccess = jest.fn(async () => null);
    const { post } = await setup({ checkCubeAccess });
    const timeDimensions = [{ dimension: 'Foo.time', granularity: 'day' }];

    await post('sql', {
      query: [{ ...OPEN_QUERY, timeDimensions }, { ...SECRET_QUERY, timeDimensions }],
    }).expect(200);

    expect(checkCubeAccess).toHaveBeenCalledTimes(1);
    expect(checkCubeAccess).toHaveBeenCalledWith(['Foo', 'secret'], expect.objectContaining({ securityContext: expect.anything() }), { sqlApi: false, modelVersion: 'B' });
  });

  test('collects the cubes with the security context, which the data model may read', async () => {
    const { apiGateway, getQueryCubeNames } = await setup({ checkCubeAccess: refuseSecret });

    await respond(res => apiGateway.sql({ query: OPEN_QUERY, context, res }));

    expect(getQueryCubeNames).toHaveBeenCalledWith(
      expect.objectContaining({ measures: ['Foo.bar'], contextSymbols: { securityContext: { sub: 'user' } } }),
      'request-1'
    );
  });

  test('logs the refused cubes without the query', async () => {
    const { post, logger } = await setup({ checkCubeAccess: refuseSecret });

    await post('load', { query: SECRET_QUERY });

    const entries = logger.mock.calls.filter(([type]) => type === 'Cube Access Refused');
    expect(entries).toHaveLength(1);
    expect(entries[0][1]).toMatchObject({
      cubes: ['secret'], code: REFUSAL.code, sqlApi: false, securityContext: expect.anything(),
    });
    expect(entries[0][1]).not.toHaveProperty('query');
  });

  test('refuses a GraphQL query without data', async () => {
    const { app, expectNothingRan } = await setup({
      checkCubeAccess: async (cubes) => ({ cubes, code: REFUSAL.code, message: REFUSAL.error }),
    });

    const res = await request(app)
      .post('/cubejs-api/graphql')
      .set('Authorization', AUTHORIZATION)
      .send({ query: '{ cube { foo { bar } } }' });

    expect(res.body.data).toBeNull();
    expect(res.body.errors[0].message).toBe(REFUSAL.error);
    expect(res.body.errors[0].extensions).toEqual({ code: REFUSAL.code });
    expectNothingRan();
  });

  test('other GraphQL errors have no extensions', async () => {
    const { app } = await setup({
      checkCubeAccess: async () => {
        throw new Error('rules are not available');
      },
    });

    const res = await request(app)
      .post('/cubejs-api/graphql')
      .set('Authorization', AUTHORIZATION)
      .send({ query: '{ cube { foo { bar } } }' });

    expect(res.body.errors[0]).not.toHaveProperty('extensions');
  });

  test('passes on whatever code and message the option gives, over http and the websocket', async () => {
    const refusal = { error: "Access can't be checked right now.", code: 'DATASET_ACCESS_UNAVAILABLE' };
    const { apiGateway, post, expectNothingRan } = await setup({
      checkCubeAccess: async (cubes) => ({ cubes, code: refusal.code, message: refusal.error }),
    });
    const sent: any[] = [];
    const server = new SubscriptionServer(apiGateway, async (_, message) => {
      sent.push(message);
    }, (apiGateway as any).subscriptionStore, async () => ({ accepted: true }), new DefaultEventEmitter());

    const res = await post('load', { query: OPEN_QUERY });
    await server.processMessage('connection-1', JSON.stringify({ authorization: AUTHORIZATION }));
    await server.processMessage('connection-1', JSON.stringify({ messageId: '1', method: 'subscribe', params: { query: OPEN_QUERY } }));
    server.close();

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject(refusal);
    expect(sent.filter(({ message }) => message)).toEqual([
      expect.objectContaining({ messageId: '1', status: 403, message: expect.objectContaining(refusal) }),
    ]);
    expectNothingRan();
  });

  test('a websocket subscription follows the access of its caller at every run', async () => {
    let allowed = true;
    const { apiGateway, executeQuery } = await setup({
      checkCubeAccess: async (cubes, ctx, options) => (allowed ? null : refuseSecret(cubes, ctx, options)),
    });
    const sent: any[] = [];
    const server = new SubscriptionServer(apiGateway, async (_, message) => {
      sent.push(message);
    }, (apiGateway as any).subscriptionStore, async () => ({ accepted: true }), new DefaultEventEmitter());
    const send = (message: object) => server.processMessage('connection-1', JSON.stringify(message));
    const tick = async () => {
      sent.length = 0;
      await server.processSubscriptions();
      return JSON.parse(JSON.stringify(sent.filter(({ message }) => message)));
    };

    await send({ authorization: AUTHORIZATION });
    await send({ messageId: '1', method: 'subscribe', params: { query: SECRET_QUERY } });
    const [first] = JSON.parse(JSON.stringify(sent.filter(({ message }) => message)));
    expect(first.status).toBe(200);
    // The data is the same as before
    expect(await tick()).toEqual([]);
    expect(executeQuery).toHaveBeenCalledTimes(2);

    allowed = false;
    const refused = await tick();
    expect(refused).toEqual([expect.objectContaining({ messageId: '1', status: 403, message: expect.objectContaining(REFUSAL) })]);
    expect(JSON.stringify(refused)).not.toContain('secret');
    expect(executeQuery).toHaveBeenCalledTimes(2);

    allowed = true;
    const [again] = await tick();
    server.close();
    expect(again).toMatchObject({ messageId: '1', status: 200 });
    expect(again.message.data).toEqual(first.message.data);
  });

  describe('names of cubes the query did not touch', () => {
    // What the compiler returns for a query served by a rollup that also holds a refused cube
    const wideRollup = {
      sql: ['SELECT name FROM foo__wide', []],
      order: [],
      external: false,
      dataSource: 'default',
      preAggregations: [{ preAggregationId: 'Foo.wide', loadSql: ['CREATE TABLE foo__wide AS SELECT * FROM t_secret', []] }],
      lambdaQueries: { 'Foo.wide': { sqlAndParams: ['SELECT * FROM t_secret', []] } },
      canUseTransformedQuery: {
        timeDimensions: [['Foo.time', 'day']],
        granularityHierarchies: { 'Foo.time.day': ['day', 'hour'], 'secret.at.day': ['day', 'hour'] },
      },
      rollupMatchResults: [{
        name: 'Foo.wide',
        tableName: 'foo__wide',
        references: {
          allowNonStrictDateRangeMatch: true,
          measures: ['Foo.bar', 'Foo.secret.total'],
          dimensions: ['Foo.id', 'secret.name'],
          timeDimensions: [{ dimension: 'Foo.time', granularity: 'day' }, { dimension: 'secret.at', granularity: 'day' }],
          rollups: ['secret.main'],
          rollupsReferences: [{ measures: [], dimensions: ['secret.id', 'Foo.id'], timeDimensions: [] }],
          joinTree: { root: 'Foo', joins: [{ from: 'Foo', to: 'secret' }] },
        },
        canUsePreAggregation: true,
      }],
    };
    const playgroundContext = { ...context, signedWithPlaygroundAuthSecret: true };

    const withWideRollup = async (options: Partial<ApiGatewayOptions>) => {
      const all = await setup(options);
      all.compilerApi.getSql = jest.fn(async () => wideRollup);
      return all;
    };

    test('/v1/sql leaves out the SQL that builds rollups, and the members of other cubes in them', async () => {
      const { apiGateway } = await withWideRollup({ checkCubeAccess: refuseSecret });

      const { message } = await respond(res => apiGateway.sql({ query: OPEN_QUERY, context: playgroundContext, res }));

      expect(JSON.stringify(message)).not.toContain('secret');
      expect(message.sql).not.toHaveProperty('preAggregations');
      expect(message.sql.sql).toEqual(wideRollup.sql);
      expect(message.sql.rollupMatchResults).toEqual([{
        name: 'Foo.wide',
        tableName: 'foo__wide',
        references: {
          allowNonStrictDateRangeMatch: true,
          measures: ['Foo.bar'],
          dimensions: ['Foo.id'],
          timeDimensions: [{ dimension: 'Foo.time', granularity: 'day' }],
          rollups: [],
          rollupsReferences: [{ measures: [], dimensions: ['Foo.id'], timeDimensions: [] }],
        },
        canUsePreAggregation: true,
      }]);
    });

    test('/v1/dry-run lists the granularities of the time dimensions in the query only', async () => {
      const { post } = await withWideRollup({ checkCubeAccess: refuseSecret });

      const { body } = await post('dry-run', { query: OPEN_QUERY });

      expect(body.transformedQueries[0].granularityHierarchies).toEqual({ 'Foo.time.day': ['day', 'hour'] });
    });

    test.each([
      ['without the option', {}, {}, wideRollup.sql[0]],
      ['for the SQL API, which plans with it', { checkCubeAccess: refuseSecret }, { sqlApi: true }, markCubes(wideRollup.sql[0] as string, [{ cubes: ['Foo'], modelVersion: 'B' }])],
    ])('/v1/sql is whole %s', async (_, options, extraContext, sql) => {
      const { apiGateway } = await withWideRollup(options);

      const { message } = await respond(res => apiGateway.sql({ query: OPEN_QUERY, context: { ...context, ...extraContext }, res }));

      expect(message.sql).toEqual({ ...wideRollup, sql: [sql, wideRollup.sql[1]], order: {} });
    });

    test('/v1/load reports the rollups of the query, not those built for them', async () => {
      const usedPreAggregations = {
        foo__wide: { preAggregationId: 'Foo.wide', type: 'rollup', targetTableName: 'foo__wide_1' },
        secret__base: { preAggregationId: 'secret.base', type: 'originalSql', targetTableName: 'secret__base_1' },
      };

      for (const options of [{}, { checkCubeAccess: refuseSecret }] as Partial<ApiGatewayOptions>[]) {
        const { post, executeQuery } = await setup(options);
        executeQuery.mockImplementation(async () => ({ data: [{ foo__bar: 42 }], usedPreAggregations }) as any);

        const { body } = await post('load', { query: OPEN_QUERY });

        const { secret__base: hidden, ...own } = {
          foo__wide: { preAggregationId: 'Foo.wide', type: 'rollup' },
          secret__base: { preAggregationId: 'secret.base', type: 'originalSql' },
        };
        expect(body.usedPreAggregations).toEqual(options.checkCubeAccess ? own : { ...own, secret__base: hidden });
      }
    });

    test('an error of building a rollup is logged, not sent', async () => {
      const { post, adapterApi, logger } = await withWideRollup({ checkCubeAccess: refuseSecret });
      jest.spyOn(adapterApi, 'executeQuery').mockRejectedValue(new Error('relation "t_secret" does not exist'));

      const res = await post('load', { query: OPEN_QUERY });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'The query could not be run.' });
      expect(JSON.stringify(logger.mock.calls)).toContain('t_secret');
    });

    test.each([
      ['Continue wait', 200, 'Continue wait'],
      ['Error: Query execution timeout after 10 min of waiting', 400, 'Error: Query execution timeout after 10 min of waiting'],
    ])('"%s" while a rollup is built is sent unchanged', async (error, status, sent) => {
      const { post, adapterApi, logger } = await withWideRollup({ checkCubeAccess: refuseSecret });
      jest.spyOn(adapterApi, 'executeQuery').mockRejectedValue({ error });

      const res = await post('load', { query: OPEN_QUERY });

      expect(res.status).toBe(status);
      expect(res.body.error).toBe(sent);
      expect(JSON.stringify(logger.mock.calls)).not.toMatch(/Query Error Hidden|could not be run/);
    });

    test('an error of a query without rollups is sent as it is', async () => {
      const { post, adapterApi } = await setup({ checkCubeAccess: refuseSecret });
      jest.spyOn(adapterApi, 'executeQuery').mockRejectedValue({ error: 'Error: division by zero' });

      const res = await post('load', { query: OPEN_QUERY });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Error: division by zero');
    });

    test.each([
      ['names a cube of the model', "Ungrouped query requires primary keys to be present in dimensions: 'secret.id'."],
      ['names a cube without quotes', 'Measure references cube Secret that leads to row multiplication'],
      ['quotes something the caller did not send', "Can't join 'hidden'"],
    ])('a planning error that %s is replaced', async (_, text) => {
      const checkCubeAccess = jest.fn(refuseSecret);
      const { post, getQueryCubeNames, compilerApi, logger, expectNothingRan } = await setup({ checkCubeAccess });
      compilerApi.getCompilers = async () => ({ cubeEvaluator: { cubeNames: () => ['Foo', 'secret'] } });
      getQueryCubeNames.mockRejectedValue(new UserError(text));

      const res = await post('load', { query: OPEN_QUERY });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'The query could not be run.' });
      expect(JSON.stringify(logger.mock.calls)).toContain(JSON.stringify(text).slice(1, -1));
      expect(checkCubeAccess).not.toHaveBeenCalled();
      expectNothingRan();
    });

    test('a planning error about what the caller sent keeps its text', async () => {
      const { post, getQueryCubeNames, compilerApi, expectNothingRan } = await setup({ checkCubeAccess: refuseSecret });
      compilerApi.getCompilers = async () => ({ cubeEvaluator: { cubeNames: () => ['Foo', 'secret'] } });
      getQueryCubeNames.mockRejectedValue(new UserError("'typo' not found for path 'Foo.typo'"));

      const res = await post('load', { query: { measures: ['Foo.typo'] } });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("'typo' not found for path 'Foo.typo'");
      expectNothingRan();
    });

    test('an error about a filter that queryRewrite added is replaced', async () => {
      const { post, compilerApi } = await setup({
        checkCubeAccess: refuseSecret,
        queryRewrite: async (query: any) => ({ ...query, filters: [{ member: 'secret.name', operator: 'set' }] }),
      });
      compilerApi.getCompilers = async () => ({ cubeEvaluator: { cubeNames: () => ['Foo', 'secret'] } });

      for (const [text, sent] of [
        ["Can't find join path to join 'Foo', 'secret'", 'The query could not be run.'],
        ['A date range is required', 'A date range is required'],
      ]) {
        compilerApi.getSql = jest.fn().mockRejectedValue(new UserError(text));
        const res = await post('load', { query: OPEN_QUERY });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe(sent);
      }
    });

    test('any other failure to collect the cubes gives no data and no text', async () => {
      const { post, getQueryCubeNames, expectNothingRan } = await setup({ checkCubeAccess: refuseSecret });
      getQueryCubeNames.mockRejectedValue(new Error('secret is broken'));

      const res = await post('load', { query: OPEN_QUERY });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'The query could not be run.' });
      expectNothingRan();
    });
  });

  describe('SQL API', () => {
    const expression = JSON.stringify({
      cubeName: 'Foo', alias: 'expr', expr: { type: 'SqlFunction', cubeParams: ['secret'], sql: 'SUM(1)' },
    });

    test.each([
      ['plain', { query: SECRET_QUERY }],
      ['streaming', { query: SECRET_QUERY, streaming: true }],
      ['pushed down', { query: SECRET_QUERY, sqlQuery: [markCubes('SELECT 1', [{ cubes: ['Foo'] }]), []] }],
      ['pushed down and streaming', { query: SECRET_QUERY, sqlQuery: [markCubes('SELECT 1', [{ cubes: ['Foo'] }]), []], streaming: true }],
    ])('refuses a %s load', async (_, props) => {
      const { apiGateway, expectNothingRan } = await setup({ checkCubeAccess: refuseSecret });

      const { message, status } = await respond(res => apiGateway.sqlApiLoad({
        ...props, memberExpressions: true, context, res, apiType: 'sql',
      } as any));

      expect(status).toBe(403);
      expect(message).toMatchObject(REFUSAL);
      expectNothingRan();
    });

    describe('SQL that was planned earlier', () => {
      const sqlApiContext = { ...context, sqlApi: true };

      const load = async (props: object, checkCubeAccess: CheckCubeAccessFn | undefined = refuseSecret) => {
        const all = await setup({ checkCubeAccess });
        const answer = await respond(res => all.apiGateway.sqlApiLoad({
          query: OPEN_QUERY, memberExpressions: true, context: sqlApiContext, res, apiType: 'sql', ...props,
        } as any));
        return { ...all, ...answer };
      };

      test.each([
        ['its SQL', { sqlQuery: [`SELECT * FROM (${markCubes('SELECT 1', [{ cubes: ['Foo'] }])}) UNION (${markCubes('SELECT 2', [{ cubes: ['secret'] }])})`, []] }],
        ['the SQL in its query', {
          query: { ...OPEN_QUERY, subqueryJoins: [{ sql: markCubes('SELECT 2', [{ cubes: ['secret'] }]), on: '1 = 1', joinType: 'INNER', alias: 's' }] },
          sqlQuery: [markCubes('SELECT 1', [{ cubes: ['Foo'] }]), []],
        }],
      ])('is refused for a cube of %s', async (_, props) => {
        for (const streaming of [false, true]) {
          const { status, message, expectNothingRan } = await load({ ...props, streaming });

          expect(status).toBe(403);
          expect(message).toMatchObject(REFUSAL);
          expectNothingRan();
        }
      });

      test.each([
        ['no marker', 'SELECT 1'],
        ['a comment like a marker', `/*${'0'.repeat(32)}:5b5d*/SELECT 1`],
        ['a marker that was changed', markCubes('SELECT 1', [{ cubes: ['Foo'] }]).replace(/.(?=\*\/)/, digit => (digit === '0' ? '1' : '0'))],
        ['a marker that was made up', markCubes('SELECT 1', []).replace(/:[0-9a-f]*/, ':5b5d')],
      ])('is refused with %s', async (_, sql) => {
        const { status, expectNothingRan } = await load({ sqlQuery: [sql, []] }, async () => null);

        expect(status).toBe(403);
        expectNothingRan();
      });

      test('runs without its markers, and with every other comment', async () => {
        const sql = `/*${'0'.repeat(32)}:5b5d*/SELECT '/*x:5b5d*/'`;

        const { executeQuery, status } = await load({ sqlQuery: [markCubes(sql, [{ cubes: ['Foo'] }]), []] });
        expect(status).toBeUndefined();
        expect(executeQuery.mock.calls[0][0]).toMatchObject({ query: sql });

        const { streamQuery } = await load({ sqlQuery: [markCubes(sql, [{ cubes: ['Foo'] }]), []], streaming: true });
        expect((streamQuery.mock.calls as any)[0][0]).toMatchObject({ query: sql });
      });

      test('a cube name can not end its marker', () => {
        const names = ['a*/b', "'; --", '$1$', 'é'];

        const models = [{ cubes: names, modelVersion: '*/' }, { cubes: names, modelVersion: '' }, { cubes: names }];

        expect(markCubes('SELECT 1', models)).toMatch(/^\/\*[0-9a-f]{32}:[0-9a-f]*\*\/SELECT 1$/);
        expect(readCubeMarkers(markCubes('SELECT 1', models))).toEqual({ text: 'SELECT 1', models });
      });

      test('is asked about on its own, also when it was planned with the running model', async () => {
        const checkCubeAccess = jest.fn(async (): Promise<null> => null);
        const old = markCubes('SELECT 1', [{ cubes: ['Foo', 'orders'], modelVersion: 'A' }]);
        const nested = markCubes('SELECT 2', [{ cubes: ['secret'], modelVersion: 'A' }, { cubes: ['orders'], modelVersion: 'B' }]);

        const { status } = await load({ sqlQuery: [`${old} JOIN ${nested}`, []] }, checkCubeAccess);

        expect(status).toBeUndefined();
        expect(checkCubeAccess.mock.calls).toEqual([
          [['Foo'], sqlApiContext, { sqlApi: true, modelVersion: 'B' }],
          [['Foo', 'orders', 'secret'], sqlApiContext, { sqlApi: true, modelVersion: 'A', isPlannedSql: true }],
          [['orders'], sqlApiContext, { sqlApi: true, modelVersion: 'B', isPlannedSql: true }],
        ]);
      });

      test('is refused when the option refuses it for one of the versions', async () => {
        const checkCubeAccess: CheckCubeAccessFn = async (cubes, _, { modelVersion }) => (
          modelVersion === 'A' ? { cubes, code: REFUSAL.code, message: REFUSAL.error } : null
        );

        const { status, message, expectNothingRan } = await load(
          { sqlQuery: [markCubes('SELECT 1', [{ cubes: ['Foo'], modelVersion: 'A' }]), []] }, checkCubeAccess
        );

        expect(status).toBe(403);
        expect(message).toMatchObject(REFUSAL);
        expectNothingRan();
      });

      test('keeps the versions of the parts it is planned with', async () => {
        const all = await setup({ checkCubeAccess: async () => null });
        const query = {
          ...OPEN_QUERY,
          subqueryJoins: [{ sql: markCubes('SELECT 2', [{ cubes: ['secret'], modelVersion: 'A' }]), on: '1 = 1', joinType: 'INNER', alias: 's' }],
        };

        const { message } = await respond(res => all.apiGateway.sql({ query, memberExpressions: true, context: sqlApiContext, res } as any));

        expect(readCubeMarkers(message.sql.sql[0]).models).toEqual([
          { cubes: ['Foo'], modelVersion: 'B' }, { cubes: ['secret'], modelVersion: 'A' },
        ]);
      });
    });

    test('hands member expressions over evaluated', async () => {
      const { apiGateway, getQueryCubeNames, queryRewrite } = await setup({ checkCubeAccess: refuseSecret });

      const { status } = await respond(res => apiGateway.sql({
        query: { measures: [expression] }, memberExpressions: true, context, res, apiType: 'sql',
      } as any));

      expect(getQueryCubeNames.mock.calls[0][0].measures[0]).toMatchObject({
        cubeName: 'Foo', definition: expression, expression: expect.any(Function),
      });
      expect(status).toBe(403);
      expect(queryRewrite).not.toHaveBeenCalled();
    });

    test('refuses a pre-aggregation match and a stream', async () => {
      const { apiGateway, expectNothingRan } = await setup({ checkCubeAccess: refuseSecret });

      const { status } = await respond(res => apiGateway.preAggregationMatch({ queries: [SECRET_QUERY], context, res }));
      expect(status).toBe(403);
      await expect(apiGateway.stream(context, SECRET_QUERY)).rejects.toMatchObject(REFUSAL);
      expectNothingRan();
    });

    test('marks its contexts, whatever the client sends', async () => {
      const checkCubeAccess = jest.fn(async () => null);
      const { apiGateway } = await setup({ checkCubeAccess });
      const sqlServer = new TestSQLServer(apiGateway, {});

      const sqlContext = await sqlServer.contextByNativeReq(
        { id: 'request-1', meta: { protocol: 'postgres', sqlApi: false } } as any, {}, 'request-1'
      );
      await respond(res => apiGateway.sql({ query: OPEN_QUERY, context: sqlContext, res }));

      await respond(res => apiGateway.sqlApiLoad({ query: OPEN_QUERY, context: sqlContext, res, apiType: 'sql' } as any));
      await apiGateway.stream(sqlContext, OPEN_QUERY);

      expect(checkCubeAccess).toHaveBeenCalledTimes(3);
      checkCubeAccess.mock.calls.forEach(call => expect(call).toEqual([['Foo'], sqlContext, { sqlApi: true, modelVersion: 'B' }]));
    });

    describe('calls that only plan SQL', () => {
      const FAILED = { status: 'error', error: "Table or CTE with name 'secret' not found" };

      const answerOf = async (sql: string, answer: () => Promise<any>, option: CheckCubeAccessFn | undefined = refuseSecret) => {
        const all = await setup({ checkCubeAccess: option });
        const compilers = { cubeEvaluator: { cubeNames: () => ['Foo', 'secret'], cubeFromPath: () => ({}) } };
        all.compilerApi.getCompilers = async () => compilers;
        const { sqlServer } = all.apiGateway as any;
        ['sql4sql', 'rest4sql', 'getSqlFilters', 'setSqlFilters', 'describeSqlParams'].forEach(name => {
          sqlServer[name] = jest.fn(answer);
        });
        const get = (endpoint: string, query: object) => request(all.app)
          .get(`/cubejs-api/v1/${endpoint}`).set('Authorization', AUTHORIZATION).query(query as any);
        return [
          await get('sql', { format: 'sql', query: sql }),
          await get('sql-filters', { query: sql }),
          await all.post('sql-filters', { query: sql, set: [] }),
          await all.post('convert-query', { input: 'sql', output: 'rest', query: sql }),
          await all.post('cubesql/params', { query: sql }),
        ];
      };

      test.each([
        ['is reported', async () => FAILED],
        ['is reported without a status', async () => ({ error: FAILED.error })],
        ['is thrown', async () => {
          throw new Error(FAILED.error);
        }],
      ])('refuse SQL that names a refused cube when the failure %s', async (_, answer) => {
        for (const sql of ['SELECT * FROM secret', 'SELECT * FROM "Foo" JOIN "SECRET" ON 1 = 1']) {
          for (const { status, body } of await answerOf(sql, answer)) {
            expect([status, body]).toEqual([403, expect.objectContaining(REFUSAL)]);
          }
        }
      });

      test('ask as the SQL API, whose metadata they plan with', async () => {
        const checkCubeAccess = jest.fn(refuseSecret);

        await answerOf('SELECT * FROM secret', async () => FAILED, checkCubeAccess);

        checkCubeAccess.mock.calls.forEach(([cubes, , options]) => expect([cubes, options]).toEqual([['secret'], { sqlApi: true, modelVersion: 'B' }]));
        expect(checkCubeAccess).toHaveBeenCalledTimes(5);
      });

      test('answer as without the option when no refused cube is named', async () => {
        const statuses = (all: any[]) => all.map(({ status, body }) => [status, { ...body, requestId: undefined }]);

        for (const [sql, answer] of [
          ["SELECT 'secret' FROM Foo", async () => FAILED],
          ['SELECT * FROM Foo', async () => ({ status: 'ok', sql: 'SELECT 1', filters: [] })],
        ] as const) {
          expect(statuses(await answerOf(sql, answer))).toEqual(statuses(await answerOf(sql, answer, async () => null)));
        }
      });
    });
  });

  test('CubejsHandlerError carries an optional code', () => {
    expect(new CubejsHandlerError(403, 'Forbidden', 'No', undefined, 'CODE').code).toBe('CODE');
    expect(new CubejsHandlerError(403, 'Forbidden', 'No').code).toBeUndefined();
  });
});
