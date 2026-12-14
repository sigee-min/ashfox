import assert from 'node:assert/strict';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { ambientBody, bindings, transpileClass } from '../support/nativewire/godot';
import { maskLiterals } from '../support/nativewire/source';

function compile(source: string, fields: Record<string, unknown>) {
  const masked = maskLiterals(source);
  let call = 0;
  const code = masked.code
    .replace(/(\w+) is Dictionary/g, '(gdType($1) == TYPE_DICTIONARY)')
    .replace(/^\t+[\w.]+\(.*\)$/gm, (line) => line.replace(/\S/, 'var call' + call++ + ' := $&'));
  const js = masked.restore(transpileClass('Probe', code.split('\n')));
  return new Function(...Object.keys(fields), js + '\nreturn Probe;')(...Object.values(fields));
}

function metadata(runtime: string, disposed: boolean) {
  const errors: string[] = [];
  const methods = ['_parse_glb_chunks', '_glb_ashfox', 'apply_glb_camera', 'apply_glb_look']
    .map((name) => ambientBody(runtime, name))
    .join('\n')
    .replace('-> Variant:', '-> Dictionary:')
    .replace('subject: Node3D = null', 'subject')
    .replaceAll('AshfoxWorldBatch.', '')
    .replaceAll(/\{\n[^}]+\}/g, (value) => value.replaceAll('\n', ' '));
  const probe = compile(methods, {
    ...bindings,
    gd_size: (bytes: { size(): number }) => bytes.size(),
    JSON: { parse_string: JSON.parse },
    _disposed: disposed,
    push_error: (error: string) => errors.push(error),
    set_camera: (camera: object) => {
      assert.deepEqual(camera, { fov: 60 });
      return true;
    },
    AshfoxWorldWire: { look_error: (value: unknown) => (value ? '' : 'missing look') },
    _look: {},
    _anchor: {},
    active_time_stage: '',
    _rgb8: () => ({}),
    _attach_post: () => {},
    _apply_atmosphere_stage: () => {},
  }) as {
    apply_glb_camera(bytes: object): boolean;
    apply_glb_look(bytes: object): boolean;
    _parse_glb_chunks(bytes: object): { bin_start: number; bin_end: number };
  };
  return { probe, errors };
}

// Keep a real encoded header and JSON, with a virtual BIN payload to measure requested slices.
function container(doc: object, length: number) {
  const bytes = encodeGlbContainer(doc, new Uint8Array(length ? 4 : 0));
  const view = new DataView(bytes.buffer);
  const jsonEnd = 20 + view.getUint32(12, true);
  const size = length ? jsonEnd + 8 + length : jsonEnd;
  view.setUint32(8, size, true);
  if (length) view.setUint32(jsonEnd, length, true);
  const slices: number[][] = [];
  return {
    view,
    jsonEnd,
    slices,
    size: () => size,
    decode_u32: (offset: number) => view.getUint32(offset, true),
    slice: (start: number, end: number) => {
      slices.push([start, end]);
      return { get_string_from_utf8: () => new TextDecoder().decode(bytes.subarray(start, end)) };
    },
  };
}

function verifyMetadata(runtime: string) {
  const { probe, errors } = metadata(runtime, false);
  const disposed = metadata(runtime, true).probe;
  const look = { sun: {}, bounce: {}, sky: {}, fog: {} };
  const doc = { extras: { ashfox: { camera: { fov: 60 }, look } } };
  for (const length of [0, 4, 256 * 1024 * 1024]) {
    for (const input of [{}, { extras: { ashfox: {} } }, doc]) {
      const glb = container(input, length);
      assert.equal(probe.apply_glb_camera(glb), input === doc);
      assert.equal(probe.apply_glb_look(glb), input === doc);
      assert.deepEqual(glb.slices, [
        [20, glb.jsonEnd],
        [20, glb.jsonEnd],
      ]);
      assert.equal(disposed.apply_glb_camera({}), false);
      assert.equal(disposed.apply_glb_look({}), false);
      const parsed = probe._parse_glb_chunks(glb);
      assert.equal(parsed.bin_end - parsed.bin_start, length);
      if (length) assert.equal(parsed.bin_start, glb.jsonEnd + 8);
    }
    assert.deepEqual(errors.splice(0), ['GLB requires extras.ashfox.look', 'missing look']);
  }
  for (const chunk of ['json', 'bin']) {
    const glb = container(doc, 4);
    glb.view.setUint32(chunk === 'json' ? 12 : glb.jsonEnd, 0xfffffffc, true);
    assert.equal(probe.apply_glb_camera(glb), false);
    assert.equal(probe.apply_glb_look(glb), false);
    assert.deepEqual(glb.slices, []);
    assert.deepEqual(errors.splice(0), ['GLB requires extras.ashfox.look']);
  }
}

interface World {
  dispose(): void;
  sync_dynamic_wet_exposure(): void;
  visits: number;
  releases: number;
}

function registry(runtime: string) {
  assert.match(runtime, /var _worlds: Dictionary = \{\}/);
  assert.match(runtime, /_runtime = parent_node\s+manifest = data/);
  assert.match(runtime, /_worlds\[handle\] = true\s+return handle/);
  const worlds = new Set<World>();
  const frame = runtime.match(/^\tfor w in _worlds:\n\t\t[^\n]+/m)![0];
  const shutdown = runtime.match(/^\tfor world in _worlds\.keys\(\):\n\t\t[^\n]+/m)![0];
  const loops = compile(
    [
      '\tfunc update() -> void:',
      frame.replace(/^/gm, '\t'),
      '\tfunc shutdown() -> void:',
      shutdown.replace(/^/gm, '\t'),
    ].join('\n'),
    {
      _worlds: worlds,
      gd_iter: (v: Iterable<World>) => v,
      gd_keys: (v: Set<World>) => Array.from(v),
    },
  ) as { update(): void; shutdown(): void };
  // Stop at the first renderer call and count it to detect duplicate teardown.
  const dispose = runtime
    .slice(runtime.indexOf('class AshfoxWorldHandle:'))
    .match(/^\tfunc dispose\(\) -> void:\n(?:\t\t[^\n]*\n)*?\t\t_restore_lens\(\)/m)![0];
  assert.match(runtime, /_sky_mat = null[\s\S]*?_chunk_meta_by_key\.clear\(\)\s+manifest = \{\}/);
  function load() {
    const world: World = {
      visits: 0,
      releases: 0,
      sync_dynamic_wet_exposure() {
        this.visits++;
      },
      dispose() {},
    };
    const owner = { _worlds: { erase: (key: World) => assert.ok(worlds.delete(key)) } };
    const probe = compile(dispose, {
      self: world,
      _runtime: owner,
      _disposed: false,
      is_instance_valid: Boolean,
      _restore_lens: () => world.releases++,
    }) as { dispose(): void };
    world.dispose = probe.dispose;
    worlds.add(world);
    return world;
  }
  return { worlds, load, ...loops };
}

export function verifyGodotWorld(runtime: string) {
  verifyMetadata(runtime);
  const { worlds, load, update, shutdown } = registry(runtime);
  const survivor = load();
  for (let i = 0; i < 100; i++) {
    const transient = load();
    transient.dispose();
    transient.dispose();
    assert.equal(worlds.size, 1);
    update();
    assert.equal(transient.visits, 0);
    assert.equal(transient.releases, 1);
  }
  assert.equal(survivor.visits, 100);
  const live = [survivor, load(), load()];
  shutdown();
  shutdown();
  assert.equal(worlds.size, 0);
  for (const world of live) assert.equal(world.releases, 1);
}
