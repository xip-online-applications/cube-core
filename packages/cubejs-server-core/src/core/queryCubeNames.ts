import type { BaseQuery } from '@cubejs-backend/schema-compiler';

type JoinHints = (string | string[])[];

/** What evaluating one member of a query reads. */
type Reading = {
  cubeNames: string[];
  memberNames: string[];
  joinHints: JoinHints;
  subQueryDimensions: string[];
};

/**
 * Collects every cube and view a planned query touches, for deciding who may run it: a missed
 * cube is a data leak, one too many only refuses a query. `allCubeNames` and `join` of the query
 * are not enough for that. They leave out what the planner adds later (subquery dimensions, the
 * joins per fact, the grain and filters of multi-stage measures), views, and the order.
 *
 * Members are evaluated anew rather than through the caches of `collectFrom`: those outlive the
 * security context, and don't tell the patched measures of one cube apart.
 */
class QueryCubeNamesCollector {
  public readonly cubeNames = new Set<string>();

  private readonly visitedSubQueries = new Set<string>();

  // `any`: the evaluator is loosely typed, and members include pseudo-members
  public constructor(private readonly cubeEvaluator: any) {
  }

  public collect(query: BaseQuery): void {
    query.allCubeNames.forEach(name => this.addCube(name));

    const hintSets = this.collectMembers(query);
    const trees = hintSets.flatMap(hints => (hints.length ? query.tryJoinTreeForHints(hints) : []));

    for (const tree of [query.join, ...trees]) {
      this.collectJoin(query, tree);
    }
  }

  /** A lambda pre-aggregation unions the rollups of other cubes with those of its own. */
  public collectLambdaRollups(): void {
    for (const cubeName of [...this.cubeNames]) {
      for (const preAggregation of Object.values<any>(this.cubeEvaluator.preAggregationsForCube(cubeName))) {
        if (preAggregation.type === 'rollupLambda' && preAggregation.rollupReferences) {
          [].concat(this.cubeEvaluator.evaluateRollupReferences(cubeName, preAggregation.rollupReferences))
            .forEach((rollup: string) => this.addPath(rollup));
        }
      }
    }
  }

  /**
   * Adds the cubes the members of the query read. Returns the join hints of each join the planner
   * may build: it joins every measure to the other members on its own when there are several facts.
   */
  private collectMembers(query: BaseQuery): JoinHints[] {
    const baseHints: JoinHints = [...(query.options.joinHints || [])];
    const measureHints: JoinHints[] = [];
    const seenMembers = new Set<string>();
    baseHints.forEach(hint => this.addPath(hint));

    const members: any[] = [
      ...query.allMembersConcat(false).flatMap((m: any) => m.getMembers().flat(Infinity)),
      ...query.joinMembersFromCustomSubQuery().flatMap(m => m.getMembers()),
      ...this.orderPaths(query).map(path => this.newMember(query, path)),
    ];

    for (let member = members.shift(); member; member = members.shift()) {
      const reading = this.read(query, member);
      const hints: JoinHints = [...(member.joinHint?.length ? [member.joinHint] : []), ...reading.joinHints];
      if (member.measure) {
        measureHints.push(hints);
      } else {
        baseHints.push(...hints);
      }

      const readMembers = reading.memberNames.map(name => this.resolveMember(name)).filter(Boolean);
      const isMultiStage = readMembers.some(({ definition }) => definition.multiStage);

      for (const { path, cubeName, definition } of readMembers) {
        if (!seenMembers.has(path)) {
          seenMembers.add(path);
          members.push(
            ...this.addedPaths(cubeName, definition).map(added => this.newMember(query, added)),
            ...this.skippedSqlMembers(cubeName, definition),
          );
          // The stages below a multi-stage measure are joined on their own
          if (isMultiStage && !definition.multiStage && this.cubeEvaluator.isMeasure(path)) {
            members.push(query.newMeasure(path));
          }
        }
      }
    }

    return [baseHints, ...measureHints, ...measureHints.map(hints => [...hints, ...baseHints])];
  }

  private collectJoin(query: BaseQuery, tree: BaseQuery['join'] | null): void {
    if (!tree) {
      return;
    }
    this.addCube(tree.root);
    tree.joins.forEach(({ from, to, originalFrom, originalTo }) => (
      [from, to, originalFrom, originalTo].forEach(name => this.addCube(name))
    ));
    query.joinMembersFromJoin(tree).flatMap(m => m.getMembers()).forEach(m => this.read(query, m));
  }

  private read(query: BaseQuery, member: any): Reading {
    const reading: Reading = { cubeNames: [], memberNames: [], joinHints: [], subQueryDimensions: [] };
    const instance = member.aliasPath && this.cubeEvaluator.resolveMemberPath(member.aliasPath);
    query.evaluateSymbolSqlWithContext(() => query.traverseSymbol(member), {
      ...reading,
      instanceMemberNames: true,
      ...(instance ? { memberInstance: { path: instance.instancePath, cube: instance.targetCube } } : {}),
    });

    this.addCube(member.cube().name);
    this.addPath(member.joinHint || []);
    this.addPath(member.aliasPath || []);
    reading.cubeNames.forEach(name => this.addCube(name));
    reading.memberNames.forEach(name => this.addPath(name));
    reading.subQueryDimensions.forEach(dimension => this.collectSubQuery(query, dimension));
    return reading;
  }

  private collectSubQuery(query: BaseQuery, dimension: string): void {
    if (!this.visitedSubQueries.has(dimension)) {
      this.visitedSubQueries.add(dimension);
      this.collect(query.subQueryDescription(dimension).subQuery);
    }
  }

  /** Members a definition adds to the query next to those its SQL reads. */
  private addedPaths(cubeName: string, definition: any): string[] {
    const filterPaths = (items: any[] = []): string[] => items.flatMap(
      item => (item.and || item.or ? filterPaths(item.and || item.or) : [item.member])
    );
    return [
      ...(definition.addGroupByReferences || []),
      ...(definition.grain?.includeReferences || []),
      ...(definition.timeShiftReferences || []).map((shift: any) => shift.timeDimension),
      ...filterPaths(definition.filter?.include),
    ].filter(Boolean).map(path => (path.includes('.') ? path : `${cubeName}.${path}`));
  }

  /** The SQL of a definition that evaluating the member passes over, as pseudo-members. */
  private skippedSqlMembers(cubeName: string, definition: any): any[] {
    const { switch: switchSql, when = [], else: otherwise } = definition.case || {};
    return [
      switchSql,
      ...[...when, otherwise].flatMap((branch: any) => [branch?.sql, branch?.label?.sql]),
      definition.format?.sql,
      // Of a calendar cube
      ...Object.values<any>(definition.granularities || {}).map(granularity => granularity.sql),
      ...[].concat(definition.timeShift || []).map((shift: any) => shift.sql),
    ].filter(sql => typeof sql === 'function').map(sql => ({
      path: (): null => null,
      cube: () => this.cubeEvaluator.cubeFromPath(cubeName),
      definition: () => ({ sql }),
    }));
  }

  /** The order comes as `[path, direction]` before the gateway remaps it, as `{ id }` after. */
  private orderPaths(query: BaseQuery): string[] {
    const { order } = query.options as { order?: any };
    const ids = Array.isArray(order) ? order.map(item => (Array.isArray(item) ? item[0] : item?.id)) : Object.keys(order || {});
    // Any other id names a member expression of the query
    return ids.filter(id => typeof id === 'string' && this.resolveMember(id));
  }

  private newMember(query: BaseQuery, path: string): any {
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

export function collectQueryCubeNames(query: BaseQuery): string[] {
  const collector = new QueryCubeNamesCollector(query.cubeEvaluator);
  collector.collect(query);
  collector.collectLambdaRollups();
  return [...collector.cubeNames];
}
