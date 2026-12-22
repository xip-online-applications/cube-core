import express from 'express';
import request from 'supertest';
import { DefaultEventEmitter } from '@cubejs-backend/event-emitter';
import type { Request as NativeRequest, LoadRequestMeta } from '@cubejs-backend/native';

import { ApiGateway, CheckCubeAccessFn, CubejsHandlerError, SQLServer, SubscriptionServer } from '../src';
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
  const compilerApi = {
    ...await compilerApiMock({} as any),
    getQueryCubeNames,
    getGraphQLSchema: (): null => null,
    setGraphQLSchema: jest.fn(),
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
    expect(checkCubeAccess).toHaveBeenCalledWith(['Foo', 'secret'], expect.objectContaining({ securityContext: expect.anything() }), { sqlApi: false });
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
    expectNothingRan();
  });

  test('refuses a websocket subscription when access is gone at its next run', async () => {
    let allowed = true;
    const { apiGateway, executeQuery } = await setup({
      checkCubeAccess: async (cubes, ctx, options) => (allowed ? null : refuseSecret(cubes, ctx, options)),
    });
    const sent: any[] = [];
    const server = new SubscriptionServer(apiGateway, async (_, message) => {
      sent.push(message);
    }, (apiGateway as any).subscriptionStore, async () => ({ accepted: true }), new DefaultEventEmitter());
    const send = (message: object) => server.processMessage('connection-1', JSON.stringify(message));

    await send({ authorization: AUTHORIZATION });
    await send({ messageId: '1', method: 'subscribe', params: { query: SECRET_QUERY } });
    expect(executeQuery).toHaveBeenCalledTimes(1);

    allowed = false;
    sent.length = 0;
    await server.processSubscriptions();
    server.close();

    expect(executeQuery).toHaveBeenCalledTimes(1);
    const [refused, ...others] = sent.filter(({ message }) => message);
    expect(others).toEqual([]);
    const sentMessage = JSON.parse(JSON.stringify(refused));
    expect(sentMessage).toMatchObject({ messageId: '1', status: 403, message: REFUSAL });
    expect(JSON.stringify(sentMessage)).not.toContain('secret');
  });

  describe('SQL API', () => {
    const expression = JSON.stringify({
      cubeName: 'Foo', alias: 'expr', expr: { type: 'SqlFunction', cubeParams: ['secret'], sql: 'SUM(1)' },
    });

    test.each([
      ['plain', { query: SECRET_QUERY }],
      ['streaming', { query: SECRET_QUERY, streaming: true }],
      ['pushed down', { query: SECRET_QUERY, sqlQuery: ['SELECT 1', []] }],
      ['pushed down and streaming', { query: SECRET_QUERY, sqlQuery: ['SELECT 1', []], streaming: true }],
    ])('refuses a %s load', async (_, props) => {
      const { apiGateway, expectNothingRan } = await setup({ checkCubeAccess: refuseSecret });

      const { message, status } = await respond(res => apiGateway.sqlApiLoad({
        ...props, memberExpressions: true, context, res, apiType: 'sql',
      } as any));

      expect(status).toBe(403);
      expect(message).toMatchObject(REFUSAL);
      expectNothingRan();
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

      expect(checkCubeAccess).toHaveBeenCalledWith(['Foo'], sqlContext, { sqlApi: true });
    });
  });

  test('CubejsHandlerError carries an optional code', () => {
    expect(new CubejsHandlerError(403, 'Forbidden', 'No', undefined, 'CODE').code).toBe('CODE');
    expect(new CubejsHandlerError(403, 'Forbidden', 'No').code).toBeUndefined();
  });
});
