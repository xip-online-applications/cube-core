import { SchemaFileRepository } from '@cubejs-backend/shared';
import { BaseQuery, MysqlQuery, PostgresQuery } from '@cubejs-backend/schema-compiler';
import type { Compilers, QueryFactory } from '@cubejs-backend/schema-compiler';
import { CompilerApi } from '../../src/core/CompilerApi';
import { DbTypeInternalFn } from '../../src/core/types';

// Test helper class to expose protected properties
class CompilerApiTestable extends CompilerApi {
  public getCompilersProperty(): Promise<Compilers> | any {
    return this.compilers;
  }

  public getQueryFactoryProperty(): QueryFactory | any {
    return this.queryFactory;
  }

  public leafFilterImplies(
    queryLeaf: any,
    targetLeaf: any,
    isNumberDimension: (member: string) => boolean = () => true,
  ): boolean {
    return super.leafFilterImplies(queryLeaf, targetLeaf, isNumberDimension);
  }

  public queryFiltersImplyFilter(
    queryFilters: any[],
    maskFilter: any,
    isNumberDimension: (member: string) => boolean = () => true,
  ): boolean {
    return super.queryFiltersImplyFilter(queryFilters, maskFilter, isNumberDimension);
  }
}

describe('CompilerApi', () => {
  describe('dispose', () => {
    let compilerApi: CompilerApiTestable;

    // Mock repository
    const mockRepository: SchemaFileRepository = {
      localPath: () => '/mock/path',
      dataSchemaFiles: () => Promise.resolve([
        {
          fileName: 'test.js',
          content: `
            cube('TestCube', {
              sql: 'SELECT * FROM test',
              measures: {
                count: {
                  type: 'count'
                }
              }
            });
          `
        }
      ])
    };

    // Mock dbType function
    const mockDbType: DbTypeInternalFn = async () => 'postgres';

    beforeEach(() => {
      compilerApi = new CompilerApiTestable(
        mockRepository,
        mockDbType,
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
        }
      );
    });

    afterEach(() => {
      if (compilerApi) {
        compilerApi.dispose();
      }
    });

    test('should replace compilers with disposed proxy after dispose', async () => {
      await compilerApi.getCompilers();

      compilerApi.dispose();

      // Try to access compilers after dispose - should throw
      const compilers = compilerApi.getCompilersProperty();

      // Since compilers is now a disposed proxy (not a Promise),
      // any property access should throw immediately
      expect(() => compilers.cubeEvaluator).toThrow(/disposed CompilerApi instance/);
    });

    test('should replace queryFactory with disposed proxy after dispose', async () => {
      await compilerApi.getCompilers();

      compilerApi.dispose();

      // Try to access queryFactory - should throw
      const queryFactory = compilerApi.getQueryFactoryProperty();

      expect(() => queryFactory.createQuery).toThrow(/disposed CompilerApi instance/);
    });

    test('should drop cached GraphQL schemas on dispose', async () => {
      const mockSchema = {} as any;
      compilerApi.setGraphQLSchema('compiler-id', mockSchema);

      expect(compilerApi.getGraphQLSchema('compiler-id')).toBe(mockSchema);
      expect(compilerApi.getGraphQLSchema('other-compiler-id')).toBeUndefined();

      compilerApi.dispose();

      expect(compilerApi.getGraphQLSchema('compiler-id')).toBeUndefined();
    });

    test('should be safe to call dispose multiple times', async () => {
      await compilerApi.getCompilers();

      compilerApi.dispose();
      compilerApi.dispose();
      compilerApi.dispose();

      // Should still throw on access
      const compilers = compilerApi.getCompilersProperty();

      expect(() => compilers.cubeEvaluator).toThrow(/disposed CompilerApi instance/);
    });
  });

  describe('getSql cache', () => {
    const model = (values: string) => `
cubes:
  - name: orders
    sql: SELECT * FROM orders
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: created_at
        sql: created_at
        type: time
    measures:
      - name: amount
        sql: amount
        type: sum
      - name: amount_in_range
        multi_stage: true
        type: number
        sql: "{amount}"
        filter:
          include:
            - member: orders.created_at
              operator: inDateRange
              values: ${values}
  - name: customers
    sql: SELECT * FROM customers
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
    measures:
      - name: count
        type: count
  - name: shops
    sql: SELECT * FROM shops
    joins:
      - name: orders
        alias: latest_order
        sql: "{CUBE}.latest_order_id = {latest_order}.id"
        relationship: many_to_one
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true

views:
  - name: orders_view
    cubes:
      - join_path: orders
        includes:
          - amount_in_range
`;

    const compilerApiFor = (values: string) => new CompilerApi(
      {
        localPath: () => '/mock/path',
        dataSchemaFiles: () => Promise.resolve([{ fileName: 'orders.yml', content: model(values) }]),
      },
      async () => 'postgres',
      {
        logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
        sqlCache: true,
      }
    );

    const sqlInTwoMinutes = async (compilerApi: CompilerApi, measure = 'orders.amount_in_range') => {
      const query: any = { measures: [measure], timezone: 'UTC' };
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 7, 12, 0, 10));

      try {
        const first = await compilerApi.getSql(query);
        const sameMinute = await compilerApi.getSql(query);
        now.mockReturnValue(Date.UTC(2026, 9, 7, 12, 1, 10));
        const nextMinute = await compilerApi.getSql(query);
        return { first, sameMinute, nextMinute };
      } finally {
        now.mockRestore();
        compilerApi.dispose();
      }
    };

    test('a relative date range in the data model is compiled again in the next minute', async () => {
      const { first, sameMinute, nextMinute } = await sqlInTwoMinutes(compilerApiFor('[today]'));
      expect(sameMinute).toBe(first);
      expect(nextMinute).not.toBe(first);
    });

    test('a view over a relative date range is compiled again in the next minute', async () => {
      const { first, nextMinute } = await sqlInTwoMinutes(compilerApiFor('[today]'), 'orders_view.amount_in_range');
      expect(nextMinute).not.toBe(first);
    });

    test('a cube instance over a relative date range is compiled again in the next minute', async () => {
      const { first, nextMinute } = await sqlInTwoMinutes(compilerApiFor('[today]'), 'shops.latest_order.amount_in_range');
      expect(nextMinute).not.toBe(first);
    });

    test('a cube without relative date ranges keeps the cached SQL', async () => {
      const { first, nextMinute } = await sqlInTwoMinutes(compilerApiFor('[today]'), 'customers.count');
      expect(nextMinute).toBe(first);
    });

    test('absolute date ranges keep the cached SQL', async () => {
      const { first, nextMinute } = await sqlInTwoMinutes(compilerApiFor('["2026-10-01", "2026-10-07"]'));
      expect(nextMinute).toBe(first);
    });

    // Counts the queries planned, which is most of the cost of getSql
    class PlanCountingCompilerApi extends CompilerApi {
      public plans = 0;

      public failures = 0;

      protected async createSqlGenerator(compilers: Compilers, query: any) {
        this.plans++;
        if (this.failures > 0) {
          this.failures--;
          throw new Error('planning failed');
        }
        return super.createSqlGenerator(compilers, query);
      }
    }

    const countingCompilerApi = () => new PlanCountingCompilerApi(
      {
        localPath: () => '/mock/path',
        dataSchemaFiles: () => Promise.resolve([{ fileName: 'orders.yml', content: model('["2026-10-01", "2026-10-07"]') }]),
      },
      async () => 'postgres',
      {
        logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
        sqlCache: true,
      }
    );

    test('reuses the SQL of another request without planning the query again', async () => {
      const compilerApi = countingCompilerApi();

      try {
        const query = (requestId: string): any => ({ measures: ['customers.count'], timezone: 'UTC', requestId });
        const first = await compilerApi.getSql(query('request-1'), { requestId: 'request-1' });
        const second = await compilerApi.getSql(query('request-2'), { requestId: 'request-2' });
        expect(second).toBe(first);
        expect(compilerApi.plans).toBe(1);
      } finally {
        compilerApi.dispose();
      }
    });

    test('collects the member names of a query once across requests', async () => {
      const compilerApi = countingCompilerApi();

      try {
        const query = (requestId: string): any => ({
          measures: ['shops.latest_order.amount'],
          dimensions: ['shops.id'],
          timezone: 'UTC',
          requestId,
        });
        const first = await compilerApi.getQueryMemberNames(query('request-1'), 'request-1');
        const second = await compilerApi.getQueryMemberNames(query('request-2'), 'request-2');
        expect(second).toBe(first);
        expect(compilerApi.plans).toBe(1);
        // The same members the SQL reads
        const sql = await compilerApi.getSql(query('request-3'));
        expect([...first].sort()).toEqual([...sql.memberNames].sort());
      } finally {
        compilerApi.dispose();
      }
    });

    test('plans the query again after a failure', async () => {
      const compilerApi = countingCompilerApi();
      compilerApi.failures = 1;

      try {
        const query: any = { measures: ['customers.count'], timezone: 'UTC' };
        await expect(compilerApi.getSql(query)).rejects.toThrow('planning failed');
        const sql = await compilerApi.getSql(query);
        expect(sql.sql[0]).toContain('customers');
        expect(compilerApi.plans).toBe(2);
      } finally {
        compilerApi.dispose();
      }
    });
  });

  describe('getQueryCubeNames', () => {
    const plainCube = (name: string, extra = '') => `
  - name: ${name}
    sql_table: ${name}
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
${extra}`;
    const join = (to: string, relationship = 'many_to_one', alias?: string) => `
      - name: ${to}
        ${alias ? `alias: ${alias}` : ''}
        sql: "{CUBE}.${to}_id = {${to}}.id"
        relationship: ${relationship}`;

    const model = `
cubes:
${['regions', 'countries', 'invoices', 'couriers'].map(name => plainCube(name)).join('')}
${plainCube('people', `    joins:${join('countries')}`)}
${plainCube('accounts', `    joins:${join('invoices', 'one_to_many')}`)}
${plainCube('devices', `    joins:${join('regions')}`)}
${plainCube('campaigns', `    joins:${join('regions')}`)}
${plainCube('visits', `    joins:${join('devices')}`)}
${plainCube('signups', `    joins:${join('campaigns')}`)}
  - name: customers
    sql_table: customers
    joins:${join('regions')}${join('accounts', 'one_to_many')}
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
      - name: invoice_count
        sql: "{invoices.count}"
        type: number
        sub_query: true
    segments:
      - name: big
        sql: "{CUBE}.big"
  - name: orders
    sql_table: orders
    joins:${join('customers')}${join('people', 'many_to_one', 'buyer')}${join('couriers')}
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: status
        sql: status
        type: string
      - name: created_at
        sql: created_at
        type: time
      - name: currency
        type: switch
        values: [EUR, USD]
      - name: contact
        type: string
        case:
          switch: "{CUBE.currency}"
          when:
            - value: EUR
              sql: "{CUBE.status}"
          else:
            sql: "{customers.name}"
      - name: buyer_country
        sql: "{buyer.countries.name}"
        type: string
    measures:
      - name: count
        type: count
      - name: amount
        sql: amount
        type: sum
      - name: amount_by_region
        multi_stage: true
        sql: "{amount}"
        type: sum
        add_group_by: [regions.name]
      - name: amount_in_region
        multi_stage: true
        sql: "{amount}"
        type: number
        filter:
          include:
            - member: regions.name
              operator: equals
              values: [north]
      - name: courier_rank
        multi_stage: true
        type: rank
        order_by:
          - sql: "{couriers.count}"
            dir: asc
      - name: amount_if_paid
        multi_stage: true
        type: number
        case:
          switch: "{CUBE.currency}"
          when:
            - value: EUR
              sql: "{CUBE.amount}"
          else:
            sql: "{couriers.count}"
      - name: amount_formatted
        sql: amount
        type: sum
        format:
          sql: "MAX({couriers.name})"
  - name: fiscal
    calendar: true
    sql_table: fiscal
    joins:${join('regions')}${join('couriers')}
    dimensions:
      - name: at
        sql: at
        type: time
        primary_key: true
        granularities:
          - name: month
            sql: "{regions.name}"
  - name: events
    sql_table: events
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: at
        sql: at
        type: time
    measures:
      - name: count
        type: count
    pre_aggregations:
      - name: main
        measures: [CUBE.count]
        time_dimension: CUBE.at
        granularity: day
        partition_granularity: month
      - name: all_events
        type: rollup_lambda
        rollups: [events_archive.main, CUBE.main]
  - name: events_archive
    sql_table: events_archive
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: at
        sql: at
        type: time
    measures:
      - name: count
        type: count
    pre_aggregations:
      - name: main
        measures: [CUBE.count]
        time_dimension: CUBE.at
        granularity: day
        partition_granularity: month

views:
  - name: sales
    cubes:
      - join_path: orders
        includes: [count, amount, amount_by_region]
      - join_path: orders.customers.regions
        prefix: true
        includes: [name, count]
      - join_path: orders.couriers
        prefix: true
        includes: [count]
`;
    const contextModel = `
cube('guarded', {
  sql: 'SELECT * FROM guarded',
  joins: { regions: { sql: \`\${CUBE}.region_id = \${regions}.id\`, relationship: 'belongsTo' } },
  dimensions: {
    id: { sql: 'id', type: 'number', primaryKey: true },
    label: { sql: \`\${SECURITY_CONTEXT.manager.unsafeValue() ? regions.name : CUBE.id}\`, type: 'string' },
  },
});
`;

    const createApi = (files: () => { fileName: string, content: string }[], schemaVersion = () => '1', dbType: 'postgres' | 'sqlite' = 'postgres') => new CompilerApi(
      { localPath: () => '/mock/path', dataSchemaFiles: async () => files() },
      async () => dbType,
      {
        externalDbType: 'cubestore',
        logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
        sqlCache: true,
        schemaVersion,
      }
    );

    const modelFiles = () => [{ fileName: 'model.yml', content: model }, { fileName: 'guarded.js', content: contextModel }];

    // One compiled model for all queries, as compiling it is most of the work
    let compilerApi: CompilerApi;

    beforeAll(async () => {
      compilerApi = createApi(modelFiles);
      await compilerApi.getCompilers();
    }, 60000);

    afterAll(() => compilerApi.dispose());

    const PLANNERS = [{ planner: 'Tesseract', native: 'true' }, { planner: 'legacy', native: 'false' }];

    const withPlanner = async (native: string, run: () => Promise<void>) => {
      const before = process.env.CUBEJS_TESSERACT_SQL_PLANNER;
      process.env.CUBEJS_TESSERACT_SQL_PLANNER = native;

      try {
        await run();
      } finally {
        if (before === undefined) {
          delete process.env.CUBEJS_TESSERACT_SQL_PLANNER;
        } else {
          process.env.CUBEJS_TESSERACT_SQL_PLANNER = before;
        }
      }
    };

    /** Every table the SQL reads must belong to one of `cubes`. Tables are named `<cube>` or `t_<cube>`. */
    const expectSqlWithin = async (api: CompilerApi, query: any, cubes: string[]) => {
      const { sql: [sql] } = await api.getSql({ timezone: 'UTC', ...query });
      const known = (await api.getCompilers()).cubeEvaluator.cubeNames().sort((a, b) => b.length - a.length);
      const read = new Set([...sql.matchAll(/\b(?:FROM|JOIN)\s+(?:(\w+)\.)?"?([a-z]\w*)"?/gi)].map(([, schema, table]) => (
        // A rollup table is named `<schema>.<cube>_<rollup>`
        known.find(cube => (schema ? table.startsWith(`${cube}_`) : table.replace(/^t_/, '') === cube))
      )).filter(Boolean));

      expect(read.size).toBeGreaterThan(0);
      expect(cubes).toEqual(expect.arrayContaining([...read]));
    };

    const cubesOf = async (query: any) => [...await compilerApi.getQueryCubeNames({ timezone: 'UTC', ...query })].sort();

    const CASES: [string, any, string[]][] = [
      ['a measure', { measures: ['orders.count'] }, ['orders']],
      ['a dimension', { dimensions: ['customers.name'] }, ['customers']],
      ['a cube only in a join path', { measures: ['orders.count'], dimensions: ['regions.name'] }, ['customers', 'orders', 'regions']],
      ['a cube only in a filter', {
        measures: ['orders.count'], filters: [{ member: 'customers.name', operator: 'equals', values: ['a'] }],
      }, ['customers', 'orders']],
      ['a cube only in a nested filter', {
        measures: ['orders.count'],
        filters: [{ or: [
          { member: 'orders.status', operator: 'set' },
          { and: [{ member: 'regions.name', operator: 'equals', values: ['a'] }, { member: 'orders.status', operator: 'set' }] },
        ] }],
      }, ['customers', 'orders', 'regions']],
      ['a cube only in a measure filter', {
        dimensions: ['orders.status'], filters: [{ member: 'couriers.count', operator: 'gt', values: ['1'] }],
      }, ['couriers', 'orders']],
      ['a cube only in a segment', { measures: ['orders.count'], segments: ['customers.big'] }, ['customers', 'orders']],
      ['a cube only in a time dimension', {
        dimensions: ['couriers.name'], timeDimensions: [{ dimension: 'orders.created_at', granularity: 'day' }],
      }, ['couriers', 'orders']],
      ['a cube only in the order of a normalized query', { measures: ['orders.count'], order: [['customers.name', 'asc']] }, ['customers', 'orders']],
      ['a cube only in the order of an adapter query', { measures: ['orders.count'], order: [{ id: 'customers.name', desc: false }] }, ['customers', 'orders']],
      ['a cube instance behind a join alias', { measures: ['orders.count'], dimensions: ['orders.buyer.name'] }, ['orders', 'people']],
      ['every cube on a path through a join alias', { dimensions: ['orders.buyer.countries.name'] }, ['countries', 'orders', 'people']],
      ['a member that reads through a join alias', { dimensions: ['orders.buyer_country'] }, ['countries', 'orders', 'people']],
      ['a long member path without an alias', { dimensions: ['orders.customers.name'] }, ['customers', 'orders']],
      ['join hints', { measures: ['orders.count'], joinHints: [['orders', 'customers', 'regions']] }, ['customers', 'orders', 'regions']],
      ['a view with every cube it includes', { measures: ['sales.count'] }, ['couriers', 'orders', 'regions', 'sales']],
      ['the join path of a view', { dimensions: ['sales.regions_name'] }, ['couriers', 'customers', 'orders', 'regions', 'sales']],
      ['a subquery dimension with the joins inside it', { dimensions: ['customers.invoice_count'] }, ['accounts', 'customers', 'invoices']],
      ['the joins of several facts', {
        measures: ['visits.count', 'signups.count'], dimensions: ['regions.name'],
      }, ['campaigns', 'devices', 'regions', 'signups', 'visits']],
      ['the grain a multi-stage measure adds', { measures: ['orders.amount_by_region'] }, ['customers', 'orders', 'regions']],
      ['the filter a multi-stage measure adds', { measures: ['orders.amount_in_region'] }, ['customers', 'orders', 'regions']],
      ['the order of a rank measure', { measures: ['orders.courier_rank'], dimensions: ['orders.status'] }, ['couriers', 'orders']],
      ['the grain a multi-stage measure adds behind a view', { measures: ['sales.amount_by_region'] }, ['couriers', 'customers', 'orders', 'regions', 'sales']],
      ['the branches of a measure case', { measures: ['orders.amount_if_paid'] }, ['couriers', 'orders']],
      ['the branches of a dimension case', { dimensions: ['orders.contact'] }, ['customers', 'orders']],
      ['the format of a measure', { measures: ['orders.amount_formatted'] }, ['couriers', 'orders']],
      ['the granularities of a calendar', {
        timeDimensions: [{ dimension: 'fiscal.at', granularity: 'month' }],
      }, ['fiscal', 'regions']],
      ['the cubes whose rollups a lambda pre-aggregation adds', { measures: ['events.count'] }, ['events', 'events_archive']],
      ['a member expression', {
        measures: [{
          // eslint-disable-next-line no-template-curly-in-string, no-new-func
          expression: new Function('orders', 'customers', 'return `MAX(${customers.name})`'),
          cubeName: 'orders',
          name: 'expr',
          expressionName: 'expr',
          definition: 'expr-1',
        }],
      }, ['customers', 'orders']],
      ['the condition of a pushed down subquery join', {
        measures: ['orders.count'],
        subqueryJoins: [{
          sql: 'SELECT 1 AS x',
          alias: 'sub',
          joinType: 'LEFT',
          // eslint-disable-next-line no-template-curly-in-string, no-new-func
          on: { expression: new Function('customers', 'return `${customers.name} = sub.x`'), cubeName: 'customers', name: 'on', definition: 'on-1' },
        }],
      }, ['customers', 'orders']],
    ];

    test.each(CASES)('includes %s', async (_, query, expected) => {
      expect(await cubesOf(query)).toEqual(expected);
      await expectSqlWithin(compilerApi, query, expected);
    });

    test('includes every table the legacy planner reads', async () => {
      const unsupported: string[] = [];

      await withPlanner('false', async () => {
        // An own instance: the names of `compilerApi` are cached for the other planner
        const api = createApi(modelFiles);

        for (const [name, query] of CASES) {
          const isPlanned = await api.getSql({ timezone: 'UTC', ...query }).then(() => true, () => false);

          if (isPlanned) {
            await expectSqlWithin(api, query, await api.getQueryCubeNames({ timezone: 'UTC', ...query }));
          } else {
            unsupported.push(name);
          }
        }
        api.dispose();
      });

      // Three need join aliases, one a join per fact
      expect(unsupported).toEqual([
        'a cube instance behind a join alias',
        'every cube on a path through a join alias',
        'a member that reads through a join alias',
        'the joins of several facts',
      ]);
    }, 60000);

    const tableCube = (name: string, joins: string[], extra = '') => `
  - name: ${name}
    sql_table: t_${name}
    ${joins.length ? `joins:${joins.map(to => join(to)).join('')}` : ''}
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
      - name: total
        sql: total
        type: sum
${extra}`;

    const withModel = async (content: string, run: (api: CompilerApi) => Promise<void>, dbType?: 'sqlite') => {
      const api = createApi(() => [{ fileName: 'model.yml', content }], undefined, dbType);

      try {
        await run(api);
      } finally {
        api.dispose();
      }
    };

    test.each(PLANNERS)('includes the path the $planner planner takes through a cyclic join graph', async ({ native }) => {
      const cyclic = `
cubes:
${tableCube('customers', ['secret'])}
${tableCube('secret', ['orders'])}
${tableCube('orders', ['sites'])}
${tableCube('sites', ['customers'])}
`;

      await withPlanner(native, () => withModel(cyclic, async (api) => {
        for (const query of [
          { measures: ['orders.count'], dimensions: ['customers.name'] },
          { measures: ['orders.count'], filters: [{ member: 'customers.name', operator: 'set' }] },
        ] as any[]) {
          await expectSqlWithin(api, query, await api.getQueryCubeNames({ timezone: 'UTC', ...query }));
        }
      }));
    }, 60000);

    test('includes the cubes of the default filters of a view', async () => {
      const view = (name: string, unless: string) => `
  - name: ${name}
    cubes:
      - join_path: jobs
        includes: [count, name]
      - join_path: jobs.secret
        prefix: true
        includes: [name]
    default_filters:
      - member: secret_name
        operator: equals
        values: [x]
        ${unless}
`;

      await withModel(`
cubes:
${tableCube('jobs', ['secret'])}
${tableCube('secret', [])}

views:
${view('v', '')}
${view('w', 'unless: [name]')}
`, async (api) => {
        const filters = (name: string) => [{ member: `${name}.name`, operator: 'set' }];

        for (const query of [
          { measures: ['v.count'] },
          { measures: ['w.count'] },
          // Releases the filter, which still counts
          { measures: ['w.count'], filters: filters('w') },
        ] as any[]) {
          const names = await api.getQueryCubeNames({ timezone: 'UTC', ...query });
          expect([...names].sort()).toEqual(['jobs', 'secret', query.measures[0].split('.')[0]].sort());
          await expectSqlWithin(api, query, names);
        }
      });
    }, 60000);

    test('includes the cubes the time shift of a calendar reads', async () => {
      await withModel(`
cubes:
${tableCube('sales', ['fiscal'], `      - name: last_month
        multi_stage: true
        sql: "{count}"
        type: number
        time_shift:
          - interval: 1 month
            type: prior`)}
  - name: fiscal
    calendar: true
    sql_table: t_fiscal
    joins:${join('periods')}
    dimensions:
      - name: at
        sql: at
        type: time
        primary_key: true
        time_shift:
          - interval: 1 month
            type: prior
            sql: "{periods.name}"
${tableCube('periods', [])}
`, async (api) => {
        const query: any = {
          measures: ['sales.last_month'],
          timeDimensions: [{ dimension: 'fiscal.at', granularity: 'month', dateRange: ['2026-01-01', '2026-03-31'] }],
        };
        const names = await api.getQueryCubeNames({ timezone: 'UTC', ...query });

        expect([...names].sort()).toEqual(['fiscal', 'periods', 'sales']);
        await expectSqlWithin(api, query, names);
      });
    }, 60000);

    test('includes the cubes of a rollup join only when it serves the query', async () => {
      const rollup = (dimensions: string) => `
      - name: main
        dimensions: [${dimensions}]
        measures: [CUBE.total]`;
      const joined = `
      - name: joined
        type: rollup_join
        dimensions: [CUBE.name, secret.name]
        measures: [CUBE.total]
        rollups: [secret.main, CUBE.main]`;

      await withModel(`
cubes:
${tableCube('jobs', ['secret'], `    pre_aggregations:${joined}${rollup('CUBE.name, CUBE.secret_id')}`).replace('sql: "{CUBE}.secret_id = {secret}.id"', 'sql: "{CUBE.secret_id} = {secret.id}"').replace(`    measures:
      - name: count`, `      - name: secret_id
        sql: secret_id
        type: number
    measures:
      - name: count`)}
${tableCube('secret', [], `    pre_aggregations:${rollup('CUBE.id, CUBE.name')}`)}
`, async (api) => {
        const names = async (query: any) => [...await api.getQueryCubeNames({ timezone: 'UTC', ...query })].sort();

        expect(await names({ measures: ['jobs.count'] })).toEqual(['jobs']);

        for (const query of [
          { measures: ['jobs.total'], dimensions: ['jobs.name'] },
          { measures: ['jobs.total'], dimensions: ['jobs.name', 'secret.name'] },
        ]) {
          // The first query doesn't mention `secret`, but its rollup is read
          expect(await names(query)).toEqual(['jobs', 'secret']);
          await expectSqlWithin(api, query, ['jobs', 'secret']);
        }
      });
    }, 60000);

    test.each(PLANNERS)('includes both sides of a rollup join across data sources ($planner)', async ({ native }) => {
      const cube = (name: string, joins: string[], rest: string) => tableCube(name, joins, rest)
        .replace('sql: "{CUBE}.secret_id = {secret}.id"', 'sql: "{CUBE.secret_id} = {secret.id}"')
        .replace('    measures:\n      - name: count', `      - name: secret_id
        sql: secret_id
        type: number
    measures:
      - name: count`);

      await withPlanner(native, () => withModel(`
cubes:
${cube('jobs', ['secret'], `    pre_aggregations:
      - name: joined
        type: rollup_join
        external: true
        dimensions: [CUBE.name, secret.name]
        measures: [CUBE.total]
        rollups: [secret.main, CUBE.main]
      - name: main
        external: true
        dimensions: [CUBE.name, CUBE.secret_id]
        measures: [CUBE.total]`)}
${cube('secret', [], `    data_source: other
    pre_aggregations:
      - name: main
        external: true
        dimensions: [CUBE.id, CUBE.name]`)}
`, async (api) => {
        const query: any = { timezone: 'UTC', measures: ['jobs.total'], dimensions: ['jobs.name', 'secret.name'] };
        const names = await api.getQueryCubeNames(query);

        expect([...names].sort()).toEqual(['jobs', 'secret']);
        await expectSqlWithin(api, query, names);

        // No rollup serves this one, so neither can be built
        const unserved: any = { timezone: 'UTC', measures: ['jobs.count'], dimensions: ['secret.name'] };
        await expect(api.getSql(unserved)).rejects.toThrow('To join across data sources');
        await expect(api.getQueryCubeNames(unserved)).rejects.toThrow('To join across data sources');
      }));
    }, 60000);

    test.each(PLANNERS)('works for a query that only a rollup can answer ($planner)', async ({ native }) => {
      // SQLite can't bin dates, Cube Store can
      await withPlanner(native, () => withModel(`
cubes:
${tableCube('jobs', ['secret'], `    pre_aggregations:
      - name: main
        external: true
        dimensions: [secret.name]
        measures: [CUBE.count]
        time_dimension: CUBE.at
        granularity: day`).replace('    measures:\n', `      - name: at
        sql: at
        type: time
        granularities:
          - name: fortnight
            interval: 2 weeks
            origin: '2026-01-05'
    measures:
`)}
${tableCube('secret', [])}
`, async (api) => {
        const query: any = {
          timezone: 'UTC',
          measures: ['jobs.count'],
          dimensions: ['secret.name'],
          timeDimensions: [{ dimension: 'jobs.at', granularity: 'fortnight' }],
        };

        expect((await api.getSql(query)).sql[0]).toContain('jobs_main');
        expect([...await api.getQueryCubeNames(query)].sort()).toEqual(['jobs', 'secret']);
        // Not without the rollup. Tesseract plans the joins before it renders anything.
        const unserved = { ...query, measures: ['jobs.total'] };
        await expect(api.getSql(unserved)).rejects.toThrow('Date bin function');
        if (native === 'false') {
          await expect(api.getQueryCubeNames(unserved)).rejects.toThrow('Date bin function');
        }
      }, 'sqlite'));
    }, 60000);

    test.each(PLANNERS)('leaves out the other cubes of a rollup, whatever was planned before ($planner)', async ({ native }) => {
      await withPlanner(native, () => withModel(`
cubes:
${tableCube('jobs', ['secret'], `    pre_aggregations:
      - name: wide
        dimensions: [CUBE.name, secret.name]
        measures: [CUBE.total]`)}
${tableCube('secret', [])}
`, async (api) => {
        const query = (rowLimit: number): any => ({ timezone: 'UTC', measures: ['jobs.total'], dimensions: ['jobs.name'], rowLimit });

        expect(await api.getQueryCubeNames(query(1))).toEqual(['jobs']);
        await api.getSql(query(2));
        expect(await api.getQueryCubeNames(query(2))).toEqual(['jobs']);
      }));
    }, 60000);

    test('includes every table of random queries over random cyclic join graphs', async () => {
      // A fixed seed (mulberry32), so a failure can be repeated
      let state = 20261222;
      const random = (below: number) => {
        state = (state + 0x6D2B79F5) | 0; // eslint-disable-line no-bitwise
        let t = Math.imul(state ^ (state >>> 15), 1 | state); // eslint-disable-line no-bitwise
        t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); // eslint-disable-line no-bitwise

        return ((t ^ (t >>> 14)) >>> 0) % below; // eslint-disable-line no-bitwise
      };
      const cubes = ['a', 'b', 'c', 'd', 'e', 'f'].map(letter => `cube_${letter}`);
      const pick = () => cubes[random(cubes.length)];
      const planned: string[][] = [];

      for (let modelIndex = 0; modelIndex < 4; modelIndex++) {
        const joinsOf = (cube: string) => [...new Set([pick(), pick()])].filter(to => to !== cube);
        const content = `cubes:\n${cubes.map(cube => tableCube(cube, joinsOf(cube))).join('')}`;

        await withPlanner(PLANNERS[modelIndex % 2].native, () => withModel(content, async (api) => {
          for (let i = 0; i < 25; i++) {
            const query: any = {
              measures: [...new Set([pick(), pick()].slice(random(2)))].map(cube => `${cube}.count`),
              dimensions: [...new Set([pick(), pick()].slice(random(2)))].map(cube => `${cube}.name`),
              ...(random(2) ? { filters: [{ member: `${pick()}.name`, operator: 'set' }] } : {}),
            };

            // The planners cache joins between queries, which must not hide them
            if (random(2)) {
              await api.getSql({ timezone: 'UTC', ...query }).catch((): void => undefined);
            }

            const names = await api.getQueryCubeNames({ timezone: 'UTC', ...query }).catch((): null => null);

            if (names) {
              planned.push(names);
              await expectSqlWithin(api, query, names);
            } else {
              // Without a join path the query must not run either
              await expect(api.getSql({ timezone: 'UTC', ...query })).rejects.toThrow();
            }
          }
        }));
      }

      expect(planned.length).toBeGreaterThan(50);
    }, 60000);

    test('the metadata counts for each member the cubes that a query on it touches', async () => {
      const { members } = await (compilerApi as any).cubeAccessIndex(await compilerApi.getCompilers());
      const counted: Record<string, string[]> = {};
      const touched: Record<string, string[]> = {};

      for (const { config } of await compilerApi.metaConfig({} as any, {})) {
        for (const type of ['measures', 'dimensions', 'segments']) {
          for (const { name } of config[type]) {
            counted[name] = [...members.get(name)].sort();
            touched[name] = await cubesOf({ [type]: [name] });
          }
        }
      }

      expect(counted).toEqual(touched);
      expect(Object.keys(counted).length).toBeGreaterThan(50);
    });

    test('tells patched measures of one view apart', async () => {
      const patched = (sourceMeasure: string): any => ({
        measures: [{
          expression: { type: 'PatchMeasure', sourceMeasure, replaceAggregationType: null, addFilters: [] },
          cubeName: 'sales',
          name: 'patched',
          expressionName: 'patched',
          definition: sourceMeasure,
        }],
      });

      expect(await cubesOf(patched('sales.count'))).toEqual(['couriers', 'orders', 'regions', 'sales']);
      expect(await cubesOf(patched('sales.regions_count'))).toEqual(['couriers', 'customers', 'orders', 'regions', 'sales']);
    });

    test.each(PLANNERS)('a patched measure does not change its source measure ($planner)', async ({ native }) => {
      const paid = `      - name: paid
        sql: total
        type: sum
        filters:
          - sql: "{CUBE}.paid"`;

      await withPlanner(native, () => withModel(`
cubes:
${tableCube('orders', ['secret'], paid)}
${tableCube('secret', [])}
`, async (api) => {
        const plain: any = { timezone: 'UTC', measures: ['orders.paid'] };
        const patched: any = {
          timezone: 'UTC',
          measures: [{
            expression: {
              type: 'PatchMeasure',
              sourceMeasure: 'orders.paid',
              replaceAggregationType: null,
              // eslint-disable-next-line no-template-curly-in-string, no-new-func
              addFilters: [{ sql: new Function('secret', 'return `${secret.name} > 100`') }],
            },
            cubeName: 'orders',
            name: 'patched',
            expressionName: 'patched',
            definition: 'patched-1',
          }],
        };

        const names = await api.getQueryCubeNames(plain);
        expect([...await api.getQueryCubeNames(patched)].sort()).toEqual(['orders', 'secret']);

        const { sql } = await api.getSql(plain, { includeDebugInfo: true });
        expect(sql[0]).not.toContain('secret');
        await expectSqlWithin(api, plain, names);
      }));
    }, 60000);

    test('reads a member with the security context of the caller', async () => {
      const query = (manager: boolean) => ({
        dimensions: ['guarded.label'], contextSymbols: { securityContext: { manager } },
      });

      expect(await cubesOf(query(false))).toEqual(['guarded']);
      expect(await cubesOf(query(true))).toEqual(['guarded', 'regions']);
      expect(await cubesOf(query(false))).toEqual(['guarded']);
    });

    test('collects the names once across requests, and again for a new model', async () => {
      const couriers = (name: string) => `
cubes:
${plainCube('regions')}
  - name: couriers
    sql_table: couriers
    joins:${join('regions')}
    dimensions:
      - name: name
        sql: "${name}"
        type: string
`;
      let schemaVersion = '1';
      let content = couriers('{CUBE}.name');
      const changingApi = createApi(() => [{ fileName: 'model.yml', content }], () => schemaVersion);

      try {
        const query = (requestId: string): any => ({ dimensions: ['couriers.name'], timezone: 'UTC', requestId });
        const first = await changingApi.getQueryCubeNames(query('request-1'), 'request-1');
        expect(first).toEqual(['couriers']);
        expect(await changingApi.getQueryCubeNames(query('request-2'), 'request-2')).toBe(first);

        content = couriers('{regions.name}');
        schemaVersion = '2';
        expect([...await changingApi.getQueryCubeNames(query('request-3'), 'request-3')].sort()).toEqual(['couriers', 'regions']);
      } finally {
        changingApi.dispose();
      }
    }, 60000);
  });

  describe('metaConfig visibility by access policy', () => {
    const model = `
cubes:
  - name: orders
    sql: SELECT * FROM orders
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: status
        sql: status
        type: string
      - name: region
        sql: region
        type: string
    measures:
      - name: count
        type: count
    access_policy:
      - group: admin
        member_level:
          includes: "*"
      - group: basic
        member_level:
          includes:
            - region
            - count
`;

    let compilerApi: CompilerApi;

    beforeEach(() => {
      compilerApi = new CompilerApi(
        {
          localPath: () => '/mock/path',
          dataSchemaFiles: () => Promise.resolve([{ fileName: 'orders.yml', content: model }]),
        },
        async () => 'postgres',
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
          contextToGroups: (context: any) => context.securityContext.groups,
        }
      );
    });

    afterEach(() => {
      compilerApi.dispose();
    });

    const meta = (requestId: string, groups: string[], extra: Record<string, unknown> = {}) => compilerApi.metaConfig(
      { requestId, securityContext: { groups, ...extra } } as any,
      { includeCompilerId: true }
    );
    const visible = (result: any) => result.cubes[0].config.dimensions
      .filter((d: any) => d.isVisible)
      .map((d: any) => d.name);

    test('reuses the visibility of another request with the same applicable policies', async () => {
      const first = await meta('request-1', ['basic']);
      const second = await meta('request-2', ['basic'], { email: 'someone@example.com' });
      expect(second.cubes).toBe(first.cubes);
      expect(second.compilerId).toBe(first.compilerId);
      expect(visible(first)).toEqual(['orders.region']);
    });

    test('resolves the groups of a request once, whatever number of cubes have access policies', async () => {
      const cubeWithPolicy = (name: string) => `
  - name: ${name}
    sql: SELECT * FROM ${name}
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
    measures:
      - name: count
        type: count
    access_policy:
      - group: basic
        member_level:
          includes: "*"
`;
      const contextToGroups = jest.fn((context: any) => context.securityContext.groups);
      const api = new CompilerApi(
        {
          localPath: () => '/mock/path',
          dataSchemaFiles: () => Promise.resolve([{
            fileName: 'cubes.yml',
            content: `cubes:${['a', 'b', 'c', 'd'].map(cubeWithPolicy).join('')}`,
          }]),
        },
        async () => 'postgres',
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
          contextToGroups,
        }
      );

      try {
        await api.metaConfig({ requestId: 'request-1', securityContext: { groups: ['basic'] } } as any, {});
        expect(contextToGroups).toHaveBeenCalledTimes(1);

        await api.metaConfig({ requestId: 'request-2', securityContext: { groups: ['basic'] } } as any, {});
        expect(contextToGroups).toHaveBeenCalledTimes(2);
      } finally {
        api.dispose();
      }
    });

    test('patches another set of applicable policies on its own', async () => {
      const basic = await meta('request-1', ['basic']);
      const admin = await meta('request-2', ['admin']);
      expect(visible(admin)).toEqual(['orders.status', 'orders.region']);
      expect(visible(basic)).toEqual(['orders.region']);
      expect(admin.compilerId).not.toBe(basic.compilerId);
    });
  });

  describe('model context', () => {
    const repository: SchemaFileRepository = {
      localPath: () => '/mock/path',
      dataSchemaFiles: () => Promise.resolve([
        {
          fileName: 'cubes.js',
          content: `
            cube('pg_orders', {
              sql: 'SELECT * FROM orders',
              measures: { count: { type: 'count' } },
              dimensions: { status: { sql: 'status', type: 'string' } },
            });
            cube('bq_orders', {
              sql: 'SELECT * FROM orders',
              dataSource: 'bigquery',
              measures: { count: { type: 'count' } },
              dimensions: { status: { sql: 'status', type: 'string' } },
            });
          `
        }
      ])
    };

    let compilerApi: CompilerApi;
    let sqlTemplates: jest.SpyInstance;

    beforeEach(() => {
      compilerApi = new CompilerApi(
        repository,
        // Unlike MysqlQuery, BigqueryQuery doesn't read its data source when constructed
        async ({ dataSource }) => (dataSource === 'bigquery' ? 'bigquery' : 'postgres'),
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
          sqlCache: false,
        }
      );
      sqlTemplates = jest.spyOn(BaseQuery.prototype, 'sqlTemplates');
    });

    afterEach(() => {
      sqlTemplates.mockRestore();
      compilerApi.dispose();
    });

    const sql = async (cube: string) => (await compilerApi.getSql(
      { measures: [`${cube}.count`], dimensions: [`${cube}.status`], timezone: 'UTC' } as any
    )).sql[0];

    test('renders each data source in its own dialect', async () => {
      const pg = await sql('pg_orders');
      const bq = await sql('bq_orders');

      expect(pg).toContain('"pg_orders".status');
      expect(bq).toContain('`bq_orders`.status');
      expect(await sql('pg_orders')).toEqual(pg);
      expect(await sql('bq_orders')).toEqual(bq);
    });

    test('compiles the templates of a data source once per model', async () => {
      await sql('pg_orders');
      await sql('bq_orders');
      const calls = sqlTemplates.mock.calls.length;
      expect(calls).toBeGreaterThan(0);

      await sql('pg_orders');
      await sql('bq_orders');

      expect(sqlTemplates).toHaveBeenCalledTimes(calls);
    });

    test('renders a data source in its own dialect class when the dbType is the same', async () => {
      class BacktickPostgresQuery extends PostgresQuery {
        public sqlTemplates() {
          const templates = super.sqlTemplates();
          templates.quotes.identifiers = '`';
          templates.quotes.escape = '\\`';
          return templates;
        }
      }

      const api = new CompilerApi(
        {
          localPath: () => '/mock/path',
          dataSchemaFiles: () => Promise.resolve([{
            fileName: 'cubes.js',
            content: `
              cube('pg_orders', {
                sql: 'SELECT * FROM orders',
                measures: { count: { type: 'count' } },
                dimensions: { status: { sql: 'status', type: 'string' } },
              });
              cube('analytics_orders', {
                sql: 'SELECT * FROM orders',
                dataSource: 'analytics',
                measures: { count: { type: 'count' } },
                dimensions: { status: { sql: 'status', type: 'string' } },
              });
            `
          }]),
        },
        async () => 'postgres',
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
          sqlCache: false,
          dialectClass: ({ dataSource }) => (dataSource === 'analytics' ? BacktickPostgresQuery : undefined) as typeof BaseQuery,
        }
      );
      const apiSql = async (cube: string) => (await api.getSql(
        { measures: [`${cube}.count`], dimensions: [`${cube}.status`], timezone: 'UTC' } as any
      )).sql[0];

      try {
        // Either one first must not leave its templates to the other
        expect(await apiSql('analytics_orders')).toContain('`analytics_orders`.status');
        expect(await apiSql('pg_orders')).toContain('"pg_orders".status');
        expect(await apiSql('analytics_orders')).toContain('`analytics_orders`.status');
      } finally {
        api.dispose();
      }
    });

    // Without an external dialect, a query renders its external pre-aggregations in its
    // own dialect, so those templates must stay apart per data source
    test('renders external pre-aggregations of each data source in its own dialect', async () => {
      const api = new CompilerApi(
        {
          localPath: () => '/mock/path',
          dataSchemaFiles: () => Promise.resolve([{
            fileName: 'cubes.js',
            content: `
              cube('pg_orders', {
                sql: 'SELECT * FROM orders',
                measures: { count: { type: 'count' } },
                dimensions: { status: { sql: 'status', type: 'string' } },
                preAggregations: { byStatus: { measures: [CUBE.count], dimensions: [CUBE.status], external: true } },
              });
              cube('bq_orders', {
                sql: 'SELECT * FROM orders',
                dataSource: 'bigquery',
                measures: { count: { type: 'count' } },
                dimensions: { status: { sql: 'status', type: 'string' } },
                preAggregations: { byStatus: { measures: [CUBE.count], dimensions: [CUBE.status], external: true } },
              });
            `
          }]),
        },
        async ({ dataSource }) => (dataSource === 'bigquery' ? 'bigquery' : 'postgres'),
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
          sqlCache: false,
        }
      );
      const apiSql = async (cube: string) => {
        const result = await api.getSql(
          { measures: [`${cube}.count`], dimensions: [`${cube}.status`], timezone: 'UTC' } as any
        );
        expect(result.preAggregations.map((p: any) => p.preAggregationId)).toEqual([`${cube}.byStatus`]);
        return result.sql[0];
      };

      try {
        expect(await apiSql('pg_orders')).toContain('"pg_orders__status"');
        expect(await apiSql('bq_orders')).toContain('`bq_orders__status`');
      } finally {
        api.dispose();
      }
    });
  });

  describe('getSql', () => {
    const repository: SchemaFileRepository = {
      localPath: () => '/mock/path',
      dataSchemaFiles: () => Promise.resolve([
        {
          fileName: 'visits.js',
          content: `
            cube('visits', {
              sql: "SELECT 1 AS id, 'a' AS source, 'b' AS browser",
              measures: { count: { type: 'count' } },
              dimensions: {
                id: { sql: 'id', type: 'number', primaryKey: true },
                source: { sql: 'source', type: 'string' },
                browser: { sql: 'browser', type: 'string' },
              },
              preAggregations: {
                bySource: { measures: [CUBE.count], dimensions: [CUBE.source] },
              },
            });
          `
        }
      ])
    };

    let compilerApi: CompilerApi;
    let matchOnlyRun: jest.SpyInstance;

    beforeEach(() => {
      compilerApi = new CompilerApi(repository, async () => 'postgres', {
        logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
        externalDbType: 'cubestore',
      });
      matchOnlyRun = jest.spyOn(BaseQuery.prototype, 'findPreAggregationForQueryRust');
    });

    afterEach(() => {
      matchOnlyRun.mockRestore();
      compilerApi.dispose();
    });

    const getSql = (dimension: string, options = {}) => compilerApi.getSql(
      { measures: ['visits.count'], dimensions: [dimension], timezone: 'UTC' } as any,
      options,
    );

    // Tesseract matches pre-aggregations while building the SQL, so a separate match-only
    // planner run would only repeat that work
    test('takes the pre-aggregation match from the build on a hit', async () => {
      const result = await getSql('visits.source');

      expect(result.external).toEqual(true);
      expect(result.preAggregations.map((p: any) => p.preAggregationId)).toEqual(['visits.bySource']);
      expect(matchOnlyRun).not.toHaveBeenCalled();
    });

    test('takes the pre-aggregation match from the build on a miss', async () => {
      const result = await getSql('visits.browser');

      expect(result.external).toEqual(false);
      expect(result.preAggregations).toEqual([]);
      expect(matchOnlyRun).not.toHaveBeenCalled();
    });

    test('renders the external pre-aggregation and the data source in their own dialects', async () => {
      const filtered = (dimension: string) => compilerApi.getSql({
        measures: ['visits.count'],
        dimensions: [dimension],
        filters: [{ member: dimension, operator: 'equals', values: ['a'] }],
        timezone: 'UTC',
      } as any);

      const hit = (await filtered('visits.source')).sql[0];
      const miss = (await filtered('visits.browser')).sql[0];

      expect(hit).toContain('= ?');
      expect(miss).toContain('= $1');
      expect((await filtered('visits.source')).sql[0]).toEqual(hit);
    });

    test('fetches the templates of each dialect once, pre-aggregation SQL included', async () => {
      const sqlTemplates = jest.spyOn(BaseQuery.prototype, 'sqlTemplates');
      try {
        const result = await getSql('visits.source');

        expect(result.preAggregations[0].loadSql[0]).toContain('"visits".source');
        expect(sqlTemplates.mock.contexts.map((query: any) => query.constructor.name).sort())
          .toEqual(['CubeStoreQuery', 'PostgresQuery']);
      } finally {
        sqlTemplates.mockRestore();
      }
    });

    test('matches once without a build for preAggregationsOnly', async () => {
      const result = await getSql('visits.source', { preAggregationsOnly: true });

      expect(result.sql).toBeNull();
      expect(result.preAggregations.map((p: any) => p.preAggregationId)).toEqual(['visits.bySource']);
      expect(matchOnlyRun).toHaveBeenCalledTimes(1);
    });
  });

  describe('getSqlGenerator data source', () => {
    // `analytics` has its own dbType, so it needs its own dialect
    const model = `
      cube('pg_orders', {
        sql: 'SELECT * FROM orders',
        measures: { count: { type: 'count' } },
        dimensions: {
          id: { sql: 'id', type: 'number', primaryKey: true },
          status: { sql: 'status', type: 'string' },
        },
        preAggregations: {
          byStatus: { measures: [CUBE.count], dimensions: [CUBE.status], external: true },
          joined: {
            type: 'rollupJoin',
            measures: [CUBE.count],
            dimensions: [bq_customers.name],
            rollups: [pg_orders.byStatus, bq_customers.byName],
            external: true,
          },
        },
        joins: {
          bq_customers: { relationship: 'many_to_one', sql: \`\${CUBE.status} = \${bq_customers.name}\` },
        },
      });

      cube('bq_customers', {
        sql: 'SELECT * FROM customers',
        dataSource: 'analytics',
        measures: { count: { type: 'count' } },
        dimensions: {
          id: { sql: 'id', type: 'number', primaryKey: true },
          name: { sql: 'name', type: 'string' },
        },
        preAggregations: {
          byName: { dimensions: [CUBE.name], external: true },
        },
      });

      cube('bq_orders', {
        sql: 'SELECT * FROM orders',
        dataSource: 'analytics',
        measures: { count: { type: 'count' } },
        dimensions: {
          id: { sql: 'id', type: 'number', primaryKey: true },
          customer_id: { sql: 'customer_id', type: 'number' },
          status: { sql: 'status', type: 'string' },
          customer_name: { sql: \`\${bq_customers.name}\`, type: 'string' },
        },
        joins: {
          bq_customers: { relationship: 'many_to_one', sql: \`\${CUBE}.customer_id = \${bq_customers.id}\` },
        },
      });

      cube('bq_masked', {
        sql: 'SELECT * FROM masked',
        dataSource: 'analytics',
        dimensions: {
          id: { sql: 'id', type: 'number', primaryKey: true },
          status: { sql: \`\${pg_orders.status}\`, type: 'string', mask: 'hidden' },
        },
      });

      view('bq_view', {
        cubes: [
          { join_path: bq_orders, includes: ['count', 'status'] },
          { join_path: bq_orders.bq_customers, prefix: true, includes: ['name'] },
        ],
      });
    `;

    let compilerApi: CompilerApi;
    let builds: jest.SpyInstance;

    beforeEach(() => {
      compilerApi = new CompilerApi(
        {
          localPath: () => '/mock/path',
          dataSchemaFiles: () => Promise.resolve([{ fileName: 'model.js', content: model }]),
        },
        async ({ dataSource }) => (dataSource === 'analytics' ? 'bigquery' : 'postgres'),
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
          externalDbType: 'cubestore',
          sqlCache: false,
        }
      );
      builds = jest.spyOn(compilerApi, 'createQueryByDataSource');
    });

    afterEach(() => {
      builds.mockRestore();
      compilerApi.dispose();
    });

    const generate = async (query: Record<string, unknown>) => {
      const { sqlGenerator, compilers } = await compilerApi.getSqlGenerator({ timezone: 'UTC', ...query } as any);
      const [sql] = compilers.compiler.withQuery(sqlGenerator, () => sqlGenerator.buildSqlAndParams());
      const dataSource = compilers.compiler.withQuery(sqlGenerator, () => sqlGenerator.dataSource);
      return { sqlGenerator, sql, dataSource };
    };

    // Built straight in the right dialect, so it plans the query itself
    const generateWithoutPlan = async (query: Record<string, unknown>, dataSource: string) => {
      const compilers = await compilerApi.getCompilers();
      const sqlGenerator = await compilerApi.createQueryByDataSource(compilers, { timezone: 'UTC', ...query }, dataSource);
      const [sql] = compilers.compiler.withQuery(sqlGenerator, () => sqlGenerator.buildSqlAndParams());
      return sql;
    };

    const builtDataSources = () => builds.mock.calls.map(([, , dataSource]) => dataSource);

    describe.each([true, false])('useNativeSqlPlanner: %s', (useNativeSqlPlanner) => {
      test.each([
        ['member SQL that references another cube', {
          measures: ['bq_orders.count'],
          dimensions: ['bq_orders.customer_name'],
        }],
        ['a view', {
          measures: ['bq_view.count'],
          dimensions: ['bq_view.bq_customers_name'],
        }],
        ['a cube it only filters by', {
          measures: ['bq_orders.count'],
          filters: [{
            or: [
              { member: 'bq_customers.name', operator: 'equals', values: ['a'] },
              { member: 'bq_orders.status', operator: 'set' },
            ],
          }],
        }],
      ])('builds a query on %s once, in its data source\'s dialect from the plan', async (_, query) => {
        const { sqlGenerator, sql, dataSource } = await generate({ ...query, useNativeSqlPlanner });

        expect(sqlGenerator.constructor.name).toEqual('BigqueryQuery');
        expect(dataSource).toEqual('analytics');
        expect(builtDataSources()).toEqual(['analytics']);
        expect(builds.mock.calls[0][1].plan.dataSource).toEqual('analytics');
        expect(sql).toEqual(await generateWithoutPlan({ ...query, useNativeSqlPlanner }, 'analytics'));
      });
    });

    test('looks up the dbType of the planned data source only', async () => {
      // Compiling looks up the dbType of every data source, once
      await compilerApi.getCompilers();
      const dbTypes = jest.spyOn(compilerApi, 'getDbType');
      await compilerApi.getSqlGenerator({ measures: ['bq_orders.count'] } as any);

      expect(dbTypes.mock.calls).toEqual([['analytics']]);
    });

    test('builds a query on a masked member, which reads only its own cube, in its dialect', async () => {
      const { sqlGenerator } = await compilerApi.getSqlGenerator({
        dimensions: ['bq_masked.status'],
        maskedMembers: [{ member: 'bq_masked.status' }],
      } as any);

      expect(sqlGenerator.constructor.name).toEqual('BigqueryQuery');
      expect(builtDataSources()).toEqual(['analytics']);
    });

    test('builds a rollupJoin query across data sources once, in the first one\'s dialect', async () => {
      const { sqlGenerator, sql, dataSource } = await generate({
        measures: ['pg_orders.count'],
        dimensions: ['bq_customers.name'],
      });

      expect(sqlGenerator.constructor.name).toEqual('PostgresQuery');
      expect(dataSource).toEqual('default');
      expect(sql).toContain('pg_orders_by_status');
      expect(builtDataSources()).toEqual(['default']);
    });

    test('builds a query without members in the default data source', async () => {
      const { sqlGenerator } = await compilerApi.getSqlGenerator({} as any);

      expect(sqlGenerator.constructor.name).toEqual('PostgresQuery');
      expect(builtDataSources()).toEqual(['default']);
    });

    // The api-gateway builds those to initialize the SQL API of each data source
    test('builds a query without members in the given data source', async () => {
      const compilers = await compilerApi.getCompilers();
      const sqlGenerator = await compilerApi.createQueryByDataSource(compilers, {}, 'analytics');

      expect(sqlGenerator.constructor.name).toEqual('BigqueryQuery');
    });

    // The rollup's own query is built in its cube's data source, which the joined cube is not in
    test('rejects a rollup that joins a cube of another data source', async () => {
      const api = new CompilerApi(
        {
          localPath: () => '/mock/path',
          dataSchemaFiles: () => Promise.resolve([{
            fileName: 'cubes.js',
            content: `
              cube('orders', {
                sql: 'SELECT * FROM orders',
                joins: { users: { relationship: 'many_to_one', sql: \`\${CUBE}.user_id = \${users}.id\` } },
                measures: { count: { type: 'count' } },
                dimensions: {
                  id: { sql: 'id', type: 'number', primaryKey: true },
                  user_id: { sql: 'user_id', type: 'number' },
                },
                preAggregations: { byCity: { measures: [CUBE.count], dimensions: [users.city], external: true } },
              });
              cube('users', {
                sql: 'SELECT * FROM users',
                dataSource: 'crm',
                measures: { count: { type: 'count' } },
                dimensions: {
                  id: { sql: 'id', type: 'number', primaryKey: true },
                  city: { sql: 'city', type: 'string' },
                },
              });
            `
          }]),
        },
        async () => 'postgres',
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
          externalDbType: 'cubestore',
        }
      );

      try {
        await expect(api.getSql(
          { measures: ['orders.count'], dimensions: ['users.city'], preAggregationId: 'orders.byCity', timezone: 'UTC' } as any,
          { preAggregationsOnly: true },
        )).rejects.toThrow('To join across data sources use rollupJoin with Cube Store');
      } finally {
        api.dispose();
      }
    });
  });

  // BaseQuery throws for these, so planning without a dialect must not reach them
  describe('getSqlGenerator over dialect functions BaseQuery lacks', () => {
    const model = `
      cube('orders', {
        sql: 'SELECT * FROM orders',
        measures: {
          count: { type: 'count' },
          approx_users: { sql: 'user_id', type: 'count_distinct_approx' },
        },
        dimensions: {
          id: { sql: 'id', type: 'number', primaryKey: true },
          created_at: { sql: 'created_at', type: 'time' },
        },
      });
    `;

    let compilerApi: CompilerApi;

    beforeEach(() => {
      compilerApi = new CompilerApi(
        {
          localPath: () => '/mock/path',
          dataSchemaFiles: () => Promise.resolve([{ fileName: 'model.js', content: model }]),
        },
        async () => 'postgres',
        {
          logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
          sqlCache: false,
        }
      );
    });

    afterEach(() => {
      compilerApi.dispose();
    });

    test.each([
      ['an approximate distinct count', { measures: ['orders.approx_users'] }],
      // As the SQL API pushes down `date_trunc('day', orders.created_at)`
      ['a member expression over a time granularity', {
        measures: ['orders.count'],
        dimensions: [{
          cubeName: 'orders',
          name: 'created_at_day',
          expressionName: 'created_at_day',
          expression: (orders: any) => `${orders.created_at.day}`,
          definition: 'created_at.day',
          cubeParams: ['orders'],
        }],
      }],
    ])('builds a query on %s', async (_, query) => {
      const { sqlGenerator, compilers } = await compilerApi.getSqlGenerator({ timezone: 'UTC', ...query } as any);
      const [sql] = compilers.compiler.withQuery(sqlGenerator, () => sqlGenerator.buildSqlAndParams());

      expect(sqlGenerator.constructor.name).toEqual('PostgresQuery');
      expect(sql).toContain('orders');
    });
  });

  describe('createQueryFactory', () => {
    const repository: SchemaFileRepository = {
      localPath: () => '/mock/path',
      dataSchemaFiles: () => Promise.resolve([
        {
          fileName: 'model.js',
          content: `
            cube('orders', {
              sql: 'SELECT * FROM orders',
              measures: { count: { type: 'count' } },
            });
            cube('customers', {
              sql: 'SELECT * FROM customers',
              measures: { count: { type: 'count' } },
            });
            cube('events', {
              sql: 'SELECT * FROM events',
              dataSource: 'events',
              measures: { count: { type: 'count' } },
            });
            cube('sessions', {
              sql: 'SELECT * FROM sessions',
              dataSource: 'events',
              measures: { count: { type: 'count' } },
            });
          `
        }
      ])
    };

    test('resolves the dialect once per data source', async () => {
      const dbType = jest.fn(async ({ dataSource }) => (dataSource === 'events' ? 'mysql' : 'postgres'));
      const compilerApi = new CompilerApi(repository, dbType, {
        logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
      });

      try {
        const compilers = await compilerApi.getCompilers();
        dbType.mockClear();

        const queryFactory = await compilerApi.createQueryFactory(compilers);
        expect(dbType.mock.calls.map(([ctx]) => ctx.dataSource).sort()).toEqual(['default', 'events']);

        expect(queryFactory.createQuery('orders', compilers, {})).toBeInstanceOf(PostgresQuery);
        expect(queryFactory.createQuery('sessions', compilers, {})).toBeInstanceOf(MysqlQuery);
      } finally {
        compilerApi.dispose();
      }
    });
  });
});

describe('CompilerApi leafFilterImplies', () => {
  const repository: SchemaFileRepository = {
    localPath: () => '/mock/path',
    dataSchemaFiles: () => Promise.resolve([]),
  };
  const compilerApi = new CompilerApiTestable(repository, async () => 'postgres', {
    logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
  });

  afterAll(() => compilerApi.dispose());

  const leaf = (operator: string, values: (string | number)[]) => ({ member: 'statements.booked', operator, values });

  test('a range filter with reversed endpoints does not imply the policy range', () => {
    for (const operator of ['inDateRange', 'notInDateRange']) {
      expect(compilerApi.leafFilterImplies(
        leaf(operator, ['2025-03-31', '2025-02-01']),
        leaf(operator, ['2025-02-01', '2025-03-31']),
      )).toBe(false);
      expect(compilerApi.leafFilterImplies(
        leaf(operator, ['2025-02-01', '2025-03-31']),
        leaf(operator, ['2025-02-01', '2025-03-31']),
      )).toBe(true);
    }
  });

  test('date conditions only match the policy byte for byte', () => {
    const policy = leaf('inDateRange', ['2025-02-01', '2025-03-31']);
    const notImplied: [string, any[]][] = [
      ['inDateRange', ['2025-02-10', '2025-02-20']],
      ['inDateRange', ['2025-02-01T00:00:00.000', '2025-03-31T23:59:59.999']],
      ['inDateRange', ['2025-02-01T00:00:00.000Z', '2025-03-31T23:59:59.999Z']],
      ['inDateRange', ['2025-02-01', '2025-03-31', '2025-04-01']],
      ['inDateRange', ['2025-02-01']],
      ['notInDateRange', ['2025-02-01', '2025-03-31']],
      ['onTheDate', ['2025-02-01', '2025-03-31']],
      ['equals', ['2025-02-01', '2025-03-31']],
    ];

    for (const [operator, values] of notImplied) {
      expect(compilerApi.leafFilterImplies(leaf(operator, values), policy)).toBe(false);
    }

    expect(compilerApi.leafFilterImplies(leaf('afterDate', ['2025-03-01']), leaf('afterDate', ['2025-02-01']))).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('beforeDate', ['2025-02-01']), leaf('beforeOrOnDate', ['2025-02-01']))).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('gt', ['2025-03-01']), leaf('gt', ['2025-02-01']))).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('afterDate', ['2025-02-01']), leaf('afterDate', ['2025-02-01']))).toBe(true);
  });

  test('null is not the string "null"', () => {
    expect(compilerApi.leafFilterImplies(leaf('equals', ['null']), leaf('equals', [null] as any))).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('equals', ['null']), leaf('equals', ['a', null] as any))).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('notEquals', ['a', 'null']), leaf('notEquals', ['a', null] as any))).toBe(false);
    expect(compilerApi.leafFilterImplies(
      leaf('inDateRange', ['null', 'null']),
      leaf('inDateRange', [null, null] as any),
    )).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('equals', ['undefined']), leaf('equals', [undefined] as any))).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('equals', [['a', 'b']] as any), leaf('equals', ['a,b']))).toBe(false);
  });

  test('values that are not an array never imply', () => {
    expect(compilerApi.leafFilterImplies(
      leaf('inDateRange', ['2025-02-01', '2025-03-31']),
      { member: 'statements.booked', operator: 'inDateRange', values: 'last month' },
    )).toBe(false);
  });

  test('numeric bounds only compare plain decimals', () => {
    const loose = ['0x100', '0b1111111', '0o777', '', ' ', 'Infinity', '1e3', ' 200', '+200'];

    for (const value of loose) {
      expect(compilerApi.leafFilterImplies(leaf('gt', [value]), leaf('gt', ['100']))).toBe(false);
    }
    expect(compilerApi.leafFilterImplies(
      leaf('gt', ['9007199254740992']),
      leaf('gt', ['9007199254740993']),
    )).toBe(false);

    expect(compilerApi.leafFilterImplies(leaf('gt', ['200']), leaf('gt', ['100']))).toBe(true);
    expect(compilerApi.leafFilterImplies(leaf('gt', ['100.5']), leaf('gte', ['100']))).toBe(true);
    expect(compilerApi.leafFilterImplies(leaf('lt', ['-3']), leaf('lt', ['-2.5']))).toBe(true);
    expect(compilerApi.leafFilterImplies(leaf('gt', ['50']), leaf('gt', ['100']))).toBe(false);
  });

  test.each<[string, string, boolean[]]>([
    ['gt', 'gt', [false, true, true]],
    ['gt', 'gte', [false, true, true]],
    ['gte', 'gt', [false, false, false]],
    ['gte', 'gte', [false, true, true]],
    ['lt', 'lt', [true, true, false]],
    ['lt', 'lte', [true, true, false]],
    ['lte', 'lt', [false, false, false]],
    ['lte', 'lte', [true, true, false]],
    ['gt', 'lt', [false, false, false]],
    ['gt', 'lte', [false, false, false]],
    ['gte', 'lt', [false, false, false]],
    ['gte', 'lte', [false, false, false]],
    ['lt', 'gt', [false, false, false]],
    ['lt', 'gte', [false, false, false]],
    ['lte', 'gt', [false, false, false]],
    ['lte', 'gte', [false, false, false]],
  ])('query %s versus policy %s at lower, equal and higher bounds', (queryOperator, policyOperator, expected) => {
    const actual = ['10', '20', '30'].map(value => compilerApi.leafFilterImplies(
      leaf(queryOperator, [value]), leaf(policyOperator, ['20']),
    ));
    expect(actual).toEqual(expected);
  });

  test.each<[string, string, boolean, boolean]>([
    ['1', '-1', true, false],
    ['-1', '1', false, true],
    ['0', '-0.1', true, false],
    ['0', '0.1', false, true],
    ['-0.1', '0', false, true],
    ['0.1', '-0', true, false],
  ])('compares query bound %s with policy bound %s across zero', (queryBound, policyBound, lower, upper) => {
    for (const [operator, expected] of [['gt', lower], ['gte', lower], ['lt', upper], ['lte', upper]] as const) {
      expect(compilerApi.leafFilterImplies(
        leaf(operator, [queryBound]), leaf(operator, [policyBound]),
      )).toBe(expected);
    }
  });

  test('numeric bounds compare as numbers of any length', () => {
    const implies = (qOp: string, q: string, tOp: string, t: string) => compilerApi.leafFilterImplies(leaf(qOp, [q]), leaf(tOp, [t]));

    // Number() reads both of these as 9007199254740992.
    expect(implies('gt', '9007199254740993', 'gt', '9007199254740992')).toBe(true);
    expect(implies('lt', '9007199254740992', 'lt', '9007199254740993')).toBe(true);
    expect(implies('lt', '9007199254740993', 'lt', '9007199254740992')).toBe(false);
    expect(implies('gte', '12345678901234567890.123456789013', 'gte', '12345678901234567890.123456789012')).toBe(true);
    expect(implies('gte', '12345678901234567890.123456789011', 'gte', '12345678901234567890.123456789012')).toBe(false);
    expect(implies('lte', '-12345678901234567890.5', 'lte', '-12345678901234567890.4')).toBe(true);
    expect(implies('gt', '-12345678901234567890.5', 'gt', '-12345678901234567890.4')).toBe(false);

    expect(implies('gt', '100', 'gt', '99.999')).toBe(true);
    expect(implies('gt', '0100.50', 'gte', '100.5')).toBe(true);
    expect(implies('gt', '9', 'gt', '10')).toBe(false);
    expect(implies('gt', '-0', 'gt', '0.0')).toBe(true);
    expect(implies('lt', '-9', 'lt', '-10')).toBe(false);
    expect(implies('lt', '-10', 'lt', '-9')).toBe(true);
    expect(implies('gt', '-1', 'gt', '1')).toBe(false);
  });

  test('an inclusive query bound never implies an exclusive policy bound', () => {
    const implies = (qOp: string, q: string, tOp: string, t: string) => compilerApi.leafFilterImplies(leaf(qOp, [q]), leaf(tOp, [t]));

    // The bound is sent untyped and takes the column type: a `real` column runs
    // `amount >= 1.00000001` as `amount >= 1`, which returns the `amount = 1` row.
    expect(implies('gte', '1.00000001', 'gt', '1')).toBe(false);
    expect(implies('lte', '0.99999999', 'lt', '1')).toBe(false);
    expect(implies('gte', '100.004', 'gt', '100')).toBe(false);
    expect(implies('gte', '9007199254740993', 'gt', '9007199254740992')).toBe(false);
    expect(implies('lte', '9007199254740992', 'lt', '9007199254740993')).toBe(false);
    expect(implies('gte', '100.5', 'gt', '100')).toBe(false);
    expect(implies('gte', '200', 'gt', '100')).toBe(false);
    expect(implies('lte', '-3', 'lt', '-2.5')).toBe(false);
    expect(implies('gte', '100', 'gt', '100')).toBe(false);
    expect(implies('lte', '100', 'lt', '100')).toBe(false);

    // Rounding keeps the order of the bounds, so the other pairs still hold.
    expect(implies('gt', '1.00000001', 'gt', '1')).toBe(true);
    expect(implies('gte', '1.00000001', 'gte', '1')).toBe(true);
    expect(implies('gt', '1', 'gte', '1')).toBe(true);
    expect(implies('lt', '1', 'lte', '1')).toBe(true);
  });

  test('numeric bounds only compare on number dimensions', () => {
    // As text '1000' passes `gt '100'` and fails `gt '20'`.
    expect(compilerApi.leafFilterImplies(leaf('gt', ['100']), leaf('gt', ['20']), () => false)).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('lt', ['-3']), leaf('lt', ['-2.5']), () => false)).toBe(false);
    expect(compilerApi.leafFilterImplies(leaf('gt', ['20']), leaf('gt', ['20']), () => false)).toBe(true);
  });

  test('an empty policy group does not unmask', () => {
    const queryFilters = [leaf('equals', ['a'])];
    expect(compilerApi.queryFiltersImplyFilter(queryFilters, { and: [] })).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter(queryFilters, { or: [] })).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter(queryFilters, {})).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter([{ or: queryFilters }], leaf('equals', ['a']))).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter([{ and: queryFilters }], leaf('equals', ['a']))).toBe(true);
  });

  test('an AND policy requires every condition, including nested conditions on other members', () => {
    const amount = leaf('gt', ['20']);
    const status = { member: 'statements.status', operator: 'equals', values: ['paid'] };
    const country = { member: 'statements.country', operator: 'equals', values: ['NL'] };
    const policy = { and: [amount, { and: [status, country] }] };
    const narrower = leaf('gt', ['100']);

    expect(compilerApi.queryFiltersImplyFilter([narrower], policy)).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter([narrower, status], policy)).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter([{ and: [narrower, { and: [status, country] }] }], policy)).toBe(true);
  });

  test('an OR policy requires one complete branch', () => {
    const status = { member: 'statements.status', operator: 'equals', values: ['paid'] };
    const policy = { or: [{ and: [leaf('gt', ['20']), status] }, leaf('lt', ['-20'])] };

    expect(compilerApi.queryFiltersImplyFilter([leaf('gt', ['100'])], policy)).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter([leaf('gt', ['100']), status], policy)).toBe(true);
    expect(compilerApi.queryFiltersImplyFilter([leaf('lt', ['-100'])], policy)).toBe(true);
    expect(compilerApi.queryFiltersImplyFilter([leaf('equals', ['0'])], policy)).toBe(false);
  });

  test.each(['and', 'or'])('a nested %s policy preserves each member type', (operator) => {
    const numericPolicy = leaf('gt', ['20']);
    const numericQuery = leaf('gt', ['100']);
    const stringPolicy = { ...numericPolicy, member: 'statements.code' };
    const stringQuery = { ...numericQuery, member: 'statements.code' };
    const isNumberDimension = (member: string) => member === 'statements.booked';

    expect(compilerApi.queryFiltersImplyFilter(
      [numericQuery, stringQuery],
      { [operator]: [{ and: [numericPolicy, stringPolicy] }] },
      isNumberDimension,
    )).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter(
      [numericQuery, stringPolicy],
      { [operator]: [{ and: [numericPolicy, stringPolicy] }] },
      isNumberDimension,
    )).toBe(true);
    expect(compilerApi.queryFiltersImplyFilter(
      [stringQuery], { [operator]: [stringPolicy] }, isNumberDimension,
    )).toBe(false);
  });

  test('conditions inside query OR groups cannot prove a policy, even inside AND groups', () => {
    const policy = leaf('gt', ['20']);
    const alternatives = { or: [leaf('gt', ['100']), leaf('lt', ['0'])] };
    const status = { member: 'statements.status', operator: 'equals', values: ['paid'] };

    expect(compilerApi.queryFiltersImplyFilter([{ and: [status, alternatives] }], policy)).toBe(false);
    expect(compilerApi.queryFiltersImplyFilter([{ and: [policy, alternatives] }], policy)).toBe(true);
  });

  test('set operators still match regardless of value order', () => {
    expect(compilerApi.leafFilterImplies(leaf('equals', ['b', 'a']), leaf('equals', ['a', 'b']))).toBe(true);
    expect(compilerApi.leafFilterImplies(leaf('notEquals', ['b', 'a']), leaf('notEquals', ['a', 'b']))).toBe(true);
  });
});

describe('CompilerApi externalPreAggregationMembers', () => {
  // cubesql plans a scan over a Cube Store rollup only when the scan's members fit one
  // of these sets, so each external rollup has to show up with every member it holds,
  // rollup joins expanded, members reading those (even through others) included, and
  // views spelled in their own member names. `amount` reads none of them.
  const model = `
cubes:
  - name: orders
    sql: SELECT * FROM orders
    joins:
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
      - name: created_at
        sql: created_at
        type: time
      - name: status_label
        sql: "CONCAT({CUBE.status}, '!')"
        type: string
    measures:
      - name: count
        type: count
      - name: amount
        sql: amount
        type: sum
      - name: double_count
        sql: "{CUBE.count} * 2"
        type: number
      - name: double_count_share
        sql: "{CUBE.double_count} / 2"
        type: number
    pre_aggregations:
      - name: main
        external: true
        dimensions:
          - status
          - customers.gender
        measures:
          - count
        time_dimension: created_at
        granularity: day
      - name: internal
        external: false
        dimensions:
          - status
  - name: customers
    sql: SELECT * FROM customers
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: gender
        sql: gender
        type: string
    measures:
      - name: count
        type: count

views:
  - name: orders_view
    cubes:
      - join_path: orders
        includes:
          - status
          - count
      - join_path: orders.customers
        prefix: true
        includes:
          - gender
`;

  test('lists the members of every external rollup, views in their own names', async () => {
    const compilerApi = new CompilerApi(
      {
        localPath: () => '/mock/path',
        dataSchemaFiles: () => Promise.resolve([{ fileName: 'orders.yml', content: model }]),
      },
      async () => 'postgres',
      {
        logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
      }
    );

    try {
      const rollups = (await compilerApi.externalPreAggregationMembers())
        .map((members) => [...members].sort());

      expect(rollups).toEqual([
        [
          'customers.gender', 'orders.count', 'orders.created_at', 'orders.double_count',
          'orders.double_count_share', 'orders.status', 'orders.status_label',
        ],
        ['orders_view.count', 'orders_view.customers_gender', 'orders_view.status'],
      ]);
    } finally {
      compilerApi.dispose();
    }
  });
});

describe('CompilerApi conditional mask lifting', () => {
  const model = `
cubes:
  - name: orders
    sql_table: orders
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: created_at
        sql: created_at
        type: time
      - name: created_at_ref
        sql: "{CUBE.created_at}"
        type: time
      - name: status
        sql: status
        type: string
      - name: status_all_time
        multi_stage: true
        sql: "{CUBE.status}"
        type: string
        filter:
          exclude:
            - orders.created_at
      - name: status_keep_only_id
        multi_stage: true
        sql: "{CUBE.status}"
        type: string
        filter:
          keep_only:
            - orders.id
      - name: code
        sql: code
        type: string
      - name: amount
        sql: amount
        type: number
    measures:
      - name: total
        sql: amount
        type: sum
      - name: total_prev_month
        multi_stage: true
        sql: "{total}"
        type: number
        time_shift:
          - time_dimension: created_at
            interval: 1 month
            type: prior
      - name: total_prev_month_doubled
        multi_stage: true
        sql: "{total_prev_month} * 2"
        type: number
      - name: total_all_time
        multi_stage: true
        sql: "{total}"
        type: sum
        filter:
          exclude:
            - orders.created_at
      - name: total_all_time_doubled
        multi_stage: true
        sql: "{total_all_time} * 2"
        type: number
      - name: total_keep_only_id
        multi_stage: true
        sql: "{total}"
        type: sum
        filter:
          keep_only:
            - orders.id
      - name: total_any_status
        multi_stage: true
        sql: "{total}"
        type: sum
        filter:
          exclude:
            - orders.status
      - name: total_keep_only_created_at
        multi_stage: true
        sql: "{total}"
        type: sum
        filter:
          keep_only:
            - orders.created_at
      - name: total_from_march
        multi_stage: true
        sql: "{total}"
        type: sum
        filter:
          include:
            - member: orders.created_at
              operator: afterOrOnDate
              values: ["2025-03-01"]
    access_policy:
      - group: "*"
        member_level:
          includes: []
        member_masking:
          includes: "*"
      - group: dates
        member_level:
          includes: "*"
        row_level:
          filters:
            - member: created_at
              operator: inDateRange
              values: ["2025-02-01", "2025-03-31"]
      - group: dates_ref
        member_level:
          includes: "*"
        row_level:
          filters:
            - member: created_at_ref
              operator: inDateRange
              values: ["2025-02-01", "2025-03-31"]
      - group: codes
        member_level:
          includes: "*"
        row_level:
          filters:
            - member: code
              operator: gt
              values: ["20"]
      - group: amounts
        member_level:
          includes: "*"
        row_level:
          filters:
            - member: amount
              operator: gt
              values: ["20"]
`;
  const repository: SchemaFileRepository = {
    localPath: () => '/mock/path',
    dataSchemaFiles: () => Promise.resolve([{ fileName: 'model.yml', content: model }]),
  };
  const compilerApi = new CompilerApi(repository, async () => 'postgres', {
    logger: () => {}, // eslint-disable-line @typescript-eslint/no-empty-function
    contextToGroups: async (context: any) => context.securityContext.groups,
  });

  afterAll(() => compilerApi.dispose());

  const maskedMembersOf = async (group: string, members: any, filter: any) => {
    const query: any = { timezone: 'UTC', ...members, filters: [filter] };
    const context: any = { securityContext: { groups: [group] }, requestId: 'test' };
    const result = await compilerApi.applyRowLevelSecurity(query, query, context);
    return ((result.query as any).maskedMembers || []).map((m: any) => m.member);
  };

  const maskedMembers = (group: string, measure: string, filter: any) => (
    maskedMembersOf(group, { measures: [`orders.${measure}`] }, filter)
  );

  const policyRange = { member: 'orders.created_at', operator: 'inDateRange', values: ['2025-02-01', '2025-03-31'] };

  test('the policy filter unmasks a measure that reads the filtered rows', async () => {
    expect(await maskedMembers('dates', 'total', policyRange)).toEqual([]);
  });

  test('a time-shifted measure stays masked, also behind another measure', async () => {
    expect(await maskedMembers('dates', 'total_prev_month', policyRange)).toContain('orders.total_prev_month');
    expect(await maskedMembers('dates', 'total_prev_month_doubled', policyRange))
      .toContain('orders.total_prev_month_doubled');
  });

  test('a measure whose filter directive drops query filters stays masked, also behind another measure', async () => {
    for (const measure of ['total_all_time', 'total_all_time_doubled', 'total_keep_only_id']) {
      expect(await maskedMembers('dates', measure, policyRange)).toContain(`orders.${measure}`);
    }
  });

  test('a dimension whose filter directive drops query filters stays masked', async () => {
    for (const dimension of ['status_all_time', 'status_keep_only_id']) {
      expect(await maskedMembersOf('dates', { dimensions: [`orders.${dimension}`] }, policyRange))
        .toContain(`orders.${dimension}`);
    }
  });

  test('such a dimension keeps the mask on a measure queried next to it', async () => {
    const members = { measures: ['orders.total'], dimensions: ['orders.status_all_time'] };
    expect(await maskedMembersOf('dates', members, policyRange)).toContain('orders.total');
    expect(await maskedMembersOf('dates', { measures: ['orders.total'], dimensions: ['orders.status'] }, policyRange))
      .toEqual([]);
  });

  // The planner drops a filter on created_at_ref when created_at is excluded,
  // although the directive doesn't name the member the policy filters on.
  test('excluding a member the policy filter only references keeps the mask', async () => {
    const refRange = { ...policyRange, member: 'orders.created_at_ref' };
    expect(await maskedMembers('dates_ref', 'total', refRange)).toEqual([]);
    expect(await maskedMembers('dates_ref', 'total_all_time', refRange)).toContain('orders.total_all_time');
  });

  test('a directive that leaves the policy filter in place still keeps the mask', async () => {
    for (const measure of ['total_any_status', 'total_keep_only_created_at']) {
      expect(await maskedMembers('dates', measure, policyRange)).toContain(`orders.${measure}`);
    }
  });

  test('a filter directive that only adds filters does not keep the mask', async () => {
    expect(await maskedMembers('dates', 'total_from_march', policyRange)).toEqual([]);
  });

  test('a narrower bound unmasks on a number dimension only', async () => {
    const narrower = (member: string) => ({ member: `orders.${member}`, operator: 'gt', values: ['100'] });

    expect(await maskedMembers('amounts', 'total', narrower('amount'))).toEqual([]);
    expect(await maskedMembers('codes', 'total', narrower('code'))).toContain('orders.total');
  });

  test('an inclusive bound above an exclusive policy bound keeps the mask', async () => {
    const amount = (operator: string, value: string) => ({ member: 'orders.amount', operator, values: [value] });

    expect(await maskedMembers('amounts', 'total', amount('gte', '20.0000001'))).toContain('orders.total');
    expect(await maskedMembers('amounts', 'total', amount('gte', '100'))).toContain('orders.total');
    expect(await maskedMembers('amounts', 'total', amount('gt', '20.0000001'))).toEqual([]);
  });
});
