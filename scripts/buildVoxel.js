'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../packages/library/sdk/voxel-core');
const generated = path.join(root, 'generated');
const binary = path.join(generated, 'ashfox-voxel.wasm');
const receipt = path.join(generated, 'build.json');
const settings = {
  toolchain: '1.97.1',
  target: 'wasm32-unknown-unknown',
  profile: 'release',
  flags: [
    '--remap-path-prefix=SOURCE=/voxel',
    '-Cstrip=symbols',
    '-Clink-arg=--max-memory=536870912',
  ],
};
const inputs = () =>
  [
    'Cargo.toml',
    'Cargo.lock',
    'README.md',
    'pose/Cargo.toml',
    ...['src', 'examples/web', 'pose/src'].flatMap((dir) =>
      fs
        .readdirSync(path.join(root, dir), { recursive: true })
        .filter((file) => file.endsWith('.rs'))
        .map((file) => dir + '/' + file),
    ),
  ].sort();
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
function record(bytes, builder) {
  const hashes = inputs().map((file) => [file, digest(fs.readFileSync(path.join(root, file)))]);
  hashes.push(['scripts/buildVoxel.js', digest(fs.readFileSync(__filename))]);
  return {
    ...settings,
    builder,
    inputs: digest(JSON.stringify([settings, builder, hashes])),
    output: digest(bytes),
  };
}

function instantiate(bytes) {
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const api = new WebAssembly.Instance(module).exports;
  assert(api.memory instanceof WebAssembly.Memory);
  const arity = {
    spatial_input: 0,
    spatial_prepare: 0,
    spatial_tiles: 1,
    spatial_contact: 1,
    pose_batch: 2,
    pose_open: 2,
    pose_store: 0,
    pose_select: 2,
    pose_join: 0,
    pose_bytes: 1,
    pose_input: 1,
    pose_sample: 2,
    pose_hits: 0,
    pose_clock: 3,
    reserve: 1,
    diffuse: 2,
    coverage: 3,
    palette: 2,
    summary: 0,
    grid: 11,
    check_pages: 0,
    placement: 0,
    block: 12,
    deck: 6,
    regions: 4,
    demand: 1,
    tile: 9,
    open: 8,
    refused: 0,
    support: 4,
    begin: 0,
    occupant: 6,
    resolve: 3,
    rain_top: 3,
    environment_light: 3,
    field_page: 1,
    clear_fields: 0,
    field_target: 6,
    model_page: 1,
    change: 7,
    apply: 3,
    pin: 0,
    release: 1,
    pinned: 5,
    anchor: 1,
    cue: 1,
    project: 0,
    page: 1,
    room_view: 4,
    in_view: 6,
    known: 12,
    inspect: 4,
    cell_box: 5,
    attachment: 2,
    trace: 11,
    route: 9,
    visit: 1,
    save: 2,
    feet: 4,
  };
  assert.deepEqual(Object.keys(api).sort(), [...Object.keys(arity), 'memory'].sort());
  for (const [key, n] of Object.entries(arity)) assert.equal(api[key]?.length, n, key);
  return api;
}

function verifyVoxelModule() {
  const bytes = fs.readFileSync(binary);
  const info = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  assert.match(info.builder, /^(darwin|linux)-(arm64|x64)$/);
  assert.deepEqual(
    info,
    record(bytes, info.builder),
    'Run node scripts/buildVoxel.js to refresh the voxel module',
  );
  instantiate(bytes);
  return bytes;
}

const targetDir = path.resolve(process.env.CARGO_TARGET_DIR || path.join(root, 'target'));
function cargo(cwd, args, env = {}) {
  return execFileSync('cargo', ['+' + settings.toolchain, ...args, '--locked', '--offline'], {
    cwd,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, ...env },
    timeout: 120000,
  });
}
function build(cwd) {
  const flags = settings.flags.map((f) => f.replace('SOURCE', fs.realpathSync(cwd)));
  cargo(
    cwd,
    ['build', '--profile', settings.profile, '--target', settings.target, '--example', 'web'],
    { CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
  );
  return fs.readFileSync(
    path.join(targetDir, settings.target, settings.profile, 'examples/web.wasm'),
  );
}

function reproduce() {
  const bytes = build(root);
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-voxel-'));
  try {
    for (const file of [...inputs(), 'examples/vectors.rs']) {
      const out = path.join(copy, file);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.copyFileSync(path.join(root, file), out);
    }
    assert.equal(digest(build(copy)), digest(bytes), 'voxel build depends on source path');
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
  return bytes;
}

// Replay the native example's placement, palette, edit sequence and exact quad words.
function replay(bytes, [palette, dense, ...steps]) {
  replayBrick(bytes, palette, [], dense);
  for (const draw of [false, true]) replayBrick(bytes, palette, steps, undefined, draw);
}
function replayBrick(bytes, palette, steps, dense, draw = true) {
  const api = instantiate(bytes);
  function project(expected) {
    assert.equal(api.project(), 1);
    const p = api.page(0);
    const [tile, words, n] = new Uint32Array(api.memory.buffer, p, 3);
    assert.equal(tile, 1);
    assert.deepEqual(Array.from(new Uint32Array(api.memory.buffer, words, n * 2)), expected.flat());
  }
  function input(data) {
    const offset = api.reserve(data.length);
    new Uint8Array(api.memory.buffer, offset, data.length).set(data);
  }
  input(palette);
  assert.equal(api.palette(0, -1), 0);
  input(Buffer.from('wall'));
  for (const state of [1, 2])
    assert.equal(api.block(0, state, 1, 4, 255, 0, 0, 0, 0, 0, 0, 4), state);
  const panel = Buffer.alloc(5 + 48);
  panel.write('wheel');
  [1, 0, 3, 5, 6, 9].forEach((v, i) => panel.writeDoubleLE(v, 5 + i * 8));
  input(panel);
  assert.equal(api.block(0, 0, 4, 0, 1, 0, 0, 0, 0, 0, 0, 5), 6);
  const tile = Buffer.alloc(21 + 512 + 4096 * 2 + 4);
  tile[21] = tile[21 + 512] = tile[tile.length - 4] = 1;
  tile[tile.length - 2] = 2;
  if (dense) tile.set(dense[0], 21);
  tile[12] = 17;
  tile[20] = 1;
  input(Buffer.from(tile).fill(0, 21));
  assert.equal(api.tile(-1, 0, 0, 0, 2, 0, 0, 0, 0), 0);
  input(tile);
  assert.equal(api.tile(0, 0, 0, 0, 3, 0, 0, 0, 0), 1);
  input(tile.subarray(0, 21));
  assert.equal(api.tile(4, 0, 0, -1, 0, 0, 0, 0, 0), 2);
  input(Buffer.from('wd'));
  const result = api.open(1, 1, 2, 2, 4096, 0, 0, 0);
  assert(result > 0);
  if (dense) project(dense[1]);
  else if (draw) assert.equal(api.project(), 1);
  assert(api.resolve(2, 0, 1) < 0);
  for (let i = 0; i < 4; i++) assert.equal(api.resolve(2, i, 2), 3 + i);
  for (const [seq, before, after, expected] of steps) {
    api.begin();
    assert.equal(api.change(0, 15, 15, 15, before, after * 2, 0), 0);
    assert.equal(api.apply(seq - 1, -1, 1), -10);
    if (after) {
      api.occupant(-15.8, 23.6, 15.1, -15.4, 23.9, 15.7);
      assert.equal(api.apply(seq - 1, -1, 0), -9);
      api.begin();
      assert.equal(api.change(0, 15, 15, 15, before, after * 2, 0), 0);
    }
    assert.equal(api.cue(0), 0);
    const pin = api.pin();
    assert.equal(api.apply(seq - 1, -1, 0), 1);
    assert.equal(api.apply(seq - 1, -1, 0), -6);
    assert.equal(new Float64Array(api.memory.buffer, result, 16)[14], 1);
    assert.equal(api.pinned(pin, 0, 15, 15, 15), before);
    assert.equal(api.pinned(pin, 2, 15, 15, 15), before);
    assert.equal(api.pinned(pin, 2, 64, 0, 0), -8);
    assert.equal(api.release(pin), 0);
    assert.equal(api.pinned(pin, 0, 15, 15, 15), -6);
    assert.equal(api.save(0, 0), after);
    if (draw) project(expected);
    assert.equal(api.inspect(0, 15, 15, 15), after);
    api.inspect(0, 14, 15, 15);
    assert.equal(new Float64Array(api.memory.buffer, result, 1)[0], draw ? 3 * after : 0);
    assert.equal(api.trace(1, -15.5, 23.75, 14.5, 0, 0, 0, 0, 0, 2, 1), after);
  }
  if (steps.length) {
    api.begin();
    assert.equal(api.apply(steps.length, 0, 0), 1);
    assert.equal(new Float64Array(api.memory.buffer, result, 16)[14], 0);
    assert.equal(api.save(0, 0), 0);
    assert.equal(api.inspect(0, 15, 15, 15), 0);
    if (draw) assert.equal(api.project(), 1);
    api.begin();
    for (const x of [0, -1]) assert.equal(api.change(0, x, 8, 8, 0, 1, 0), 0);
    assert.equal(api.apply(steps.length + 1, -1, 0), 2);
    assert.equal(api.save(0, 0), 2);
    assert.equal(new Float64Array(api.memory.buffer, result, 2)[1], -1);
    if (draw) assert.equal(api.project(), 1);
    assert.equal(api.inspect(0, -1, 8, 8), 1);
    api.begin();
    assert.equal(api.change(0, 1, 8, 8, 0, 1, 0), 0);
    assert.equal(api.apply(steps.length + 2, -1, 0), -5);
    assert.equal(api.save(0, 0), 2);
  }
}

if (require.main === module) {
  const builder = process.platform + '-' + process.arch;
  const rebuilt = reproduce();
  const vectors = cargo(root, ['run', '--release', '--example', 'vectors'], {
    ASHFOX_VOXEL_VECTORS: '1',
  })
    .toString()
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row));
  replay(rebuilt, vectors);
  if (process.argv[2] === '--rebuild') {
    const stored = verifyVoxelModule();
    replay(stored, vectors);
    if (JSON.parse(fs.readFileSync(receipt, 'utf8')).builder === builder)
      assert.equal(digest(stored), digest(rebuilt));
  } else {
    assert.equal(process.argv.length, 2);
    fs.mkdirSync(generated, { recursive: true });
    fs.writeFileSync(binary, rebuilt);
    fs.writeFileSync(receipt, JSON.stringify(record(rebuilt, builder), null, 2) + '\n');
  }
  console.log(builder, digest(rebuilt), rebuilt.length, 'bytes');
}
module.exports = { verifyVoxelModule };
