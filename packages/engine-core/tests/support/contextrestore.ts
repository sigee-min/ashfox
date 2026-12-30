/**
 * One regional world through two lost and restored GPU contexts, under a night lamp. A suite of its
 * own holds each kind of world: every restore compiles each program anew, and three of them in one
 * file did not fit the file limit of the runner.
 */
import assert from 'node:assert/strict';
import { generateAllRuntimeSdks } from '../../src';
import { runBrowserModule, THREE_TEST_PRELUDE } from './chromeHarness';
import { regionalFixture, REGIONAL_PAGE } from '../../../sdk/tests/support/regionalworld';

export interface RestoredWorld {
  readonly id: string;
  readonly night: boolean;
  /** Whether the atmosphere is switched off while the context is away. */
  readonly detach: boolean;
  /** Whether the restored picture is compared with the one before the loss. */
  readonly compare: boolean;
  /** Draws once, after the restores, one mesh of each kind the restores leave out. */
  readonly rest?: boolean;
}

export const contextRestore = async (world: RestoredWorld): Promise<void> => {
  const began = Date.now();
  const fixture = await regionalFixture();
  const published = (Date.now() - began) / 1000;
  const threeTs = generateAllRuntimeSdks(['world.restore_fx']).three[0]!.content;
  // Point-shadow cubes (active and idle), sun visibility, GI, uploads and disposal.
  const { seconds } = await runBrowserModule<{
    readonly seconds: readonly number[];
  }>(
    `${threeTs}\n${THREE_TEST_PRELUDE}\n${REGIONAL_PAGE}
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    export async function run(p: any) {
      const { id, night, detach, compare, rest } = p.world;
      const seconds: number[] = [];
      let since = performance.now();
      const lap = () => { const now = performance.now(); seconds.push((now - since) / 1000); since = now; };
      const { fetchFn, transcoder } = await regionalPage(p.fixture);
      const S = 32;
      const patch = (px: Uint8Array, [x0, y0]: number[]) => { let a = 0; for (let y = y0! - 1; y <= y0! + 1; y++) for (let x = x0! - 1; x <= x0! + 1; x++) { const i = (y * S + x) * 4; a += px[i]! + px[i + 1]! + px[i + 2]!; } return a / 27; };
      const tex = (rgba: number[]) => { const t = new THREE.DataTexture(new Uint8Array(rgba), 2, 2, THREE.RGBAFormat); return ((t.colorSpace = THREE.SRGBColorSpace), (t.needsUpdate = true), t); };
      const ev = (el: EventTarget, t: string) => new Promise<void>((res) => el.addEventListener(t, (e) => { if (t === 'webglcontextlost') e.preventDefault(); res(); }, { once: true }));
      const r = new THREE.WebGLRenderer({ alpha: false, antialias: false, preserveDrawingBuffer: true }), gl = r.getContext() as WebGL2RenderingContext;
      r.setSize(S, S, false); r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap;
      const snap = () => ({ t: r.info.memory.textures, g: r.info.memory.geometries, p: r.info.programs?.length ?? 0 }), base = snap(), delFns = ['deleteFramebuffer', 'deleteTexture', 'deleteBuffer', 'deleteVertexArray'] as const;
      try {
        const s = new THREE.Scene(), c = new THREE.PerspectiveCamera(50, 1, 0.25, 4000); c.position.set(48, 30, 60); c.lookAt(0, 10, 0);
        const draw = () => { const px = new Uint8Array(S * S * 4); return (r.render(s, c), gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px), px); };
        const rt = createAshfoxRuntime({ scene: s, renderer: r, fetchFn });
        // One lamp light lights the receiver and keeps the shaders, which every restore compiles anew, short.
        const w = await rt.loadWorld('current.json', { camera: c, quality: 'balanced', transcoder, lighting: { maxLights: 1 } });
        await w.streamAround(c);
        // The camera looks down on a floating receiver under a night lamp of the world.
        w.setTimeStage('night');
        // The highest lamp, so that the receiver under it stands clear of the ground.
        const lamp = new THREE.Vector3(...w.getActiveNightLights().map((l: any) => l.position).sort((a: number[], b: number[]) => b[1]! - a[1]!)[0]);
        c.position.set(lamp.x, lamp.y + 4, lamp.z + 5); c.lookAt(lamp.x, lamp.y - 2, lamp.z); c.updateMatrixWorld(true);
        await w.streamAround(rest ? c.position.toArray() : c);
        const x = Math.floor(lamp.x) + 12, z = Math.floor(lamp.z), y = Math.ceil(w.heightAt(x + 0.5, z + 0.5));
        const saved = w.save(), edit = (dy: number) => w.applyEdits(w.revision, [{ facing: 0, state: 0, cell: [x, y + dy, z], blockId: w.blockId('terrain.GrassTopSurface') }]);
        const side = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1).translateX(x + 0.5).translateY(y + 1).translateZ(z + 1.5);
        const published = async () => {
          for (let i = 0; !w.stats().readyForView && !w.stats().voxelProjectionError && i < 240; i++) await new Promise(requestAnimationFrame);
          const view = w.stats();
          ok(view.readyForView, 'column publication ' + (view.voxelProjectionError?.message ?? JSON.stringify(view)));
        };
        const column = () => {
          const px = new Uint8Array(S * S * 4), terrain = new THREE.Scene(); terrain.background = new THREE.Color(0xff00ff);
          w.root.traverseVisible(o => { if (o.material?.name === 'voxel_ground') terrain.children.push(o); });
          r.render(terrain, side); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px);
          return [8, 24].map(row => patch(px, [16, row]));
        };
        // Every restore compiles each program anew, so of the world only its ground is drawn.
        const hidden: any[] = [];
        const isolate = () => w.root.traverse((o: any) => { if (o.parent !== props && o.isMesh && !o.name.startsWith('ashfox') && o.material.name !== 'voxel_ground') { o.visible = false; hidden.push(o); } });
        const props = new THREE.Group(), tP = tex([220,180,140,255,235,200,160,255,210,170,130,255,225,190,150,255]), tL = tex([40,160,50,255,40,160,50,255,40,160,50,255,40,160,50,255]);
        isolate();
        const add = (g: THREE.BufferGeometry, m: THREE.Material, x: number, y: number, z: number, cs = false, rs = false, rx = 0) => { const o = new THREE.Mesh(g, m); o.position.set(lamp.x + x, lamp.y + y, lamp.z + z); o.rotation.x = rx; o.castShadow = cs; o.receiveShadow = rs; props.add(o); };
        add(new THREE.PlaneGeometry(6, 6), new THREE.MeshStandardMaterial({ color: 0xffffff, map: tP, roughness: 0.9 }), 0, -2.5, 0, false, true, -Math.PI / 2);
        add(new THREE.BoxGeometry(0.8, 0.3, 2), new THREE.MeshStandardMaterial({ color: 0x222222 }), 0.9, -1.2, 0, true);
        add(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ map: tL, alphaTest: 0.5, side: THREE.DoubleSide }), -2.2, -1.8, 1);
        add(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xffaa33, emissiveIntensity: 2 }), 0, -2, 2);
        w.root.add(props);
        const releaseTextures = () => { tP.dispose(); tL.dispose(); };
        r.domElement.addEventListener('webglcontextlost', releaseTextures);
        w.setTimeStage(night ? 'night' : 'noon');
        // Screen places of a lit and a shadowed point of the receiver, the leaf and the glow.
        const spots = [[-1.2, -2.5, 0], [1.9, -2.5, 0], [-2.2, -1.8, 1], [0, -1.75, 2]].map(([x, y, z]) => {
          const at = new THREE.Vector3(lamp.x + x!, lamp.y + y!, lamp.z + z!).project(c);
          return [Math.round((at.x * 0.5 + 0.5) * (S - 1)), Math.round((at.y * 0.5 + 0.5) * (S - 1))];
        });
        // Bright lamps can give different readings across the plane even without a shadow.
        const capture = () => {
          const px = draw();
          if (night) eq(s.getObjectByProperty('isPointLight', true)?.shadow.intensity, 1, id + ' complete point shadow');
          return px;
        };
        const still = () => { w.updateStill(c, 1); return capture(); };
        const ref = still(), refP = spots.map((at) => patch(ref, at)); if (night) ok(refP[0]! > refP[1]! + 10, id + ' ref occ ' + refP[0] + ' vs ' + refP[1]);
        w.update(0, c);
        const paused = capture();
        if (night) ok(patch(paused, spots[0]!) > patch(paused, spots[1]!) + 10, id + ' paused occ');
        lap();
        let cSnap: ReturnType<typeof snap> | null = null;
        for (let cyc = 1; cyc <= 3; cyc++) {
          const lost = ev(r.domElement, 'webglcontextlost'), restored = ev(r.domElement, 'webglcontextrestored'), ext = gl.getExtension('WEBGL_lose_context')!;
          // The last loss falls between the still update and its draw.
          if (cyc === 3) w.updateStill(c, 1);
          if (detach) w.atmosphere?.setEnabled(false); ext.loseContext(); await lost;
          const revision = w.revision.revision; if (rest) eq(edit(0).revision?.revision, revision + 1, 'edit during loss');
          await wait(10); ext.restoreContext(); await restored;
          if (rest) {
            eq(edit(1).revision?.revision, revision + 2, 'edit during recovery');
            for (let i = 0; w.stats().loading && i < 240; i++) await new Promise(requestAnimationFrame);
            eq(w.stats().loading, 0, 'replacement published');
            eq(w.revision.revision, revision + 2, 'both edits committed once');
            eq(String(decodeDelta(w.save()).cells.map(e => e.cell)), String([x,y,z,x,y+1,z]), 'saved column');
            eq(w.heightAt(x + 0.5, z + 0.5), y + 2, 'edited height');
            const hit = w.spatial.query({ origin: [x + 0.5, y + 3, z + 0.5], probe: { kind: 'point' }, path: { kind: 'ground', travel: 6 }, layers: ['terrain'], limit: 1 });
            eq(hit.hits[0]?.point[1], y + 2, 'edited collision');
          }
          if (!rest) await wait(10); hidden.length = 0; isolate(); if (detach) w.atmosphere?.setEnabled(true);
          while (gl.getError() !== 0) {} let drawErrs = 0, tdErrs = 0, uploads = 0;
          const oDraw = gl.drawElements.bind(gl), oDel = delFns.map((k) => [k, (gl as any)[k].bind(gl)] as const);
          for (const [k, fn] of oDel) (gl as any)[k] = (...a: any[]) => { const out = fn(...a); if (gl.getError()) tdErrs++; return out; }; gl.drawElements = (...a: any[]) => { const out = oDraw(...a); if (gl.getError()) drawErrs++; return out; };
          const px = cyc === 3 ? capture() : still(); gl.drawElements = oDraw; for (const [k, fn] of oDel) (gl as any)[k] = fn;
          eq(drawErrs, 0, id + ' c' + cyc + ' drawErrs (td=' + tdErrs + ')'); eq(gl.getError(), 0, id + ' c' + cyc + ' postErr');
          const oS2 = gl.texSubImage2D.bind(gl), oS3 = gl.texSubImage3D.bind(gl); gl.texSubImage2D = (...a: any[]) => (uploads++, oS2(...a)); gl.texSubImage3D = (...a: any[]) => (uploads++, oS3(...a));
          const px2 = draw(); gl.texSubImage2D = oS2; gl.texSubImage3D = oS3; eq(uploads, 0, id + ' c' + cyc + ' uploads'); eq(gl.getError(), 0, id + ' c' + cyc + ' nextErr');
          if (compare && cyc < 3) for (const [l, g, e] of [...spots.map((at: number[], i: number) => ['spot ' + i, patch(px, at), refP[i]] as const), ['next', patch(px2, spots[0]!), refP[0]] as const]) ok(Math.abs(g - e!) < 18, id + ' c' + cyc + ' ' + l + ' ' + g + ' vs ' + e);
          if (night) ok(patch(px, spots[0]!) > patch(px, spots[1]!) + 10, id + ' c' + cyc + ' restored occ');
          if (rest) {
            const edited = column();
            eq(w.restore(w.revision, saved).revision?.revision, revision + 3, 'undo both edits');
            ok(!w.stats().readyForView, 'undo still projecting');
            await published();
            column().forEach((value, i) => ok(Math.abs(value - edited[i]) > 1, 'restored cell pixels ' + i + ': ' + value + ' vs ' + edited[i]));
          }
          const cur = snap(); if (!cSnap) cSnap = cur; else if (cyc === 2) { eq(cur.t, cSnap.t, 'c' + cyc + ' textures'); eq(cur.g, cSnap.g, 'c' + cyc + ' geometries'); eq(cur.p, cSnap.p, 'c' + cyc + ' programs'); }
          lap();
        }
        if (rest) {
          // A building of the shared texture arrays, water with its body index and a model placed by instance.
          const drawn = new Set<number>();
          [(o: any) => o.material.name === 'kiln_hall_opaque', (o: any) => o.material.userData.ashfoxWater !== undefined, (o: any) => o.isInstancedMesh && o.count > 0 && o.material.type === 'MeshStandardMaterial'].forEach((kind, i) => {
            const mesh = hidden.find(kind); ok(mesh, 'no mesh of kind ' + i);
            for (let at = mesh; at; at = at.parent) at.visible = true;
            mesh.frustumCulled = false; mesh.onBeforeRender = () => drawn.add(i);
          });
          draw(); eq(gl.getError(), 0, 'restored draw of the rest'); eq(drawn.size, 3, 'kinds drawn after restore');
          lap();
        }
        r.domElement.removeEventListener('webglcontextlost', releaseTextures);
        releaseTextures(); props.traverse((o: any) => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } }); w.dispose(); rt.dispose();
        eq(snap().g, base.g, 'geometries released');
        // Restored sky materials remain live until their links settle, without another draw.
        const released = () => (r.info.programs ?? []).every((pr: any) => String(pr.cacheKey).startsWith('depth,'));
        const deadline = performance.now() + 5000;
        while (!released() && performance.now() < deadline) await new Promise(requestAnimationFrame);
        ok(released(), 'no ashfox programs leaked');
        eq(gl.getError(), 0, 'restored world disposal');
        return { seconds };
      } finally { r.dispose(); r.forceContextLoss(); }
    }`,
    { fixture, world },
  );
  assert.equal(seconds.length, world.rest ? 5 : 4);
  const [first, one, two, three, more] = seconds.map((s) => s.toFixed(1));
  console.log(
    `context restore ${world.id}: publication ${published.toFixed(1)}s, first draw ${first}s,` +
      ` restores ${one}s, ${two}s and ${three}s${more ? `, the rest ${more}s` : ''}`,
  );
};
