'use strict';

/**
 * CI Doc-Test gate: scans every fenced ```ashfox block in docs/**\/*.md and
 * docs/skills/ashfox/**\/*.md and compiles it against the live compiler + packages/library/std/.
 * Blocks explicitly tagged ```ashfox invalid must fail parsing or compilation.
 */
const fs = require('node:fs');
const path = require('node:path');
const { register } = require('../tests/tsRegister');
const { collectDirectoryFiles } = require('../shared');

const ROOT = path.resolve(__dirname, '..', '..');
const DOC_SCOPES = Object.freeze(['docs']);
const FENCE_PATTERN = /^(`{3,})ashfox(?:[ \t]+([^\r\n]*))?\r?\n([\s\S]*?)^\1[ \t]*$/gm;

const walkMarkdownFiles = (root = ROOT, scopes = DOC_SCOPES) =>
  scopes.flatMap((scope) => {
    const dir = path.join(root, scope);
    return fs.existsSync(dir)
      ? collectDirectoryFiles(dir, { extensions: ['.md'], ignoredDirs: [] }).map(
          (entry) => entry.fullPath,
        )
      : [];
  });

const extractAshfoxBlocks = (markdown, fileLabel) => {
  const blocks = [];
  FENCE_PATTERN.lastIndex = 0;
  let match;
  while ((match = FENCE_PATTERN.exec(markdown)) !== null) {
    const line = markdown.slice(0, match.index).split(/\r?\n/).length;
    const flags = (match[2] ?? '').trim().split(/\s+/).filter(Boolean);
    blocks.push({
      file: fileLabel,
      line,
      expectInvalid: flags.includes('invalid'),
      ...(flags.includes('impacts') ? { impacts: true } : {}),
      source: match[3],
    });
  }
  return blocks;
};

const loadStdFilesFromDisk = (root = ROOT) => {
  const packages = path.join(root, 'packages');
  const stdRoot = path.join(packages, 'library', 'std');
  if (!fs.existsSync(stdRoot)) return [];
  return collectDirectoryFiles(stdRoot, { extensions: ['.ashfox'], ignoredDirs: [] }).map(
    ({ fullPath }) => ({
      path: path.relative(packages, fullPath).split(path.sep).join('/'),
      source: fs.readFileSync(fullPath, 'utf8'),
    }),
  );
};

const BUCKET_BY_KIND = Object.freeze({
  model: 'models',
  sprite: 'sprites',
  sound: 'sounds',
  structure: 'structures',
  vfx: 'vfx',
  world: 'worlds',
});

const MODULE_PROBE_PATH = 'assets/module/entry.ashfox';
// A module block is compiled as a declared workspace module next to a known-good probe entry,
// so the workspace lexer/parser (not only header inspection) must accept it. The probe never
// imports it, which makes `workspace.module.orphan` the one expected diagnostic.
const MODULE_PROBE_ENTRY = Object.freeze({
  name: 'tideline_heron',
  path: 'assets/models/probe.ashfox',
  file: 'docs/showcase/assets/models/tideline_heron.ashfox',
});

const singleEntryConfig = (entryName, entryPath, modules = []) =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'standalone',
    packages: [
      {
        name: 'standalone',
        root: '',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: entryName, path: entryPath }],
          modules,
          dependencies: [],
        },
      },
    ],
    include: ['**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const firstFailure = (diagnostics) => {
  const first = diagnostics[0];
  return first ? `[${first.code}] ${first.message}` : 'Compilation failed';
};

const compileModuleBlock = (block, engine, stdFiles, library, inspected) => {
  const probe = fs.readFileSync(path.join(ROOT, MODULE_PROBE_ENTRY.file), 'utf8');
  const config = singleEntryConfig(MODULE_PROBE_ENTRY.name, MODULE_PROBE_ENTRY.path, [
    { subpath: './doc_module', path: MODULE_PROBE_PATH },
  ]);
  if (block.impacts) {
    const { compileImpactModule } = require('@ashfox/engine-core/exports/nonWorld');
    compileImpactModule(
      'standalone/doc_module',
      new Map([[MODULE_PROBE_PATH, { path: MODULE_PROBE_PATH, source: block.source }]]),
      JSON.parse(withLibraries(config)),
      [
        { id: 'sfx.tap', kind: 'sound', variants: [{ id: 'tap' }] },
        { id: 'fx.spark', kind: 'vfx' },
      ],
    );
    return { ok: true, kind: inspected.kind, id: inspected.id };
  }
  const compiled = engine.compileDirectoryWorkspace(
    withLibraries(config),
    [
      { path: MODULE_PROBE_ENTRY.path, source: probe },
      { path: MODULE_PROBE_PATH, source: block.source },
      ...stdFiles,
    ],
    library,
  );
  const unexpected = compiled.diagnostics.filter((d) => d.code !== 'workspace.module.orphan');
  if (unexpected.length > 0) return { ok: false, reason: firstFailure(unexpected) };
  return { ok: true, kind: inspected.kind, id: inspected.id };
};

const compileBlock = (block, engine, stdFiles, library) => {
  try {
    const inspected = engine.inspectNativeSource(block.source, 'entry.ashfox');
    if (inspected.kind === 'module')
      return compileModuleBlock(block, engine, stdFiles, library, inspected);
    const bucket = BUCKET_BY_KIND[inspected.kind] ?? 'models';
    const entryPath = `assets/${bucket}/entry.ashfox`;
    const config = singleEntryConfig(inspected.id, entryPath);
    const compiled = engine.compileDirectoryWorkspace(
      withLibraries(config),
      [{ path: entryPath, source: block.source }, ...stdFiles],
      library,
    );
    if (!compiled.ok) return { ok: false, reason: firstFailure(compiled.diagnostics) };
    return { ok: true, kind: inspected.kind, id: inspected.id };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
};

const withLibraries = (config) =>
  JSON.stringify({ ...JSON.parse(config), libraries: [{ name: 'std' }] });

const verifyBlocks = (blocks, engine, stdFiles = []) => {
  // Named as the bundled library, these files count against its own budget.
  const library = new Map(
    stdFiles.map(({ path: file, source }) => [
      file.slice('library/'.length, -'.ashfox'.length),
      source,
    ]),
  );
  const failures = [];
  for (const block of blocks) {
    const result = compileBlock(block, engine, stdFiles, library);
    if (block.expectInvalid && result.ok) {
      failures.push(
        `${block.file}:${block.line}: expected \`\`\`ashfox invalid block to fail, but it compiled (${result.kind} ${result.id})`,
      );
    } else if (!block.expectInvalid && !result.ok) {
      failures.push(`${block.file}:${block.line}: ${result.reason}`);
    }
  }
  return failures;
};

const runDoctest = async (root = ROOT) => {
  register({
    transpileOnly: true,
    compilerOptions: { module: 'CommonJS', moduleResolution: 'Node' },
  });
  const engine = require('@ashfox/engine-core');
  await engine.waitForMeshoptEncoder();
  const stdFiles = loadStdFilesFromDisk(root);
  const files = walkMarkdownFiles(root, DOC_SCOPES);
  const blocks = files.flatMap((file) =>
    extractAshfoxBlocks(
      fs.readFileSync(file, 'utf8'),
      path.relative(root, file).split(path.sep).join('/'),
    ),
  );
  const failures = verifyBlocks(blocks, engine, stdFiles);
  return { fileCount: files.length, blockCount: blocks.length, failures };
};

const main = async () => {
  const { fileCount, blockCount, failures } = await runDoctest(ROOT);
  if (failures.length > 0) {
    console.error('ashfox doctest gate failed:');
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `ashfox doctest gate ok: ${blockCount} ashfox blocks across ${fileCount} markdown files`,
  );
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({
  extractAshfoxBlocks,
  loadStdFilesFromDisk,
  verifyBlocks,
});
