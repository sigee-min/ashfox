import assert from 'node:assert/strict';
import {
  buildPrimitivePolygons,
  encodeCanonicalPng,
  exportProductionProjectResolved,
  exportStructureGltfResolved,
  openAssetProject,
  rasterizeTexture,
} from '../../src';
import { bakeStructureTile } from '../../src/compiler/structure/mesh/tileBake';
import { tileSemantics } from '../../src/compiler/structure/tiles/tileSemantics';
import { exportTargetDescriptorForPreset } from '../../src/export/compatibility';
import { ProjectExportError } from '../../src/export/contract';
import { validateExportTarget } from '../../src/export/pipeline/validate';
import { compileDirectoryWorkspace } from '../support/camera';
import { testSurfaceCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import { testStructureSource } from '../support/structuresource';
import { compileDemoModel, MINIMAL_RIG_SKELETON } from './asset/fixture';

type CompiledModelProduct = Extract<
  Extract<ReturnType<typeof compileDirectoryWorkspace>, { ok: true }>['products'][number],
  { kind: 'model' }
>;

const exportModelGlb = async (prod: CompiledModelProduct): Promise<Uint8Array> => {
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: 'main', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.ok(opened.ok, opened.ok ? '' : JSON.stringify(opened));
  const doc = opened.project.document;
  const textures = new Map(Object.values(doc.textures).map((t) => [t.source.key, t]));
  const bundle = await exportProductionProjectResolved(
    opened.project,
    { target: 'glb', modelPath: 'main' },
    {
      resolveBlob: async (ref) => {
        const t = textures.get(ref.key);
        return t
          ? { bytes: encodeCanonicalPng(rasterizeTexture(doc, t)), contentType: 'image/png' }
          : null;
      },
    },
  );
  const glbFile = bundle.files.find((f) => f.path.endsWith('.glb'));
  assert.ok(glbFile?.kind === 'binary');
  return glbFile.data;
};

const validator = require('gltf-validator') as {
  validateBytes: (data: Uint8Array) => Promise<{
    issues: { numErrors: number; messages: { severity: number; code: string; message: string }[] };
  }>;
};
const parseGlbJson = (glb: Uint8Array) => {
  const len = new DataView(glb.buffer, glb.byteOffset, glb.byteLength).getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + len))) as {
    materials: Array<{
      pbrMetallicRoughness?: {
        metallicFactor?: number;
        roughnessFactor?: number;
        metallicRoughnessTexture?: { index: number };
      };
      occlusionTexture?: { index: number };
    }>;
    meshes: Array<{ primitives: Array<Record<string, unknown>> }>;
    nodes: Array<{ name?: string; scale?: [number, number, number]; mesh?: number }>;
    animations?: Array<{
      channels: Array<{ target: { node?: number; path: string }; sampler: number }>;
      samplers: Array<{ interpolation?: string }>;
    }>;
  };
};

const baseModel = (geometry: string, surfaceBody: string, extraMotion = '') => `ashfox 1
model main {
${MINIMAL_RIG_SKELETON}
  ${surfaceBody}
  component Body { requires rig skeleton: R; requires surface skin: Skin; bind bone root to skeleton.root; geometry { bone root { ${geometry} } } }
  ${extraMotion}
  settings { density = 16; forward = north; profile = prop; } skeleton = S;
  ${extraMotion ? 'motions = [idle, attack];' : ''}
  use body : Body { skeleton = R; skin = coat; }
}`;

const compileModelOk = (source: string): CompiledModelProduct => {
  const res = compileDemoModel(source);
  assert.ok(res.ok, res.ok ? '' : JSON.stringify(res.diagnostics));
  const prod = res.products[0]!;
  assert.equal(prod.kind, 'model');
  return prod;
};

registerTest(
  (async () => {
    // 1. Uniform scalar PBR
    {
      const prod = compileModelOk(
        baseModel(
          'cube box1 { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; }',
          'resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; } surface coat: Skin { material opaque { roughness = 0.72; metallic = 0.15; } texture tex { background = bg; background_alpha = 255; palette { bg = #445566; c = (#445566, #556677, #667788); } chart body { layout = box; fill = c; } } }',
        ),
      );
      const tex = Object.values(prod.model.textures)[0]!;
      assert.deepEqual(
        [tex.pbr?.roughness, tex.pbr?.metallic, tex.pbr?.metallicRoughness],
        [0.72, 0.15, undefined],
      );
      const glb = await exportModelGlb(prod);
      const gltf = parseGlbJson(glb);
      assert.equal(gltf.meshes[0]!.primitives.length, 1);
      const mat = gltf.materials[gltf.meshes[0]!.primitives[0]!.material as number]!;
      assert.deepEqual(
        [
          mat.pbrMetallicRoughness?.metallicFactor,
          mat.pbrMetallicRoughness?.roughnessFactor,
          mat.pbrMetallicRoughness?.metallicRoughnessTexture,
        ],
        [0.15, 0.72, undefined],
      );
      assert.equal((await validator.validateBytes(glb)).issues.numErrors, 0);
    }

    // 2. Mixed PBR & extended primitives (taper/wedge/cylinder) + Minecraft fail-closed
    {
      const prod = compileModelOk(
        baseModel(
          'taper horn { at = (-2u, 0u, -2u); size = (4u, 6u, 4u); top_scale = (0.35, 0.35); axis = y; surface = skin.metal_part; } wedge ramp { at = (3u, 0u, -2u); size = (4u, 4u, 4u); slope = north; surface = skin.wood_part; } cylinder barrel { at = (-5u, 0u, 0u); radius = 2u; radius_top = 1.5u; height = 6u; sides = 8; axis = y; surface = skin.metal_part; }',
          'resource Skin : surface_contract { chart metal_part { layout = box; coverage = opaque; } chart wood_part { layout = box; coverage = opaque; } material = opaque; } surface coat: Skin { material = opaque; texture tex { background = bg; background_alpha = 255; palette { bg = #202020; steel = (#606870, #88929c, #b0bac4); oak = (#5c3d22, #734c2b, #8a5e34); } chart metal_part { layout = box; fill = steel; roughness = 0.25; metallic = 0.92; roughness_variation = 0.08; } chart wood_part { layout = box; fill = oak; roughness = 0.85; metallic = 0.0; roughness_variation = 0.12; } } }',
        ),
      );
      assert.ok(Object.values(prod.model.textures)[0]!.pbr?.metallicRoughness);
      const horn = prod.model.scene.nodes['body/root/horn'],
        ramp = prod.model.scene.nodes['body/root/ramp'],
        barrel = prod.model.scene.nodes['body/root/barrel'];
      assert.ok(horn?.kind === 'taper' && ramp?.kind === 'wedge' && barrel?.kind === 'cylinder');
      assert.equal(buildPrimitivePolygons(horn).length, 6);
      assert.equal(
        buildPrimitivePolygons(ramp).reduce((s, p) => s + p.vertices.length - 2, 0),
        8,
      );
      assert.equal(
        buildPrimitivePolygons(barrel).reduce((s, p) => s + p.vertices.length - 2, 0),
        28,
      );

      const opened = openAssetProject({
        workspace: prod.workspace,
        entry: prod.entry,
        identity: { id: 'main', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
      });
      assert.ok(opened.ok);
      for (const target of ['bedrock', 'geckolib5', 'java_block'] as const) {
        assert.throws(
          () =>
            validateExportTarget(
              opened.project.document,
              { target, namespace: 'demo', modelPath: 'main' },
              {
                profileId: exportTargetDescriptorForPreset(target).target.id,
                errorMessage: target,
              },
            ),
          (err: unknown) =>
            err instanceof ProjectExportError &&
            err.findings.some((d) => d.code === 'format.unsupported_data'),
        );
      }
      const glb = await exportModelGlb(prod);
      const gltf = parseGlbJson(glb);
      assert.equal(gltf.meshes[0]!.primitives.length, 1);
      const mat = gltf.materials[gltf.meshes[0]!.primitives[0]!.material as number]!;
      assert.ok(mat.pbrMetallicRoughness?.metallicRoughnessTexture && mat.occlusionTexture);
      assert.equal((await validator.validateBytes(glb)).issues.numErrors, 0);
    }

    // 3. Facial expressions & STEP animation
    {
      const prod = compileModelOk(
        baseModel(
          'cube head { at = (-2u, 4u, -2u); size = (4u, 4u, 4u); surface = skin.head; } expression_slot face { at = (2u, 4u, -2u); size = (4u, 4u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = skin.face_neutral; blink = skin.face_blink; roar = skin.face_roar; }',
          'resource Skin : surface_contract { chart head { layout = box; coverage = opaque; } chart face_neutral { layout = flat; coverage = opaque; } chart face_blink { layout = flat; coverage = opaque; } chart face_roar { layout = flat; coverage = opaque; } material = cutout; } surface coat: Skin { material = cutout; texture tex { background = bg; background_alpha = 0; palette { bg = #000000; fur = (#a85820, #c96f2d, #e08d45); eye = (#10161e, #182028, #283644); jaw = (#a82820, #d94136, #f06050); } chart head { layout = box; fill = fur; } chart face_neutral { layout = flat; fill = eye; pattern border { paint = fur; width = 1px; edges = top; } } chart face_blink { layout = flat; fill = fur; } chart face_roar { layout = flat; fill = jaw; } } }',
          'motion idle : R { duration = 2.0s; fps = 24; loop = loop; rest_relative = true; expression face { at 0.00s = neutral; at 1.45s..1.58s = blink; } } motion attack : R { duration = 1.5s; fps = 24; loop = once; rest_relative = true; expression face { at 0.00s = neutral; at 0.50s = roar; } }',
        ),
      );
      const neutral = prod.model.scene.nodes['body/root/face/neutral'],
        blink = prod.model.scene.nodes['body/root/face/blink'];
      assert.ok(neutral?.kind === 'plane' && blink?.kind === 'plane');
      assert.deepEqual(
        [neutral.transform.scale, blink.transform.scale],
        [
          [1, 1, 1],
          [0, 0, 0],
        ],
      );
      assert.ok(Math.abs(neutral.transform.position[2] - -2.02) < 1e-4);
      const glb = await exportModelGlb(prod);
      const gltf = parseGlbJson(glb);
      assert.ok(
        gltf.meshes[0]!.primitives.length === 1 &&
          gltf.animations?.[0]!.samplers.some((s) => s.interpolation === 'STEP'),
      );
      assert.deepEqual(gltf.nodes.find((n) => n.name === 'body/root/face/blink')?.scale, [0, 0, 0]);
      assert.equal((await validator.validateBytes(glb)).issues.numErrors, 0);
    }

    // 4. Structure tile PBR & kiln_hall GLB validation
    {
      assert.ok(bakeStructureTile(testSurfaceCatalog, 'iron_block', 128).metallic[0]! > 0.8);
      assert.ok(bakeStructureTile(testSurfaceCatalog, 'glass', 128).roughness[0]! < 0.2);
      for (const tile of ['glass', 'stained_glass']) {
        for (const size of [64, 128] as const)
          assert.ok(
            bakeStructureTile(testSurfaceCatalog, tile, size).roughness.every((v) => v < 0.2),
          );
      }
      assert.throws(() => tileSemantics(testSurfaceCatalog, 'water'), /no semantics/);
      assert.deepEqual(
        ['polished_andesite', 'oak_planks', 'plaster_white'].map(
          (t) => tileSemantics(testSurfaceCatalog, t).pbr,
        ),
        ['polished_stone', 'wood', 'plaster'],
      );
      const prod = sliceShowcaseWorkspaceCached({ structures: ['kiln_hall'] }).products.find(
        (p) => p.kind === 'structure' && p.entry.entryName === 'kiln_hall',
      );
      assert.ok(prod?.kind === 'structure');
      assert.ok(
        Object.values(prod.structure.bakedMesh.textures).some(
          (t) => t.pbr?.metallicRoughness !== undefined,
        ),
      );
      const glbFile = (
        await exportStructureGltfResolved(
          prod.structure,
          'structure',
          testStructureSource('structure'),
        )
      ).files.find((f) => f.path.endsWith('.glb'));
      assert.ok(glbFile?.kind === 'binary');
      assert.equal((await validator.validateBytes(glbFile.data)).issues.numErrors, 0);
    }

    // 5. Pointed cylinder mirror_x + invalid expression slot/variant rejection
    {
      const cone = compileModelOk(
        baseModel(
          'cylinder tip { at = (2u, 0u, 0u); radius = 3u; radius_top = 0u; height = 4u; sides = 8; axis = x; mirror_x = tip_m; surface = skin.c; }',
          'resource Skin : surface_contract { chart c { layout = box; coverage = opaque; } material = opaque; } surface coat: Skin { material opaque {} texture atlas { background = shade; background_alpha = 255; palette { shade = #333333; base = (#556677, #8899aa, #bbccdd); } chart c { layout = box; fill = base; } } }',
        ),
      );
      const orig = cone.model.scene.nodes['body/root/tip'],
        mir = cone.model.scene.nodes['body/root/tip_m'];
      assert.ok(orig?.kind === 'cylinder' && mir?.kind === 'cylinder');
      assert.deepEqual([orig.radiusTop, mir.origin[0], mir.radius, mir.radiusTop], [0, -6, 0, 3]);

      const exprSurf =
        'resource Skin : surface_contract { chart head { layout = box; coverage = opaque; } chart neutral { layout = flat; coverage = opaque; } material = opaque; } surface coat: Skin { material opaque {} texture atlas { background = shade; background_alpha = 0; palette { shade = #000000; body = (#888888, #aaaaaa, #cccccc); } chart head { layout = box; fill = body; } chart neutral { layout = flat; fill = body; } } }';
      const slotDecl =
        'cube head { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.head; } expression_slot face { at = (-2u, 0u, -2u); size = (4u, 4u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = skin.neutral; }';
      const dummyAttack =
        'motion attack : R { duration = 0.5s; fps = 24; loop = once; rest_relative = true; track root.rotation { key 0s = (0deg, 0deg, 0deg) step; } }';
      for (const [expr, code] of [
        ['expression missing { at 0s = neutral; }', 'asset.invalid-expression-slot'],
        ['expression face { at 0s = typo; }', 'asset.invalid-expression-variant'],
      ] as const) {
        const r = compileDemoModel(
          baseModel(
            slotDecl,
            exprSurf,
            `motion idle : R { duration = 1.0s; fps = 24; loop = loop; rest_relative = true; ${expr} } ${dummyAttack}`,
          ),
        );
        assert.ok(
          !r.ok && r.diagnostics.some((d) => d.code === code || d.message.includes(code)),
          code,
        );
      }
    }
    console.log('pbr, extended primitives, and facial expressions tests ok');
  })(),
);
