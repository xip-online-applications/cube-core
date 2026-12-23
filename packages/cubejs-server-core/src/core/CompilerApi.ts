import crypto from 'crypto';
import vm from 'vm';
import {
  AccessPolicyDefinition,
  BaseQuery,
  BaseQueryOptions,
  CanUsePreAggregationFn,
  compile,
  Compilers,
  createQuery,
  CubeDefinition,
  EvaluatedCube,
  PreAggregationFilters,
  PreAggregationInfo,
  PreAggregationReferences,
  PreAggregations,
  prepareCompiler,
  queryClass,
  QueryFactory,
  QueryPlan,
  QueryPlanner,
  TransformedQuery,
  ViewIncludedMember,
} from '@cubejs-backend/schema-compiler';
import { GraphQLSchema } from 'graphql';
import { parse as uuidParse, v4 as uuidv4 } from 'uuid';
import { LRUCache } from 'lru-cache';
import { NativeInstance } from '@cubejs-backend/native';
import { disposedProxy, getEnv, memoizeByObject } from '@cubejs-backend/shared';
import type { SchemaFileRepository } from '@cubejs-backend/shared';
import { CheckCubeAccessFn, NormalizedQuery, MemberExpression, checkOnNewestModel, refusedCubeNames } from '@cubejs-backend/api-gateway';
import { DriverCapabilities } from '@cubejs-backend/base-driver';
import { DbTypeInternalFn, DialectClassFn, LoggerFn } from './types';
import { CubeAccessIndex, cubesNamedIn, MetaAccessFilter, preAggregationCubeNames } from './cubeAccess';
import {
  collectQueryCubeNames, haveRollupJoin, matchedRollupJoinCubes, NO_PRE_AGGREGATION, readCubeNames, recordJoins,
} from './queryCubeNames';
import { getSharedCompilerCaches, SHARED_COMPILER_CACHES_MAX } from './SharedCompilerCaches';

/** How long the access index is built before other work gets its turn. */
const INDEX_SLICE_MS = 20;

/** The sets of refused cubes per model for which the metadata is kept: one per combination of rights in use. */
const META_ACCESS_FILTERS_MAX = 16;

type Context = any;

export interface CompilerApiOptions {
  dialectClass?: DialectClassFn;
  logger?: LoggerFn;
  preAggregationsSchema?: string;
  allowUngroupedWithoutPrimaryKey?: boolean;
  convertTzForRawTimeDimension?: boolean;
  localRefreshKey?: boolean;
  schemaVersion?: () => string | object | Promise<string | object>;
  contextToGroups?: (context: Context) => string[] | Promise<string[]>;
  /** Leaves the cubes a caller may not use out of the metadata */
  checkCubeAccess?: CheckCubeAccessFn;
  compileContext?: any;
  allowJsDuplicatePropsInSchema?: boolean;
  sqlCache?: boolean;
  standalone?: boolean;
  compilerCacheSize?: number;
  /** Called once a compile succeeds, so the owner can re-check its member budget. */
  onCompiled?: () => void;
  maxCompilerCacheKeepAlive?: number;
  updateCompilerCacheKeepAlive?: boolean;
  /**
   * Process-wide script and YAML caches, shared VM realm and string interning, resolved once here
   * for the caches and the compiler alike. Defaults to CUBEJS_COMPILER_MULTI_TENANT_SHARING.
   */
  multiTenantSharing?: boolean;
  /**
   * When the schema version changes and a model is already compiled, keep serving it while the
   * new version compiles in the background, and switch only once that compile succeeds.
   * Defaults to CUBEJS_COMPILER_BACKGROUND_RECOMPILE.
   */
  backgroundRecompile?: boolean;
  externalDialectClass?: typeof BaseQuery;
  externalDbType?: string;
  devServer?: boolean;
  fastReload?: boolean;
  allowNodeRequire?: boolean;
}

export interface GetSqlOptions {
  includeDebugInfo?: boolean;
  exportAnnotatedSql?: boolean;
  requestId?: string;
  // Build only the pre-aggregation descriptions, skipping the outer query SQL.
  // Used by the refresh/metadata path, which consumes `preAggregations` but not `sql`.
  // Avoids building a rolling-window time series that would require a date range the
  // refresh path doesn't provide.
  preAggregationsOnly?: boolean;
  // `canUseTransformedQuery` walks every multi-stage member, so only callers that
  // return it ask for it.
  includeTransformedQuery?: boolean;
}

export interface SqlResult {
  external: any;
  sql: any;
  lambdaQueries: any;
  timeDimensionAlias?: string;
  timeDimensionField?: string;
  order?: any;
  cacheKeyQueries: any;
  preAggregations: any;
  dataSource: string;
  aliasNameToMember: any;
  rollupMatchResults?: any;
  canUseTransformedQuery?: TransformedQuery;
  memberNames: string[];
}

export interface DataSourceInfo {
  dataSource: string;
  dbType: string;
  driverCapabilities?: DriverCapabilities;
}

type FilterNumber = { negative: boolean, int: string, frac: string };

export class CompilerApi {
  protected readonly repository: SchemaFileRepository;

  protected readonly dbType: DbTypeInternalFn;

  protected readonly dialectClass?: DialectClassFn;

  public readonly options: CompilerApiOptions;

  protected readonly allowNodeRequire: boolean;

  protected readonly logger: (msg: string, params: any) => void;

  protected readonly preAggregationsSchema?: string;

  protected readonly allowUngroupedWithoutPrimaryKey?: boolean;

  protected readonly convertTzForRawTimeDimension?: boolean;

  protected readonly localRefreshKey?: boolean;

  public schemaVersion?: () => string | object | Promise<string | object>;

  protected readonly contextToGroups?: (context: Context) => string[] | Promise<string[]>;

  protected readonly compileContext?: any;

  protected readonly allowJsDuplicatePropsInSchema?: boolean;

  protected readonly sqlCache?: boolean;

  protected readonly standalone?: boolean;

  protected readonly nativeInstance: NativeInstance;

  protected readonly compiledScriptCache: LRUCache<string, vm.Script>;

  protected readonly compiledYamlCache: LRUCache<string, string>;

  protected readonly compiledJinjaCache: LRUCache<string, string>;

  protected compiledScriptCacheInterval?: NodeJS.Timeout;

  protected readonly multiTenantSharing: boolean;

  /**
   * Keyed by the compiler id `metaConfig` returns, which mixes in the caller's visibility mask:
   * one schema per model version and set of members the access policies leave visible.
   */
  protected graphqlSchemas: LRUCache<string, GraphQLSchema> = new LRUCache({
    max: 64,
    ttl: 1000 * 60 * 5,
    updateAgeOnGet: true,
  });

  protected compilers?: Promise<Compilers>;

  protected compilerVersion?: string;

  /** Whether `compilers` has resolved for `compilerVersion`, i.e. can be served while a newer version compiles. */
  protected compilersReady: boolean = false;

  protected readonly backgroundRecompile: boolean;

  /** A newer version compiling next to the served one, when `backgroundRecompile` is on. */
  protected pendingCompilers?: Promise<Compilers>;

  protected pendingCompilerVersion?: string;

  /** The last version a background compile failed for, retried only after `backgroundRecompileRetryMs`. */
  protected failedCompilerVersion?: string;

  protected failedCompilerAt: number = 0;

  protected readonly backgroundRecompileRetryMs: number = 30 * 1000;

  protected queryFactory?: QueryFactory;

  /**
   * Each compile's own factory. A request holds `compilers` across awaits, and
   * reading `this.queryFactory` then could pair them with a newer model's
   * factory or, after eviction, with the disposed proxy.
   */
  private readonly queryFactories = new WeakMap<Compilers, QueryFactory>();

  /** The version the repository gave with the files of each compiled model. */
  private readonly modelVersions = new WeakMap<Compilers, string | undefined>();

  protected memberCount: number = 0;

  public constructor(repository: SchemaFileRepository, dbType: DbTypeInternalFn, options: CompilerApiOptions) {
    this.repository = repository;
    this.dbType = dbType;
    this.dialectClass = options.dialectClass;
    this.options = options || {};
    this.allowNodeRequire = options.allowNodeRequire == null ? true : options.allowNodeRequire;
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    this.logger = this.options.logger || (() => {});
    this.preAggregationsSchema = this.options.preAggregationsSchema;
    this.allowUngroupedWithoutPrimaryKey = this.options.allowUngroupedWithoutPrimaryKey;
    this.convertTzForRawTimeDimension = this.options.convertTzForRawTimeDimension;
    this.localRefreshKey = this.options.localRefreshKey;
    this.schemaVersion = this.options.schemaVersion;
    // A request checks the access policies of every cube it touches, and `contextToGroups`
    // can be costly user code, so it runs once per request context
    this.contextToGroups = this.options.contextToGroups && memoizeByObject(this.options.contextToGroups);
    this.compileContext = options.compileContext;
    this.allowJsDuplicatePropsInSchema = options.allowJsDuplicatePropsInSchema;
    this.sqlCache = options.sqlCache;
    this.standalone = options.standalone;
    this.nativeInstance = this.createNativeInstance();

    // Caching stuff
    const cacheOptions = {
      max: options.compilerCacheSize || 250,
      ttl: options.maxCompilerCacheKeepAlive,
      updateAgeOnGet: options.updateCompilerCacheKeepAlive
    };
    this.multiTenantSharing = options.multiTenantSharing ?? getEnv('compilerMultiTenantSharing');
    this.backgroundRecompile = options.backgroundRecompile ?? getEnv('compilerBackgroundRecompile');
    if (this.multiTenantSharing) {
      // Owned by the process (and purged by it), not by this app: dispose() leaves them alone
      ({ compiledScriptCache: this.compiledScriptCache, compiledYamlCache: this.compiledYamlCache } = getSharedCompilerCaches({
        max: Math.max(options.compilerCacheSize || 0, SHARED_COMPILER_CACHES_MAX),
        ttl: options.maxCompilerCacheKeepAlive,
        updateAgeOnGet: options.updateCompilerCacheKeepAlive,
      }));
    } else {
      this.compiledScriptCache = new LRUCache(cacheOptions);
      this.compiledYamlCache = new LRUCache(cacheOptions);
    }
    // Always per app: rendered Jinja depends on this app's COMPILE_CONTEXT and Python globals
    this.compiledJinjaCache = new LRUCache(cacheOptions);

    // proactively free up old cache values occasionally
    if (this.options.maxCompilerCacheKeepAlive) {
      this.compiledScriptCacheInterval = setInterval(
        () => {
          if (!this.multiTenantSharing) {
            this.compiledScriptCache.purgeStale();
            this.compiledYamlCache.purgeStale();
          }
          this.compiledJinjaCache.purgeStale();
        },
        this.options.maxCompilerCacheKeepAlive
      );
    }
  }

  public dispose(): void {
    if (this.compiledScriptCacheInterval) {
      clearInterval(this.compiledScriptCacheInterval);
      this.compiledScriptCacheInterval = null;
    }

    // freeing memory-heavy allocated instances
    // using safeguard for potential dangling references.
    this.compilers = disposedProxy('compilers', 'disposed CompilerApi instance');
    this.queryFactory = disposedProxy('queryFactory', 'disposed CompilerApi instance');
    this.graphqlSchemas.clear();

    // A request can still hold this instance -- the gateway keeps one across
    // several awaits. Clearing the version makes its next getCompilers()
    // recompile rather than hand back the proxy, which throws on `.then`.
    this.compilerVersion = undefined;
    this.compilersReady = false;
    // A background compile that finishes after this must not install its model.
    this.pendingCompilers = undefined;
    this.pendingCompilerVersion = undefined;
  }

  public setGraphQLSchema(compilerId: string, schema: GraphQLSchema): void {
    this.graphqlSchemas.set(compilerId, schema);
  }

  public getGraphQLSchema(compilerId: string): GraphQLSchema | undefined {
    return this.graphqlSchemas.get(compilerId);
  }

  public createNativeInstance(): NativeInstance {
    return new NativeInstance();
  }

  /**
   * Members (measures, dimensions, segments) of the model this entry holds, across
   * every cube and view. Zero while a compile is in flight or after one failed.
   */
  public get compiledMemberCount(): number {
    return this.memberCount;
  }

  public async getCompilers(options: { requestId?: string } = {}): Promise<Compilers> {
    let compilerVersion = (
      this.schemaVersion && await this.schemaVersion() ||
      'default_schema_version'
    );

    if (typeof compilerVersion === 'object') {
      compilerVersion = JSON.stringify(compilerVersion);
    }

    if (this.options.devServer || this.options.fastReload) {
      const files = await this.repository.dataSchemaFiles();
      compilerVersion += `_${crypto.createHash('md5').update(JSON.stringify(files)).digest('hex')}`;
    }

    if (this.compilers && this.compilerVersion === compilerVersion) {
      return this.compilers;
    }

    if (this.backgroundRecompile && this.compilers && this.compilersReady) {
      this.recompileInBackground(compilerVersion, options.requestId);
      return this.compilers;
    }

    // The previous model, if any, is dropped here: counting it would let the budget
    // walk evict this entry while the compile that replaces it is still running.
    this.memberCount = 0;
    this.compilersReady = false;
    const compiling: Promise<Compilers> = this.compileSchema(compilerVersion, options.requestId).then(
      (compilers) => {
        if (this.compilers === compiling) {
          this.compilersReady = true;
        }
        return compilers;
      },
      (e) => {
        // A failed compile that a newer one already superseded leaves that one alone.
        if (this.compilers === compiling) {
          this.compilers = undefined;
        }
        throw e;
      }
    );
    this.compilers = compiling;
    this.compilerVersion = compilerVersion;

    return this.compilers;
  }

  /**
   * This api on the model it serves now, for steps that have to agree on one: another model may
   * take its place between two of them. With the version of that model's files.
   */
  public async pinModel(options: { requestId?: string } = {}): Promise<{
    compilerApi: CompilerApi,
    modelVersion?: string,
    waitForNewerModel: (timeoutMs: number) => Promise<boolean>,
  }> {
    const compilers = await this.getCompilers(options);
    const compilerApi: CompilerApi = Object.create(this, { getCompilers: { value: async () => compilers } });
    return {
      compilerApi,
      modelVersion: this.modelVersions.get(compilers),
      waitForNewerModel: (timeoutMs) => this.waitForNewerModel(compilers, timeoutMs),
    };
  }

  /**
   * Waits until a newer model than `compilers` serves, if one is being compiled. False when there
   * is none, it doesn't compile or takes longer than `timeoutMs`.
   */
  protected async waitForNewerModel(compilers: Compilers, timeoutMs: number): Promise<boolean> {
    const finishCompile = async () => {
      // Also starts the compile when the version changed since `compilers` was taken
      if (await this.getCompilers() === compilers) {
        await this.pendingCompilers;
      }
    };

    if (timeoutMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      });

      // A failed compile is logged where it runs
      await Promise.race([finishCompile().catch((): void => undefined), timeout]);
      clearTimeout(timer);
    }

    return this.compilersReady && await this.compilers !== compilers;
  }

  /**
   * Compiles `compilerVersion` next to the served model and swaps it in once it succeeds.
   * Requests keep the served model meanwhile, and keep it if the compile fails: a broken
   * version never replaces a working one. One compile runs at a time; a version that
   * changes again meanwhile is picked up by the first request after this one lands.
   */
  protected recompileInBackground(compilerVersion: string, requestId?: string): void {
    if (this.pendingCompilers) {
      return;
    }

    if (
      this.failedCompilerVersion === compilerVersion &&
      Date.now() - this.failedCompilerAt < this.backgroundRecompileRetryMs
    ) {
      return;
    }

    const servedVersion = this.compilerVersion;
    const pending = this.compileSchema(compilerVersion, requestId, { background: true });
    this.pendingCompilers = pending;
    this.pendingCompilerVersion = compilerVersion;

    pending.then(
      (compilers) => {
        // Disposed meanwhile
        if (this.pendingCompilers !== pending) {
          return;
        }
        this.pendingCompilers = undefined;
        this.pendingCompilerVersion = undefined;
        this.failedCompilerVersion = undefined;

        // A blocking compile took over meanwhile (the served model failed or was dropped)
        if (this.compilerVersion !== servedVersion || !this.compilersReady) {
          return;
        }

        this.compilers = pending;
        this.compilerVersion = compilerVersion;
        this.activateCompilers(compilers, requestId);
      },
      () => {
        if (this.pendingCompilers !== pending) {
          return;
        }
        // compileSchema has logged the error; the served model stays.
        this.pendingCompilers = undefined;
        this.pendingCompilerVersion = undefined;
        this.failedCompilerVersion = compilerVersion;
        this.failedCompilerAt = Date.now();
      }
    );
  }

  /** Makes `compilers`, the model `compilerVersion` now names, the one this entry holds. */
  protected activateCompilers(compilers: Compilers, requestId?: string): void {
    this.queryFactory = this.queryFactories.get(compilers);
    this.memberCount = CompilerApi.countMembers(compilers);

    // Housekeeping for other entries: if it fails, this compile still stands.
    try {
      this.options.onCompiled?.();
    } catch (e: any) {
      this.logger('Compiler cache member budget pass failed', {
        requestId,
        error: (e.stack || e).toString(),
      });
    }
  }

  /**
   * Creates the compilers instances without model compilation,
   * because it could fail and no compilers will be returned.
   */
  public createCompilerInstances(): Compilers {
    return prepareCompiler(this.repository, {
      allowNodeRequire: this.allowNodeRequire,
      compileContext: this.compileContext,
      allowJsDuplicatePropsInSchema: this.allowJsDuplicatePropsInSchema,
      standalone: this.standalone,
      nativeInstance: this.nativeInstance,
      compiledScriptCache: this.compiledScriptCache,
      multiTenantSharing: this.multiTenantSharing,
    });
  }

  /** Members across every cube and view, views included: that is where a wide model's usually are. */
  private static countMembers(compilers: Compilers): number {
    return compilers.cubeEvaluator.cubeList.reduce((total, cube) => total
      + Object.keys(cube.measures || {}).length
      + Object.keys(cube.dimensions || {}).length
      + Object.keys(cube.segments || {}).length, 0);
  }

  public async compileSchema(
    compilerVersion: string,
    requestId?: string,
    { background = false }: { background?: boolean } = {}
  ): Promise<Compilers> {
    const startCompilingTime = new Date().getTime();

    try {
      this.logger(this.compilers ? 'Recompiling schema' : 'Compiling schema', {
        level: 'info',
        version: compilerVersion,
        background,
        requestId
      });

      const versioned = this.options.checkCubeAccess && await this.repository.versionedDataSchemaFiles?.();
      const repository = versioned ? {
        localPath: () => this.repository.localPath(),
        dataSchemaFiles: async () => versioned.files,
      } : this.repository;

      const compilers = await compile(repository, {
        allowNodeRequire: this.allowNodeRequire,
        compileContext: this.compileContext,
        allowJsDuplicatePropsInSchema: this.allowJsDuplicatePropsInSchema,
        standalone: this.standalone,
        nativeInstance: this.nativeInstance,
        compiledScriptCache: this.compiledScriptCache,
        multiTenantSharing: this.multiTenantSharing,
        compiledJinjaCache: this.compiledJinjaCache,
        compiledYamlCache: this.compiledYamlCache,
      });
      this.queryFactories.set(compilers, await this.createQueryFactory(compilers));
      this.modelVersions.set(compilers, versioned?.version);
      // A compile that a newer version superseded, or that finished on an
      // evicted instance, no longer describes what this entry holds. A background
      // compile is activated by its caller, once it swaps the model in.
      if (!background && this.compilerVersion === compilerVersion) {
        this.activateCompilers(compilers, requestId);
      }

      this.logger('Compiling schema completed', {
        level: 'info',
        version: compilerVersion,
        background,
        requestId,
        duration: ((new Date()).getTime() - startCompilingTime),
      });

      return compilers;
    } catch (e: any) {
      this.logger('Compiling schema error', {
        version: compilerVersion,
        background,
        requestId,
        duration: ((new Date()).getTime() - startCompilingTime),
        error: (e.stack || e).toString()
      });
      throw e;
    }
  }

  public async createQueryFactory(compilers: Compilers): Promise<QueryFactory> {
    const { cubeEvaluator } = compilers;
    const dataSources = new Set(cubeEvaluator.cubeNames().map(cube => cubeEvaluator.cubeDataSource(cube)));

    const dataSourceToQueryClass = Object.fromEntries(
      await Promise.all(
        [...dataSources].map(async (dataSource) => {
          const dbType = await this.getDbType(dataSource);
          const dialectClass = this.getDialectClass(dataSource, dbType);
          return [dataSource, queryClass(dbType, dialectClass)];
        })
      )
    );
    return new QueryFactory(dataSourceToQueryClass);
  }

  public async getDbType(dataSource: string = 'default'): Promise<string> {
    return this.dbType({ dataSource });
  }

  public getDialectClass(dataSource: string = 'default', dbType: string): typeof BaseQuery | undefined {
    return this.dialectClass?.({ dataSource, dbType });
  }

  public async getSqlGenerator(query: NormalizedQuery): Promise<{ sqlGenerator: any; compilers: Compilers }> {
    const compilers = await this.getCompilers({ requestId: query.requestId });
    const sqlGenerator = await this.createSqlGenerator(compilers, query);
    return { sqlGenerator, compilers };
  }

  protected async createSqlGenerator(
    compilers: Compilers,
    query: NormalizedQuery,
    plan = this.planQuery(compilers, query)
  ): Promise<any> {
    const dataSource = plan.dataSource ?? 'default';
    const dbType = await this.getDbType(dataSource);
    const sqlGenerator = await this.createQueryByDataSource(compilers, { ...query, plan }, dataSource, dbType);
    if (!sqlGenerator) {
      throw new Error(`Can't find dialect for '${dataSource}' data source: ${dbType}`);
    }
    return sqlGenerator;
  }

  /**
   * Plans the query without a dialect: the plan doesn't depend on it, and only the plan tells
   * which data source, and so which dialect, renders the query.
   */
  public planQuery(compilers: Compilers, query: NormalizedQuery): QueryPlan {
    const planner = this.createQuery(compilers, undefined, QueryPlanner, query);
    return compilers.compiler.withQuery(planner, () => planner.plan());
  }

  public async getSql(query: NormalizedQuery, options: GetSqlOptions = {}): Promise<SqlResult> {
    const compilers = await this.getCompilers({ requestId: query.requestId });

    // The query is planned only on a cache miss: planning is most of the cost of a hit otherwise
    const getSqlFn = async () => {
      const sqlGenerator = await this.createSqlGenerator(compilers, query);
      return this.buildSql(compilers, sqlGenerator, options);
    };

    if (this.sqlCache) {
      // The request id differs per request, so neither the query's nor the options' is part of the key
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { requestId, ...keyOptions } = query;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { requestId: optionsRequestId, ...keyGetSqlOptions } = options;
      const key = { query: keyOptions, options: keyGetSqlOptions };
      const sql = await compilers.compilerCache.getQueryCache(key).cache(['sql'], getSqlFn);
      // Relative date ranges in the data model resolve to the current time, so
      // SQL reaching a cube with one is reused within the minute only.
      const { cubeEvaluator } = compilers;
      const { relativeDateFilterCubes } = cubeEvaluator;
      const isRelative = relativeDateFilterCubes.size > 0 &&
        sql.memberNames?.some((member: string) => relativeDateFilterCubes.has(
          cubeEvaluator.resolveMemberPath(member)?.targetCube ?? member.split('.')[0]
        ));
      if (!isRelative) {
        return sql;
      }
      return compilers.compilerCache
        .getQueryCache({ ...key, minute: Math.floor(Date.now() / 60000) })
        .cache(['sql'], getSqlFn);
    } else {
      return getSqlFn();
    }
  }

  protected buildSql(compilers: Compilers, sqlGenerator: any, options: GetSqlOptions): SqlResult {
    const { includeDebugInfo, exportAnnotatedSql, preAggregationsOnly, includeTransformedQuery = false } = options;
    return compilers.compiler.withQuery(sqlGenerator, () => {
      // Build first: Tesseract matches pre-aggregations during the build, so `external` and
      // the descriptions below reuse that match instead of running the planner again
      const sql = preAggregationsOnly ? null : sqlGenerator.buildSqlAndParams(exportAnnotatedSql);
      return {
        external: sqlGenerator.externalPreAggregationQuery(),
        sql,
        lambdaQueries: preAggregationsOnly ? [] : sqlGenerator.buildLambdaQuery(),
        timeDimensionAlias: sqlGenerator.timeDimensions[0]?.unescapedAliasName(),
        timeDimensionField: sqlGenerator.timeDimensions[0]?.dimension,
        order: sqlGenerator.order,
        cacheKeyQueries: sqlGenerator.cacheKeyQueries(),
        preAggregations: sqlGenerator.preAggregations.preAggregationsDescription(),
        dataSource: sqlGenerator.dataSource,
        aliasNameToMember: sqlGenerator.aliasNameToMember,
        rollupMatchResults: includeDebugInfo ?
          sqlGenerator.preAggregations.rollupMatchResultDescriptions() : undefined,
        canUseTransformedQuery: includeTransformedQuery ?
          sqlGenerator.preAggregations.canUseTransformedQuery() : undefined,
        memberNames: sqlGenerator.collectAllMemberNames(),
      };
    });
  }

  /**
   * The members the query reads, for matching access policies: collected from the planned
   * query without rendering its SQL, and kept across requests.
   */
  public async getQueryMemberNames(query: NormalizedQuery, requestId?: string): Promise<string[]> {
    const compilers = await this.getCompilers({ requestId: requestId ?? query.requestId });
    const getMemberNames = async () => {
      const sqlGenerator = await this.createSqlGenerator(compilers, query);
      return compilers.compiler.withQuery(sqlGenerator, () => sqlGenerator.collectAllMemberNames());
    };

    if (!this.sqlCache) {
      return getMemberNames();
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { requestId: queryRequestId, ...keyQuery } = query;
    return compilers.compilerCache.getQueryCache({ query: keyQuery }).cache(['memberNames'], getMemberNames);
  }

  /**
   * The cubes and views the query touches, for deciding who may run it. Collected while planning
   * the query and kept across requests, like `getQueryMemberNames`: per compiled model,
   * and per security context when `query` carries one in `contextSymbols`.
   */
  public async getQueryCubeNames(query: NormalizedQuery, requestId?: string): Promise<string[]> {
    const compilers = await this.getCompilers({ requestId: requestId ?? query.requestId });
    const getCubeNames = () => this.collectCubeNames(compilers, query);

    if (!this.sqlCache) {
      return getCubeNames();
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { requestId: queryRequestId, ...keyQuery } = query;
    return compilers.compilerCache.getQueryCache({ query: keyQuery }).cache(['cubeNames'], getCubeNames);
  }

  protected async collectCubeNames(compilers: Compilers, query: NormalizedQuery): Promise<string[]> {
    // Planned with its rollups, as only those allow a query across data sources. Its members are
    // read from the planner, which doesn't fail on what the dialect can't render.
    const planner = this.createQuery(compilers, undefined, QueryPlanner, query);
    const plan = compilers.compiler.withQuery(planner, () => planner.plan());
    const withoutRollups = await this.createSqlGenerator(compilers, { ...query, preAggregationId: NO_PRE_AGGREGATION } as NormalizedQuery, plan);
    let joins: ReturnType<typeof recordJoins>;

    try {
      joins = compilers.compiler.withQuery(withoutRollups, () => recordJoins(withoutRollups));
    } catch (e) {
      // A rollup may answer what the database can't, and then only the rollup is read
      const served = await this.createSqlGenerator(compilers, query, plan);
      try {
        joins = compilers.compiler.withQuery(served, () => served.joinGraph.recordJoins(() => served.buildSqlAndParams()));
      } catch {
        throw e;
      }
    }

    const cubeNames = compilers.compiler.withQuery(planner, () => collectQueryCubeNames(planner, joins));

    if (!haveRollupJoin(compilers.cubeEvaluator, cubeNames)) {
      return cubeNames;
    }

    const sqlGenerator = await this.createSqlGenerator(compilers, query, plan);
    const joined = compilers.compiler.withQuery(sqlGenerator, () => matchedRollupJoinCubes(sqlGenerator));
    return [...new Set([...cubeNames, ...joined])];
  }

  /**
   * The cubes that queries touch, for the metadata to offer what queries allow. Kept per compiled
   * model, as it doesn't depend on the caller, and built only once somebody is refused a cube.
   */
  protected async cubeAccessIndex(compilers: Compilers): Promise<CubeAccessIndex> {
    return compilers.compilerCache.cache(['cubeAccessIndex'], () => this.buildCubeAccessIndex(compilers));
  }

  protected async buildCubeAccessIndex(compilers: Compilers): Promise<CubeAccessIndex> {
    // `any`: the evaluator is loosely typed
    const cubeEvaluator: any = compilers.cubeEvaluator;
    const query = await this.createQueryByDataSource(compilers, {});
    const read = (path: string) => compilers.compiler.withQuery(query, () => readCubeNames(query, path));
    const cubes = new Map<string, string[]>();
    const members = new Map<string, string[]>();
    // Cubes before the views that include them
    const names: string[] = [...cubeEvaluator.cubeNames()]
      .sort((a, b) => Number(!!cubeEvaluator.cubeFromPath(a).isView) - Number(!!cubeEvaluator.cubeFromPath(b).isView));

    // Planning a member takes milliseconds, and a large model has thousands of them
    let sliceEnd = Date.now() + INDEX_SLICE_MS;
    const letOthersRun = async () => {
      if (Date.now() >= sliceEnd) {
        await new Promise(resolve => {
          setImmediate(resolve);
        });
        sliceEnd = Date.now() + INDEX_SLICE_MS;
      }
    };

    for (const cubeName of names) {
      const cube = cubeEvaluator.cubeFromPath(cubeName);
      cubes.set(cubeName, read(cubeName).cubeNames);

      for (const type of ['measures', 'dimensions', 'segments']) {
        for (const member of Object.keys(cube[type] || {})) {
          const path = `${cubeName}.${member}`;
          await letOthersRun();

          try {
            const { cubeNames, needsPlan } = read(path);
            let more: string[] = [];

            if (cube.isView) {
              const included = cube.includedMembers?.find((m: ViewIncludedMember) => m.type === type && m.name === member);
              more = members.get(included?.memberPath) || [];
            } else if (needsPlan) {
              more = await this.collectCubeNames(compilers, { [type]: [path], timezone: 'UTC' } as any)
                // Not every member can be queried alone
                .catch(() => cubesNamedIn(cube[type][member], names));
            }
            members.set(path, [...new Set([...cubeNames, ...more])]);
          } catch (e: any) {
            // As if it touched every cube, which hides it from whoever is refused any
            members.set(path, names);
            this.logger('Cube Access Index Error', { member: path, error: e.stack || e.message || e.toString() });
          }
        }
      }
    }

    const infos = new Map(compilers.cubeEvaluator.preAggregations({}).map(info => [info.id, info]));
    return {
      cubes,
      members,
      preAggregations: new Map([...infos].map(([id, info]) => [id, preAggregationCubeNames(
        info, infos, { cubes, members }, cube => cubeEvaluator.cubeFromPath(cube).refreshKey
      )])),
    };
  }

  public async getCubeNames(): Promise<string[]> {
    return (await this.getCompilers()).cubeEvaluator.cubeNames();
  }

  /** The cubes that the `checkCubeAccess` option refuses the caller, asked in one call for all of the model. */
  protected async refusedCubes(compilers: Compilers, context: Context): Promise<string[]> {
    const { checkCubeAccess } = this.options;
    if (!checkCubeAccess) {
      return [];
    }
    const cubeNames = compilers.cubeEvaluator.cubeNames();
    return refusedCubeNames(
      await checkCubeAccess([...cubeNames], context, {
        sqlApi: context?.sqlApi === true,
        modelVersion: this.modelVersions.get(compilers),
      }),
      cubeNames
    );
  }

  /** The model to answer with, and what the caller may see of it. */
  protected async compilersWithAccess(
    context: Context,
    options?: { requestId?: string }
  ): Promise<{ compilers: Compilers, access: Awaited<ReturnType<CompilerApi['metaAccess']>> }> {
    return checkOnNewestModel(
      context,
      async () => {
        const compilers = await this.getCompilers(options);
        return [{ compilers, waitForNewerModel: (timeoutMs) => this.waitForNewerModel(compilers, timeoutMs) }];
      },
      async ([{ compilers }]) => ({ compilers, access: await this.metaAccess(compilers, context) })
    );
  }

  /** Null when the caller is refused nothing. */
  protected async metaAccess(
    compilers: Compilers,
    context: Context
  ): Promise<{ filter: MetaAccessFilter, refused: string[] } | null> {
    const refused = await this.refusedCubes(compilers, context);
    if (!refused.length) {
      return null;
    }

    const index = await this.cubeAccessIndex(compilers);
    const filters: LRUCache<string, MetaAccessFilter> = compilers.compilerCache.cache(
      ['metaAccessFilters'], () => new LRUCache({ max: META_ACCESS_FILTERS_MAX })
    );
    const key = JSON.stringify(refused);
    const filter = filters.get(key) || new MetaAccessFilter(refused, index);
    filters.set(key, filter);
    return { refused, filter };
  }

  /** The cubes that each of these pre-aggregations reads, undefined for one the model doesn't have. */
  public async getPreAggregationCubeNames(ids: string[]): Promise<(string[] | undefined)[]> {
    const { preAggregations } = await this.cubeAccessIndex(await this.getCompilers());
    return ids.map(id => preAggregations.get(id));
  }

  protected async getGroupsFromContext(context: Context): Promise<Set<string>> {
    if (!this.contextToGroups) {
      return new Set();
    }
    return new Set(await this.contextToGroups(context));
  }

  protected userHasGroup(userGroups: Set<string>, group: string | string[]): boolean {
    if (Array.isArray(group)) {
      return group.some(g => userGroups.has(g) || g === '*');
    }
    return userGroups.has(group) || group === '*';
  }

  protected policyMeetsConditions(evaluatedConditions?: any[]): boolean {
    if (evaluatedConditions?.length) {
      return evaluatedConditions.reduce((a, b) => {
        if (typeof b !== 'boolean') {
          throw new Error(`Access policy condition must return boolean, got ${JSON.stringify(b)}`);
        }
        return a && b;
      });
    }
    return true;
  }

  protected async getCubesFromQuery(query: NormalizedQuery, context?: Context): Promise<Set<string>> {
    const memberNames = await this.getQueryMemberNames(query, context?.requestId);
    return new Set(memberNames.map(memberName => memberName.split('.')[0]));
  }

  protected hashRequestContext(context: Context): string {
    if (!context.__hash) {
      context.__hash = crypto.createHash('md5').update(JSON.stringify(context)).digest('hex');
    }
    return context.__hash;
  }

  protected async getApplicablePolicies(cube: EvaluatedCube, context: Context, compilers: Compilers): Promise<any[]> {
    const cache = compilers.compilerCache.getRbacCacheInstance();
    const cacheKey = `${cube.name}_${this.hashRequestContext(context)}`;
    if (!cache.has(cacheKey)) {
      const userGroups = await this.getGroupsFromContext(context);
      const policies = cube.accessPolicy.filter((policy: AccessPolicyDefinition) => {
        // Validate that policy doesn't have both group and groups
        if (policy.group && policy.groups) {
          const groupDisplay = Array.isArray(policy.group) ? policy.group.join(', ') : policy.group;
          const groupsDisplay = Array.isArray(policy.groups) ? policy.groups.join(', ') : policy.groups;
          throw new Error(
            `Access policy cannot have both 'group' and 'groups' properties.\nPolicy in cube '${cube.name}' has group '${groupDisplay}' and groups '${groupsDisplay}'.\nUse either 'group' or 'groups', not both.`
          );
        }

        const evaluatedConditions = (policy.conditions || []).map(
          (condition: any) => compilers.cubeEvaluator.evaluateContextFunction(cube, condition.if, context)
        );

        // Check if policy matches by group or groups
        let hasAccess = false;

        if (policy.group) {
          hasAccess = this.userHasGroup(userGroups, policy.group);
        } else if (policy.groups) {
          hasAccess = this.userHasGroup(userGroups, policy.groups);
        } else {
          // A policy without group/groups applies to everyone
          hasAccess = this.userHasGroup(userGroups, '*');
        }

        return hasAccess && this.policyMeetsConditions(evaluatedConditions);
      });
      cache.set(cacheKey, policies);
    }
    return cache.get(cacheKey);
  }

  protected evaluateNestedFilter(filter: any, cube: any, context: Context, cubeEvaluator: any): any {
    const result: any = {};
    if (filter.memberReference) {
      const evaluatedValues = cubeEvaluator.evaluateContextFunction(
        cube,
        filter.values || ((): undefined => undefined),
        context
      );
      result.member = filter.memberReference;
      result.operator = filter.operator;
      result.values = evaluatedValues;
    }
    if (filter.or) {
      result.or = filter.or.map((f: any) => this.evaluateNestedFilter(f, cube, context, cubeEvaluator));
    }
    if (filter.and) {
      result.and = filter.and.map((f: any) => this.evaluateNestedFilter(f, cube, context, cubeEvaluator));
    }
    return result;
  }

  /**
   * This method rewrites the query according to RBAC row level security policies.
   *
   * If RBAC is enabled, it looks at all the Cubes from the query with accessPolicy defined.
   * It extracts all policies applicable to for the current user context (contextToGroups() + conditions).
   * It then generates a rls filter by
   * - combining all filters for the same group with AND
   * - combining all filters for different groups with OR
   * - combining cube and view filters with AND
  */
  public async applyRowLevelSecurity(
    query: NormalizedQuery,
    evaluatedQuery: NormalizedQuery,
    context: Context
  ): Promise<{ query: NormalizedQuery; denied: boolean }> {
    const compilers = await this.getCompilers({ requestId: context.requestId });
    const { cubeEvaluator } = compilers;

    if (!cubeEvaluator.isRbacEnabled()) {
      return { query, denied: false };
    }

    const memberNames = await this.getQueryMemberNames(evaluatedQuery, context?.requestId);
    const queryMemberNames = new Set(memberNames);
    const queryCubes = new Set(memberNames.map(memberName => memberName.split('.')[0]));

    // A member reached through a join alias belongs to a cube instance: the
    // policies of the cube it instantiates apply to it, and they constrain that
    // instance alone. Every other member belongs to the cube it names.
    const instances = new Map<string, { cubeName: string, members: { name: string, policyName: string }[] }>();
    for (const memberName of queryMemberNames) {
      const resolved = cubeEvaluator.resolveMemberPath(memberName);
      // A path through joins that resolves to no cube instance can't be held
      // to the policies of the cube it reads, so it is denied
      if (!resolved?.aliased && memberName.split('.').length > 2) {
        query.segments = query.segments || [];
        query.segments.push({
          expression: () => '1 = 0',
          cubeName: memberName.split('.')[0],
          name: 'rlsAccessDenied',
        } as unknown as MemberExpression);
        return { query, denied: true };
      }
      const [instancePath, cubeName, policyName] = resolved?.aliased ?
        [resolved.instancePath, resolved.targetCube, resolved.targetPath] :
        [memberName.split('.')[0], memberName.split('.')[0], memberName];
      if (!instances.has(instancePath)) {
        instances.set(instancePath, { cubeName, members: [] });
      }
      instances.get(instancePath)!.members.push({ name: memberName, policyName });
    }

    // Identify cubes that are accessed through views.
    // Similar to PostgreSQL views: views act as a security boundary for member access.
    // When a cube is accessed via a view, we skip the cube's member-level restrictions
    // and only apply row-level filters. The view controls what members are exposed.
    const cubesAccessedViaView = new Set<string>();

    for (const cubeName of queryCubes) {
      const cube = cubeEvaluator.cubeFromPath(cubeName);
      if (cube.isView) {
        // Track which underlying cubes are accessed through this view
        const underlyingCubes = new Set(
          (cube.includedMembers || []).map((m: any) => m.memberPath.split('.')[0])
        );
        underlyingCubes.forEach(c => cubesAccessedViaView.add(c));
      }
    }

    // Per-cube row-level constraints, AND-ed together to form the final RLS
    // filter. Each cube/view contributes a single expression (see below).
    const rlsConstraints: any[] = [];
    const maskedMembersSet = new Set<string>();
    const memberMaskFiltersMap: Record<string, any> = {};

    for (const [instancePath, { cubeName, members: instanceMembers }] of instances) {
      const cube = cubeEvaluator.cubeFromPath(cubeName);
      // The policies name the cube's own members, which the query reads
      // through the instance
      const onInstance = (filter: any) => (instancePath === cubeName ?
        filter : this.rebaseFilterMembers(filter, cubeName, instancePath));

      if (cubeEvaluator.isRbacEnabledForCube(cube)) {
        const userPolicies = await this.getApplicablePolicies(cube, context, compilers);

        // Filter out policies that don't grant member-level access to query members
        //
        // Policies define access in two dimensions: Members (columns) and Rows.
        // We first filter by member access, then apply row-level filters.
        //
        // Example setup:
        //   - Policy 1 covers members: a, b (with row filter R1)
        //   - Policy 2 covers members: b, c (with row filter R2)
        //
        //   Members
        //     ^
        //     |       ┌─────────────────────────────┐
        //   c |       │          Policy 2           │
        //     |   ┌───┼─────────────┐               │
        //   b |   │   │  (overlap)  │               │
        //     |   │   └─────────────┼───────────────┘
        //   a |   │    Policy 1     │
        //     |   └─────────────────┘
        //     └──────────────────────────────────────────> Rows
        //              R1 rows        R2 rows
        //
        // Access is resolved PER MEMBER: a member is accessible if any policy
        // grants it (union), and visible rows are the intersection over queried
        // members of the union of each member's granting-policy row filters. An
        // allow-all (filter-less) policy imposes no row restriction.
        //
        // ═══════════════════════════════════════════════════════════════════
        // Case 1: Query members (a, b)
        //         a → R1, b → R1∪R2  ⇒  R1 ∩ (R1∪R2) = R1 rows visible
        //
        //   Members
        //     ^
        //     |       ┌─────────────────────────────┐
        //   c |       │          Policy 2           │
        //     |   ┌───┼─────────────┐               │
        //   b |   │░░░│░░(query)░░░░│               │
        //     |   │░░░└─────────────┼───────────────┘
        //   a |   │░░░░Policy 1░░░░░│
        //     |   └─────────────────┘
        //     └──────────────────────────────────────────> Rows
        //         ↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑
        //         R1 rows visible
        //
        // ═══════════════════════════════════════════════════════════════════
        // Case 2: Query members (b, c)
        //         b → R1∪R2, c → R2  ⇒  (R1∪R2) ∩ R2 = R2 rows visible
        //
        //   Members
        //     ^
        //     |       ┌─────────────────────────────┐
        //   c |       │░░░░░░░░░░Policy 2░░░░░░░░░░░│
        //     |   ┌───┼─────────────┐░░░░░░░░░░░░░░░│
        //   b |   │   │░░(query)░░░░│░░░░░░░░░░░░░░░│
        //     |   │   └─────────────┼───────────────┘
        //   a |   │    Policy 1     │
        //     |   └─────────────────┘
        //     └──────────────────────────────────────────> Rows
        //             ↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑
        //             R2 rows visible
        //
        // ═══════════════════════════════════════════════════════════════════
        // Case 3: Query member (b) only
        //         b → R1∪R2  ⇒  R1 ∪ R2 rows visible (union)
        //
        //   Members
        //     ^
        //     |       ┌─────────────────────────────┐
        //   c |       │          Policy 2           │
        //     |   ┌───┼─────────────┐               │
        //   b |   │░░░│░░(query)░░░░│░░░░░░░░░░░░░░░│
        //     |   │   └─────────────┼───────────────┘
        //   a |   │    Policy 1     │
        //     |   └─────────────────┘
        //     └──────────────────────────────────────────> Rows
        //         ↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑↑
        //         R1 ∪ R2 rows visible (union)
        //
        // ═══════════════════════════════════════════════════════════════════
        // Case 4: Query members (a, b, c)
        //         a → R1, b → R1∪R2, c → R2  ⇒  R1 ∩ R2 = ∅ → no rows visible
        //
        //   Members
        //     ^
        //     |       ┌─────────────────────────────┐
        //   c |       │          Policy 2           │
        //     |   ┌───┼─────────────┐               │
        //   b |   │   │  (query)    │               │
        //     |   │   └─────────────┼───────────────┘
        //   a |   │    Policy 1     │
        //     |   └─────────────────┘
        //     └──────────────────────────────────────────> Rows
        //
        //         Disjoint row ranges (R1 ∩ R2 = ∅) → empty result
        //

        // A policy "grants" a member if it exposes it through memberLevel (full
        // access) or memberMasking (masked access). Policies without memberLevel
        // and memberMasking expose everything, as do cubes reached through a view.
        const policyGrantsMember = (policy: any, memberName: string): boolean => {
          if (!policy.memberLevel && !policy.memberMasking) {
            return true;
          }
          if (cubesAccessedViaView.has(cubeName)) {
            return true;
          }
          const hasFullAccess = !policy.memberLevel ||
            (policy.memberLevel.includesMembers.includes(memberName) &&
             !policy.memberLevel.excludesMembers.includes(memberName));
          if (hasFullAccess) {
            return true;
          }

          if (policy.memberMasking) {
            return policy.memberMasking.includesMembers.includes(memberName) &&
                   !policy.memberMasking.excludesMembers.includes(memberName);
          }
          return false;
        };

        const policyRowFilter = (policy: any) => {
          const filters = (policy.rowLevel?.filters || []).map(
            (filter: any) => onInstance(this.evaluateNestedFilter(filter, cube, context, cubeEvaluator))
          );
          return filters.length === 1 ? filters[0] : { and: filters };
        };

        const policyHasRowFilter = (policy: any): boolean => !!(
          policy.rowLevel && !policy.rowLevel.allowAll && policy.rowLevel.filters?.length > 0
        );

        // Access is resolved per member as the UNION across all matching policies:
        // a member is accessible if ANY applicable policy grants it (full or
        // masked). This is what makes multi-group access work — a user matching
        // several policies (e.g. via multiple groups) sees every member any of
        // those policies grants, even when no single policy covers all of them.
        //
        // Row-level access is resolved per member and then intersected: for each
        // queried member we take the OR of the row filters of the policies that
        // grant it (a policy without a row filter — allow-all — imposes no
        // restriction), and the cube's row constraint is the AND of those
        // per-member expressions. This keeps differently-filtered policies safe:
        //   - members covered by an allow-all policy impose no restriction;
        //   - querying members that live in disjoint row ranges intersects to no
        //     rows instead of leaking (the two-dimensional overlap case).
        //
        // Masking: a member is masked unless some granting policy provides
        // unconditional full access (memberLevel + allow-all). When the full
        // access is conditional on a row filter, that filter is recorded so the
        // SQL renders CASE WHEN {rowFilter} THEN {value} ELSE {mask} END.
        const memberRowConstraints: any[] = [];
        const seenRowConstraints = new Set<string>();
        let cubeAccessDenied = false;

        for (const { name: queryMemberName, policyName: memberName } of instanceMembers) {
          const grantingPolicies = userPolicies.filter(
            (policy: any) => policyGrantsMember(policy, memberName)
          );

          if (grantingPolicies.length === 0) {
            cubeAccessDenied = true;
            break;
          }

          const hasUnconditionalFullAccess = grantingPolicies.some((policy: any) => {
            const inFullAccess = !policy.memberLevel ||
              (policy.memberLevel.includesMembers.includes(memberName) &&
               !policy.memberLevel.excludesMembers.includes(memberName));
            return inFullAccess && (!policy.rowLevel || policy.rowLevel.allowAll);
          });

          if (!hasUnconditionalFullAccess) {
            const hasMaskingPolicy = grantingPolicies.some(
              (policy: any) => policy.memberMasking &&
                policy.memberMasking.includesMembers.includes(memberName) &&
                !policy.memberMasking.excludesMembers.includes(memberName)
            );

            if (hasMaskingPolicy) {
              maskedMembersSet.add(queryMemberName);

              const conditionalFullAccessPolicies = grantingPolicies.filter((policy: any) => {
                const hasFullMemberAccess = !policy.memberLevel ||
                  (policy.memberLevel.includesMembers.includes(memberName) &&
                   !policy.memberLevel.excludesMembers.includes(memberName));
                return hasFullMemberAccess && policyHasRowFilter(policy);
              });

              if (conditionalFullAccessPolicies.length > 0) {
                const policyFilters = conditionalFullAccessPolicies.map(policyRowFilter);
                memberMaskFiltersMap[queryMemberName] = policyFilters.length === 1
                  ? policyFilters[0]
                  : { or: policyFilters };
              }
            }
          }

          // Row-level constraint for this member: OR of the row filters of every
          // granting policy. If any granting policy is allow-all the member is
          // visible on all rows, so it adds no restriction to the intersection.
          const memberHasUnrestrictedRow = grantingPolicies.some(
            (policy: any) => !policyHasRowFilter(policy)
          );
          if (!memberHasUnrestrictedRow) {
            const orClauses = grantingPolicies.map(policyRowFilter);
            const constraint = orClauses.length === 1 ? orClauses[0] : { or: orClauses };
            // Members granted by the same set of policies produce identical row
            // constraints; dedupe so the WHERE clause isn't repeated per member.
            const constraintKey = JSON.stringify(constraint);
            if (!seenRowConstraints.has(constraintKey)) {
              seenRowConstraints.add(constraintKey);
              memberRowConstraints.push(constraint);
            }
          }
        }

        if (cubeAccessDenied) {
          query.segments = query.segments || [];
          query.segments.push({
            expression: () => '1 = 0',
            // A cube reached only through an alias isn't in the join graph
            // itself; the cube the alias is declared on is
            cubeName: instancePath === cubeName ? cube.name : instancePath.split('.')[0],
            name: 'rlsAccessDenied',
          } as unknown as MemberExpression);
          return { query, denied: true };
        }

        if (memberRowConstraints.length > 0) {
          rlsConstraints.push(
            memberRowConstraints.length === 1
              ? memberRowConstraints[0]
              : { and: memberRowConstraints }
          );
        }
      }
    }

    // If the query already constrains rows to a subset of a conditionally-masked
    // member's row filter, every returned row would satisfy that filter anyway —
    // so the conditional `CASE WHEN {rowFilter} THEN value ELSE mask END` is
    // redundant and the member can be unmasked. This is evaluated against the
    // user-supplied query filters (before the RLS filter is appended below). It
    // also lets a conditionally-masked aggregate measure render its real value
    // (instead of being fully masked) when the query is already scoped to the
    // filter's rows.
    const targetPath = (member: string) => cubeEvaluator.resolveMemberPath(member)?.targetPath || member;
    const isNumberDimension = (member: string) => {
      const path = targetPath(member);
      return cubeEvaluator.isDimension(path) && cubeEvaluator.dimensionByPath(path).type === 'number';
    };
    // Query filters prove nothing about rows read outside them: time shifts move them,
    // and any exclude / keepOnly directive drops them — whatever it lists, since filters
    // on members that only reference a listed member are dropped too.
    const readsRowsOutsideFilters = memberNames.some((member) => {
      const path = targetPath(member);
      if (cubeEvaluator.isMeasure(path)) {
        const measure = cubeEvaluator.measureByPath(path);
        return !!measure.timeShift?.length || !!measure.filter?.exclude || !!measure.filter?.keepOnly;
      }
      if (cubeEvaluator.isDimension(path)) {
        const dimension = cubeEvaluator.dimensionByPath(path);
        return !!dimension.filter?.exclude || !!dimension.filter?.keepOnly;
      }
      return false;
    });

    if (!readsRowsOutsideFilters) {
      for (const member of Array.from(maskedMembersSet)) {
        const maskFilter = memberMaskFiltersMap[member];
        if (maskFilter && this.queryFiltersImplyFilter(query.filters || [], maskFilter, isNumberDimension)) {
          maskedMembersSet.delete(member);
          delete memberMaskFiltersMap[member];
        }
      }
    }

    const rlsFilter = rlsConstraints.length > 0
      ? this.removeEmptyFilters({ and: rlsConstraints })
      : null;
    if (rlsFilter) {
      query.filters = query.filters || [];
      query.filters.push(rlsFilter);
    }
    if (maskedMembersSet.size > 0) {
      query.maskedMembers = Array.from(maskedMembersSet).map(member => ({
        member,
        filter: memberMaskFiltersMap[member],
      }));
    }
    return { query, denied: false };
  }

  /**
   * Moves a filter on members of `cubeName` onto the cube instance at
   * `instancePath`. Policy filters only name members of their own cube.
   */
  protected rebaseFilterMembers(filter: any, cubeName: string, instancePath: string): any {
    if (!filter || typeof filter !== 'object') {
      return filter;
    }
    const rebase = (member: any) => (typeof member === 'string' && member.startsWith(`${cubeName}.`) ?
      `${instancePath}${member.slice(cubeName.length)}` : member);
    const rebaseAll = (filters: any[]) => filters.map((f: any) => this.rebaseFilterMembers(f, cubeName, instancePath));
    return {
      ...filter,
      ...(filter.member ? { member: rebase(filter.member) } : {}),
      ...(filter.dimension ? { dimension: rebase(filter.dimension) } : {}),
      ...(filter.and ? { and: rebaseAll(filter.and) } : {}),
      ...(filter.or ? { or: rebaseAll(filter.or) } : {}),
    };
  }

  protected filterMemberName(filter: any): string | undefined {
    return filter?.member || filter?.dimension;
  }

  /**
   * Collects the leaf conditions that are guaranteed to hold for every row a
   * query returns — i.e. conditions that are AND-ed together at the top level.
   * OR groups weaken the guarantee, so their members are not collected.
   */
  protected collectGuaranteedFilterLeaves(filters: any[], acc: any[] = []): any[] {
    for (const filter of filters || []) {
      if (filter?.and) {
        this.collectGuaranteedFilterLeaves(filter.and, acc);
      } else if (filter && !filter.or && this.filterMemberName(filter) && filter.operator) {
        // OR groups (and falsy entries) don't guarantee a single branch, so skip them.
        acc.push(filter);
      }
    }
    return acc;
  }

  /**
   * Filter values as strings, or null when they can't be compared by their text:
   * `null` renders as IS NULL while the string 'null' is an ordinary value, so
   * stringifying both would make two different conditions look identical.
   */
  protected comparableFilterValues(leaf: any): string[] | null {
    const values = leaf.values ?? [];
    const isScalar = (value: unknown) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

    return Array.isArray(values) && values.every(isScalar) ? values.map(String) : null;
  }

  /**
   * Splits a numeric bound into its digits, or null for hex, exponents and blanks, which
   * the database reads differently. The digits stay text: a number can be any length.
   */
  protected parseFilterNumber(value: string): FilterNumber | null {
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
    if (!match) {
      return null;
    }
    const int = match[2].replace(/^0+/, '');
    const frac = (match[3] || '').replace(/0+$/, '');

    return { negative: match[1] === '-' && int + frac !== '', int, frac };
  }

  protected compareFilterNumbers(a: FilterNumber, b: FilterNumber): number {
    if (a.negative !== b.negative) {
      return a.negative ? -1 : 1;
    }
    const sign = a.negative ? -1 : 1;
    if (a.int.length !== b.int.length) {
      return a.int.length < b.int.length ? -sign : sign;
    }
    const width = Math.max(a.frac.length, b.frac.length);
    const left = a.int + a.frac.padEnd(width, '0');
    const right = b.int + b.frac.padEnd(width, '0');
    if (left === right) {
      return 0;
    }
    return left < right ? -sign : sign;
  }

  /**
   * Returns true when a query leaf condition is at least as restrictive as a
   * target leaf condition on the same member (i.e. the rows allowed by the query
   * condition are guaranteed to be a subset of the rows allowed by the target).
   * Intentionally conservative: when implication can't be proven soundly, returns
   * false so masking is preserved.
   */
  protected leafFilterImplies(
    queryLeaf: any,
    targetLeaf: any,
    isNumberDimension: (member: string) => boolean,
  ): boolean {
    const member = this.filterMemberName(queryLeaf);
    if (!member || member !== this.filterMemberName(targetLeaf)) {
      return false;
    }
    const qOp = queryLeaf.operator;
    const tOp = targetLeaf.operator;
    const qVals = this.comparableFilterValues(queryLeaf);
    const tVals = this.comparableFilterValues(targetLeaf);
    if (!qVals || !tVals) {
      return false;
    }

    // Identical condition. Only equals/notEquals treat values as a set; for range
    // operators such as inDateRange/notInDateRange each position is a distinct
    // bound, so reversed endpoints describe different rows.
    const sameValues = qOp === 'equals' || qOp === 'notEquals'
      ? qVals.every(v => tVals.includes(v)) && tVals.every(v => qVals.includes(v))
      : qVals.every((v, i) => v === tVals[i]);
    if (qOp === tOp && qVals.length === tVals.length && sameValues) {
      return true;
    }

    // equals/in: the query value set must be a subset of the target value set
    // (querying fewer values is more restrictive).
    if (qOp === 'equals' && tOp === 'equals') {
      return qVals.length > 0 && qVals.every(v => tVals.includes(v));
    }

    // Numeric range bounds in the same direction. The database orders the bounds of
    // any other member type as text, where '1000' sorts below '20'.
    const lowerBounds = (qOp === 'gt' || qOp === 'gte') && (tOp === 'gt' || tOp === 'gte');
    const upperBounds = (qOp === 'lt' || qOp === 'lte') && (tOp === 'lt' || tOp === 'lte');
    const sameDirection = lowerBounds || upperBounds;
    const singleValues = qVals.length === 1 && tVals.length === 1;
    if (!sameDirection || !singleValues || !isNumberDimension(member)) {
      return false;
    }
    const q = this.parseFilterNumber(qVals[0]);
    const t = this.parseFilterNumber(tVals[0]);
    if (q === null || t === null) {
      return false;
    }
    // `x >= q` implies `x > t` only for q > t, and the column type (`real`, fixed-scale
    // decimal) can round two distinct bounds to one value, so such a pair is never proven.
    const needsStrictlyTighter = (qOp === 'gte' && tOp === 'gt') || (qOp === 'lte' && tOp === 'lt');
    if (needsStrictlyTighter) {
      return false;
    }
    // Rounding keeps the order of the bounds, so every other pair holds, equal
    // bounds included.
    const order = this.compareFilterNumbers(q, t);
    return lowerBounds ? order >= 0 : order <= 0;
  }

  protected filterConditionImplied(
    guaranteedLeaves: any[],
    condition: any,
    isNumberDimension: (member: string) => boolean,
  ): boolean {
    if (!condition) {
      return false;
    }
    if (condition.and) {
      // An empty group proves nothing; `every` on it would unmask unconditionally.
      return condition.and.length > 0 &&
        condition.and.every((c: any) => this.filterConditionImplied(guaranteedLeaves, c, isNumberDimension));
    }
    if (condition.or) {
      return condition.or.some((c: any) => this.filterConditionImplied(guaranteedLeaves, c, isNumberDimension));
    }
    if (this.filterMemberName(condition) && condition.operator) {
      return guaranteedLeaves.some(leaf => this.leafFilterImplies(leaf, condition, isNumberDimension));
    }
    return false;
  }

  /**
   * Returns true when the rows allowed by `queryFilters` are guaranteed to be a
   * subset of the rows allowed by `maskFilter` — i.e. the query is already at
   * least as restrictive as the (row-security) mask filter.
   */
  protected queryFiltersImplyFilter(
    queryFilters: any[],
    maskFilter: any,
    isNumberDimension: (member: string) => boolean,
  ): boolean {
    const guaranteedLeaves = this.collectGuaranteedFilterLeaves(queryFilters);
    if (guaranteedLeaves.length === 0) {
      return false;
    }
    return this.filterConditionImplied(guaranteedLeaves, maskFilter, isNumberDimension);
  }

  protected removeEmptyFilters(filter: any): any {
    if (filter?.and) {
      const and = filter.and.map((f: any) => this.removeEmptyFilters(f)).filter((f: any) => f);
      return and.length > 1 ? { and } : and.at(0) || null;
    }
    if (filter?.or) {
      const or = filter.or.map((f: any) => this.removeEmptyFilters(f)).filter((f: any) => f);
      return or.length > 1 ? { or } : or.at(0) || null;
    }
    return filter;
  }

  public async compilerCacheFn(
    requestId: string,
    key: any,
    path: string[]
  ): Promise<(subKey: string[], cacheFn: () => any) => any> {
    const compilers = await this.getCompilers({ requestId });
    if (this.sqlCache) {
      return (subKey, cacheFn) => compilers.compilerCache.getQueryCache(key).cache(path.concat(subKey), cacheFn);
    } else {
      return (subKey, cacheFn) => cacheFn();
    }
  }

  public async preAggregations(filter?: PreAggregationFilters): Promise<PreAggregationInfo[]> {
    const { cubeEvaluator } = await this.getCompilers();
    return cubeEvaluator.preAggregations(filter);
  }

  /**
   * The members each external rollup may serve, one array per rollup (views in their own
   * names): cubesql plans a scan over a pre-aggregation only when its members fit one.
   */
  public async externalPreAggregationMembers(): Promise<string[][]> {
    const compilers = await this.getCompilers();
    // A failure only leaves the rollups unread by pushed down SQL, not the SQL API down
    return compilers.compilerCache.cache(
      ['externalPreAggregationMembers'],
      () => this.createQueryByDataSource(compilers, {})
        .then((query) => this.collectExternalPreAggregationMembers(compilers.cubeEvaluator, query))
        .catch((e: any): string[][] => {
          this.logger('Pre-aggregation Members Error', { error: e.stack || e.message || e.toString() });
          return [];
        }),
    );
  }

  protected collectExternalPreAggregationMembers(cubeEvaluator: any, query: any): string[][] {
    const infos: PreAggregationInfo[] = cubeEvaluator.preAggregations({});
    const byId = new Map(infos.map((info) => [info.id, info]));
    const memberPath = (reference: string) => reference.split('.').slice(-2).join('.');

    const membersOf = (info: PreAggregationInfo, seen: Set<string>): Set<string> => {
      const members = new Set<string>();
      if (seen.has(info.id)) {
        return members;
      }
      seen.add(info.id);
      const { references } = info;
      [...references.dimensions, ...references.measures]
        .forEach((reference) => members.add(memberPath(reference)));
      references.timeDimensions.forEach(({ dimension }) => members.add(memberPath(dimension)));
      references.rollups.forEach((rollup) => {
        const referenced = byId.get(rollup);
        if (referenced) {
          membersOf(referenced, seen).forEach((member) => members.add(member));
        }
      });
      return members;
    };

    const views = Object.entries(cubeEvaluator.evaluatedCubes)
      .filter(([, cube]: [string, any]) => cube.isView && cube.includedMembers);

    // Which cube members reference each member, directly or through other members:
    // a calculated or multi-stage member can be served by a rollup holding what it reads
    const referencedBy = new Map<string, Set<string>>();
    const cubes = Object.entries<any>(cubeEvaluator.evaluatedCubes).filter(([, cube]) => !cube.isView);

    for (const [cubeName, cube] of cubes) {
      const members: [string, any][] = [
        ...Object.keys(cube.measures || {}).map((name): [string, any] => [`${cubeName}.${name}`, query.newMeasure(`${cubeName}.${name}`)]),
        ...Object.keys(cube.dimensions || {}).map((name): [string, any] => [`${cubeName}.${name}`, query.newDimension(`${cubeName}.${name}`)]),
        ...Object.keys(cube.segments || {}).map((name): [string, any] => [`${cubeName}.${name}`, query.newSegment(`${cubeName}.${name}`)]),
      ];

      for (const [name, member] of members) {
        let references: string[] = [];

        try {
          references = query.collectFrom([member], query.collectMemberNamesFor.bind(query), 'collectMemberNamesFor');
        } catch (e: any) {
          this.logger('Pre-aggregation Member References Error', { member: name, error: e.message || e.toString() });
        }

        for (const reference of references.map(memberPath)) {
          if (reference !== name) {
            referencedBy.set(reference, (referencedBy.get(reference) || new Set()).add(name));
          }
        }
      }
    }
    const addReferencingMembers = (members: Set<string>) => {
      for (const member of members) {
        (referencedBy.get(member) || []).forEach((referencing) => members.add(referencing));
      }
    };

    const rollups: string[][] = [];
    const externalInfos = infos.filter((info) => info.preAggregation?.external);

    for (const info of externalInfos) {
      const members = membersOf(info, new Set());
      if (members.size > 0) {
        addReferencingMembers(members);
        rollups.push([...members]);

        for (const [viewName, view] of views) {
          const viewMembers = (view as any).includedMembers
            .filter((member: { memberPath: string }) => members.has(memberPath(member.memberPath)))
            .map((member: { name: string }) => `${viewName}.${member.name}`);
          if (viewMembers.length > 0) {
            rollups.push(viewMembers);
          }
        }
      }
    }

    return rollups;
  }

  public async scheduledPreAggregations(): Promise<PreAggregationInfo[]> {
    const { cubeEvaluator } = await this.getCompilers();
    return cubeEvaluator.scheduledPreAggregations();
  }

  public async createQueryByDataSource(
    compilers: Compilers,
    query: NormalizedQuery | {},
    dataSource?: string,
    dbType?: string
  ): Promise<BaseQuery> {
    if (!dbType) {
      dbType = await this.getDbType(dataSource);
    }

    return this.createQuery(compilers, dbType, this.getDialectClass(dataSource, dbType), query, dataSource ?? 'default');
  }

  /**
   * @param dataSource the data source `dialectClass` was picked for
   */
  public createQuery(
    compilers: Compilers,
    dbType: string | undefined,
    dialectClass: typeof BaseQuery | undefined,
    query: NormalizedQuery | {},
    dataSource?: string,
  ): BaseQuery {
    return createQuery(
      compilers,
      dbType,
      {
        // The gateway evaluates `subqueryJoins[].on` into member expressions before the query
        // reaches this point, but NormalizedQuery still types it as the raw input union.
        ...(query as BaseQueryOptions),
        dialectClass,
        externalDialectClass: this.options.externalDialectClass,
        externalDbType: this.options.externalDbType,
        preAggregationsSchema: this.preAggregationsSchema,
        allowUngroupedWithoutPrimaryKey: this.allowUngroupedWithoutPrimaryKey,
        convertTzForRawTimeDimension: this.convertTzForRawTimeDimension,
        localRefreshKey: this.localRefreshKey,
        queryFactory: this.queryFactories.get(compilers) ?? this.queryFactory,
        dataSource,
      }
    );
  }

  /**
   * if RBAC is enabled, this method is used to patch isVisible property of cube members
   * based on access policies.
  */
  protected async patchVisibilityByAccessPolicy(
    compilers: Compilers,
    context: Context,
    cubes: any[]
  ): Promise<{ cubes: any[]; visibilityMaskHash: string | null }> {
    const { cubeEvaluator } = compilers;

    if (!cubeEvaluator.isRbacEnabled()) {
      return { cubes, visibilityMaskHash: null };
    }

    // Visibility depends only on which policies apply to the user, so the patch is kept per
    // set of applicable policies, whatever else the context holds
    const applicablePolicies = new Map<string, any[]>();
    const signature: string[] = [];

    for (const cube of cubes) {
      const evaluatedCube = cubeEvaluator.cubeFromPath(cube.config.name);
      if (cubeEvaluator.isRbacEnabledForCube(evaluatedCube)) {
        const policies = await this.getApplicablePolicies(evaluatedCube, context, compilers);
        applicablePolicies.set(cube.config.name, policies);
        signature.push(`${cube.config.name}:${policies.map((p: any) => evaluatedCube.accessPolicy.indexOf(p)).join(',')}`);
      }
    }

    // Only the compiled model's own cubes are patched the same way for every caller
    if (cubes !== compilers.metaTransformer?.cubes) {
      return this.computeVisibilityPatch(compilers, cubes, applicablePolicies);
    }
    const cache = compilers.compilerCache.getVisibilityCacheInstance();
    const key = signature.join(';');
    let patch = cache.get(key);
    if (!patch) {
      patch = this.computeVisibilityPatch(compilers, cubes, applicablePolicies);
      cache.set(key, patch);
    }
    return patch;
  }

  protected computeVisibilityPatch(
    compilers: Compilers,
    cubes: any[],
    applicablePoliciesByCube: Map<string, any[]>
  ): { cubes: any[]; visibilityMaskHash: string | null } {
    const isMemberVisibleInContext: Record<string, boolean> = {};
    const { cubeEvaluator } = compilers;

    for (const cube of cubes) {
      const applicablePolicies = applicablePoliciesByCube.get(cube.config.name);
      if (applicablePolicies) {
        const computeMemberVisibility = (item: any): boolean => {
          for (const policy of applicablePolicies) {
            if (policy.memberLevel) {
              if (policy.memberLevel.includesMembers.includes(item.name) &&
               !policy.memberLevel.excludesMembers.includes(item.name)) {
                return true;
              }
            } else if (!policy.memberMasking) {
              // If there's no memberLevel and no memberMasking policy, all members are visible
              return true;
            }
            if (policy.memberMasking) {
              if (policy.memberMasking.includesMembers.includes(item.name) &&
               !policy.memberMasking.excludesMembers.includes(item.name)) {
                return true;
              }
            }
          }
          return false;
        };

        for (const dimension of cube.config.dimensions) {
          isMemberVisibleInContext[dimension.name] = computeMemberVisibility(dimension);
        }

        for (const measure of cube.config.measures) {
          isMemberVisibleInContext[measure.name] = computeMemberVisibility(measure);
        }

        for (const segment of cube.config.segments) {
          isMemberVisibleInContext[segment.name] = computeMemberVisibility(segment);
        }

        for (const hierarchy of cube.config.hierarchies) {
          isMemberVisibleInContext[hierarchy.name] = computeMemberVisibility(hierarchy);
        }
      }
    }

    const visibilityPatcherForCube = (cube: any) => {
      const evaluatedCube = cubeEvaluator.cubeFromPath(cube.config.name);
      if (!cubeEvaluator.isRbacEnabledForCube(evaluatedCube)) {
        return (item: any) => item;
      }
      return (item: any) => {
        const isVisible = item.isVisible && isMemberVisibleInContext[item.name];
        const isPublic = item.public && isMemberVisibleInContext[item.name];
        // A member the policies leave as it is stays the compiled object, so a cached patch
        // copies only the members it hides
        if (isVisible === item.isVisible && isPublic === item.public) {
          return item;
        }
        return { ...item, isVisible, public: isPublic };
      };
    };

    const visibilityMask = JSON.stringify(isMemberVisibleInContext, Object.keys(isMemberVisibleInContext).sort());
    // This hash will be returned along the modified meta config and can be used
    // to distinguish between different "schema versions" after DAP visibility is applied
    const visibilityMaskHash = crypto.createHash('sha256').update(visibilityMask).digest('hex');

    return {
      cubes: cubes
        .map((cube) => ({
          config: {
            ...cube.config,
            measures: cube.config.measures?.map(visibilityPatcherForCube(cube)),
            dimensions: cube.config.dimensions?.map(visibilityPatcherForCube(cube)),
            segments: cube.config.segments?.map(visibilityPatcherForCube(cube)),
            hierarchies: cube.config.hierarchies?.map(visibilityPatcherForCube(cube)),
          },
        })),
      visibilityMaskHash
    };
  }

  protected mixInVisibilityMaskHash(compilerId: string, visibilityMaskHash: string): string {
    const uuidBytes = Buffer.from(uuidParse(compilerId));
    const hashBytes = Buffer.from(visibilityMaskHash, 'hex');
    return uuidv4({ random: crypto.createHash('sha256').update(uuidBytes).update(hashBytes).digest()
      .subarray(0, 16) as any });
  }

  public async metaConfig(
    requestContext: Context,
    options: {
      includeCompilerId?: boolean;
      includeViewGroups?: boolean;
      skipVisibilityPatch?: boolean;
      // For a query that passed the check, to not ask the option again
      skipAccessCheck?: boolean;
      requestId?: string;
    } = {}
  ): Promise<any> {
    const { includeCompilerId, includeViewGroups, skipVisibilityPatch, skipAccessCheck, ...restOptions } = options;
    const { compilers, access } = skipVisibilityPatch || skipAccessCheck
      ? { compilers: await this.getCompilers(restOptions), access: null }
      : await this.compilersWithAccess(requestContext, restOptions);
    const { cubes } = compilers.metaTransformer;

    if (skipVisibilityPatch) {
      if (includeCompilerId || includeViewGroups) {
        const result: any = { cubes, compilerId: compilers.compilerId };
        if (includeViewGroups) {
          result.viewGroups = compilers.metaTransformer.viewGroups;
        }
        return result;
      }
      return cubes;
    }

    const { visibilityMaskHash, cubes: patchedCubes } = await this.patchVisibilityByAccessPolicy(
      compilers,
      requestContext,
      cubes
    );
    const visibleCubes = access ? access.filter.cubes(patchedCubes) : patchedCubes;
    if (includeCompilerId || includeViewGroups) {
      const maskHash = access ? this.mixInRefusedCubes(visibilityMaskHash, access.refused) : visibilityMaskHash;
      const result: any = {
        cubes: visibleCubes,
        compilerId: maskHash ? this.mixInVisibilityMaskHash(compilers.compilerId, maskHash) : compilers.compilerId,
      };
      if (includeViewGroups) {
        const { viewGroups } = compilers.metaTransformer;
        result.viewGroups = access ? access.filter.viewGroups(viewGroups) : viewGroups;
      }
      return result;
    }
    return visibleCubes;
  }

  /** The SQL API and GraphQL keep plans and schemas per compiler id, so refusals must tell it apart */
  protected mixInRefusedCubes(visibilityMaskHash: string | null, refused: string[]): string {
    return crypto.createHash('sha256').update(JSON.stringify([visibilityMaskHash, refused])).digest('hex');
  }

  public async metaConfigExtended(
    requestContext: Context,
    options?: { requestId?: string }
  ): Promise<{ metaConfig: any; cubeDefinitions: Record<string, CubeDefinition> }> {
    const { compilers, access } = await this.compilersWithAccess(requestContext, options);
    const { cubes: patchedCubes } = await this.patchVisibilityByAccessPolicy(
      compilers,
      requestContext,
      compilers.metaTransformer?.cubes
    );
    const cubeDefinitions = compilers.metaTransformer?.cubeEvaluator?.cubeDefinitions;
    if (!access) {
      return { metaConfig: patchedCubes, cubeDefinitions };
    }

    const metaConfig = access.filter.cubes(patchedCubes);
    return { metaConfig, cubeDefinitions: access.filter.definitions(cubeDefinitions, metaConfig) };
  }

  public async compilerId(options: { requestId?: string } = {}): Promise<string> {
    return (await this.getCompilers(options)).compilerId;
  }

  public async cubeNameToDataSource(query: { requestId?: string }): Promise<Record<string, string>> {
    const { cubeEvaluator } = await this.getCompilers({ requestId: query.requestId });
    return cubeEvaluator
      .cubeNames()
      .map(
        (cube) => ({ [cube]: cubeEvaluator.cubeDataSource(cube) })
      ).reduce((a, b) => ({ ...a, ...b }), {});
  }

  public async memberToDataSource(query: NormalizedQuery): Promise<Record<string, string>> {
    const { cubeEvaluator } = await this.getCompilers({ requestId: query.requestId });

    const entries = cubeEvaluator
      .cubeNames()
      .flatMap(cube => {
        const cubeDef = cubeEvaluator.cubeFromPath(cube);
        if (cubeDef.isView) {
          const viewName = cubeDef.name;
          return cubeDef.includedMembers?.map((included: ViewIncludedMember) => {
            const memberName = `${viewName}.${included.name}`;
            return [memberName, cubeEvaluator.cubeDataSource(included.memberPath)];
          }) || [];
        } else {
          const cubeName = cubeDef.name;
          const dataSource = cubeEvaluator.cubeDataSource(cubeName);
          return [
            ...Object.keys(cubeDef.dimensions),
            ...Object.keys(cubeDef.measures),
            ...Object.keys(cubeDef.segments),
          ].map(mem => [`${cubeName}.${mem}`, dataSource]);
        }
      });
    return Object.fromEntries(entries);
  }

  public async dataSources(
    orchestratorApi: any,
    query?: NormalizedQuery,
    _dataSourceFromEnvs?: string[]
  ): Promise<{ dataSources: DataSourceInfo[] }> {
    const cubeNameToDataSource = await this.cubeNameToDataSource(query || { requestId: `datasources-${uuidv4()}` });

    let dataSources = Object.keys(cubeNameToDataSource).map(c => cubeNameToDataSource[c]);

    dataSources = [...new Set(dataSources)];

    const dataSourcesInfo = await Promise.all(
      dataSources.map(async (dataSource) => {
        try {
          await orchestratorApi.driverFactory(dataSource);
          const dbType = await this.getDbType(dataSource);
          return { dataSource, dbType };
        } catch (err) {
          return null;
        }
      })
    );

    return {
      dataSources: dataSourcesInfo.filter((source): source is DataSourceInfo => !!source),
    };
  }

  public canUsePreAggregationForTransformedQuery(transformedQuery: TransformedQuery, refs: PreAggregationReferences | null = null): CanUsePreAggregationFn {
    return PreAggregations.canUsePreAggregationForTransformedQueryFn(transformedQuery, refs);
  }
}
