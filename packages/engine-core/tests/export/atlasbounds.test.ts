import assert from 'node:assert/strict';
import * as THREE from 'three';
import { POM_BOUNDS_ATTRIBUTE, POM_BOUNDS_LAYOUT } from '../../../library/sdk/spec/surface';
import { WORLD_WATER_TUNING } from '../../../library/sdk/spec/water';
import { bindWorldRootPom } from '../../../library/sdk/three/adapters/v185';
import { buildStructureGlbBytes, compileStructureUnits, parseStructureSource } from '../../src';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { emitGlslCore, gf, gv, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { glbDecoderReady, parseGlb, readAccessor, type BufferViewCache } from '../support/glb';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';

const file = 'wall.ashfox';
const source = `ashfox 1
structure wall {
 size = (8b,4b,4b);
 palette { b = bricks; c = cobblestone; }
 box { from = (0b,0b,0b); to = (3b,3b,0b); block = b; }
 box { from = (4b,0b,0b); to = (7b,3b,0b); block = c; }
 box { from = (7b,0b,1b); to = (7b,3b,3b); block = c; }
}`;
const product = compileStructureUnits(
  testStructureCatalog,
  file,
  new Map([[file, parseStructureSource(source, file)]]),
  {},
  (_o, spec) => spec,
);

function atlasMesh(hasHeight = true, hasBounds = true, depth = 0.04) {
  const map = new THREE.DataTexture(new Uint8Array(64), 4, 4);
  const material = new THREE.MeshStandardMaterial({
    map,
    roughnessMap: hasHeight ? map : null,
  });
  material.userData.pomDepthM = depth;
  const geometry = new THREE.BoxGeometry();
  if (hasBounds) {
    geometry.setAttribute(
      POM_BOUNDS_ATTRIBUTE.toLowerCase(),
      new THREE.Uint16BufferAttribute(
        new Uint16Array(geometry.getAttribute('position').count * 4),
        4,
        true,
      ),
    );
  }
  return new THREE.Mesh(geometry, material);
}

function compileMat(material: THREE.MeshStandardMaterial) {
  const shader = {
    ...THREE.ShaderLib.standard,
    uniforms: {},
  } as THREE.WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  return shader;
}

const mesh = atlasMesh(true, true, 0.05);
bindWorldRootPom(mesh, mesh, {
  quality: 'high',
  sunElevation: { value: 0.8 },
  waterTuning: { ...WORLD_WATER_TUNING, pomFadeStartM: 2, pomFadeEndM: 6 },
});
const pomFragShader = compileMat(mesh.material).fragmentShader;
assert.ok(mesh.material.customProgramCacheKey().includes('|pom:'));
assert.ok(pomFragShader.includes('ashfoxTerrainPomUv'));
mesh.geometry.dispose();
mesh.material.map!.dispose();
mesh.material.dispose();

function checkGlb(glb: Uint8Array, compressed: boolean): void {
  const { doc, bin } = parseGlb(glb);
  const bvCache: BufferViewCache = new Map();
  let textured = 0;
  for (const m of doc.meshes) {
    for (const prim of m.primitives) {
      const id = prim.attributes[POM_BOUNDS_ATTRIBUTE];
      assert.equal(id !== undefined, Boolean(doc.materials![prim.material!]!.extras?.pomDepthM));
      if (id === undefined) continue;
      textured++;
      const accessor = doc.accessors[id]!;
      assert.equal(accessor.type, POM_BOUNDS_LAYOUT.type);
      assert.equal(accessor.componentType, POM_BOUNDS_LAYOUT.componentType);
      assert.equal(accessor.normalized, true);
      if (compressed) {
        assert.ok(doc.bufferViews[accessor.bufferView!]!.extensions?.EXT_meshopt_compression);
      }
      const values = readAccessor(doc, bin, id, bvCache);
      const ids = readAccessor(doc, bin, prim.indices!, bvCache);
      const unique = new Set<string>();
      for (let i = 0; i < ids.length; i += 3) {
        const rect = Array.from(values.subarray(ids[i]! * 4, ids[i]! * 4 + 4));
        assert.ok(rect[0]! < rect[2]! && rect[1]! < rect[3]!);
        unique.add(rect.join(','));
      }
      assert.ok(unique.size >= 2);
    }
  }
  assert.equal(textured, 2);
}

checkGlb(buildStructureGlbBytes(product), false);

registerTest(
  (async () => {
    await Promise.all([waitForMeshoptEncoder(), glbDecoderReady]);
    const glb = buildStructureGlbBytes(product);
    assert.deepEqual(glb, buildStructureGlbBytes(product));
    checkGlb(glb, true);

    const extractFn = (name: string) => {
      const start = pomFragShader.search(new RegExp(`(?:float|vec[234])\\s+${name}\\s*\\(`));
      assert.ok(start >= 0, `missing ${name}`);
      let depth = 0;
      let i = pomFragShader.indexOf('{', start);
      for (; i < pomFragShader.length; i++) {
        if (pomFragShader[i] === '{') depth++;
        else if (pomFragShader[i] === '}' && --depth === 0)
          return pomFragShader.slice(start, i + 1);
      }
      throw new Error(`unclosed ${name}`);
    };
    const pomGlsl = [
      '#define ASHFOX_POM_SHADOW_STEPS 4',
      'const float uAshfoxSunElevation = 1.0;',
      emitGlslCore('noise', 'surface', 'terrainPom'),
      extractFn('ashfoxAtlasBounds'),
      extractFn('ashfoxAtlasEdgeFade'),
      'float ashfoxPomFetch(vec2 uv, float layer) { return uv.x > 0.5 ? 1.0 : 0.0; }',
      extractFn('ashfoxPomSun'),
    ].join('\n');

    const probes: string[] = [];
    for (const tile of [-3, 0, 2]) {
      const uv = [tile + 0.5, 0.5 - tile];
      const raw = [0, 0, 1, 1];
      probes.push(`ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})`);
      probes.push(
        `vec4(ashfoxAtlasEdgeFade(vec2(${gf(tile + 0.5)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), ashfoxAtlasEdgeFade(vec2(${gf(tile)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), ashfoxAtlasEdgeFade(vec2(${gf(tile + 1.5 / 16)}, ${gf(uv[1]!)}), ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)}), vec2(16.0)), 0.0)`,
      );
      probes.push(
        `vec4(ashfoxPomClamp(${gv(uv)}, vec2(-0.25, 0.0), 0.125, ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})), ashfoxPomClamp(${gv(uv)}, vec2(0.25, 0.0), 0.125, ashfoxAtlasBounds(${gv(uv)}, ${gv(raw)})))`,
      );
    }
    const [rows] = await runWebgl2Probes([
      { label: 'atlas-pom', glsl: pomGlsl, main: probeSwitch(probes), count: probes.length },
    ]);
    [-3, 0, 2].forEach((tile, i) => {
      assert.deepEqual([...rows![i * 3]!], [tile, -tile || 0, tile + 1, 1 - tile]);
      assert.deepEqual(rows![i * 3 + 1]!.slice(0, 3), [1, 0, 0.5]);
      assert.ok(Math.abs(rows![i * 3 + 2]![0] - (tile + 0.5 - 0.125)) < 1e-5);
      assert.ok(Math.abs(rows![i * 3 + 2]![2] - (tile + 0.5 + 0.125)) < 1e-5);
    });
    console.log('atlasbounds: GLB meshopt & real WebGL2 POM bounds verified');
  })(),
);
