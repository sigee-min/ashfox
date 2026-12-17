import assert from 'node:assert/strict';
import { compileDirectoryWorkspace, type DirectoryFile, type DirectoryProduct } from '../../../src';
import { compileExportedModuleTile } from '../../../src/compiler/directory/models';
import { motionCueIds, scanStdLibrary, type StdExport } from './scan';
import {
  GATED_KINDS,
  componentFamily,
  componentFamilyEntry,
  seqEntry,
  synthesizeEntry,
  type SynthEntry,
} from './synth';
import { checkStdCues, type CompiledClipCues } from './cues';

// Gate: every exported std recipe, prefab, component, motion, seq and tile compiles
// (the product oracle only parses std sources), and std motions cue only std-declared ids.
// A synthesized minimal entry compiles each export. When it fails, the synthesizer adapts
// once to what the diagnostics ask for (a part family that
// shares one skin, a loop window for beds).

const modules = scanStdLibrary();

const virtualLibs = new Map([...modules].map(([spec, m]) => [spec, m.source]));
const stdFiles = new Map<string, DirectoryFile>(
  [...modules.values()].map((m) => [m.logicalPath, { path: m.logicalPath, source: m.source }]),
);

const workspace = (entries: readonly SynthEntry[]) =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'std_export_gate',
    packages: [
      {
        name: 'app',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: entries.map((e) => ({ name: e.name, path: e.path })),
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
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
  if (!/unused-chart/u.test(text(result))) return result;
  const family = componentFamily(modules, decl);
  return family.length > 1 ? compileEntries([componentFamilyEntry(modules, family, at)]) : result;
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
      if (decl.kind === 'tile') {
        try {
          compileExportedModuleTile(stdFiles, module.logicalPath, decl.name);
        } catch (error) {
          failures.push(
            `${label(decl)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        continue;
      }
      try {
        const entry = synthesizeEntry(modules, decl, index++);
        if (entry) entries.push(entry);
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
