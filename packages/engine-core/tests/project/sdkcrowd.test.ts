import { godotBatVersion } from '../support/nativewire/godotbake';
import { eyePalette, eyeStamp, eyeFace } from '../support/eyes';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import {
  bakeModelCrowdBat,
  generateRuntimeSdk,
  openAssetProject,
  type ProjectDocument,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

// Verifies 3-engine createCrowd() SDK generation, GPU BAT DataTexture upload,
// per-instance clip/phase attributes, shader injection, and clean disposal.

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const buildSkinnedRigDocument = (): ProjectDocument => {
  const source = [
    'ashfox 1',
    'model walker {',
    '  settings { density = 16; forward = north; profile = creature; crowd = true; crowd_fps = 30; }',
    '  resource R : rig_contract {',
    '    joint root { parent = none; role = root; channels = (rotation, position); }',
    '    joint leg { parent = root; role=upper_limb;limb=leg;side=none; channels = rotation; }',
    '  }',
    '  skeleton S : R {',
    '    bind root { parent_origin = (0u, 8u, 0u); }',
    '    bind leg { parent_origin = (0u, -4u, 0u); }',
    '  }',
    '  motion walk : R {',
    '    duration = 0.5s; fps = 30; loop = loop; rest_relative = true;',
    '    track leg.rotation {',
    '      key 0s = (0deg, 0deg, 0deg) linear;',
    '      key 0.25s = (35deg, 0deg, 0deg) linear;',
    '      key 0.5s = (0deg, 0deg, 0deg) linear;',
    '    }',
    '  }',
    '  motion idle : R {',
    '    duration = 0.4s; fps = 30; loop = loop; rest_relative = true;',
    '    track root.rotation {',
    '      key 0s = (0deg, 0deg, 0deg) linear;',
    '      key 0.4s = (0deg, 15deg, 0deg) linear;',
    '    }',
    '  }',
    '  resource C : surface_contract { chart box_map { layout = box; coverage = opaque; } chart limb_map { layout = box; coverage = opaque; } material = opaque; }',
    '  surface skin: C {',
    '    material = opaque;',
    '    texture atlas {',
    '      background = bg; background_alpha = 255;',
    `      palette { ${eyePalette} bg = #282c34; tone = (#4c566a, #6f7c91, #9aa8bd); }`,
    `      ${eyeStamp} chart box_map { layout = box; fill = tone; ${eyeFace(0, 2)} }`,
    '      chart limb_map { layout = box; fill = tone; }',
    '    }',
    '  }',
    '  component Body {',
    '    requires rig r: R;',
    '    requires surface u: C;',
    '    bind bone b_root to r.root;',
    '    bind bone b_leg to r.leg;',
    '    geometry {',
    '      bone b_root {',
    '        cube torso { origin = (-2u, 8u, -2u); size = (4u, 6u, 4u); surface = u.box_map; }',
    '        bone b_leg {',
    '          cube limb { origin = (-1u, 0u, -1u); size = (2u, 6u, 2u); surface = u.limb_map; }',
    '        }',
    '      }',
    '    }',
    '  }',
    '  skeleton = S;',
    '  motions = [walk, idle];',
    '  use body : Body { r = R; u = skin; }',
    '}',
  ].join('\n');
  const wsCfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'sdk_crowd_test',
    packages: [
      {
        name: 'demo',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'walker', path: 'walker.ashfox' }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const compiled = compileDirectoryWorkspace(wsCfg, [
    { path: 'assets/models/walker.ashfox', source },
  ]);
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  if (!compiled.ok) throw new Error('compile failed');
  const product = compiled.products.find((p) => p.kind === 'model')!;
  const opened = openAssetProject({
    workspace: product.workspace,
    entry: product.entry,
    identity: { id: 'crowd', revision: '1', createdAt: '2000-01-01T00:00:00.000Z' },
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) throw new Error('open failed');
  return opened.project.document;
};

interface ThreeCrowdModule {
  createAshfoxRuntime: (opts: Record<string, unknown>) => {
    createCrowd: (
      id: string,
      maxCount: number,
      opts?: Record<string, unknown>,
    ) => Promise<{
      id: string;
      root: THREE.Group;
      meshes: THREE.InstancedMesh[];
      capacity: number;
      count: number;
      drawCalls: number;
      clipNames: string[];
      setTransform: (
        index: number,
        pos: [number, number, number],
        rot?: [number, number, number],
      ) => void;
      play: (
        index: number,
        clipName: string,
        opts?: { loop?: boolean; phase?: number; speed?: number },
      ) => boolean;
      setCount: (count: number) => void;
      update: (dt: number) => void;
      commit: () => void;
      dispose: () => void;
    }>;
    update: (dt: number) => void;
    dispose: () => void;
  };
}

const loadThreeSdk = (manifest: RuntimeManifestFixture): ThreeCrowdModule => {
  const sdkText = generateRuntimeSdk(
    'three',
    manifest.assets.map((asset) => asset.id),
  )[0]!.content;
  const compiled = ts.transpileModule(sdkText, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} as Record<string, unknown> };
  const req = createRequire(path.join(REPO_ROOT, 'packages/engine-core/package.json'));
  const fn = new Function('require', 'module', 'exports', compiled.outputText);
  fn(req, mod, mod.exports);
  return mod.exports as unknown as ThreeCrowdModule;
};

const runCrowdChecks = async () => {
  const doc = buildSkinnedRigDocument();
  const baked = bakeModelCrowdBat(doc);
  assert.ok(baked, 'expected crowd BAT bake');

  const manifest: RuntimeManifestFixture = {
    name: 'crowd-test',
    assets: [
      {
        id: 'creature.walker',
        kind: 'model',
        model: 'models/walker.glb',
        crowd: {
          texture: 'models/walker.bat.bin',
          meta: 'models/walker.bat.json',
          boneCount: baked.metadata.boneCount,
          schemaVersion: 2,
          texelsPerBone: 3,
          width: baked.metadata.width,
          height: baked.metadata.height,
          fps: baked.metadata.fps,
          format: 'rgba16f',
          clips: baked.metadata.clips,
        },
      },
      { id: 'prop.crate', kind: 'model', model: 'models/crate.glb' },
    ],
  };

  // 1. Three.js createCrowd runtime & GPU BAT vertex skinning behavior.
  const sdk = loadThreeSdk(manifest);
  const templateRoot = new THREE.Group();
  const geom = new THREE.BoxGeometry(1, 1, 1);
  const count = geom.attributes.position.count;
  geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
  const weights = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) weights[i * 4] = 1;
  geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
  const origMat = new THREE.MeshStandardMaterial();
  const mesh = new THREE.SkinnedMesh(geom, origMat);
  mesh.name = 'walker_mesh';
  templateRoot.add(mesh);

  const scene = new THREE.Scene();
  const runtime = sdk.createAshfoxRuntime({
    scene,
    manifest: gameWireFixture(manifest.assets),
    loader: { loadAsync: async () => ({ scene: templateRoot, animations: [] }) },
    fetchFn: async (url: string) =>
      ({
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          url.endsWith('.bat.bin')
            ? baked.binary.buffer.slice(
                baked.binary.byteOffset,
                baked.binary.byteOffset + baked.binary.byteLength,
              )
            : new ArrayBuffer(0),
      }) as Response,
  });

  await assert.rejects(
    () => runtime.createCrowd('prop.crate', 16, { world: dryWorld }),
    /no baked crowd BAT/,
  );

  const crowd = await runtime.createCrowd('creature.walker', 500, { world: dryWorld });
  assert.equal(crowd.capacity, 500);
  assert.equal(crowd.count, 500);
  assert.equal(crowd.drawCalls, 1);
  assert.deepEqual(crowd.clipNames, ['idle', 'walk']);

  const instMesh = crowd.meshes[0]!;
  assert.notEqual(instMesh.geometry, geom, 'cloned geometry avoids mutating shared template');
  assert.notEqual(instMesh.material, origMat, 'cloned material preserves non-crowd actors');
  const clipAttr = instMesh.geometry.getAttribute('aBatClip') as THREE.InstancedBufferAttribute;
  const stateAttr = instMesh.geometry.getAttribute('aBatState') as THREE.InstancedBufferAttribute;
  assert.ok(clipAttr && stateAttr);

  // Check shader injection compiles cleanly via onBeforeCompile hook.
  const clonedMat = instMesh.material as THREE.MeshStandardMaterial;
  const fakeShader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader:
      '#include <common>\nvoid main() {\n#include <beginnormal_vertex>\n#include <begin_vertex>\n}',
  };
  clonedMat.onBeforeCompile(
    fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms,
    {} as THREE.WebGLRenderer,
  );
  assert.ok(fakeShader.uniforms.uBatTex?.value instanceof THREE.DataTexture);
  const batTex = fakeShader.uniforms.uBatTex.value as THREE.DataTexture;
  assert.equal(batTex.format, THREE.RGBAFormat);
  assert.equal(batTex.type, THREE.HalfFloatType);
  assert.equal(batTex.image.width, baked.metadata.width);
  assert.equal(batTex.image.height, baked.metadata.height);
  assert.match(fakeShader.vertexShader, /texelFetch\(uBatTex/);
  assert.match(fakeShader.vertexShader, /ashfoxSkinPos\(position\)/);
  assert.match(fakeShader.vertexShader, /ashfoxSkinNormal\(objectNormal\)/);
  assert.match(fakeShader.vertexShader, /ashfoxSkinTangent\(objectTangent\)/);
  assert.match(fakeShader.vertexShader, /#ifdef USE_TANGENT/);
  assert.match(fakeShader.vertexShader, /uBatNormalScale/);
  assert.match(fakeShader.vertexShader, /cross\(rn1, rn2\)/);

  // Unlit MeshBasicMaterial without beginnormal_vertex still evaluates BAT positions cleanly.
  const unlitShader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader: '#include <common>\nvoid main() {\n#include <begin_vertex>\n}',
  };
  clonedMat.onBeforeCompile(
    unlitShader as unknown as THREE.WebGLProgramParametersWithUniforms,
    {} as THREE.WebGLRenderer,
  );
  assert.match(unlitShader.vertexShader, /vec3 transformed = ashfoxSkinPos\(position\);/);
  assert.doesNotMatch(unlitShader.vertexShader, /ashfoxBatPos/);

  crowd.setTransform(7, [3, 0, 4]);
  assert.equal(crowd.play(7, 'walk', { loop: false, phase: 0.2, speed: 1.5 }), true);
  assert.equal(crowd.play(7, 'missing'), false);
  crowd.setCount(120);
  runtime.update(0.25);

  assert.equal(crowd.count, 120);
  assert.equal(instMesh.count, 120);
  const m = new THREE.Matrix4();
  instMesh.getMatrixAt(7, m);
  const p = new THREE.Vector3().setFromMatrixPosition(m);
  assert.ok(Math.abs(p.x - 3) < 1e-6 && Math.abs(p.y) < 1e-6 && Math.abs(p.z - 4) < 1e-6);
  const walkMeta = baked.metadata.clips.walk!;
  assert.equal(clipAttr.getX(7), walkMeta.startRow);
  assert.equal(clipAttr.getY(7), walkMeta.frameCount);
  assert.ok(Math.abs(clipAttr.getZ(7) - walkMeta.durationSeconds) < 1e-5);
  assert.equal(clipAttr.getW(7), 0);
  assert.ok(Math.abs(stateAttr.getX(7) - -0.2) < 1e-5);
  assert.equal(stateAttr.getY(7), 1.5);
  assert.equal((fakeShader.uniforms.uBatTime as { value: number }).value, 0.25);

  let disposedTex = 0;
  batTex.addEventListener('dispose', () => {
    disposedTex += 1;
  });
  runtime.dispose();
  assert.equal(crowd.root.parent, null);
  assert.equal(disposedTex, 1);

  // 2. Unity C# & Godot 4 GDScript createCrowd / BAT shader contracts.
  const csRuntime = generateRuntimeSdk(
    'unity',
    manifest.assets.map((asset) => asset.id),
  ).find((f) => f.fileName === 'AshfoxRuntime.cs')!.content;
  assert.match(csRuntime, /class AshfoxCrowdBatch : IDisposable/);
  assert.match(csRuntime, /TextureFormat\.RGBAHalf/);
  assert.match(csRuntime, /Graphics\.DrawMeshInstanced\(/);
  assert.match(csRuntime, /UnityEngine\.Object\.Instantiate\(mesh\)/);
  assert.match(csRuntime, /b\.Expand\(/);
  assert.match(csRuntime, /public void SetBounds\(Bounds localBounds\)/);
  assert.match(csRuntime, /CrowdSkinShaderSource/);
  assert.match(csRuntime, /_Cutoff/);
  assert.match(csRuntime, /clip\(col\.a - _Cutoff\)/);
  assert.match(csRuntime, /public AshfoxCrowdBatch CreateCrowd\(/);
  assert.match(csRuntime, /_AshfoxBatClip/);
  assert.match(csRuntime, /_AshfoxBatState/);
  assert.match(csRuntime, /_AshfoxBatNormScale/);
  assert.match(csRuntime, /ResolveCrowdClips\(/);
  assert.match(csRuntime, /IndexManifestCrowdClips\(/);
  assert.match(csRuntime, /ExtractCrowdClipsInRange\(/);
  assert.match(csRuntime, /ParseBatClipsJson\(/);
  assert.equal((csRuntime.match(/\bOnDestroy\s*\(/g) ?? []).length, 1);
  assert.match(csRuntime, /DisposeCrowds\(\);/);

  const gdRuntime = generateRuntimeSdk(
    'godot',
    manifest.assets.map((asset) => asset.id),
  ).find((f) => f.fileName === 'ashfox_runtime.gd')!.content;
  for (const shader of [fakeShader.vertexShader, csRuntime, gdRuntime]) {
    assert.match(shader, /batNextBone\(bone, r1, fromRow, toRow\)/);
    const lookup = shader.slice(
      shader.indexOf('int batNextBone('),
      shader.indexOf('return candidate;'),
    );
    assert.doesNotMatch(lookup, /\b(for|while)\s*\(/);
    assert.equal(lookup.match(/(?:ashfoxBatTexel|SampleBat|_bat_texel)\(/g)?.length, 4);
    assert.ok(lookup.includes('panel.z != -2.0'));
    assert.ok(lookup.includes('panel.w * 16777216.0'));
    assert.match(lookup, /address % width, address \/ width/);
    assert.match(lookup, /link.x \* 256.0 \+ link.y \* 65536.0/);
    assert.ok(shader.includes('(candidate, 0, r1)'));
    assert.ok(shader.includes('(fromRow, toRow, blend)'));
    for (const row of [1, 2]) assert.ok(shader.includes(`(nextBone, ${row}, r1)`));
  }
  checkBatVersions(gdRuntime);
  assert.match(
    gdRuntime,
    /class AshfoxLifeModels:[\s\S]*?if not _valid_bat_version\(path, meta\.get\("schemaVersion"\)\).*:\s+return false[\s\S]*?model\["bat"\] = bat/,
  );
  assert.match(
    gdRuntime,
    /var version := -data\.decode_half\(off \+ 4\)[\s\S]*?if version != AshfoxGameWire\.GAME_LIMITS\["crowdBatVersion"\]:\s+return 0/,
  );
  assert.doesNotMatch(
    gdRuntime.slice(
      gdRuntime.indexOf('static func _bat_motion_limit'),
      gdRuntime.indexOf('static func _bat_affine_rows'),
    ),
    /push_error/,
  );
  assert.ok(csRuntime.includes('!Equals(version, 2d)'));
  assert.match(gdRuntime, /func create_crowd\(/);
  assert.match(gdRuntime, /class CrowdHandle:/);
  assert.match(gdRuntime, /Image\.FORMAT_RGBAH/);
  assert.match(gdRuntime, /MultiMeshInstance3D/);
  assert.match(gdRuntime, /INSTANCE_CUSTOM/);
  assert.match(gdRuntime, /BONE_INDICES/);
  assert.match(gdRuntime, /BONE_WEIGHTS/);
  assert.match(gdRuntime, /u_bat_norm_scale/);
  assert.match(gdRuntime, /_extract_surface_appearance/);
  assert.match(gdRuntime, /_compute_bat_aabb/);
  assert.ok(gdRuntime.includes('_bat_affine_rows(clips, _bat_motion_limit(data, width, height))'));
  assert.match(gdRuntime, /custom_aabb/);
  assert.match(gdRuntime, /_build_crowd_shader_code/);
  assert.match(gdRuntime, /TRANSPARENCY_ALPHA_SCISSOR/);
  assert.match(gdRuntime, /ALPHA_SCISSOR_THRESHOLD/);
  assert.match(gdRuntime, /u_alpha_cutoff/);
  assert.match(gdRuntime, /cull_disabled/);
  assert.match(gdRuntime, /set_surface_override_material/);
  assert.equal((gdRuntime.match(/^func _exit_tree\(/gm) ?? []).length, 1);
  for (const line of gdRuntime.split('\n')) {
    assert.doesNotMatch(line, /^\t* +\S/, line);
  }
};

const pending = runCrowdChecks();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);

function checkBatVersions(runtime: string) {
  const errors: string[] = [];
  const bake = godotBatVersion(runtime, errors);
  for (const version of [1, 99]) {
    assert.equal(bake._valid_bat_version('models/test.json', version), false);
    assert.equal(
      errors.pop(),
      `BAT sidecar models/test.json received schema version ${version}, supported version 2. Re-export the model.`,
    );
  }
  assert.equal(bake._valid_bat_version('models/test.json', 2), true);
  assert.deepEqual(errors, []);
}
