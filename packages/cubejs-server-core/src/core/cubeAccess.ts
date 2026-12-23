import type { PreAggregationInfo } from '@cubejs-backend/schema-compiler';

const MEMBER_TYPES = ['measures', 'dimensions', 'segments'];

/** The cubes and views that a query touches, per cube, member and pre-aggregation of a model. */
export type CubeAccessIndex = {
  cubes: Map<string, string[]>;
  members: Map<string, string[]>;
  preAggregations: Map<string, string[]>;
};

/** The names in a text, spelled alike whether they name a cube or its table. */
const namesIn = (text: string): string[] => (text.match(/[\p{L}\p{N}_$]+/gu) || []).map(name => name.toLowerCase());

// Metadata is asked for often, and reading the source of all SQL functions is most of filtering it
const namesInFunctions = new WeakMap<object, string[]>();

/** The names in every function and string in `value`, which is part of a cube definition. */
function namesInDefinition(value: any): string[] {
  if (typeof value === 'function') {
    const names = namesInFunctions.get(value) || namesIn(value.toString());
    namesInFunctions.set(value, names);
    return names;
  }
  if (typeof value === 'string') {
    return namesIn(value);
  }
  return value && typeof value === 'object' ? Object.values(value).flatMap(namesInDefinition) : [];
}

/** The cubes that a definition names, which may be a table called like one instead. */
export function cubesNamedIn(definition: any, cubeNames: Iterable<string>): string[] {
  const names = new Set(namesInDefinition(definition));
  return [...cubeNames].filter(cube => names.has(cube.toLowerCase()));
}

/**
 * The cubes a pre-aggregation reads: those of its references, its rollups, and any its SQL names.
 *
 * @param refreshKeyOf the refresh key of a cube
 */
export function preAggregationCubeNames(
  info: PreAggregationInfo,
  infos: Map<string, PreAggregationInfo>,
  { cubes, members }: Pick<CubeAccessIndex, 'cubes' | 'members'>,
  refreshKeyOf: (cube: string) => unknown,
): string[] {
  const read = new Set<string>();
  const seen = new Set<string>();

  const addPath = (path: string) => {
    const steps = path.split('.');
    // A path may go through joins, and end in a granularity
    steps.forEach((step, i) => {
      if (cubes.has(step)) {
        read.add(step);
      }
      (members.get(`${step}.${steps[i + 1]}`) || []).forEach(name => read.add(name));
    });
  };

  const addReferences = (references: any) => {
    const { measures, dimensions, timeDimensions, multipliedMeasures, rollups, rollupsReferences, joinTree } = references;
    [
      ...(measures || []), ...(dimensions || []), ...(multipliedMeasures || []),
      ...(timeDimensions || []).map(({ dimension }: any) => dimension),
      ...(joinTree ? [joinTree.root, ...joinTree.joins.flatMap(({ from, to }: any) => [from, to])] : []),
    ].forEach(addPath);
    (rollups || []).forEach((id: string) => {
      addPath(id);
      const rollup = infos.get(id.split('.').slice(-2).join('.'));
      if (rollup) {
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        addInfo(rollup);
      }
    });
    (rollupsReferences || []).forEach(addReferences);
  };

  const addInfo = (current: PreAggregationInfo) => {
    if (seen.has(current.id)) {
      return;
    }
    seen.add(current.id);
    addPath(current.cube);
    addReferences(current.references);
    cubesNamedIn(current.preAggregation, cubes.keys()).forEach(name => read.add(name));
    if (!current.preAggregation.refreshKey) {
      // Then it is refreshed by those of its cubes, which its partitions show
      cubesNamedIn([...read].map(refreshKeyOf), cubes.keys()).forEach(name => read.add(name));
    }
  };

  addInfo(info);
  return [...read];
}

/** Leaves out of metadata what a caller may not use, and every mention of it in what is left. */
export class MetaAccessFilter {
  private readonly refused: Set<string>;

  private readonly refusedNames: Set<string>;

  // By what they are made of, which is the same object for all callers with the same policies
  private readonly filteredCubes = new WeakMap<any[], any[]>();

  private readonly filteredDefinitions = new WeakMap<any[], Record<string, any>>();

  public constructor(refused: string[], private readonly index: CubeAccessIndex) {
    this.refused = new Set(refused);
    // Views that include a refused cube are as hidden as the cube itself
    const hidden = [...index.cubes.keys()].filter(name => !this.isCubeAllowed(name));
    this.refusedNames = new Set(hidden.map(name => name.toLowerCase()));
  }

  /** The cubes of `metaConfig`. The compiled objects are shared, so what changes is copied. */
  public cubes(cubes: any[]): any[] {
    const filtered = this.filteredCubes.get(cubes) || this.filterCubes(cubes);
    this.filteredCubes.set(cubes, filtered);
    return filtered;
  }

  /** What the extended metadata shows of the definitions of `cubes`, a result of `cubes()`. */
  public definitions(definitions: Record<string, any>, cubes: any[]): Record<string, any> {
    const filtered = this.filteredDefinitions.get(cubes) || this.filterDefinitions(definitions, cubes);
    this.filteredDefinitions.set(cubes, filtered);
    return filtered;
  }

  private filterCubes(cubes: any[]): any[] {
    const hasMembers = (config: any) => MEMBER_TYPES.some(type => config[type]?.length);

    return cubes
      .filter(({ config }) => this.isCubeAllowed(config.name))
      // Not when every member reads a refused cube
      .filter(({ config }) => !hasMembers(config) || MEMBER_TYPES.some(type => this.membersOf(config[type]).length))
      .map(({ config }) => ({
        config: {
          ...config,
          measures: this.membersOf(config.measures).map((measure: any) => this.withoutDrillMembers(measure)),
          dimensions: this.membersOf(config.dimensions).map((dimension: any) => this.withoutPaths(dimension, ['aliasMember', 'key'])),
          segments: this.membersOf(config.segments),
          hierarchies: this.hierarchies(config.hierarchies),
          ...(config.folders ? { folders: this.folders(config.folders) } : {}),
          ...(config.nestedFolders ? { nestedFolders: this.folders(config.nestedFolders) } : {}),
        },
      }));
  }

  public viewGroups(groups: any[]): any[] {
    return groups.map(group => ({
      ...group,
      views: (group.views || []).filter((view: string) => this.isCubeAllowed(view)),
      includes: (group.includes || []).flatMap((include: any) => {
        if (typeof include === 'string') {
          return this.isCubeAllowed(include) ? [include] : [];
        }
        return this.viewGroups([include]);
      }),
    })).filter(({ views, includes }) => views.length || includes.length);
  }

  private filterDefinitions(definitions: Record<string, any>, cubes: any[]): Record<string, any> {
    return Object.fromEntries(cubes.map(({ config }): [string, any] => {
      const definition = definitions[config.name];
      const members = Object.fromEntries(MEMBER_TYPES.map((type): [string, any] => [
        type,
        Object.fromEntries((config[type] as any[]).map((member): [string, any] => {
          const name = member.name.split('.')[1];
          const { sql, filters, case: caseOf } = definition[type]?.[name] || {};
          return [name, this.withoutTexts({ sql, filters, case: caseOf })];
        })),
      ]));
      const joins = Array.isArray(definition.joins) ? definition.joins :
        Object.entries<any>(definition.joins || {}).map(([name, join]): any => ({ ...join, name }));

      return [config.name, {
        fileName: definition.fileName,
        ...this.withoutTexts({ sql: definition.sql, extends: definition.extends, refreshKey: definition.refreshKey }),
        ...members,
        joins: definition.joins && joins.filter((join: any) => this.isCubeAllowed(join.name) && !this.namesRefused(join)),
        preAggregations: definition.preAggregations && Object.fromEntries(
          Object.entries(definition.preAggregations).filter(([name]) => (
            this.areAllowed(this.index.preAggregations.get(`${config.name}.${name}`))
          ))
        ),
      }];
    }));
  }

  private areAllowed(cubeNames: string[] | undefined): boolean {
    return !!cubeNames && !cubeNames.some(name => this.refused.has(name));
  }

  private isCubeAllowed(name: string): boolean {
    return this.areAllowed(this.index.cubes.get(name));
  }

  /** @param path of a member, which may go through joins */
  private isPathAllowed(path: string): boolean {
    const steps = path.split('.');
    return steps.slice(0, -1).every(step => !this.index.cubes.has(step) || this.isCubeAllowed(step)) &&
      (!this.index.members.has(path) || this.areAllowed(this.index.members.get(path)));
  }

  private membersOf(members: any[] | undefined): any[] {
    return (members || []).filter(({ name }) => this.areAllowed(this.index.members.get(name)));
  }

  private withoutDrillMembers(measure: any): any {
    const allowed = (paths: string[] | undefined) => paths?.filter(path => this.isPathAllowed(path));
    const { drillMembers, drillMembersGrouped } = measure;

    return this.withoutPaths({
      ...measure,
      ...(drillMembers ? { drillMembers: allowed(drillMembers) } : {}),
      ...(drillMembersGrouped ? {
        drillMembersGrouped: {
          ...drillMembersGrouped,
          measures: allowed(drillMembersGrouped.measures),
          dimensions: allowed(drillMembersGrouped.dimensions),
        },
      } : {}),
    }, ['aliasMember']);
  }

  private withoutPaths(item: any, keys: string[]): any {
    const hidden = keys.filter(key => typeof item[key] === 'string' && !this.isPathAllowed(item[key]));
    return hidden.length ? { ...item, ...Object.fromEntries(hidden.map((key): [string, any] => [key, undefined])) } : item;
  }

  private hierarchies(hierarchies: any[] | undefined): any[] {
    return (hierarchies || [])
      .map(hierarchy => this.withoutPaths({
        ...hierarchy,
        levels: hierarchy.levels.filter((level: string) => this.isPathAllowed(level)),
      }, ['aliasMember']))
      .filter(({ levels }) => levels.length);
  }

  private folders(folders: any[]): any[] {
    return folders.map(folder => ({
      ...folder,
      members: folder.members.flatMap((member: any) => {
        if (typeof member === 'string') {
          return this.isPathAllowed(member) ? [member] : [];
        }
        return this.folders([member]);
      }),
    })).filter(({ members }) => members.length);
  }

  private namesRefused(value: any): boolean {
    return namesInDefinition(value).some(name => this.refusedNames.has(name));
  }

  /** `parts` without the SQL that names a refused cube, or a table called like one. */
  private withoutTexts(parts: any): any {
    if (Array.isArray(parts)) {
      return parts.map(part => this.withoutTexts(part));
    }
    if (typeof parts === 'function' || typeof parts === 'string') {
      return this.namesRefused(parts) ? undefined : parts;
    }
    return parts && typeof parts === 'object' ?
      Object.fromEntries(Object.entries(parts).map(([key, part]) => [key, this.withoutTexts(part)])) :
      parts;
  }
}
