import assert from 'node:assert/strict';
import {
  encodeCanonicalPng,
  evaluateAssetQuality,
  exportProductionProjectResolved,
  expressionSlotPlacement,
  openAssetProject,
  rasterizeTexture,
  type PlaneNode,
} from '../../src';
import { javaPlaneBox, lowerJavaPlaneFace } from '../../src/export/minecraft/javaPlane';
import { lowerCanonicalPlane } from '../../src/export/minecraft/plane';
import { registerTest } from '../support/pending';
import { assertGlbWindingMatchesNormals, windingDecoderReady } from '../support/winding';
import { checkApertures, checkBoundarySchedules, checkClipEnd, checkSharedSweep } from './aperture';
import { compileDemoModel, IDENTITY_FRAME } from './asset/fixture';

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
  ) => Promise<{ issues: { numErrors: number; messages: unknown[] } }>;
};

const makeModelSource = (
  slotBlock: string,
  forward = 'north',
  schedules = 'expression face { at 0s = neutral; at 1.0s..1.2s = blink; at 1.4s..1.8s = screech; }',
): string => `ashfox 1
model main {
  resource R : rig_contract { handedness = right; ${IDENTITY_FRAME} joint root { parent = none; role = root; ${IDENTITY_FRAME} channels = rotation; mirror = none; } joint head { parent = root; role = head; ${IDENTITY_FRAME} channels = rotation; mirror = none; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); ${IDENTITY_FRAME} } bind head { parent_origin = (0u, 10u, 0u); ${IDENTITY_FRAME} } }
  resource Skin : surface_contract { chart skull { layout = box; coverage = opaque; } chart eye_n { layout = flat; coverage = opaque; } chart eye_b { layout = flat; coverage = opaque; } chart eye_s { layout = flat; coverage = opaque; } material = cutout; }
  surface coat: Skin { material = cutout; texture tex { background = bg; background_alpha = 0; palette { bg = #000000; ivory = (#9b9789, #d9d4c2, #f8f2e2); iris = (#1d6c78, #30a0b0, #6bd2e0); shut = (#3a3128, #55483a, #7d6d5c); fierce = (#aa2a10, #ff5522, #ff9966); } chart skull { layout = box; fill = ivory; } chart eye_n { layout = flat; fill = ivory; pattern border { paint = shut; width = 1px; edges = top; } } chart eye_b { layout = flat; fill = shut; } chart eye_s { layout = flat; fill = fierce; } } }
  component Body { requires rig skeleton: R; requires surface skin: Skin; bind bone root to skeleton.root; bind bone head to skeleton.head; geometry { bone root { bone head { cube skull { at = (-4u, 10u, -3.5u); size = (8u, 7u, 7u); surface = skin.skull; } ${slotBlock} } } } }
  motion idle : R { duration = 2.0s; fps = 24; loop = loop; rest_relative = true; track head.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 1s = (0deg, 8deg, 0deg) linear; key 2s = (0deg, 0deg, 0deg) linear; } ${schedules} }
  settings { density = 16; forward = ${forward}; profile = creature; } skeleton = S; motions = [idle]; use b : Body { skeleton = R; skin = coat; }
}`;

const openModel = (result: ReturnType<typeof compileDemoModel>) => {
  assert.ok(
    result.ok && result.products[0]!.kind === 'model',
    result.ok ? '' : JSON.stringify(result.diagnostics),
  );
  const model = result.products[0]!;
  const project = openAssetProject({
    workspace: model.workspace,
    entry: model.entry,
    identity: { id: 'main', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
  });
  assert.ok(project.ok);
  return project.project.document;
};
const compileModel = (src: string) => {
  const res = compileDemoModel(src);
  assert.ok(
    res.ok && res.products[0]!.kind === 'model',
    res.ok ? '' : JSON.stringify(res.diagnostics),
  );
  return res.products[0]!;
};

registerTest(
  (async () => {
    await checkApertures();

    // 1. Expression schedules, duplicate rejection, clip endpoints & paired slots
    {
      const slot = (name: string, y: number) =>
        `expression_slot ${name} { at = (3u, ${y}u, -3.5u); size = (6u, 2u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = skin.eye_n; blink = skin.eye_b; screech = skin.eye_s; }`;
      const src = makeModelSource(
        slot('face', 11.5) + slot('eyes', 13.5),
        'north',
        'expression face { at 0s..0.5s = blink; }\n    expression eyes { at 1s..2s = blink; }',
      );
      const dup = src.replace('expression eyes', 'expression face');
      const failed = compileDemoModel(dup);
      assert.ok(
        !failed.ok &&
          failed.diagnostics.find((d) => d.code === 'asset.duplicate-expression-schedule')?.location
            ?.span?.start.offset === dup.lastIndexOf('expression face'),
      );
      const channels = Object.values(
        Object.values(compileModel(src).model.animations)[0]!.channels,
      );
      const blinkKeys = (name: string) =>
        channels
          .find((c) => c.targetNodeId === `b/root/head/${name}/blink`)
          ?.keys.map((k) => [k.timeSeconds, k.value[0]]);
      assert.deepEqual(blinkKeys('face'), [
        [0, 1],
        [0.5, 0],
        [2, 0],
      ]);
      assert.deepEqual(blinkKeys('eyes'), [
        [0, 0],
        [1, 1],
        [2, 0],
      ]);

      const baseSlot = slot('face', 12);
      await checkBoundarySchedules(
        (key) => makeModelSource(baseSlot, 'north', `expression face { ${key} }`),
        compileDemoModel,
        openModel,
      );
      const sweep = 'at 0.9s..1s = blink via (screech) close 0.1s reopen 0.1s stagger 0s;';
      for (const [sched, before, after] of [
        ['at 0.2s..0.4s = screech; at 1.1s = blink;', 'neutral', 'blink'],
        [sweep, 'screech', 'neutral'],
        [`${sweep} at 1.1s = blink;`, 'screech', 'blink'],
      ] as const) {
        await checkClipEnd(
          openModel(
            compileDemoModel(
              makeModelSource(baseSlot, 'north', `expression face { ${sched} }`)
                .replace('duration = 2.0s', 'duration = 1.1s')
                .replace('key 2s', 'key 1.1s'),
            ),
          ),
          before,
          after,
        );
      }

      const eye = (side: string, blink: boolean) =>
        `bone ${side} { cube socket { at = (${side === 'left' ? 1 : -3}u, 12u, -3.5u); size = (2u, 2u, 1u); surface = skin.socket; } expression_slot eyes { at = (${side === 'left' ? 3 : -1}u, 12u, -3.5u); size = (2u, 2u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = skin.eye_n; screech = skin.eye_s; ${blink ? 'blink = skin.eye_b;' : ''} } }`;
      const paired = (left: boolean, right: boolean) =>
        makeModelSource(
          eye('left', left) + eye('right', right),
          'north',
          'expression eyes { at 0.5s..1s = blink; }',
        )
          .replace(
            'chart skull { layout = box; coverage',
            'chart socket { layout = box; coverage = opaque; } chart skull { layout = box; coverage',
          )
          .replace(
            'chart skull { layout = box; fill',
            'chart socket { layout = box; fill = ivory; } chart skull { layout = box; fill',
          )
          .replace('10u, -3.5u); size = (8u, 7u, 7u)', '10u, -2.5u); size = (8u, 7u, 6u)');
      for (const side of ['left', 'right']) {
        const s = paired(side !== 'left', side !== 'right'),
          f = compileDemoModel(s);
        const errs = !f.ok
          ? f.diagnostics.filter((d) => d.code === 'asset.invalid-expression-variant')
          : [];
        assert.ok(
          errs.length === 1 &&
            errs[0]!.message.includes(`b/root/head/${side}/eyes`) &&
            /blink/.test(errs[0]!.message) &&
            errs[0]!.location?.span?.start.offset === s.indexOf('at 0.5s'),
        );
      }
      await checkSharedSweep(
        openModel(
          compileDemoModel(
            paired(true, true)
              .replace('neutral', 'amber')
              .replace('neutral', 'azure')
              .replace(
                'expression eyes { at 0.5s..1s = blink; }',
                'expression eyes { at 0.12s..0.15s = blink via (screech) close 0.02s reopen 0.02s stagger 0s; at 0.3s..0.4s = blink via (screech) close 0.1s reopen 0.3s stagger 0s; at 0.7s = blink; }',
              ),
          ),
        ),
      );
      const pChannels = Object.values(
        Object.values(compileModel(paired(true, true)).model.animations)[0]!.channels,
      );
      for (const side of ['left', 'right']) {
        const keys = (v: string) =>
          pChannels
            .find((c) => c.targetNodeId === `b/root/head/${side}/eyes/${v}`)
            ?.keys.map((k) => [k.timeSeconds, k.value[0]]);
        assert.deepEqual(keys('blink'), [
          [0, 0],
          [0.5, 1],
          [1, 0],
          [2, 0],
        ]);
        assert.deepEqual(keys('neutral'), [
          [0, 1],
          [0.5, 0],
          [1, 1],
          [2, 1],
        ]);
      }
    }

    // 2. front, lateral_pair (auto & explicit), corner_wrap, transformed skull & invalid enum rejection
    const frontN = compileModel(
      makeModelSource(
        'expression_slot face { placement = front; at = (3u, 12u, -3.5u); size = (6u, 3u); u_axis = (-1u, 0u, 0u); v_axis = (0u, 1u, 0u); neutral = skin.eye_n; blink = skin.eye_b; screech = skin.eye_s; }',
      ),
    ).model.scene.nodes['b/root/head/face/neutral'] as PlaneNode;
    assert.ok(frontN.kind === 'plane' && expressionSlotPlacement(frontN) === 'front');
    assert.deepEqual(frontN.basis?.normal, [0, 0, -1]);

    const latProd = compileModel(
      makeModelSource(
        'expression_slot face { placement = lateral_pair; size = (4u, 3u); neutral = skin.eye_n; blink = skin.eye_b; screech = skin.eye_s; }',
      ),
    );
    const leftN = latProd.model.scene.nodes['b/root/head/face/neutral/left'] as PlaneNode,
      rightN = latProd.model.scene.nodes['b/root/head/face/neutral/right'] as PlaneNode;
    const leftB = latProd.model.scene.nodes['b/root/head/face/blink/left'] as PlaneNode,
      rightB = latProd.model.scene.nodes['b/root/head/face/blink/right'] as PlaneNode;
    assert.ok(
      leftN.kind === 'plane' &&
        rightN.kind === 'plane' &&
        leftB.kind === 'plane' &&
        rightB.kind === 'plane',
    );
    assert.deepEqual(
      [
        expressionSlotPlacement(leftN),
        expressionSlotPlacement(rightN),
        leftN.basis?.normal,
        leftN.basis?.uAxis,
        leftN.basis?.vAxis,
        rightN.basis?.normal,
        rightN.basis?.uAxis,
        rightN.basis?.vAxis,
      ],
      [
        'lateral_pair',
        'lateral_pair',
        [-1, 0, 0],
        [0, 0, 1],
        [0, 1, 0],
        [1, 0, 0],
        [0, 0, -1],
        [0, 1, 0],
      ],
    );
    assert.ok(
      Math.abs(leftN.transform.position[0] - -4.02) < 1e-4 &&
        Math.abs(rightN.transform.position[0] - 4.02) < 1e-4 &&
        Math.abs(leftN.transform.position[1] - 12.0) < 1e-4,
    );
    assert.deepEqual(
      [
        leftN.transform.scale,
        rightN.transform.scale,
        leftB.transform.scale,
        rightB.transform.scale,
      ],
      [
        [1, 1, 1],
        [1, 1, 1],
        [0, 0, 0],
        [0, 0, 0],
      ],
    );
    const animTargets = new Set(
      Object.values(Object.values(latProd.model.animations)[0]!.channels).map(
        (c) => c.targetNodeId,
      ),
    );
    for (const v of ['neutral', 'blink', 'screech'])
      for (const s of ['left', 'right']) assert.ok(animTargets.has(`b/root/head/face/${v}/${s}`));

    const latExp = compileModel(
      makeModelSource(
        'expression_slot face { placement = lateral_pair; at = (-4u, 11.5u, -2.5u); offset = (0u, 1u, 0u); size = (4u, 3u); neutral = skin.eye_n; blink = skin.eye_b; screech = skin.eye_s; }',
      ),
    ).model.scene.nodes;
    const expL = latExp['b/root/head/face/neutral/left'] as PlaneNode,
      expR = latExp['b/root/head/face/neutral/right'] as PlaneNode;
    assert.ok(
      Math.abs(expL.transform.position[0] - -4.02) < 1e-4 &&
        Math.abs(expR.transform.position[0] - 4.02) < 1e-4 &&
        Math.abs(expL.transform.position[1] - 12.5) < 1e-4 &&
        Math.abs(expL.transform.position[2] - -2.5) < 1e-4 &&
        Math.abs(expR.transform.position[2] - 1.5) < 1e-4,
    );

    const cornerProd = compileModel(
      makeModelSource(
        'expression_slot face { placement = corner_wrap; size = (3u, 3u); neutral = skin.eye_n; blink = skin.eye_b; screech = skin.eye_s; }',
      ),
    );
    const cL = cornerProd.model.scene.nodes['b/root/head/face/neutral/left'] as PlaneNode,
      cR = cornerProd.model.scene.nodes['b/root/head/face/neutral/right'] as PlaneNode;
    assert.deepEqual(
      [expressionSlotPlacement(cL), expressionSlotPlacement(cR), cL.basis.normal, cR.basis.normal],
      ['corner_wrap', 'corner_wrap', [0, 0, 1], [0, 0, 1]],
    );
    assert.ok(
      Math.abs(cL.transform.rotation[1] - -135) < 1e-4 &&
        Math.abs(cR.transform.rotation[1] - 135) < 1e-4,
    );
    for (const plane of [cL, cR]) {
      assert.deepEqual(lowerCanonicalPlane(plane).size, [plane.size[0], plane.size[1], 0]);
      const box = javaPlaneBox(plane);
      assert.ok(
        box.from[2] === box.to[2] && lowerJavaPlaneFace(plane, box, 'front')?.direction === 'south',
      );
    }
    assert.equal(
      evaluateAssetQuality({
        model: cornerProd.model,
        telemetry: cornerProd.telemetry,
      }).hardGates.find((g) => g.id === 'no_overhanging_expression_slots')?.passed,
      true,
    );

    for (const prod of [latProd, cornerProd]) {
      const opened = openAssetProject({
        workspace: prod.workspace,
        entry: prod.entry,
        identity: { id: 'main', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
      });
      assert.ok(opened.ok);
      const doc = opened.project.document,
        textures = new Map(Object.values(doc.textures).map((t) => [t.source.key, t]));
      const glb = (
        await exportProductionProjectResolved(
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
        )
      ).files.find((f) => f.path.endsWith('.glb'));
      assert.ok(
        glb?.kind === 'binary' && (await validator.validateBytes(glb.data)).issues.numErrors === 0,
      );
      await windingDecoderReady;
      assert.ok(assertGlbWindingMatchesNormals(glb.data, glb.path) > 0);
    }

    const trNodes = compileModel(
      makeModelSource(
        'expression_slot face { placement = lateral_pair; size = (4u, 3u); neutral = skin.eye_n; blink = skin.eye_b; screech = skin.eye_s; }',
      ).replace(
        'cube skull { at = (-4u, 10u, -3.5u); size = (8u, 7u, 7u); surface = skin.skull; }',
        'cube skull { at = (-4u, 10u, -3.5u); size = (8u, 7u, 7u); offset = (2u, 1u, 0u); inflate = 0.5u; pivot = (0u, 13.5u, 0u); rotate = (0deg, 90deg, 0deg); surface = skin.skull; }',
      ),
    ).model.scene.nodes;
    const trL = trNodes['b/root/head/face/neutral/left'] as PlaneNode,
      trR = trNodes['b/root/head/face/neutral/right'] as PlaneNode;
    assert.ok(
      Math.abs(trL.transform.position[0] - -2.02) < 1e-4 &&
        Math.abs(trR.transform.position[0] - 6.02) < 1e-4 &&
        Math.abs(trL.transform.position[1] - 13.0) < 1e-4,
    );

    for (const bad of ['"lateral_pair"', 'lateral']) {
      assert.equal(
        compileDemoModel(
          makeModelSource(
            `expression_slot face { placement = ${bad}; size = (4u, 3u); neutral = skin.eye_n; }`,
          ),
        ).ok,
        false,
      );
    }
    console.log('expression_slot placement (front | lateral_pair | corner_wrap) tests ok');
  })(),
);
