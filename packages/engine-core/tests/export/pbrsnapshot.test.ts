import assert from 'node:assert/strict';
import { adaptProjectForExport } from '../../src/export/adapter';
import { ProjectExportError } from '../../src/export/contract';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { publishReadonly } from '../../src/readonlyBuffer';
import { TEXTURE_MAX_RESOLUTION } from '../../src/textures/limits';
import { exportProject } from './fixture';

const adapted = adaptProjectForExport(exportProject().document, {
  target: 'glb',
  modelPath: 'main',
});
const texture = Object.values(adapted.textures)[0]!;
const map = (bytes: Uint8Array, width = 1, height = 1) => ({
  width,
  height,
  rgba: publishReadonly(bytes),
});
const first = map(new Uint8Array(4));
const validate = (last: ReturnType<typeof map>) =>
  validateExportTarget(
    {
      ...adapted,
      textures: {
        ...adapted.textures,
        [texture.id]: {
          ...texture,
          pbr: {
            roughness: 0.5,
            metallic: 0,
            baseColor: first,
            metallicRoughness: first,
            normal: last,
          },
        },
      },
    },
    { profileId: 'gltf.2', errorMessage: 'PBR snapshot' },
  );

const measure = (run: () => void): number => {
  const Original = Uint8Array;
  let bytes = 0;
  globalThis.Uint8Array = new Proxy(Original, {
    construct(target, args) {
      const copy = Reflect.construct(target, args);
      bytes += copy.byteLength;
      return copy;
    },
  });
  try {
    run();
    return bytes;
  } finally {
    globalThis.Uint8Array = Original;
  }
};

const rejectWithoutCopy = (last: ReturnType<typeof map>) => {
  assert.equal(
    measure(() => assert.throws(() => validate(last), ProjectExportError)),
    0,
  );
};
rejectWithoutCopy(map(new Uint8Array(64 * 1024 * 1024)));
for (const width of [
  0,
  -1,
  0.5,
  NaN,
  Infinity,
  TEXTURE_MAX_RESOLUTION + 1,
  Number.MAX_SAFE_INTEGER,
]) {
  rejectWithoutCopy(map(new Uint8Array(4), width, 2));
}
rejectWithoutCopy(map(new Uint8Array(3)));
rejectWithoutCopy(map(new Uint8Array(4), 1, 0));
let reads = 0;
for (const key of ['width', 'height', 'rgba']) {
  rejectWithoutCopy(
    Object.defineProperty(map(new Uint8Array(4)), key, {
      get() {
        reads++;
        return 1;
      },
    }),
  );
}
const spoofed = Object.defineProperty(new Uint8Array(8), 'length', {
  get() {
    reads++;
    return 4;
  },
});
rejectWithoutCopy(map(spoofed));
assert.equal(reads, 0);
const backing = new Uint8Array([8, 1, 2, 3, 4, 9]);
const view = backing.subarray(1, 5);
// Two distinct views are copied once each, even when two channels share the first.
assert.equal(
  measure(() => {
    validate(map(view));
  }),
  8,
);
const result = validate(map(view)).document.textures[texture.id]!.pbr!.normal!.rgba;
backing.fill(0);
assert.deepEqual([...result], [1, 2, 3, 4]);
assert.equal(result.byteOffset, 0);
assert.equal(result.byteLength, 4);

// A bad descriptor in a second texture must also suppress copies in the first.
const material = { roughness: 1, metallic: 0, baseColor: first };
const multiple = {
  ...adapted,
  textures: {
    [texture.id]: { ...texture, pbr: material },
    last: { ...texture, pbr: { ...material, normal: map(new Uint8Array(4), 2, 1) } },
  },
};
assert.equal(
  measure(() =>
    assert.throws(
      () => validateExportTarget(multiple, { profileId: 'gltf.2', errorMessage: 'PBR snapshot' }),
      /last.pbr.normal.rgba/,
    ),
  ),
  0,
);

rejectWithoutCopy(map(new Uint8Array(4), 0.5, 2));
rejectWithoutCopy(
  map(new Uint8Array((TEXTURE_MAX_RESOLUTION + 1) * 4), TEXTURE_MAX_RESOLUTION + 1),
);
const edge = map(new Uint8Array(TEXTURE_MAX_RESOLUTION * 4), TEXTURE_MAX_RESOLUTION);
assert.equal(
  validate(edge).document.textures[texture.id]!.pbr!.normal!.rgba.length,
  edge.rgba.length,
);
