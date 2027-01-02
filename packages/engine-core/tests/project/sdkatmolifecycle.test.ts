import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { generateRuntimeSdk } from '../../src';
import { testCamera } from '../../../sdk/tests/support/worldatmo';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { parseGlbJson } from '../support/glb';
import { registerTest } from '../support/pending';
import {
  publishedHall,
  REGIONAL_PAGE,
  type RegionalFixture,
} from '../../../sdk/tests/support/regionalworld';

// The published hall world has only one structure archetype with an exterior fragment folder
// (kit.hall); the other archetypes are single-file props (archetypes/<n>_exterior.glb).
const publishedPane = (fixture: RegionalFixture) => {
  const unpacked = gunzipSync(Buffer.from(fixture.gzip, 'base64'));
  const folders = new Set<string>();
  const glbs: Uint8Array[] = [];
  let at = 0;
  for (const [file, size] of fixture.files) {
    const bytes = unpacked.subarray(at, (at += size));
    const match = /^generations\/[^/]+\/archetypes\/([^/]+_exterior)\/(.+)$/.exec(file);
    if (!match) continue;
    folders.add(match[1]!);
    if (folders.size > 1)
      throw new Error(`expected one exterior archetype folder, found ${[...folders].join(', ')}`);
    if (/\.part-\d+\.bin$/.test(match[2]!))
      throw new Error(`published hall exterior file is split into parts: ${file}`);
    if (match[2]!.endsWith('.glb')) glbs.push(bytes);
  }
  for (const bytes of glbs) {
    const pane = parseGlbJson(bytes).materials?.find((m) => m.extras?.ashfoxPane);
    if (pane) return pane;
  }
  throw new Error('published hall exterior has no ashfoxPane material');
};

const run = async (): Promise<void> => {
  const threeTs = generateRuntimeSdk('three', ['world.alpine'])[0]!.content;
  // Keep the spawn ring and its streamed children on a coarser block grid.
  const fixture = await publishedHall({ block: 2 });
  const pane = publishedPane(fixture);
  // Real Chrome WebGL2: regional world runtime intent, remount & GPU teardown.
  const gpu = await runBrowserModule<{ readonly ok: boolean; readonly glErr: number }, unknown>(
    `
    ${threeTs}
    ${THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    export async function run(p: any) {
      const { cams } = p;
      const { fetchFn, transcoder } = await regionalPage(p.fixture);
      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(32, 32, false);
      const gl = renderer.getContext();
      const readFrame = (scene: THREE.Scene, cam: THREE.Camera) => {
        renderer.render(scene, cam);
        const px = new Uint8Array(32 * 32 * 4);
        gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < px.length; i += 4) { r += px[i]!; g += px[i + 1]!; b += px[i + 2]!; }
        return { px, mean: [r / 1024, g / 1024, b / 1024] as const };
      };
      const samePixels = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
      try {
        // Warm Three.js's single renderer-lifetime internal texture before leak baselines.
        {
          const warmScene = new THREE.Scene();
          const warmMesh = new THREE.Mesh(
            new THREE.BoxGeometry(1, 1, 1),
            new THREE.MeshStandardMaterial(),
          );
          warmScene.add(warmMesh);
          renderer.render(warmScene, new THREE.PerspectiveCamera(45, 1, 0.1, 10));
          warmMesh.geometry.dispose();
          warmMesh.material.dispose();
        }

        // A row texture with no GPU copy (disposed, context lost) takes every row, not the one written.
        {
          const rows = new ChannelRows({ revision: 'r', channels: [] }), bound = new THREE.MeshBasicMaterial();
          THREE_V185_MATERIAL_HOOKS.bindChannels(bound, rows.uniform);
          const first = rows.uniform.value;
          first.onUpdate?.(first);
          first.dispose();
          rows.write(1, new Map());
          bound.onBeforeRender(renderer, null!, null!, null!, { userData: {} } as any, null!);
          ok(first.updateRanges.length === 0, 'a dropped row texture uploads whole');
        }

        // A supplied loader must distinguish panes from otherwise identical BLEND props.
        {
          const loader = new GLTFLoader(), scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, renderer, loader });
          const glass = { name: 'world_window_glass', alphaMode: 'BLEND', pbrMetallicRoughness: {
            baseColorFactor: [0.2, 0.6, 1, 0.25], metallicFactor: 0, roughnessFactor: 0.3 } };
          const conflict = { ...glass, extras: { ...p.pane.extras, ashfoxWater: {} } };
          await loader.parseAsync(JSON.stringify({ asset: { version: '2.0' }, materials: [conflict] }), '').then(
            () => ok(false, 'ambiguous pane loaded'), e => ok(String(e).includes('conflicting material capabilities'), 'pane conflict'));
          const ember = { emissiveFactor: [0.16, 0.025, 0] };
          const { parser } = await loader.parseAsync(JSON.stringify({ asset: { version: '2.0' },
            materials: [glass, { ...glass, extras: p.pane.extras },
              ...[undefined, 'world_water'].map(name => ({ ...p.pane, name })), ember, { ...ember, extras: { ashfoxEmissionOnly: { gain: 3 } } }] }), '');
          const [prop, pane, original, twin, coal, fire] = await parser.getDependencies('material');
          ok(original.forceSinglePass && twin.forceSinglePass && !prop.forceSinglePass, 'only panes blend once');
          const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 4);
          cam.position.z = 2;
          const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2, 2).toNonIndexed(), pane);
          scene.background = new THREE.Color(0x808080);
          scene.add(mesh);
          mesh.geometry.addGroup(0, 6, 0); mesh.geometry.addGroup(6, 6, 1);
          mesh.material = [fire, coal];
          const before = readFrame(scene, cam).px;
          const key = new THREE.DirectionalLight(0xffffff, 2);
          key.position.set(0, 0, 1); scene.add(key);
          const after = readFrame(scene, cam).px;
          ok(before[32] > 160 && before[32] === after[32], 'flame keeps its gain under light');
          ok(after[96] > before[96], 'solid embers reflect');
          scene.remove(key); coal.dispose(); fire.dispose();
          mesh.material = original;
          const frame = readFrame(scene, cam);
          mesh.material = twin;
          ok(samePixels(frame.px, readFrame(scene, cam).px), 'pane names have no effect');
          original.dispose(); twin.dispose();
          mesh.material = pane;
          const dark = readFrame(scene, cam);
          scene.add(new THREE.AmbientLight(0xffffff, 4));
          ok(samePixels(dark.px, readFrame(scene, cam).px), 'no diffuse veil');
          ok(dark.mean[0] < dark.mean[2] && dark.mean[2] > 80 && dark.mean[2] < 128, 'tinted transmission');
          mesh.material = prop;
          ok(readFrame(scene, cam).mean[2] > dark.mean[2], 'ordinary glass stays lit');
          mesh.material = pane;
          const sun = new THREE.DirectionalLight(0xffffff, 2);
          sun.position.z = 2; sun.position.y = 0; scene.add(sun);
          ok(readFrame(scene, cam).mean[0] > dark.mean[0], 'dielectric glint');
          scene.remove(sun);
          const colors = new THREE.BufferAttribute(new Float32Array(12 * 4).fill(1), 4);
          mesh.geometry.setAttribute('color', colors);
          pane.vertexColors = true;
          pane.needsUpdate = true;
          ok(samePixels(dark.px, readFrame(scene, cam).px), 'white equals absent COLOR_0');
          const blue = new THREE.Color(0x3366cc), white = new THREE.Color(0xffffff);
          const lamp = new THREE.PointLight(0xffffff, 16);
          lamp.position.set(4, 0, 1);
          scene.add(lamp);
          const lit = readFrame(scene, cam).px;
          for (const left of [true, false]) {
            for (let i = 0; i < colors.count; i++) {
              const c = (i < 6) === left ? blue : white;
              colors.setXYZ(i, c.r, c.g, c.b);
            }
            colors.needsUpdate = true;
            const { px } = readFrame(scene, cam);
            const stained = left ? 32 : 96, clear = 128 - stained;
            ok(samePixels(px.slice(clear, clear + 4), lit.slice(clear, clear + 4)), 'clear region unchanged');
            for (const [i, tint] of blue.toArray().entries()) {
              const expected = 128 * 0.75 * (0.75 + 0.25 * pane.color.toArray()[i] * tint);
              const glint = lit[stained + i] - dark.px[stained + i];
              ok(glint <= 2, 'no point light diffuse veil');
              ok(Math.abs(px[stained + i] - glint - expected) <= 1, 'vertex tint follows the pane');
            }
            scene.add(sun);
            ok(readFrame(scene, cam).px[stained] > px[stained], 'stained dielectric glint');
            scene.remove(sun);
          }
          scene.background = null;
          const alpha = readFrame(scene, cam).px;
          eq(alpha[35], alpha[99], 'stain preserves coverage');
          mesh.geometry.dispose(); prop.dispose(); pane.dispose(); rt.dispose();
        }

        // 2d. Runtime intent of a regional world, remount & GPU teardown.
        {
          renderer.shadowMap.enabled = false;
          const baseTex = renderer.info.memory.textures;
          const baseGeo = renderer.info.memory.geometries;
          const rtScene = new THREE.Scene();
          let requested = false, corrupt = true, reading = 0, peak = 0;
          const { isBrick } = await publishedHalls(fetchFn);
          const bricks: string[] = [];
          const rt = createAshfoxRuntime({ scene: rtScene, renderer, fetchFn: async (url, init) => {
            if (String(url).endsWith('.pack')) requested = true;
            if (!isBrick(url, init)) return fetchFn(url, init);
            const index = bricks.push(String(url));
            peak = Math.max(peak, ++reading);
            const response = await fetchFn(url, init);
            if (index === 1) await new Promise(done => setTimeout(done, 0));
            reading--;
            if (!corrupt) return response;
            const bytes = new Uint8Array(await response.arrayBuffer());
            bytes.fill(0);
            return new Response(bytes);
          } });
          const lens = new THREE.PerspectiveCamera(46, 1, 0.25, 4000);
          // Pass a camera at load only for lens changes and first-frame program readiness.
          const mount = (over: Record<string, unknown>) => {
            lens.position.set(48, 30, 60); lens.lookAt(0, 10, 0); lens.updateMatrixWorld(true);
            return rt.loadWorld('current.json', { transcoder, lighting: { maxLights: 2, shadowLights: 0 }, ...over });
          };
          const lights = () => rtScene.getObjectsByProperty('isPointLight', true).length;
          await mount({ enableAtmosphere: false }).then(
            () => ok(false, 'corrupt brick accepted'),
            e => ok(String(e).includes(bricks[0]!.split('/').pop()!), 'first requested brick fails first'));
          ok(peak > 1 && new Set(bricks).size > 1, 'independent brick packs overlap');
          corrupt = false; bricks.length = 0;
          const unattached = await mount({ camera: lens, enableAtmosphere: false });
          eq(unattached.atmosphere, undefined, 'unattached');
          for (const camSpec of cams) { unattached.setCamera(camSpec); eq(lens.fov, camSpec.fov, 'fov'); }
          for (const tier of ['mobile', 'high', 'mobile'] as const) {
            unattached.setQuality(tier);
            eq(unattached.atmosphere, undefined, 'no atmo');
            const held = lights();
            unattached.setQuality(tier);
            eq(lights(), held, 'the same tier keeps its lights');
          }
          let threw = false;
          try { unattached.setQuality('constructor' as never); } catch (e) { threw = /Invalid quality/.test(String(e)); }
          ok(threw, 'rejects invalid quality');
          unattached.dispose(); unattached.setQuality('high'); unattached.dispose();
          eq(rtScene.children.length, 0, 'dispose empties scene');

          requested = false;
          const draw = renderer.renderBufferDirect;
          let overlap = false, conversionQueued = false;
          renderer.renderBufferDirect = function (...args) {
            if (args[3].name === 'world_sky_lut_bake') {
              overlap ||= requested;
              conversionQueued ||= ['CubemapToCubeUV', 'PMREMGGXConvolution'].every(name =>
                renderer.info.programs!.some(p => p.name === name));
            }
            draw.apply(this, args);
          };
          const read = renderer.readRenderTargetPixels;
          renderer.readRenderTargetPixels = () => { throw new Error('blocking world entry read'); };
          const attached = await mount({ quality: 'mobile' }).finally(() => { renderer.renderBufferDirect = draw; });
          renderer.readRenderTargetPixels = read;
          ok(overlap, 'entry pack reads start before the sky bake');
          ok(conversionQueued, 'cube conversion queued before sky capture');
          const mountedFrame = async (world: typeof attached) => {
            ok(world.stats().readyForView, 'start view published at mount');
            // The lens test left a wider field of view than the authored start.
            await world.streamAround(lens);
            world.update(0.016, lens);
            ok(world.stats().readyForView, 'wide view published before readback');
            return readFrame(rtScene, lens);
          };
          const f1 = await mountedFrame(attached);
          for (const [tier, atmoOn] of [['mobile', true], ['high', true], ['high', false], ['mobile', false]] as const) {
            attached.atmosphere!.setEnabled(atmoOn);
            attached.setQuality(tier);
            eq(attached.atmosphere?.isAttached(), true, 'attached');
            eq(attached.atmosphere?.isActive(), atmoOn, 'atmoOn');
            let waterMeshes = 0;
            rtScene.traverse((o) => {
              const m = o as THREE.Mesh;
              if (!m.isMesh || !(m.material instanceof THREE.ShaderMaterial) || !m.material.uniforms?.uWaterCausticOctaves) return;
              waterMeshes += 1;
              const u = m.material.uniforms;
              eq(u.uRippleMap, undefined, 'no baked rippleMap');
              eq(u.uHasRippleMap, undefined, 'no baked hasRipple');
              eq(u.uWaterCausticOctaves?.value, STOCK_QUALITY[tier].waterCausticOctaves, 'caustics');
            });
            ok(waterMeshes > 0, 'world water bound');
          }
          attached.atmosphere!.detach();
          attached.setQuality('high');
          eq(attached.atmosphere, undefined, 'detached');
          attached.dispose();

          // Remount after dispose reproduces identical frame & tears down cleanly.
          const remounted = await mount({ quality: 'mobile' });
          const f2 = await mountedFrame(remounted);
          ok(samePixels(f1.px, f2.px), 'remounted world renders deterministic frame');
          remounted.dispose();
          renderer.shadowMap.enabled = true;
          const cast = await mount({ camera: lens, quality: 'balanced' });
          rtScene.traverse((o) => {
            const s = (o as THREE.DirectionalLight).isDirectionalLight ? (o as THREE.DirectionalLight).shadow : null;
            if (s) { s.mapSize.set(64, 64); s.map?.dispose(); s.map = null; }
          });
          const ready = new Set(renderer.info.programs);
          cast.update(0, lens); cast.render(lens);
          ok(renderer.info.programs!.every(p => !p.name.startsWith('voxel_') || ready.has(p)),
            'entry draws reuse linked voxel programs');
          await cast.streamAround(lens);
          const surfaces = () => renderer.info.programs!.filter(p => p.name.startsWith('voxel_')).length;
          const linked = surfaces();
          cast.update(0.016, lens);
          const started = renderer.info.programs!.length;
          renderer.render(rtScene, lens);
          eq(renderer.info.programs!.length, started, 'the first frame of a loaded world starts no program');
          cast.render(lens);
          ok(linked > 0, 'surfaces are linked ahead of the frame');
          eq(surfaces(), linked, 'the first frame links no surface again');
          const near = lens.clone(); near.fov -= 10; near.updateProjectionMatrix();
          await cast.updateStill(near, 0); cast.render(near);
          eq(surfaces(), linked, 'a still of another camera links no surface again');
          cast.dispose();
          const host = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshNormalMaterial());
          rtScene.add(host);
          renderer.compile(rtScene, lens);
          const foreign = renderer.properties.get(host.material).currentProgram.program;
          const has = renderer.extensions.has.bind(renderer.extensions);
          renderer.extensions.has = (name) => name === 'KHR_parallel_shader_compile' || has(name);
          const get = gl.getProgramParameter.bind(gl);
          const cancel = new AbortController();
          let held = 0, failed = false, aborting = false;
          const source = gl.shaderSource.bind(gl);
          gl.shaderSource = (shader, text) => source(shader, failed ? text + '\\n#error broken_world_shader' : text);
          const log = gl.getProgramInfoLog.bind(gl);
          const verified = new Set<WebGLProgram>();
          let logs = 0;
          gl.getProgramInfoLog = program => { logs++; return log(program); };
          gl.getProgramParameter = (program, key) => {
            if (key === 0x91b1) {
              if (program === foreign) return ++held > 1;
              if (aborting && !cancel.signal.aborted) { cancel.abort(); return false; }
              return true;
            }
            if (key === gl.LINK_STATUS && !failed && !aborting) {
              ok(!verified.has(program), 'one link check per program');
              verified.add(program);
            }
            return get(program, key);
          };
          const options = { camera: lens, transcoder, enableAtmosphere: false };
          const loading = await rt.loadWorld('current.json', options);
          ok(verified.size > 0 && !verified.has(foreign), 'only world links checked');
          eq(logs, 0, 'no logs for successful links');
          ok(renderer.debug.checkShaderErrors, 'host diagnostics restored');
          const cover = JSON.stringify(loading.shownTiles());
          const reasons: string[] = [];
          loading.onTile(e => { if (e.type === 'failed') reasons.push(e.reason); });
          // A new light makes the arriving tiles link a fresh variant during play.
          const extra = new THREE.DirectionalLight(); rtScene.add(extra);
          failed = true;
          const stats = await loading.streamAround(lens);
          extra.removeFromParent();
          ok(stats.failed && reasons.some(r => r.includes('broken_world_shader')), 'link failure reported');
          eq(JSON.stringify(loading.shownTiles()), cover, 'failed children keep the parent');
          eq(held, 0, 'no wait for host programs');
          loading.dispose();
          ok(logs > 0, 'failed shader log read');
          renderer.extensions.has = name => name !== 'KHR_parallel_shader_compile' && has(name);
          await rt.loadWorld('current.json', options).then(
            () => ok(false, 'broken world appeared'), e => ok(String(e).includes('broken_world_shader'), 'synchronous link failure'));
          renderer.extensions.has = (name) => name === 'KHR_parallel_shader_compile' || has(name);
          failed = false; aborting = true;
          await rt.loadWorld('current.json', { ...options, signal: cancel.signal }).then(
            () => ok(false, 'cancelled world appeared'), e => eq(e.name, 'AbortError', 'cancelled link'));
          host.removeFromParent(); host.geometry.dispose(); host.material.dispose();
          rt.dispose();
          eq(rtScene.children.length, 0, 'remount dispose empties scene');
          eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked textures');
          eq(renderer.info.memory.geometries - baseGeo, 0, 'zero leaked geometries');
        }
        return { ok: true, glErr: gl.getError() };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
  `,
    {
      pane,
      fixture,
      cams: [testCamera(0, { fov: 33 }).camera, testCamera(0, { fov: 70 }).camera],
    },
  );
  assert.equal(gpu.ok, true);
  assert.equal(gpu.glErr, 0, 'zero WebGL2 errors in sdkatmolifecycle');
  console.log('sdkatmolifecycle: real WebGL2 regional mount, remount & GPU teardown verified');
};

registerTest(run());
