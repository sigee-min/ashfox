import { describeVirtualModule } from '../../../src';
import { rigPortrait } from '../../support/eyes';
import {
  componentRequires,
  componentUsedCharts,
  findExport,
  rigJoint,
  surfaceCharts,
  type StdExport,
  type StdModule,
  type StdRef,
} from './scan';

/**
 * Synthesizes one minimal workspace entry per gated std export so every recipe, prefab,
 * component, motion and seq is compiled.
 */
export const GATED_KINDS = ['component', 'motion', 'prefab', 'recipe', 'seq'] as const;
export type GatedKind = (typeof GATED_KINDS)[number];

export interface SynthEntry {
  readonly name: string;
  readonly path: string;
  readonly source: string;
  readonly target: StdExport;
}

type Modules = ReadonlyMap<string, StdModule>;

const tone = (imports: Imports, roles = '') =>
  `palette { ${roles} ink = ramp(#182030, ${imports.ref({ spec: 'std/core/palette/ramps', name: 'cool' })}); void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); }`;
const FRAME =
  'frame { at = (0u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';
const HOST_RIG =
  'resource HostRig : rig_contract { joint root { parent = none; role = root; channels = rotation; } }\n' +
  '  skeleton HostSkeleton : HostRig { bind root { parent_origin = (0u, 0u, 0u); } }';
const hostSurface = (imports: Imports) =>
  'resource HostSurface : surface_contract { chart b { layout = box; coverage = opaque; } material = opaque; }\n' +
  `  surface host_skin: HostSurface { material = opaque; texture atlas { density = 2; atlas = (256px, 256px); background = void; background_alpha = 255; ${tone(imports)} chart b { layout = box; fill = tone; } } }`;

class Imports {
  private readonly aliases = new Map<string, string>();
  ref(ref: StdRef): string {
    let alias = this.aliases.get(ref.spec);
    if (!alias) {
      alias = `m${this.aliases.size}`;
      this.aliases.set(ref.spec, alias);
    }
    return `${alias}.${ref.name}`;
  }
  lines(): string {
    return [...this.aliases].map(([spec, alias]) => `  import "${spec}" as ${alias};`).join('\n');
  }
}

const skeletonFor = (modules: Modules, rig: StdRef): StdRef => {
  for (const module of modules.values()) {
    for (const decl of module.exports) {
      const impl = decl.implementsRef;
      if (decl.kind === 'skeleton' && impl?.spec === rig.spec && impl.name === rig.name) {
        return { spec: decl.spec, name: decl.name };
      }
    }
  }
  throw new Error(`No std skeleton implements ${rig.spec}#${rig.name}`);
};

// The host supplies the palette for component-authored patch rows.
const patchPalette = ({ body }: StdExport) => {
  const rows: string[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i]!.value !== 'rows' || body[i + 2]?.value !== '[') continue;
    for (let j = i + 3; j < body.length && body[j]!.value !== ']'; j++) {
      if (body[j]!.kind === 'str') rows.push(body[j]!.value);
    }
  }
  const keys = new Set(rows.join(''));
  keys.delete('.');
  return [...keys].map((key) => `${key} = #171b24;`).join(' ');
};

const surfaceInstance = (imports: Imports, id: string, surface: StdExport, roles: string) => {
  const { charts, material } = surfaceCharts(surface);
  const fills = charts
    .map(([chart, kind, cover]) => {
      const mask =
        cover === 'binary' && kind === 'flat'
          ? 'pattern border { paint = ink; width = 1px; edges = top; } mask { rect panel { at = (1px, 0px); size = (2px, 256px); } } '
          : cover === 'binary'
            ? 'mask { rect full { at = (0px, 0px); size = (256px, 256px); } } '
            : '';
      return `chart ${chart} { layout = ${kind}; ${mask}fill = tone; }`;
    })
    .join(' ');
  return `  surface ${id}: ${imports.ref(surface)} { material = ${material}; texture atlas { density = ${roles ? 4 : 2}; atlas = (256px, 256px); background = void; background_alpha = 255; ${tone(imports, roles)} ${fills} } }`;
};

interface RigChoice {
  readonly decls: string;
  readonly rigRef: string;
  readonly root: string;
}

const rigChoice = (
  modules: Modules,
  imports: Imports,
  rig: StdRef | undefined,
  motion?: StdExport,
): RigChoice => {
  if (!rig)
    return { decls: `  ${HOST_RIG}\n  skeleton = HostSkeleton;`, rigRef: 'HostRig', root: 'root' };
  const skeleton = imports.ref(skeletonFor(modules, rig));
  const contract = findExport(modules, rig);
  const root = rigJoint(contract, 'parent', 'none');
  if (!root) throw new Error(`${rig.spec}#${rig.name}: rig_contract has no root joint`);
  const head = rigJoint(contract, 'role', 'head');
  const tracks =
    motion &&
    describeVirtualModule(motion.spec, modules.get(motion.spec)!.source).exports.find(
      (e) => e.name === motion.name,
    )?.expressions;
  const portrait = tracks?.length ? rigPortrait(imports.ref(rig), head ?? root, tracks) : '';
  return { decls: `  skeleton = ${skeleton};\n${portrait}`, rigRef: imports.ref(rig), root };
};

type HostCover = readonly [ref: string, id: string, charts: readonly [string, string][]];

const cargoFloor = ({ body }: StdExport): string | undefined => {
  const hit = /locator\s+\w+\s*\{[^}]*at\s*=\s*\(([^)]+)\)[^}]*capacity\s*=\s*\(([^)]+)\)/u.exec(
    body.map((t) => t.value).join(' '),
  );
  if (!hit) return undefined;
  const nums = (s: string) => s.split(',').map((v) => Number(v.replace(/[u\s]/gu, '')));
  const [[ax, ay, az], [cx, , cz]] = [nums(hit[1]!), nums(hit[2]!)];
  return `at = (${ax! - cx! / 2}u, ${ay! - 1}u, ${az! - cz! / 2}u); size = (${cx!}u, 1u, ${cz!}u);`;
};

const hostComponent = (
  rig: RigChoice,
  sockets: readonly [string, string][],
  covers: readonly HostCover[] = [],
  floor?: string,
) => {
  const active: readonly HostCover[] = covers.length
    ? covers
    : [['HostSurface', 'host_skin', [['b', 'box']]]];
  const reqs = [
    ...active.map(([ref], i) => `requires surface u${i}: ${ref};`),
    ...sockets.map(([id, ref]) => `provides socket ${id}: ${ref} capacity = one;`),
  ].join(' ');
  const binds = sockets.map(([id]) => `bind socket ${id} to bone hb { ${FRAME} }`).join(' ');
  let n = 0;
  let box = floor;
  const prims = active
    .flatMap(([, , charts], i) =>
      charts.map(([chart, layout]) => {
        if (layout === 'flat')
          return `plane p${n} { at = (${8 + n++ * 6}u, -32u, 0u); size = (4u, 4u); u_axis = (1, 0, 0); v_axis = (0, 1, 0); surface = u${i}.${chart}; }`;
        const geom =
          box ?? `at = (${n || covers.length ? 8 + n * 6 : -2}u, -32u, -2u); size = (4u, 4u, 4u);`;
        box = undefined;
        return `cube p${n++} { ${geom} surface = u${i}.${chart}; }`;
      }),
    )
    .join(' ');
  const args = active.map(([, id], i) => `u${i} = ${id};`).join(' ');
  return (
    `  component Host { requires rig s: ${rig.rigRef}; ${reqs} bind bone hb to s.${rig.root}; ${binds} geometry { bone hb { ${prims} } } }\n` +
    `  use host : Host { s = ${rig.rigRef}; ${args} }`
  );
};

const modelEntry = (name: string, imports: Imports, body: string): string =>
  `ashfox 1\nmodel ${name} {\n${imports.lines()}\n  settings { density = 16; forward = north; profile = prop; }\n${body}\n}`;

// Space flags and laundry across a line and keep slats inside their five-unit pitch.
const sampleDimensions = new Map([
  ['span', 32],
  ['slat_w', 4],
]);

const refKey = (ref: StdRef) => `${ref.spec}#${ref.name}`;

const chartUsedElsewhere = (modules: Modules, decl: StdExport, s: StdExport, chart: string) => {
  const key = `${s.spec}#${s.name}#${chart}`;
  const dot = new RegExp(`\\.${chart}\\b`, 'u');
  return [...modules.values()].some(
    (m) =>
      m.exports.some(
        (d) => d !== decl && d.kind === 'component' && componentUsedCharts(d, m).has(key),
      ) ||
      (m.spec !== decl.spec && [...m.imports.values()].includes(s.spec) && dot.test(m.source)),
  );
};

/**
 * One model using `decl`; on retry, the synthesized `Host` supplies shared surface charts owned
 * elsewhere in std and cargo-locator floors.
 */
const componentEntry = (modules: Modules, decl: StdExport, name: string, retry = false): string => {
  const imports = new Imports();
  const module = modules.get(decl.spec)!;
  const requires = componentRequires(decl, module);
  const rigRef = requires.find((r) => r.role === 'rig')?.ref;
  const rig = rigChoice(modules, imports, rigRef);
  const roles = patchPalette(decl);
  const surfaces = new Map<string, [ref: string, id: string, decl: StdExport]>();
  const surfaceDecls: string[] = [];
  const sockets: [string, string][] = [];
  const connects: string[] = [];
  const args: string[] = [];
  for (const req of requires) {
    if (req.role === 'rig') args.push(`${req.param} = ${rig.rigRef};`);
    else if (req.role === 'surface') {
      const key = refKey(req.ref);
      let entry = surfaces.get(key);
      if (!entry) {
        const s = findExport(modules, req.ref);
        const ref = imports.ref(req.ref);
        const id = s.kind === 'surface' ? ref : `sk_${surfaces.size}`;
        if (s.kind !== 'surface') surfaceDecls.push(surfaceInstance(imports, id, s, roles));
        surfaces.set(key, (entry = [ref, id, s]));
      }
      args.push(`${req.param} = ${entry[1]};`);
    } else {
      const id = `p${sockets.length}`;
      sockets.push([id, imports.ref(req.ref)]);
      connects.push(`  connect host.${id} -> c0.${req.param};`);
    }
  }
  for (const [i, token] of decl.body.entries()) {
    if (token.value !== 'param') continue;
    const name = decl.body[i + 1]!.value;
    const type = decl.body[i + 3]!.value;
    if (type === 'unit' && decl.body[i + 4]?.value === ';')
      args.push(`${name} = ${sampleDimensions.get(name) ?? 12}u;`);
    if (type === 'vec3' && decl.body[i + 5]?.value === 'unit' && decl.body[i + 7]?.value === ';')
      args.push(`${name} = (0u, 0u, 0u);`);
  }
  const use = `  use c0 : ${imports.ref(decl)} { ${args.join(' ')} }`;
  const used = retry ? componentUsedCharts(decl, module) : undefined;
  const covers: HostCover[] = !used
    ? []
    : [...surfaces].flatMap(([key, [ref, id, s]]) => {
        const charts = surfaceCharts(s)
          .charts.filter(
            ([c]) => !used.has(`${key}#${c}`) && chartUsedElsewhere(modules, decl, s, c),
          )
          .map(([c, l]): [string, string] => [c, l]);
        return charts.length ? [[ref, id, charts]] : [];
      });
  const floor = retry ? cargoFloor(decl) : undefined;
  const needsHost = !!(sockets.length || covers.length || floor || !rigRef || !surfaces.size);
  const body = [
    rig.decls,
    ...(needsHost && !covers.length ? [`  ${hostSurface(imports)}`] : []),
    ...surfaceDecls,
    ...(needsHost ? [hostComponent(rig, sockets, covers, floor)] : []),
    use,
    ...connects,
  ];
  return modelEntry(name, imports, body.join('\n'));
};

const motionEntry = (modules: Modules, decl: StdExport, name: string): string => {
  if (!decl.forRef) throw new Error(`${decl.spec}#${decl.name}: motion without rig target`);
  const imports = new Imports();
  const rig = rigChoice(modules, imports, decl.forRef, decl);
  const ref = imports.ref({ spec: decl.spec, name: decl.name });
  const body = [
    rig.decls,
    `  motions = [a=${ref}];`,
    `  ${hostSurface(imports)}`,
    hostComponent(rig, []),
  ];
  return modelEntry(name, imports, body.join('\n'));
};

const prefabEntry = (decl: StdExport, name: string): string =>
  `ashfox 1\nstructure ${name} {\n  import "${decl.spec}" as k;\n  density = 1; seed = 1; size = (48b, 40b, 48b);\n  palette { floor = stone; }\n  box { from = (0b, 0b, 0b); to = (47b, 0b, 47b); block = floor; }\n  place k.${decl.name} { at = (8b, 1b, 8b); rotate = 0; }\n}`;

const recipeEntry = (decl: StdExport, name: string): string =>
  `ashfox 1\nvfx ${name} {\n  import "${decl.spec}" as k;\n  use k.${decl.name};\n}`;

const seconds = (raw: string): number =>
  raw.endsWith('ms') ? Number(raw.slice(0, -2)) / 1000 : Number(raw.replace(/s$/u, ''));

/** Playback length a seq needs: start + last step end + repeats (std seqs own their timing). */
const seqSeconds = (decl: StdExport): number => {
  const body = decl.body.map((t) => t.value);
  const after = (key: string, from = 0) => body.indexOf(key, from);
  const start = after('start') >= 0 ? seconds(body[after('start') + 2]!) : 0;
  const repeat = after('repeat');
  const count = repeat >= 0 ? Number(body[after('count', repeat) + 2]) : 1;
  const period = repeat >= 0 ? seconds(body[after('period', repeat) + 2]!) : 0;
  let end = 0;
  for (let i = after('at'); i >= 0; i = after('at', i + 1)) {
    const at = seconds(body[i + 2]!);
    const duration = seconds(body[after('duration', i) + 2]!);
    end = Math.max(end, at + duration);
  }
  return Math.ceil((start + end + (count - 1) * period) * 100) / 100;
};

/**
 * A seq entry plays its sequence once; `loop` instead wraps it in an ambient loop window that
 * stays clear of the first onset and the last termination (beds whose voices hold gain at
 * their endpoints are only valid inside a loop).
 */
export const seqEntry = (decl: StdExport, name: string, loop = false): string => {
  const total = seqSeconds(decl);
  const playback = loop
    ? `profile = ambient; duration = ${total}s; seed = 1;\n  loop { at = 0.05s..${(total - 0.05).toFixed(2)}s; xfade = 60ms; }`
    : `profile = foley; duration = ${total}s; seed = 1;`;
  return `ashfox 1\nsound ${name} {\n  import "${decl.spec}" as k;\n  ${playback}\n  seq play = k.${decl.name};\n  variants { main = 1; }\n  master { gain = 0db; peak = -1.5db; limit = true; }\n}`;
};

const DIRS: Record<GatedKind, string> = {
  component: 'models',
  motion: 'models',
  prefab: 'structures',
  recipe: 'vfx',
  seq: 'sounds',
};

/** Returns the synthesized entry for one gated export. */
export const synthesizeEntry = (
  modules: Modules,
  decl: StdExport,
  index: number,
  coverSharedCharts = false,
): SynthEntry => {
  const kind = decl.kind as GatedKind;
  const name = `e${index}`;
  const source =
    kind === 'component'
      ? componentEntry(modules, decl, name, coverSharedCharts)
      : kind === 'motion'
        ? motionEntry(modules, decl, name)
        : kind === 'prefab'
          ? prefabEntry(decl, name)
          : kind === 'recipe'
            ? recipeEntry(decl, name)
            : seqEntry(decl, name);
  return { name, path: `${DIRS[kind]}/${name}.ashfox`, source, target: decl };
};
