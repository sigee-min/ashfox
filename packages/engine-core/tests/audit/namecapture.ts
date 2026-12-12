import assert from 'node:assert/strict';
import * as rig from '../../src/compiler/program/asset/canonicalRig';
import * as retarget from '../../src/animation/retarget';
import * as sprawl from '../../src/animation/deathSprawl';
import * as charts from '../../src/compiler/program/asset/texture/compose';
import * as roles from '../../src/compiler/program/asset/texture/rolePbr';
import { readGrainModeProperty } from '../../src/compiler/program/asset/texture/face';
import {
  loadShowcaseWorkspaceCached,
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
function correction([source, , map, rigName]: Parameters<Retarget>, result: ReturnType<Retarget>) {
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
// Identify a winning role by its resolved defaults. A neutral name with the
// same grain distinguishes an explicit grain override from a name dependency.
const samples = ['metal', 'gem', 'leather', 'skin', 'fur', 'cloth', 'wood'] as const;
function roleName(resolve: Defaults, args: Parameters<Defaults>, result: ReturnType<Defaults>) {
  const [, layout, grain, base, header] = args;
  if (header) return 'header';
  if (result === base) return 'default';
  const value = JSON.stringify(result);
  if (JSON.stringify(resolve('q', layout, grain, base, false)) === value) return 'grain';
  const role = samples.find(
    (id) => JSON.stringify(resolve(id, layout, 'none', base, false)) === value,
  );
  assert.ok(role, args[0]);
  return 'rolePbr:' + role;
}

function material([prepared, , owner, report]: Parameters<Compose>, matches: Map<string, string>) {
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
  const { cfg } = loadShowcaseWorkspaceCached();
  const entries = JSON.parse(cfg).packages.find((p: { name: string }) => p.name === 'models')
    .manifest.entries as { name: string }[];
  const slice = loadSlicedShowcaseWorkspace({
    models: entries.map((e) => e.name),
  });
  const result = compileDirectoryWorkspace(slice.cfg, slice.files, loadStdLibsCached());
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.ok(result.products.length >= entries.length);
  return result.products;
}

export function capture() {
  const rigs = new Map<string, ReturnType<typeof correction>[]>();
  const surfaces = new Map<string, ReturnType<typeof material>>();
  const matches = new Map<string, string>();
  let clips: ReturnType<typeof correction>[] = [];
  let partition: Parameters<typeof sprawl.solveFloorSprawl>[2] | undefined;
  const onRig =
    (lower: typeof rig.lowerAssetRigAndMotions): typeof lower =>
    (ir) => {
      clips = [];
      rigs.set(ir.asset.name, clips);
      return lower(ir);
    };
  const onClip =
    (apply: Retarget): Retarget =>
    (...args) => {
      const result = apply(...args);
      clips.push(correction(args, result));
      return result;
    };
  const onDefaults =
    (resolve: Defaults): Defaults =>
    (...args) => {
      const result = resolve(...args);
      matches.set(args[0], roleName(resolve, args, result));
      return result;
    };
  const onSurface =
    (compose: Compose): Compose =>
    (...args) => {
      const row = material(args, matches);
      surfaces.set(row.owner, row);
      matches.clear();
      return compose(...args);
    };
  const onSprawl =
    (solve: typeof sprawl.solveFloorSprawl): typeof solve =>
    (...args) => {
      partition = args[2];
      return solve(...args);
    };
  const withSprawl = () => observe(sprawl, 'solveFloorSprawl', onSprawl, compileModels);
  const withClips = () => observe(retarget, 'retargetHumanoidClip', onClip, withSprawl);
  const withRig = () => observe(rig, 'lowerAssetRigAndMotions', onRig, withClips);
  const withCharts = () => observe(charts, 'composeTextureCharts', onSurface, withRig);
  const products = observe(roles, 'resolveRolePbrDefaults', onDefaults, withCharts);
  assert.ok(partition);
  return { products, rigs, surfaces, partition };
}
