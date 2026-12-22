import { BaseQuery, UserError } from '@cubejs-backend/schema-compiler';

type JoinTree = ReturnType<BaseQuery['joinGraph']['recordJoins']>[number];

/** An id no rollup has: with it as `preAggregationId`, a query is planned as if there were none. */
export const NO_PRE_AGGREGATION = 'none';

/** The rollups a lambda or a rollup join is made of, as `<cube>.<name>`. */
function rollupPaths(cubeEvaluator: any, cubeName: string, preAggregation: any): string[] {
  return preAggregation.rollupReferences ?
    [].concat(cubeEvaluator.evaluateRollupReferences(cubeName, preAggregation.rollupReferences)) :
    [];
}

/**
 * The parts of a member definition that reach no other member, or do so by SQL that is read here.
 * With any other part, such as a case, a sub query or a stage of its own, the planner has to tell.
 */
const PLAIN_PARTS = new Set([
  'name', 'type', 'sql', 'filters', 'title', 'shortTitle', 'description', 'format', 'currency', 'meta', 'shown', 'public',
  'primaryKey', 'primaryKeyShown', 'propagateFiltersToSubQuery', 'ownedByCube', 'aliasMember', 'aliases', 'granularities',
  'drillMembers', 'drillMemberReferences', 'drillMembersGrouped', 'cumulative',
]);

/**
 * Collects every cube and view a planned query touches, for deciding who may run it: a missed
 * cube is a data leak, one too many only refuses a query.
 *
 * The joins come from the planner itself: which path it takes through the join graph depends on
 * how it orders and groups the members, so that can't be derived from the query. The members add
 * what no join tells: views, joins through an alias, the order, and definitions whose SQL is
 * rendered outside of the plan.
 *
 * Members are evaluated anew rather than through the caches of `collectFrom`: those outlive the
 * security context, and don't tell the patched measures of one cube apart.
 */
class QueryCubeNamesCollector {
  public readonly cubeNames = new Set<string>();

  /** Whether the members that were read may reach more than reading their SQL tells. */
  public needsPlan = false;

  // `any`: the evaluator is loosely typed
  private readonly cubeEvaluator: any;

  public constructor(private readonly query: BaseQuery, private readonly joins: JoinTree[]) {
    this.cubeEvaluator = query.cubeEvaluator;
  }

  public collect(): void {
    this.query.allCubeNames.forEach(name => this.addCube(name));
    this.collectJoins();
    this.collectMembers();
    this.collectFromCubes();
  }

  /** Collects for a query on one cube, or on one of its members. */
  public collectPath(path: string): void {
    if (this.cubeEvaluator.cubeExists(path)) {
      this.addCube(path);
    } else {
      this.readMember(this.newMember(path));
    }
    this.collectFromCubes();
  }

  /** What every query on the collected cubes touches, whatever its members. */
  private collectFromCubes(): void {
    this.collectIncludedCubes();
    this.collectDefaultFilters();
    this.collectLambdaRollups();
  }

  private collectJoins(): void {
    for (const { root, joins } of [this.query.join, ...this.joins].filter((tree): tree is JoinTree => !!tree)) {
      this.addCube(root);
      joins.forEach(({ from, to, originalFrom, originalTo }) => (
        [from, to, originalFrom, originalTo].forEach(name => this.addCube(name))
      ));
    }
  }

  private collectMembers(): void {
    const { query } = this;
    const members: any[] = [
      ...query.allMembersConcat(false).flatMap((m: any) => m.getMembers().flat(Infinity)),
      ...query.joinMembersFromCustomSubQuery().flatMap(m => m.getMembers()),
      ...this.orderPaths().map(path => this.newMember(path)),
    ];
    [query.options.joinHints || []].flat().forEach(hint => this.addPath(hint));
    members.forEach(member => this.readMember(member));
  }

  /** A view counts for all cubes it includes, also when the query uses members of one of them. */
  private collectIncludedCubes(): void {
    for (const cubeName of this.cubeNames) {
      for (const { path, memberPath } of this.cubeEvaluator.cubeFromPath(cubeName).includedMembers || []) {
        this.addPath(path || memberPath);
      }
    }
  }

  /** Every default filter of a view counts, also one that a filter of this query releases. */
  private collectDefaultFilters(): void {
    // Also visits the cubes that are added on the way
    for (const cubeName of this.cubeNames) {
      for (const { memberReference } of this.cubeEvaluator.cubeFromPath(cubeName).defaultFilters || []) {
        this.readMember(this.newMember(memberReference));
      }
    }
  }

  /** A lambda pre-aggregation unions the rollups of other cubes with those of its own. */
  private collectLambdaRollups(): void {
    for (const cubeName of [...this.cubeNames]) {
      for (const preAggregation of Object.values<any>(this.cubeEvaluator.preAggregationsForCube(cubeName))) {
        if (preAggregation.type === 'rollupLambda') {
          rollupPaths(this.cubeEvaluator, cubeName, preAggregation).forEach(rollup => this.addPath(rollup));
        }
      }
    }
  }

  private readMember(member: any): void {
    const { query } = this;
    const reading = {
      cubeNames: [] as string[],
      memberNames: [] as string[],
      joinHints: [] as (string | string[])[],
      subQueryDimensions: [] as string[],
    };
    const instance = member.aliasPath && this.cubeEvaluator.resolveMemberPath(member.aliasPath);
    query.evaluateSymbolSqlWithContext(() => {
      query.traverseSymbol(member);
      this.lateSql(reading.memberNames).forEach(symbol => query.traverseSymbol(symbol));
    }, {
      ...reading,
      instanceMemberNames: true,
      ...(instance ? { memberInstance: { path: instance.instancePath, cube: instance.targetCube } } : {}),
    });

    this.needsPlan = this.needsPlan || reading.memberNames.some(name => (
      Object.keys(this.resolveMember(name)?.definition || {}).some(part => !PLAIN_PARTS.has(part))
    ));
    this.addCube(member.cube().name);
    [
      member.joinHint || [],
      member.aliasPath || [],
      ...reading.cubeNames,
      ...reading.memberNames,
      ...reading.joinHints,
    ].forEach(path => this.addPath(path));
  }

  /**
   * SQL in the definition of a member that is rendered after the joins are planned: the format
   * of a measure, and the time shifts of a calendar.
   */
  private lateSql(memberNames: string[]): any[] {
    return memberNames.map(name => this.resolveMember(name)).filter(resolved => !!resolved?.definition).flatMap(
      ({ cubeName, definition }) => [definition.format, ...[].concat(definition.timeShift || [])]
        .filter((part: any) => part?.sql)
        .map((part: any) => ({
          path: (): null => null,
          cube: () => this.cubeEvaluator.cubeFromPath(cubeName),
          definition: () => ({ sql: part.sql }),
        }))
    );
  }

  /** The order comes as `[path, direction]` before the gateway remaps it, as `{ id }` after. */
  private orderPaths(): string[] {
    const { order } = this.query.options as { order?: any };
    const ids = Array.isArray(order) ? order.map(item => (Array.isArray(item) ? item[0] : item?.id)) : Object.keys(order || {});
    // Any other id names a member expression of the query
    return ids.filter(id => typeof id === 'string' && this.resolveMember(id));
  }

  private newMember(path: string): any {
    const { query } = this;
    const { fullPath, targetPath } = this.cubeEvaluator.resolveMemberPath(path) || { fullPath: path, targetPath: path };
    if (this.cubeEvaluator.isMeasure(targetPath)) {
      return query.newMeasure(fullPath);
    }
    return this.cubeEvaluator.isSegment(targetPath) ? query.newSegment(fullPath) : query.newDimension(fullPath);
  }

  private resolveMember(path: string): { path: string, cubeName: string, definition: any } | null {
    const resolved = this.cubeEvaluator.resolveMemberPath(path);
    if (!resolved) {
      return null;
    }
    const { targetCube, member, fullPath } = resolved;
    const { measures, dimensions, segments } = this.cubeEvaluator.cubeFromPath(targetCube);
    return { path: fullPath, cubeName: targetCube, definition: measures?.[member] || dimensions?.[member] || segments?.[member] };
  }

  /** Adds every cube a member path or join path goes through, following join aliases. */
  private addPath(path: string | string[]): void {
    const [first, ...rest] = Array.isArray(path) ? path : path.split('.');
    let current = first;
    this.addCube(current);

    for (const step of rest) {
      const join = this.cubeEvaluator.cubeExists(current) &&
        (this.cubeEvaluator.cubeFromPath(current).joins || []).find((j: any) => (j.alias ?? j.name) === step);
      const next = join ? join.name : step;
      if (!this.cubeEvaluator.cubeExists(next)) {
        // The member, or its granularity
        return;
      }
      current = next;
      this.addCube(current);
    }
  }

  private addCube(name: string): void {
    if (this.cubeEvaluator.cubeExists(name)) {
      this.cubeNames.add(name);
    }
  }
}

/**
 * The joins the planner asks for to build the SQL of `query`. Create it with
 * `NO_PRE_AGGREGATION`: from a rollup, not every cube of the query is joined.
 */
export function recordJoins(query: BaseQuery): JoinTree[] {
  // Else the legacy planner still tries all rollups, and the joins of those are no part of the query
  query.preAggregations.setNativePreAggregationResult(undefined, undefined);

  return query.joinGraph.recordJoins(() => {
    if (query.useNativeSqlPlanner) {
      // Plans the joins like the SQL build does, without rendering the SQL
      try {
        query.findPreAggregationForQueryRust();
      } catch (e: any) {
        throw e.name === 'TesseractUserError' ? new UserError(e.message) : e;
      }
    } else {
      // Not buildSqlAndParams(), whose cached result would ask for no join
      query.buildParamAnnotatedSql();
    }
  });
}

/** @param joins those of `recordJoins` for the same query */
export function collectQueryCubeNames(query: BaseQuery, joins: JoinTree[]): string[] {
  const collector = new QueryCubeNamesCollector(query, joins);
  collector.collect();
  return [...collector.cubeNames];
}

/** Whether a rollup join of one of these cubes may serve a query, see `matchedRollupJoinCubes`. */
export function haveRollupJoin(cubeEvaluator: any, cubeNames: string[]): boolean {
  return cubeNames.some(name => Object.values<any>(cubeEvaluator.preAggregationsForCube(name))
    .some(({ type }) => type === 'rollupJoin'));
}

/**
 * The cubes and views that a query on `path`, a cube or one of its members, touches, as far as its
 * SQL tells. That is all of them unless `needsPlan`.
 *
 * @param query one without members
 */
export function readCubeNames(query: BaseQuery, path: string): { cubeNames: string[], needsPlan: boolean } {
  const collector = new QueryCubeNamesCollector(query, []);
  collector.collectPath(path);
  const cubeNames = [...collector.cubeNames];
  return {
    cubeNames,
    // Several cubes are joined by a path that only the planner knows
    needsPlan: collector.needsPlan || cubeNames.length > 1 || haveRollupJoin(query.cubeEvaluator, cubeNames),
  };
}

/**
 * The cubes whose rollups are joined to serve `query`, which can be more than the query itself
 * touches. `query` is planned with its pre-aggregations.
 */
export function matchedRollupJoinCubes(query: BaseQuery): string[] {
  const cubeEvaluator: any = query.cubeEvaluator;
  const matched = query.preAggregations.findPreAggregationForQuery();
  const matches = [
    ...(matched ? [matched.preAggregationId] : []),
    ...query.preAggregations.nativeUsageIds(),
  ];

  return [...new Set(matches.flatMap(id => {
    const [cubeName, name] = id.split('.');
    const preAggregation = cubeEvaluator.preAggregationsForCube(cubeName)[name];
    return preAggregation?.type === 'rollupJoin' ? rollupPaths(cubeEvaluator, cubeName, preAggregation) : [];
  }).map(rollup => rollup.split('.')[0]))];
}
