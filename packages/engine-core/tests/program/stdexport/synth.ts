import { rigPortrait } from '../../support/eyes';
import {
  componentProvides,
  componentRequires,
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
const patchPalette = (decls: readonly StdExport[]) => {
  const rows: string[] = [];
  for (const { body } of decls) {
    for (let i = 0; i < body.length; i++) {
      if (body[i]!.value !== 'rows' || body[i + 2]?.value !== '[') continue;
      for (let j = i + 3; j < body.length && body[j]!.value !== ']'; j++) {
        if (body[j]!.kind === 'str') rows.push(body[j]!.value);
      }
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
  motion = false,
): RigChoice => {
  if (!rig)
    return { decls: `  ${HOST_RIG}\n  skeleton = HostSkeleton;`, rigRef: 'HostRig', root: 'root' };
  const skeleton = imports.ref(skeletonFor(modules, rig));
  const contract = findExport(modules, rig);
  const root = rigJoint(contract, 'parent', 'none');
  if (!root) throw new Error(`${rig.spec}#${rig.name}: rig_contract has no root joint`);
  const head = rigJoint(contract, 'role', 'head');
  const portrait = !head || !motion ? '' : rigPortrait(imports.ref(rig), head);
  return { decls: `  skeleton = ${skeleton};\n${portrait}`, rigRef: imports.ref(rig), root };
};

const hostComponent = (rig: RigChoice, sockets: readonly [string, string][]) => {
  const provides = sockets.map(([id, ref]) => `provides socket ${id}: ${ref} capacity = one;`);
  const binds = sockets.map(([id]) => `bind socket ${id} to bone hb { ${FRAME} }`);
  return (
    `  component Host { requires rig s: ${rig.rigRef}; requires surface u: HostSurface; ${provides.join(' ')} ` +
    `bind bone hb to s.${rig.root}; ${binds.join(' ')} ` +
    'geometry { bone hb { cube c { at = (-2u, -32u, -2u); size = (4u, 4u, 4u); surface = u.b; } } } }\n' +
    `  use host : Host { s = ${rig.rigRef}; u = host_skin; }`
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

/**
 * One model using every component in `decls` (a family sharing surface_contracts compiles
 * together so each shared chart gets a geometry usage). A required socket binds to a family
 * member that provides that contract, otherwise to a synthesized host.
 */
const componentEntry = (modules: Modules, decls: readonly StdExport[], name: string): string => {
  const imports = new Imports();
  const parts = decls.map((decl) => {
    const module = modules.get(decl.spec)!;
    return {
      decl,
      requires: componentRequires(decl, module),
      provides: componentProvides(decl, module),
    };
  });
  const rigs = new Set(
    parts.flatMap((p) => p.requires.filter((r) => r.role === 'rig').map((r) => refKey(r.ref))),
  );
  if (rigs.size > 1) throw new Error(`Family needs several rigs: ${[...rigs].join(', ')}`);
  const rigRef = parts.flatMap((p) => p.requires).find((r) => r.role === 'rig')?.ref;
  const rig = rigChoice(modules, imports, rigRef);
  const roles = patchPalette(decls);
  const surfaces = new Map<string, string>();
  const surfaceDecls: string[] = [];
  const sockets: [string, string][] = [];
  const free = parts.flatMap((p, at) =>
    p.provides.map(([id, ref]) => ({ at, id, key: refKey(ref) })),
  );
  const uses: string[] = [];
  const connects: string[] = [];
  parts.forEach(({ decl, requires }, at) => {
    const args: string[] = [];
    for (const req of requires) {
      if (req.role === 'rig') args.push(`${req.param} = ${rig.rigRef};`);
      else if (req.role === 'surface') {
        const key = refKey(req.ref);
        let id = surfaces.get(key);
        if (!id) {
          const surface = findExport(modules, req.ref);
          const bound = surface.kind === 'surface';
          id = bound ? imports.ref(req.ref) : `sk_${surfaces.size}`;
          if (!bound) surfaceDecls.push(surfaceInstance(imports, id, surface, roles));
          surfaces.set(key, id);
        }
        args.push(`${req.param} = ${id};`);
      } else {
        const slot = free.findIndex((f) => f.at !== at && f.key === refKey(req.ref));
        if (slot >= 0) {
          const [hit] = free.splice(slot, 1);
          connects.push(`  connect c${hit!.at}.${hit!.id} -> c${at}.${req.param};`);
        } else {
          const id = `p${sockets.length}`;
          sockets.push([id, imports.ref(req.ref)]);
          connects.push(`  connect host.${id} -> c${at}.${req.param};`);
        }
      }
    }
    const units = decl.requiredUnits
      ?.map((param) => `${param} = ${sampleDimensions.get(param) ?? 12}u`)
      .join('; ');
    const params = units ? `${units}; ` : '';
    uses.push(
      `  use c${at} : ${imports.ref({ spec: decl.spec, name: decl.name })} { ${params}${args.join(' ')} }`,
    );
  });
  const needsHost = sockets.length > 0 || !rigRef || surfaces.size === 0;
  const body = [
    rig.decls,
    ...(needsHost ? [`  ${hostSurface(imports)}`] : []),
    ...surfaceDecls,
    ...(needsHost ? [hostComponent(rig, sockets)] : []),
    ...uses,
    ...connects,
  ];
  return modelEntry(name, imports, body.join('\n'));
};

/** Components sharing a resolved surface contract, including imported contracts. */
export const componentFamily = (modules: Modules, decl: StdExport): StdExport[] => {
  const skins = (d: StdExport) =>
    componentRequires(d, modules.get(d.spec)!)
      .filter((r) => r.role === 'surface')
      .map((r) => refKey(r.ref));
  const own = new Set(skins(decl));
  const others = [...modules.values()]
    .flatMap((m) => m.exports)
    .filter((d) => d !== decl && d.kind === 'component' && skins(d).some((k) => own.has(k)));
  return [decl, ...others];
};

/** A model entry compiling `decls` together (see `componentEntry`). */
export const componentFamilyEntry = (
  modules: Modules,
  decls: readonly StdExport[],
  index: number,
): SynthEntry => {
  const name = `e${index}`;
  return {
    name,
    path: `models/${name}.ashfox`,
    source: componentEntry(modules, decls, name),
    target: decls[0]!,
  };
};

const motionEntry = (modules: Modules, decl: StdExport, name: string): string => {
  if (!decl.forRef) throw new Error(`${decl.spec}#${decl.name}: motion without rig target`);
  const imports = new Imports();
  const rig = rigChoice(modules, imports, decl.forRef, true);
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
export const synthesizeEntry = (modules: Modules, decl: StdExport, index: number): SynthEntry => {
  const kind = decl.kind as GatedKind;
  const name = `e${index}`;
  const source =
    kind === 'component'
      ? componentEntry(modules, [decl], name)
      : kind === 'motion'
        ? motionEntry(modules, decl, name)
        : kind === 'prefab'
          ? prefabEntry(decl, name)
          : kind === 'recipe'
            ? recipeEntry(decl, name)
            : seqEntry(decl, name);
  return { name, path: `${DIRS[kind]}/${name}.ashfox`, source, target: decl };
};
