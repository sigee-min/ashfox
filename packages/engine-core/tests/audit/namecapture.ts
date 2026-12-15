import { compileActors } from '../support/actors';
import assert from 'node:assert/strict';
import * as rig from '../../src/compiler/program/asset/canonicalRig';
import * as retarget from '../../src/animation/retarget';
import * as sprawl from '../../src/animation/deathSprawl';
import * as charts from '../../src/compiler/program/asset/texture/compose';
import {
  DEFAULT_CHART_PBR,
  type ChartPbrSettings,
} from '../../src/compiler/program/asset/texture/pbr';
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
const samples = ['metal', 'gem', 'leather', 'skin', 'fur', 'cloth', 'wood'];

// Compare actual compiled finishes, preserving the original labels in the frozen observations.
export function probeFinishes(ids: readonly string[], styles: readonly string[] = []) {
  const result = new Map<string, ChartPbrSettings>();
  const source = `ashfox 1
 model specimen {
  ${styles.length ? 'import "std/core/material/finish" as f;' : ''}
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u,0u,0u); } }
  resource Skin : surface_contract { ${ids.map((id) => `chart ${id} { layout = box; }`).join(' ')} material = opaque; }
  surface s: Skin { material = opaque; texture atlas {
    background = bg; background_alpha = 255; palette { bg = #101014; tone = (#404048,#686874,#90909e); }
    ${ids.map((id, i) => `chart ${id}${styles[i] ? ' : f.' + styles[i] + '_finish' : ''} { layout = box; fill = tone; }`).join(' ')}
  }}
  component C { requires rig r: R; requires surface skin: Skin; bind bone root to r.root;
    geometry { bone root { ${ids.map((id, i) => 'cube item' + i + ' { origin=(' + i * 3 + 'u,0u,0u); size=(2u,2u,2u);surface=skin.' + id + ';}').join(' ')} }}
  }
  settings { density=16;forward=north;profile=prop; } skeleton=S; use c : C {r=R;skin=s;}
 }`;
  observe(
    charts,
    'composeTextureCharts',
    (compose) =>
      (...args) => {
        for (const { chart, pbr } of args[0].charts) result.set(chart.id, pbr);
        return compose(...args);
      },
    () => compileActors({ specimen: source }),
  );
  return ids.map((id) => {
    const pbr = result.get(id);
    assert.ok(pbr, id);
    return pbr;
  });
}
const finishes = () =>
  new Map(
    probeFinishes(samples, samples).map((pbr, i) => [JSON.stringify(pbr), 'rolePbr:' + samples[i]]),
  );
function material(
  [prepared, , owner, report]: Parameters<Compose>,
  matches: ReadonlyMap<string, string>,
) {
  return {
    owner,
    charts: prepared.charts.map(({ chart, pbr }) => [
      chart.id,
      matches.get(JSON.stringify(pbr)) ??
        (JSON.stringify(pbr) === JSON.stringify(DEFAULT_CHART_PBR) ? 'default' : 'explicit'),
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

function captureMaterials<T>(surfaces: Map<string, ReturnType<typeof material>>, run: () => T) {
  const matches = finishes();
  return observe(
    charts,
    'composeTextureCharts',
    (compose) =>
      (...args) => {
        const row = material(args, matches);
        surfaces.set(row.owner, row);
        return compose(...args);
      },
    run,
  );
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
