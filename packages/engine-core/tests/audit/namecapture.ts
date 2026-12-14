import { compileActors } from '../support/actors';
import assert from 'node:assert/strict';
import * as rig from '../../src/compiler/program/asset/canonicalRig';
import * as retarget from '../../src/animation/retarget';
import * as sprawl from '../../src/animation/deathSprawl';
import * as charts from '../../src/compiler/program/asset/texture/compose';
import * as textures from '../../src/compiler/program/asset/texture/prepare';
import * as roles from '../../src/compiler/program/asset/texture/rolePbr';
import { readGrainModeProperty } from '../../src/compiler/program/asset/texture/face';
import {
  showcaseEntryNames,
  loadSlicedShowcaseWorkspace,
  loadStdLibsCached,
} from '../support/showcasecache';
import { compileDirectoryWorkspace } from '../support/camera';

// tsRegister makes module exports writable. Restore each observer even on a failed compile.
export function observe<T extends object, K extends keyof T, R>(
  module: T,
  key: K,
  replace: (original: T[K]) => T[K],
  run: () => R,
): R {
  const original = module[key];
  module[key] = replace(original);
  try {
    return run();
  } finally {
    module[key] = original;
  }
}

type Retarget = typeof retarget.retargetHumanoidClip;
function correction(
  rigName: string,
  map: ReadonlyMap<string, string>,
  source: Parameters<Retarget>[0],
  result: ReturnType<Retarget>,
) {
  const changed = Object.values(result.channels).filter(
    (c) =>
      c !== source.channels[c.id] &&
      JSON.stringify(c.keys) !== JSON.stringify(source.channels[c.id].keys),
  );
  return {
    rigName,
    map: Object.fromEntries(map),
    source: result,
    clip: source.name,
    channels: changed.map((c) => [
      c.targetNodeId,
      c.property,
      c.keys.map((k) => [k.timeSeconds, k.value, k.quaternion]),
    ]),
  };
}

type Compose = typeof charts.composeTextureCharts;
type Defaults = typeof roles.resolveRolePbrDefaults;
// Identify a winning role by its resolved defaults.
const samples = ['metal', 'gem', 'leather', 'skin', 'fur', 'cloth', 'wood'] as const;
function roleName(resolve: Defaults, args: Parameters<Defaults>, result: ReturnType<Defaults>) {
  const [, layout, base, header] = args;
  if (header) return 'header';
  if (result === base) return 'default';
  const value = JSON.stringify(result);
  const role = samples.find((id) => JSON.stringify(resolve(id, layout, base, false)) === value);
  assert.ok(role, args[0]);
  return 'rolePbr:' + role;
}

function material(
  [prepared, , owner, report]: Parameters<Compose>,
  matches: ReadonlyMap<string, string>,
) {
  return {
    owner,
    charts: prepared.charts.map(({ chart, pbr }) => [
      chart.id,
      matches.get(chart.id) ?? 'explicit',
      pbr.roughness,
      pbr.metallic,
      readGrainModeProperty(chart.statements, report) ?? prepared.grain.algorithm,
    ]),
  };
}

function compileModels() {
  const entries = showcaseEntryNames('models');
  const slice = loadSlicedShowcaseWorkspace({ models: entries });
  const result = compileDirectoryWorkspace(slice.cfg, slice.files, loadStdLibsCached());
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.ok(result.products.length === entries.length);
  return [...result.products, ...compileActors()];
}

const recordDefaults =
  (matches: Map<string, string>) =>
  (resolve: Defaults): Defaults =>
  (...args) => {
    const result = resolve(...args);
    matches.set(args[0], roleName(resolve, args, result));
    return result;
  };

type Prepare = typeof textures.prepareTexture;

// Multiple surfaces can be prepared before any is composed. A repack also creates
// a new prepared texture, so follow the exact layout chosen for composition.
function captureMaterials<T>(surfaces: Map<string, ReturnType<typeof material>>, run: () => T) {
  const byTexture = new WeakMap<textures.PreparedTexture, ReadonlyMap<string, string>>();
  const onPrepare =
    (prepare: Prepare): Prepare =>
    (...args) => {
      const matches = new Map<string, string>();
      const prepared = observe(roles, 'resolveRolePbrDefaults', recordDefaults(matches), () =>
        prepare(...args),
      );
      if (prepared) byTexture.set(prepared, matches);
      return prepared;
    };
  const onSurface =
    (compose: Compose): Compose =>
    (...args) => {
      const matches = byTexture.get(args[0]);
      assert.ok(matches, args[2]);
      const row = material(args, matches);
      surfaces.set(row.owner, row);
      return compose(...args);
    };
  const withCharts = () => observe(charts, 'composeTextureCharts', onSurface, run);
  return observe(textures, 'prepareTexture', onPrepare, withCharts);
}

export function capture(): {
  products: ReturnType<typeof compileModels>;
  rigs: Map<string, ReturnType<typeof correction>[]>;
  surfaces: Map<string, ReturnType<typeof material>>;
  partitions: Map<string, Parameters<typeof sprawl.solveFloorSprawl>[2]>;
} {
  const rigs = new Map<string, ReturnType<typeof correction>[]>();
  const surfaces = new Map<string, ReturnType<typeof material>>();
  let clips: [Parameters<Retarget>[0], ReturnType<Retarget>][] = [];
  const partitions = new Map<string, Parameters<typeof sprawl.solveFloorSprawl>[2]>();
  let current = '';
  const onRig =
    (lower: typeof rig.lowerAssetRigAndMotions): typeof lower =>
    (ir) => {
      current = ir.asset.name;
      clips = [];
      const lowered = lower(ir);
      if (lowered.ok)
        rigs.set(
          ir.asset.name,
          clips.map(([source, result]) =>
            correction(ir.rig.name, lowered.boneIndex.semanticToId, source, result),
          ),
        );
      return lowered;
    };
  const onClip =
    (apply: Retarget): Retarget =>
    (...args) => {
      const result = apply(...args);
      clips.push([args[0], result]);
      return result;
    };
  const onSprawl =
    (solve: typeof sprawl.solveFloorSprawl): typeof solve =>
    (...args) => {
      partitions.set(current, args[2]);
      return solve(...args);
    };
  const withSprawl = () => observe(sprawl, 'solveFloorSprawl', onSprawl, compileModels);
  const withClips = () => observe(retarget, 'retargetHumanoidClip', onClip, withSprawl);
  const withRig = () => observe(rig, 'lowerAssetRigAndMotions', onRig, withClips);
  const products = captureMaterials(surfaces, withRig);
  assert.ok(partitions.size);
  return { products, rigs, surfaces, partitions };
}
