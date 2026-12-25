import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  LOD_REFERENCE_SCALE_PX,
  LOOK_QUALITY_TIERS,
  projectLodReferenceDistance,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import * as sv from '../../../../packages/library/sdk/spec/sunVisibility/index';
import sunVisVectors from '../../../../packages/library/sdk/spec/sunVisibility/vectors.json';
import { emitSunVisibilityShader } from '../../../../packages/library/sdk/shader-core/sunVisibility/emit';
import {
  configureChunkLod,
  refreshChunkLod,
  releaseLodTransition,
  selectLodTierByProjectedError,
  stepLodTransition,
} from '../../../../packages/library/sdk/three/core/lodTransition';
import { updateChunkLodByBounds } from '../../../../packages/library/sdk/three/core/worldQuery';
import * as THREE from 'three';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { CSM_PAGE, CSM_RENDERER, worldState } from '../support/csm';

const BROWSER_CSM_TIERS = `
${CSM_PAGE}
export function run(arg: { worldState: any }) {
  ${CSM_RENDERER}
  {
    const warmScene = new THREE.Scene(), warmRoot = new THREE.Group();
    warmScene.add(warmRoot);
    const warmBox = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    warmRoot.add(warmBox);
    const warmAtmo = createAshfoxWorldAtmosphere(warmScene, renderer, { quality: 'mobile' });
    warmAtmo.attach(warmRoot, expCam); warmAtmo.setEnabled(true); warmAtmo.update(expCam, 0.1);
    renderer.render(warmScene, expCam);
    warmAtmo.dispose(); warmBox.geometry.dispose(); warmBox.material.dispose();
  }

  const tierResults: Record<string, {
    glErr: number; incompleteZeroShadow: boolean; incompleteLit: boolean;
    completedFullShadow: boolean; reassignedSlot: boolean; activeMapsAfterMove: number; leakedTextures: number;
    sunVisOk: boolean;
  }> = {};
  for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [LookQualityTier, (typeof LOOK_QUALITY_TIERS)[LookQualityTier]][]) {
    const baseTextures = renderer.info.memory.textures;
    const scene = new THREE.Scene(), root = new THREE.Group();
    scene.add(root);
    const camera = new THREE.PerspectiveCamera(46, 64 / 48, 0.25, 500);
    camera.position.set(0, 5, 20); camera.lookAt(0, 0, 0);
    const casters = [0, 1].map((i) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(12, 12, 12), new THREE.MeshStandardMaterial());
      mesh.position.set(i * 2, 3, 20); mesh.castShadow = true; mesh.frustumCulled = false;
      root.add(mesh); return mesh;
    });
    const lighting = createWorldLighting(root, { ...arg.worldState, defaultStage: 'night' }, { quality: tier });
    const atmo = createAshfoxWorldAtmosphere(scene, renderer, { quality: tier });
    let incompleteZeroShadow = true, incompleteLit = true, completedFullShadow = true, reassignedSlot = true, activeMapsAfterMove = 0, sunVisOk = true;
    try {
      atmo.attach(root, camera); atmo.setEnabled(true); atmo.update(camera, 0.1);
      lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      const slots = root.getObjectByName('ashfoxWorldLights')!.children.filter((obj): obj is THREE.PointLight => obj instanceof THREE.PointLight);
      const previouslyShadowed = slots.filter((l) => l.castShadow);
      if (spec.pointShadowFacesPerFrame > 0 && spec.pointShadowFacesPerFrame < 6) {
        incompleteZeroShadow = previouslyShadowed.every((l) => l.shadow.intensity === 0);
        incompleteLit = previouslyShadowed.every((l) => l.intensity > 0);
      }
      for (let frame = 1; frame <= 6; frame++) {
        atmo.update(camera, 1 / 60); lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      }
      completedFullShadow = previouslyShadowed.every((l) => l.shadow.intensity === 1 && !l.shadow.needsUpdate);
      const priorPos = previouslyShadowed.map((l) => l.position.toArray());
      const priorMaps = previouslyShadowed.map((l) => l.shadow.map);
      camera.position.z = 25; camera.lookAt(0, 0, 0); atmo.update(camera, 0.1);
      if (spec.shadowedPointLights > 0) {
        const moved = previouslyShadowed.some(
          (l, i) =>
            l.position.x !== priorPos[i]![0] ||
            l.position.y !== priorPos[i]![1] ||
            l.position.z !== priorPos[i]![2],
        );
        const keptMembershipAndMaps = previouslyShadowed.every(
          (l, i) => l.castShadow && l.visible && l.shadow.map === priorMaps[i],
        );
        reassignedSlot = moved && keptMembershipAndMaps;
      }
      lighting.renderPointShadows(renderer, scene, camera); renderer.render(scene, camera);
      activeMapsAfterMove = slots.filter((l) => l.shadow.map).length;
      if (tier !== 'mobile') {
        const sv = new SunVisibilityPass(tier);
        const depthTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
        depthTex.needsUpdate = true;
        const shaftRt = sv.renderShafts(renderer, camera, depthTex, 64, 48);
        const m = sv.getMetrics();
        sunVisOk = Boolean(shaftRt && m.shaftRenderCount > 0 && m.totalBytes > 0);
        depthTex.dispose();
        sv.dispose();
      }
    } finally {
      atmo.dispose(); lighting.dispose();
      for (const c of casters) { c.geometry.dispose(); c.material.dispose(); }
    }
    tierResults[tier] = {
      glErr: gl.getError(), incompleteZeroShadow, incompleteLit, completedFullShadow,
      reassignedSlot, activeMapsAfterMove, leakedTextures: renderer.info.memory.textures - baseTextures, sunVisOk,
    };
  }
  renderer.dispose();
  return tierResults;
}
`;

registerTest(
  (async () => {
    const results = await runBrowserModule<
      Record<
        LookQualityTier,
        {
          glErr: number;
          incompleteZeroShadow: boolean;
          incompleteLit: boolean;
          completedFullShadow: boolean;
          reassignedSlot: boolean;
          activeMapsAfterMove: number;
          leakedTextures: number;
          sunVisOk: boolean;
        }
      >
    >(BROWSER_CSM_TIERS, { worldState });
    for (const [tier, spec] of Object.entries(LOOK_QUALITY_TIERS) as [
      LookQualityTier,
      (typeof LOOK_QUALITY_TIERS)[LookQualityTier],
    ][]) {
      const r = results[tier];
      assert.deepEqual(
        [
          r.glErr,
          r.incompleteZeroShadow,
          r.incompleteLit,
          r.completedFullShadow,
          r.reassignedSlot,
          r.activeMapsAfterMove,
          r.leakedTextures,
          r.sunVisOk,
        ],
        [0, true, true, true, true, spec.shadowedPointLights, 0, true],
        tier,
      );
    }
    assert.throws(() => sv.validateSunVisibilityConfig({ tier: 'bogus' }));
    assert.throws(() =>
      sv.validateSunVisibilityConfig({ tier: 'high', solarAngularRadiusRad: NaN }),
    );
    assert.equal(sv.compileSunVisibilityIr(undefined, undefined, 'high').tierSpec.blockerTaps, 8);
    const near = (a: number, b: number, label: string) =>
      assert.ok(Math.abs(a - b) < 1e-5, `${label}: ${a} vs ${b}`);
    const V = sunVisVectors;
    for (const p of V.penumbra)
      near(
        sv.computeLinearPenumbraMeters(p.blockerM, p.receiverM, p.angularRadiusRad, p.maxM),
        p.expectedM,
        p.label,
      );
    for (const b of V.bias)
      near(sv.computeCascadeDepthBias(b.texelWidthM, b.depthSpanM), b.expected, b.label);
    for (const u of V.penumbraUv)
      near(
        sv.computeCascadePenumbraUv(
          u.penumbraM,
          u.orthoWidthM,
          u.texelSize,
          u.minTexels,
          u.maxTexels,
        ),
        u.expected,
        u.label,
      );
    for (const c of V.clouds) {
      const { pos: p3, sunDir: s3, wind: wd } = c;
      near(
        sv.computeCloudShadowTransmittance(
          p3 as [number, number, number],
          s3 as [number, number, number],
          c.altM,
          c.cover,
          c.density,
          c.storm,
          c.clockS,
          wd[0]!,
          wd[1]!,
          c.layers,
        ),
        c.expected,
        c.label,
      );
    }
    for (const s of V.shafts) {
      const ph = sv.computeHenyeyGreensteinPhase(s.cosTheta, s.g);
      const [ds, nt] = sv.computeShaftStep(s.sunVis, s.cloudTrans, ph, s.ext, s.stepM, s.viewTrans);
      near(ph, s.phase, s.label);
      near(ds, s.dScatter, s.label);
      near(nt, s.nextTrans, s.label);
    }
    for (const w of V.bilateral)
      near(sv.computeBilateralDepthWeight(w.centerM, w.sampleM, w.sigmaM), w.expected, w.label);
    const sdk = path.resolve(__dirname, '../../../../packages/library/sdk');
    const core = fs.readFileSync(
      path.join(sdk, 'shader-core/sunVisibility/sunVisibility.core.glsl'),
      'utf8',
    );
    for (const [d, rel] of [
      ['glsl', 'three/adapters/v185/shaders/sunVisibility/sunVisibility.glsl'],
    ] as const)
      assert.equal(
        fs.readFileSync(path.join(sdk, rel), 'utf8'),
        emitSunVisibilityShader(core, d),
        rel,
      );
    // Projected-error LOD selection, hysteresis, delayed load hold, residency cap & live/still parity.
    {
      const lod = new THREE.LOD();
      const tiers = [new THREE.Group(), new THREE.Group(), new THREE.Group()];
      const errors = [0, 0.5, 1.0] as const;
      const dists = [0, projectLodReferenceDistance(0.5, 1), projectLodReferenceDistance(1.0, 2)];
      tiers.forEach((t, i) => ((t.visible = i === 0), lod.addLevel(t, dists[i]!, 0.15)));
      const box = { boundsMin: [-1, 0, -1] as const, boundsMax: [1, 2, 1] as const };
      const mkCam = (s: string): THREE.Camera => {
        const [k, a = '0', b = '1', d = '0.25', z = '1'] = s.split(':');
        const c =
          k === 'o'
            ? new THREE.OrthographicCamera(-+a, +a, +a, -+a, 0.25, 1000)
            : new THREE.PerspectiveCamera(+b, 16 / 9, +d, 1000);
        c.position.set(0, 1, k === 'o' ? 50 : +a);
        c.lookAt(0, 1, 0);
        c.zoom = k === 'o' ? +b : +z;
        c.updateProjectionMatrix();
        c.updateMatrixWorld(true);
        return c;
      };
      const sc = new THREE.Group();
      sc.scale.set(2, 1, 1);
      sc.rotation.y = Math.PI * 0.25;
      sc.updateMatrixWorld(true);
      const [h0, h1] = LOOK_QUALITY_TIERS.high.lodPixelErrors;
      const [d1, d2] = [(0.5 * LOD_REFERENCE_SCALE_PX) / h0, (1.0 * LOD_REFERENCE_SCALE_PX) / h1];
      assert.ok(d1 > 40 && d2 > 80 && LOOK_QUALITY_TIERS.ultra.lodPixelErrors[0] <= h0);
      const qm: Record<string, LookQualityTier> = { h: 'high', u: 'ultra', m: 'mobile' };
      const pick = selectLodTierByProjectedError;
      const rows = [
        `p:${1 + d1 * 1.03}:60=0:720:h>0 p:${1 + d1 * 1.12}:60=0:720:h>1 p:${1 + d1 * 0.96}:60=1:720:h>1 p:${1 + d1 * 0.88}:60=1:720:h>0`,
        `p:${1 + d2 * 1.03}:60=1:720:h>1 p:${1 + d2 * 1.12}:60=1:720:h>2 p:${1 + d2 * 0.96}:60=2:720:h>2 p:${1 + d2 * 0.88}:60=2:720:h>1`,
        `p:${1 + d1 * 1.2}:35=1:720:h>0 p:${1 + d1 * 1.2}:60:0.25:2=1:720:h>0 p:${1 + d1 * 1.2}:60=1:1440:h>0 o:120:1=0:720:h>2`,
        `o:120:4=2:720:h>0 o:45:2=0:720:7>0 o:55:2=0:720:7>1 p:${2 + d1 * 1.2}:60=1:720:h:s>0 p:0:60=2:720:h>0 p:1.5:60:1=2:720:h>0`,
        `p:${1 + d1 * 1.2}:60=0:720:h:101>0 p:${1 + d1 * 1.2}:60=1:720:u>0 p:46:60=0:720:m>1`,
      ].flatMap((s) => s.split(' '));
      for (const tok of rows) {
        const [[cs, rest], exp] = [tok.split('>')[0]!.split('='), +tok.split('>')[1]!];
        const [cur, h, q, fl] = rest!.split(':');
        const o = fl === 's' ? sc : null;
        const opt =
          q === '7'
            ? { viewportHeightPx: +h!, pixelErrors: [7.2, 7.2] }
            : {
                viewportHeightPx: +h!,
                quality: qm[q!]!,
                resident: fl === '101' ? [true, false, true] : undefined,
              };
        assert.equal(pick(errors, mkCam(cs!), box, o, +cur!, opt), exp, tok);
      }
      const [far, root] = [mkCam(`p:${1 + d2 * 1.3}:60`), new THREE.Group()];
      const meta = { cx: 0, cz: 0, ...box, heightMin: 0, heightMax: 2, lodErrors: errors };
      const opt = {
        nowMs: 1000,
        forceImmediate: true,
        quality: 'high' as const,
        viewportHeightPx: 720,
      };
      configureChunkLod(lod, box, dists, 0.15, (c, imm) =>
        updateChunkLodByBounds(lod, meta, root, c, { ...opt, forceImmediate: imm }),
      );
      refreshChunkLod(lod, far, true);
      assert.deepEqual(
        [
          tiers.map((t) => +t.visible).join(''),
          updateChunkLodByBounds(lod, meta, root, far, opt)?.current,
        ],
        ['001', 2],
      );
      releaseLodTransition(lod);
      tiers.forEach((t, i) => (t.visible = i === 0));
      const released: number[] = [];
      // Delayed LOD1 keeps LOD0 visible with zero gap until resident.
      const wait = stepLodTransition(lod, 1, [true, false, false], {
        nowMs: 0,
        onRelease: (t) => released.push(t),
      });
      assert.deepEqual(
        [wait.current, tiers[0]!.visible, tiers[1]!.visible, released.length],
        [0, true, false, 0],
      );
      const start = stepLodTransition(lod, 1, [true, true, false], {
        nowMs: 200,
        durationMs: 180,
        minDwellMs: 120,
        onRelease: (t) => released.push(t),
      });
      assert.deepEqual([start.current, start.switching, released.length], [1, true, 0]);
      const bounce = stepLodTransition(lod, 0, [true, true, false], {
        nowMs: 250,
        durationMs: 180,
        minDwellMs: 120,
        onRelease: (t) => released.push(t),
      });
      assert.equal(bounce.current, 1, 'dwell hold blocks 1-frame jump back');
      const settled = stepLodTransition(lod, 1, [true, true, false], {
        nowMs: 420,
        durationMs: 180,
        minDwellMs: 120,
        onRelease: (t) => released.push(t),
      });
      assert.deepEqual(
        [settled.switching, released],
        [false, [0]],
        'superseded tier released once',
      );
      releaseLodTransition(lod);
      // Interrupted-transition matrix: traces 1-3, repeated crossings, pending targets & re-entry.
      const cases = [
        ['loss-dwell', '1@10:011', 1, '010', [0]],
        ['force-jump', '1@150:111 2@170:111! 2@400:111', 2, '001', [0, 1]],
        ['rev-160', '1@150:111 1@160:100 1@340:100', 0, '100', [1]],
        ['rev-340', '1@150:111 1@340:100', 0, '100', [1]],
        [
          'repeat',
          '2@10:100 1@150:111 1@340:111 0@500:111 0@700:111 1@900:111 1@1100:111',
          1,
          '010',
          [0, 1, 0],
        ],
      ] as const;
      for (const [label, seq, expCur, expVis, expRel] of cases) {
        const log: number[] = [];
        tiers.forEach((t, i) => (t.visible = i === 0));
        let last = stepLodTransition(lod, 0, [true, true, true], { nowMs: 0 });
        for (const tok of seq.split(' ')) {
          const [want, now, mask] = tok.split(/[@:!]/);
          const res = [...mask!].map((c) => c === '1');
          last = stepLodTransition(lod, +want!, res, {
            nowMs: +now!,
            forceImmediate: tok.endsWith('!'),
            onRelease: (t) => log.push(t),
          });
          assert.equal(last.target, +want!, `${label} target`);
        }
        const vis = tiers.map((t) => +t.visible).join('');
        assert.deepEqual(
          [last.current, vis, log, last.releasedCount],
          [expCur, expVis, expRel, expRel.length],
          label,
        );
        releaseLodTransition(lod);
      }
      const reLog: number[] = [];
      tiers.forEach((t, i) => (t.visible = i === 0));
      stepLodTransition(lod, 0, [true, true, true], { nowMs: 0 });
      stepLodTransition(lod, 1, [false, true, true], {
        nowMs: 10,
        onRelease: (t) => {
          reLog.push(t);
          assert.equal(tiers.map((x) => +x.visible).join(''), '010');
          stepLodTransition(lod, 1, [false, true, true], {
            nowMs: 10,
            onRelease: (x) => reLog.push(x),
          });
          releaseLodTransition(lod);
        },
      });
      assert.deepEqual(
        [reLog, stepLodTransition(lod, 0, [true, true, true], { nowMs: 20 }).releasedCount],
        [[0], 0],
      );
      releaseLodTransition(lod);
      const all = [true, true, true];
      const step = (want: number, nowMs: number, onRelease?: (t: number) => void, force = true) =>
        stepLodTransition(lod, want, all, { nowMs, forceImmediate: force, onRelease });
      for (const [label, hook, expLog, expCur, expVis, expRel, expSw, expProg] of [
        ['control', () => undefined, [0, 1], 2, '001', 2, 2, 1],
        ['reselect', (cb: (t: number) => void) => step(1, 171, cb), [0, 2], 1, '010', 2, 3, 1],
        ['teardown', () => (releaseLodTransition(lod), undefined), [0], 2, '001', 1, 2, 1],
        ['reinit', () => (releaseLodTransition(lod), step(0, 171)), [0], 0, '100', 0, 0, 1],
        [
          'reinit-active',
          () => {
            releaseLodTransition(lod);
            step(0, 171);
            stepLodTransition(lod, 1, all, { nowMs: 300, durationMs: 100 });
            return stepLodTransition(lod, 1, all, { nowMs: 350, durationMs: 100 });
          },
          [0],
          1,
          '010',
          0,
          1,
          0.5,
        ],
      ] as const) {
        const cbLog: [number, boolean][] = [];
        let nested: ReturnType<typeof stepLodTransition> | undefined;
        tiers.forEach((t, i) => (t.visible = i === 0));
        step(0, 0);
        step(1, 150, undefined, false);
        const onRelease = (t: number) => {
          cbLog.push([t, tiers[t]!.visible]);
          if (t === 0) nested = hook(onRelease);
        };
        const out = step(2, 170, onRelease);
        assert.deepEqual(
          [
            cbLog,
            out.current,
            tiers.map((t) => +t.visible).join(''),
            out.releasedCount,
            out.switches,
            out.progress,
            out.switching,
          ],
          [expLog.map((t) => [t, false]), expCur, expVis, expRel, expSw, expProg, expProg < 1],
          label,
        );
        if (nested) assert.deepEqual(out, nested, `${label} matches nested`);
        if (label === 'reselect') {
          const away: [number, boolean][] = [];
          const next = step(2, 400, (t) => away.push([t, tiers[t]!.visible]));
          assert.deepEqual([away, next.current, next.releasedCount], [[[1, false]], 2, 3]);
        } else if (label === 'teardown') {
          const fresh = step(0, 172, onRelease);
          assert.deepEqual(
            [fresh.current, fresh.switches, fresh.releasedCount, cbLog.length],
            [0, 0, 0, 1],
          );
        } else if (label === 'reinit-active') {
          const readback = stepLodTransition(lod, 1, all, {
            nowMs: 350,
            durationMs: 100,
            onRelease,
          });
          assert.deepEqual([readback, cbLog.length], [out, 1]);
        }
        releaseLodTransition(lod);
      }
    }
    console.log('csmstream: real WebGL2 multi-tier shadows & post verified');
  })(),
);
