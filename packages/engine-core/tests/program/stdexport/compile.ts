import assert from 'node:assert/strict';
import {
  buildStructureGlbBytes,
  evaluateGlbPerformance,
  structurePerformanceBudget,
  compileDirectoryWorkspace,
  type DirectoryProduct,
} from '../../../src';
import { makeDirectoryConfig } from '../../project/harness';
import { motionCueIds, scanStdLibrary, type StdExport } from './scan';
import { GATED_KINDS, seqEntry, synthesizeEntry, type SynthEntry } from './synth';
import { checkStdCues, type CompiledClipCues } from './cues';

// Gate: every exported std recipe, prefab, component, motion and seq compiles
// (the product oracle only parses std sources), and std motions cue only std-declared ids.
// A synthesized minimal entry compiles each export. When it fails, the synthesizer adapts
// once to what the diagnostics ask for (shared surface charts, cargo floors, a loop window).

const modules = scanStdLibrary();

const virtualLibs = new Map([...modules].map(([spec, m]) => [spec, m.source]));
const workspace = (entries: readonly SynthEntry[]) =>
  makeDirectoryConfig({
    name: 'std_export_gate',
    entries: entries.map((e) => ({ name: e.name, path: e.path })),
  });

const compileEntries = (entries: readonly SynthEntry[]) =>
  compileDirectoryWorkspace(
    workspace(entries),
    entries.map((e) => ({ path: `assets/${e.path}`, source: e.source })),
    virtualLibs,
  );

const label = (decl: StdExport) => `${decl.spec}#${decl.name} (${decl.kind})`;
const text = (result: ReturnType<typeof compileEntries>) =>
  result.ok ? '' : result.diagnostics.map((d) => `${d.code}: ${d.message}`).join(' | ');

const compileSingle = (entry: SynthEntry, at: number) => {
  const result = compileEntries([entry]);
  const decl = entry.target;
  if (result.ok) return result;
  if (decl.kind === 'seq' && /zero endpoint gain/u.test(text(result))) {
    return compileEntries([{ ...entry, source: seqEntry(decl, entry.name, true) }]);
  }
  if (decl.kind !== 'component') return result;
  if (!/unused-chart|Unsupported floor/u.test(text(result))) return result;
  return compileEntries([synthesizeEntry(modules, decl, at, true)]);
};

const collectClips = (
  clips: CompiledClipCues[],
  entry: SynthEntry,
  product: DirectoryProduct | undefined,
) => {
  if (entry.target.kind !== 'motion' || product?.kind !== 'model') return;
  for (const clip of Object.values(product.model.animations)) {
    clips.push({ owner: label(entry.target), cues: clip.cues ?? [] });
  }
};

const compileModule = (
  entries: readonly SynthEntry[],
  offset: number,
  clips: CompiledClipCues[],
  failures: string[],
) => {
  const batch = compileEntries(entries);
  if (batch.ok) {
    for (const entry of entries) {
      collectClips(
        clips,
        entry,
        batch.products.find((p) => p.entry.entryName === entry.name),
      );
    }
    return;
  }
  entries.forEach((entry, at) => {
    const single = compileSingle(entry, offset + at);
    if (single.ok) collectClips(clips, entry, single.products[0]);
    else failures.push(`${label(entry.target)}: ${text(single)}`);
  });
};

export const checkExports = (full: boolean) => {
  const failures: string[] = [];
  for (const [spec, source] of virtualLibs) {
    if (!spec.startsWith('std/asset/tree/')) continue;
    const name = spec.split('/').pop()!;
    const path = 'structures/' + name + '.ashfox';
    const result = compileDirectoryWorkspace(
      makeDirectoryConfig({ name, entries: [{ name, path }] }),
      [{ path: 'assets/' + path, source }],
      virtualLibs,
    );
    assert.ok(result.ok, text(result));
    const product = result.products[0]!;
    assert.equal(product.kind, 'structure');
    const { metrics } = evaluateGlbPerformance(
      buildStructureGlbBytes(product.structure),
      structurePerformanceBudget('tree'),
    );
    assert.ok(
      metrics.triangles > metrics.lod1Triangles &&
        metrics.lod1Triangles > metrics.lod2Triangles &&
        metrics.lod2Triangles > 0,
      name,
    );
    for (const tree of [product.structure, ...Object.values(product.variants ?? {})]) {
      const batch = tree.bakedMesh.batches.find((b) => b.isFoliage)!;
      const { positions, indices } = batch;
      assert.ok(indices.length > batch.frondCount! * 6, name);
      // Directed endpoints cancel along each axis even when a strip subdivides an edge.
      const ends = new Map<string, number>();
      for (let i = batch.frondCount! * 6; i < indices.length; i += 3) {
        const points = indices.slice(i, i + 3).map((j) => positions.slice(3 * j, 3 * j + 3));
        points.forEach((a, j) => {
          const b = points[(j + 1) % 3]!;
          const axes = [0, 1, 2].filter((k) => a[k] !== b[k]);
          if (axes.length !== 1) return;
          for (const point of [a, b]) {
            const key = axes + ':' + point;
            ends.set(key, (ends.get(key) ?? 0) + (point === a ? 1 : -1));
          }
        });
      }
      const open = [...ends.values()].reduce((sum, n) => sum + Math.abs(n), 0) / 2;
      assert.equal(open, 0, name);
    }
  }
  const shrubs = modules.get('std/model/nature/foliage')!;
  for (const name of ['Bush', 'BerryBush', 'Hedge']) {
    const entry = synthesizeEntry(
      modules,
      shrubs.exports.find((e) => e.name === name)!,
      0,
    );
    const result = compileEntries([entry]);
    assert.ok(result.ok, text(result));
    const product = result.products[0]!;
    assert.equal(product.kind, 'model');
    const masks = Object.values(product.model.textures).flatMap((t) => t.raster?.alphaMasks ?? []);
    assert.ok(
      masks.some(({ bits }) => bits.includes('0') && bits.includes('1')),
      name,
    );
  }

  const bow = modules.get('std/model/motion/humanoid/bow')!;
  const draw = synthesizeEntry(
    modules,
    bow.exports.find((e) => e.name === 'biped_bow_draw')!,
    0,
  );
  const source = draw.source.replace(
    /(\w+)\.biped_bow_draw\]/u,
    '$1.biped_bow_draw, hold=$1.biped_bow_aim_hold, release=$1.biped_bow_release]',
  );
  assert.ok(compileEntries([{ ...draw, source }]).ok);
  const idle = draw.source
    .replace('biped_bow_draw', 'biped_bow_idle')
    .replace('variant angry', 'variant stern');
  assert.ok(compileEntries([{ ...draw, source: idle }]).ok);
  const missing = compileEntries([
    { ...draw, source: source.replace('variant angry', 'variant stern') },
  ]);
  assert.deepEqual(missing.ok ? [] : missing.diagnostics.map((d) => d.message), [
    'Clip "biped_bow_draw" requires expression slot "portrait/head/skull/face" to declare variant "angry".',
  ]);

  const clips: CompiledClipCues[] = [];
  let index = 0;
  const counts = new Map<string, number>();

  for (const module of modules.values()) {
    const entries: SynthEntry[] = [];
    for (const decl of module.exports) {
      if (!(GATED_KINDS as readonly string[]).includes(decl.kind)) continue;
      if (!full && (counts.get(decl.kind) ?? 0) >= 2) continue;
      counts.set(decl.kind, (counts.get(decl.kind) ?? 0) + 1);
      if (decl.kind === 'motion') {
        const cues = motionCueIds(decl).map(([kind, name]) => ({ kind, name }));
        clips.push({ owner: `${label(decl)} source`, cues });
      }
      try {
        entries.push(synthesizeEntry(modules, decl, index++));
      } catch (error) {
        failures.push(`${label(decl)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (entries.length > 0) compileModule(entries, index, clips, failures);
  }

  assert.deepEqual(failures, [], `Std exports that do not compile:\n${failures.join('\n')}`);
  for (const kind of GATED_KINDS) assert.ok((counts.get(kind) ?? 0) >= 2, `No std ${kind} exports`);
  assert.deepEqual(checkStdCues(modules, clips), [], 'Std motions cue undeclared ids');

  console.log(
    `std export gate: ${[...counts].map(([k, n]) => `${n} ${k}`).join(', ')}` +
      `; ${clips.length} clips cue-checked`,
  );
};
