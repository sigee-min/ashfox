import assert from 'node:assert/strict';
import {
  compileDirectoryWorkspace,
  evaluateAssetQuality,
  evaluateStructureQuality,
  type AuditReport,
  type StructureGrid,
  type StructureProduct,
} from '../../src';
import { obbCornersAndBounds, type AuditObb } from '../../src/audit/model/geometry';
import { computeStructureLighting } from '../../src/compiler/structure/mesh/lighting';
import { describeBlockState } from '../../src/compiler/structure/tiles';
import { length3, normalize3, sub3 } from '../../src/math/vec3';
import type { Vec3 } from '../../src/model/identity';
import { publishReadonly } from '../../src/readonlyBuffer';
import { makeDirectoryConfig } from '../project/harness';
import { cell } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import { loadStdLibsCached } from '../support/stdlibs';

export type StructureBakedMesh = StructureProduct['bakedMesh'];
export type StructureLightingField = StructureProduct['lighting'];
export type GridSetter = (x: number, y: number, z: number, state: string) => void;

export const emptyMesh: StructureBakedMesh = {
  batches: [],
  textures: {},
  instances: [],
  rawFaceCount: 0,
  mergedQuadCount: 0,
};

export const emptyLighting = (size: readonly [number, number, number]): StructureLightingField => ({
  size,
  sky: new Uint8Array(size[0] * size[1] * size[2]),
});

export const fillBox = (
  set: GridSetter,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  state: string,
): void => {
  for (let y = from[1]; y <= to[1]; y += 1) {
    for (let z = from[2]; z <= to[2]; z += 1) {
      for (let x = from[0]; x <= to[0]; x += 1) set(x, y, z, state);
    }
  }
};

export const makeStructureGrid = (
  size: readonly [number, number, number],
  overrides: Partial<StructureGrid> = {},
): {
  readonly grid: StructureGrid;
  readonly voxels: Int32Array;
  readonly customTags: (string | null)[];
  readonly states: string[];
  readonly set: GridSetter;
} => {
  const [w, h, d] = size;
  const voxels = new Int32Array(w * h * d).fill(-1);
  const states = ['minecraft:air'];
  const stateIdx = new Map<string, number>([['minecraft:air', 0]]);
  const customTags = new Array<string | null>(w * h * d).fill(null);
  const set: GridSetter = (x, y, z, state) => {
    let idx = stateIdx.get(state);
    if (idx === undefined) {
      idx = states.length;
      states.push(state);
      stateIdx.set(state, idx);
    }
    voxels[(y * d + z) * w + x] = idx;
  };
  const grid: StructureGrid = {
    id: 'test_struct',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size,
    get states() {
      return states.map(cell);
    },
    voxels: publishReadonly(voxels),
    customTags,
    customPlacements: [],
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
    ...overrides,
  };
  return { grid, voxels, customTags, states, set };
};

export const evaluateFixtureQuality = (
  grid: StructureGrid,
  uses = 0,
  mesh: StructureBakedMesh = emptyMesh,
  computeLights = true,
) => {
  if (!computeLights) {
    return evaluateStructureQuality(grid, uses, emptyLighting(grid.size), mesh, []);
  }
  const { lighting, lights } = computeStructureLighting(
    grid,
    grid.states.map(describeBlockState),
    {},
  );
  return evaluateStructureQuality(grid, uses, lighting, mesh, lights);
};

export const structureGate = (report: ReturnType<typeof evaluateStructureQuality>, id: string) => {
  const found = report.hardGates.find((gate) => gate.id === id);
  assert.ok(found, `Missing structure hard gate '${id}'`);
  return found;
};

export const minimalRootRig = (skeletonName = 'S'): string => `  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton ${skeletonName} : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }`;

export const modelWorkspaceConfig = (
  name = 'audit-model',
  entryName = 'main',
  fileName = 'main.ashfox',
): string =>
  makeDirectoryConfig({
    name,
    packageName: name,
    root: 'assets/models',
    entries: [{ name: entryName, path: fileName }],
  });

export const compileDirModel = (
  source: string,
  options?: {
    readonly name?: string;
    readonly entryName?: string;
    readonly fileName?: string;
    readonly extraFiles?: readonly { readonly path: string; readonly source: string }[];
  },
) => {
  const fileName = options?.fileName ?? 'main.ashfox';
  const files = [{ path: `assets/models/${fileName}`, source }, ...(options?.extraFiles ?? [])];
  const res = compileDirectoryWorkspace(
    modelWorkspaceConfig(options?.name, options?.entryName, fileName),
    files,
    loadStdLibsCached(),
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const product = res.products[0];
  assert.equal(product?.kind, 'model');
  return product;
};

export const compileAndAuditDirModel = (
  source: string,
  options?: {
    readonly name?: string;
    readonly entryName?: string;
    readonly fileName?: string;
    readonly auditOptions?: Parameters<typeof evaluateAssetQuality>[1];
  },
): AuditReport => {
  const product = compileDirModel(source, options);
  return evaluateAssetQuality(
    { model: product.model, telemetry: product.telemetry },
    options?.auditOptions,
  );
};

export const buildObbFromBasisPoints = (
  nodeId: string,
  parentId: string | null,
  p000: Vec3,
  p100: Vec3,
  p010: Vec3,
  p001: Vec3,
  angled: boolean,
  isPlane: boolean,
  solidPlane: boolean,
  opaque: boolean,
): AuditObb => {
  const vx = sub3(p100, p000);
  const vy = sub3(p010, p000);
  const vz = sub3(p001, p000);
  const half: Vec3 = [length3(vx) * 0.5, length3(vy) * 0.5, length3(vz) * 0.5];
  const center: Vec3 = [
    p000[0] + (vx[0] + vy[0] + vz[0]) * 0.5,
    p000[1] + (vx[1] + vy[1] + vz[1]) * 0.5,
    p000[2] + (vx[2] + vy[2] + vz[2]) * 0.5,
  ];
  const { corners, aabbMin, aabbMax } = obbCornersAndBounds(p000, vx, vy, vz);
  return {
    nodeId,
    parentId,
    center,
    half,
    ax: normalize3(vx),
    ay: normalize3(vy),
    az: normalize3(vz),
    corners,
    aabbMin,
    aabbMax,
    volume: Math.max(0, half[0] * half[1] * half[2] * 8),
    angled,
    isPlane,
    solidPlane,
    opaque,
  };
};

export const modelGate = (report: AuditReport, id: string) => {
  const found = report.hardGates.find((gate) => gate.id === id);
  assert.ok(found, `Missing model hard gate '${id}'`);
  return found;
};

export const ID_FRAME = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';

export interface SimpleModelSpec {
  readonly name?: string;
  readonly imports?: string;
  readonly joints?: string;
  readonly binds?: string;
  readonly charts: readonly string[];
  readonly extraChartDecls?: string;
  readonly material?: string;
  readonly textureHead?: string;
  readonly palette: string;
  readonly chartRules: string;
  readonly textureTail?: string;
  readonly bindBones?: string;
  readonly geometry: string;
  readonly motions?: string;
  readonly motionNames?: string;
  readonly profile?: string;
  readonly extraSettings?: string;
}

export const simpleModelSource = (spec: SimpleModelSpec): string => {
  const mat = spec.material ?? 'opaque';
  const chartDecls = spec.charts
    .map((c) => `chart ${c} { layout = box; coverage = opaque; }`)
    .join('\n    ');
  return `ashfox 1
model ${spec.name ?? 'main'} {
  ${spec.imports ?? ''}
  resource R : rig_contract {
    handedness = right;
    ${ID_FRAME}
    ${spec.joints ?? `joint root { parent = none; role = root; ${ID_FRAME} channels = rotation; mirror = none; }`}
  }
  skeleton S : R {
    ${spec.binds ?? `bind root { parent_origin = (0u, 0u, 0u); ${ID_FRAME} }`}
  }
  ${spec.motions ?? ''}
  resource Skin : surface_contract {
    ${chartDecls}
    ${spec.extraChartDecls ?? ''}
    material = ${mat};
  }
  surface s: Skin {
    material = ${mat};
    texture atlas {
      ${spec.textureHead ?? ''}
      background = bg; background_alpha = ${mat === 'cutout' ? 0 : 255};
      palette { ${spec.palette} }
      ${spec.chartRules}
      ${spec.textureTail ?? ''}
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    ${spec.bindBones ?? 'bind bone root to skeleton.root;'}
    geometry { ${spec.geometry} }
  }
  settings { density = 16; forward = north; ${spec.profile !== undefined ? spec.profile : 'profile = prop;'} ${spec.extraSettings ?? ''} }
  skeleton = S;
  ${spec.motionNames ? `motions = [${spec.motionNames}];` : ''}
  use b : Body { skeleton = R; skin = s; }
}`;
};
