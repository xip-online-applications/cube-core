import { ApiGateway } from '@cubejs-backend/api-gateway';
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
