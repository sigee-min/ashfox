import assert from 'node:assert/strict';
import { environment } from '../../../library/sdk/spec/ambient';
import { runBrowserModule, THREE_TEST_PRELUDE } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { crowdedHallFixture, REGIONAL_PAGE } from '../support/regionalworld';

// Real Chrome WebGL2: FrontSide rain rasterization, roof occlusion of a regional world,
// explicit precipIntensity 0, shifted parent/rig alignment, load failure, remount & GPU teardown.
const testWeatherFixGpu = async (): Promise<void> => {
  const res = await runBrowserModule<{ ok: boolean; glErr: number }, unknown>(
    `
    import * as THREE from 'three';
    import { WetnessController } from './packages/library/sdk/spec/wetness';
    import { createAshfoxRuntime, createWorldWeatherController } from './packages/library/sdk/three/adapters/v185';
    ${THREE_TEST_PRELUDE}
    ${REGIONAL_PAGE}
    // The box of one hall of the shown tiles, in the space of the scene.
    const hallBox = (root: THREE.Object3D, slot = 0) => {
      const box = new THREE.Box3(), at = new THREE.Matrix4();
      root.updateMatrixWorld(true);
      root.getObjectByName('kit.hall')!.traverse((o) => {
        const mesh = o as THREE.InstancedMesh;
        if (!mesh.isInstancedMesh || !mesh.count) return;
        mesh.geometry.computeBoundingBox();
        mesh.getMatrixAt(slot, at);
        box.union(mesh.geometry.boundingBox!.clone().applyMatrix4(at.premultiply(mesh.matrixWorld)));
      });
      return box;
    };
    const decodeTexel = (tex: THREE.DataTexture, ox: number, oz: number, span: number, range: [number, number], wx: number, wz: number) => {
      const res = tex.image.width as number, cell = span / res;
      const base = (Math.floor((wz - oz) / cell) * res + Math.floor((wx - ox) / cell)) * 4;
      const d = tex.image.data as Uint8Array;
      return d[base + 3]! < 128 ? -Infinity : range[0] + ((d[base]! * 256 + d[base + 1]!) / 65535) * range[1];
    };
    export async function run(p: any) {
      const { fetchFn, transcoder, files } = await regionalPage(p.fixture);
      const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
      renderer.setSize(64, 64, false);
      const gl = renderer.getContext();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
      { const ws = new THREE.Scene(), wb = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()); ws.add(wb); renderer.render(ws, cam); wb.geometry.dispose(); wb.material.dispose(); }
      const baseTex = renderer.info.memory.textures, baseGeo = renderer.info.memory.geometries;
      const renderSum = (scene: THREE.Scene, c: THREE.Camera) => {
        renderer.setClearColor(0x000000, 1); renderer.render(scene, c);
        const px = new Uint8Array(64 * 64 * 4);
        gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
        let lit = 0;
        for (let i = 0; i < px.length; i += 4) if (px[i]! + px[i + 1]! + px[i + 2]! > 0) lit += 1;
        return { lit, px };
      };
      const mount = async (rt: ReturnType<typeof createAshfoxRuntime>, over: Record<string, unknown> = {}) => {
        const world = await rt.loadWorld('current.json', { transcoder, enableAtmosphere: false, lighting: { maxLights: 2, shadowLights: 0 }, ...over });
        cam.position.set(48, 30, 60); cam.lookAt(0, 10, 0); cam.updateMatrixWorld(true);
        await world.streamAround(cam);
        return world;
      };
      try {
        // 2a. FrontSide rain streak winding verified via real WebGL2 rasterization across 3 camera poses.
        {
          const scene = new THREE.Scene();
          const wetness = new WetnessController(); wetness.setWetness({ rainIntensity: 1 });
          const weather = createWorldWeatherController(scene, { wetness, quality: 'high' });
          const poses: [string, [number, number, number], [number, number, number], { x: number; z: number }][] = [
            ['level -Z', [0, 2, 0], [0, 2, -10], { x: 0, z: 0 }],
            ['level +X wind', [0, 2, 0], [10, 2, 0], { x: 4, z: 2 }],
            ['pitched down 35', [0, 6, 0], [0, 0, -8], { x: -2, z: 1 }],
          ];
          for (const [label, pos, look, wind] of poses) {
            cam.position.set(...pos); cam.lookAt(...look); cam.updateMatrixWorld(true);
            weather.update(0.016, 'noon', wind, cam);
            const mesh = weather.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh;
            eq((mesh.material as THREE.ShaderMaterial).side, THREE.FrontSide, 'FrontSide culling enabled');
            const r1 = renderSum(scene, cam);
            const r2 = renderSum(scene, cam);
            ok(r1.lit > 10, label + ' FrontSide rain rasterized pixels: ' + r1.lit);
            ok(r1.px.every((v, i) => v === r2.px[i]), label + ' deterministic rain frame');
          }
          weather.dispose();
        }

        // 2b. Placed buildings stay packed & occluded on GPU.
        {
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, renderer, fetchFn });
          // The atmosphere comes after the buildings stand, as a still of a world does it.
          const world = await mount(rt, { camera: cam, quality: 'high', enableAtmosphere: false, lighting: {maxLights:2, shadowLights:2} });
          const hall = hallBox(world.root), mid = hall.getCenter(new THREE.Vector3()), top = hall.max.y;
          cam.position.set(mid.x + 10, top + 4, mid.z + 10); cam.lookAt(mid.x, top, mid.z);
          await world.streamAround(cam);
          world.attachAtmosphere(renderer, cam);
          world.setWeather('rain');
          world.update(10, cam);
          const u = ((world.weather!.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms;
          const ws = world.weather!.getStats();
          eq(ws.splashesEnabled, true, 'rain splashes enabled');
          ok(ws.visibleSplashes > 0 && ws.visibleParticles <= ws.maxParticles && ws.drawCalls === 2, 'splashes budgeted');
          const range = u.uOcclusionRange!.value as THREE.Vector2;
          const bounds = u.uOcclusionBounds!.value as THREE.Vector4;
          const tex = u.uOcclusionMap!.value as THREE.DataTexture;
          ok(range.x + range.y >= top, 'uOcclusionRange covers the roof');
          ok(Math.abs(decodeTexel(tex, bounds.x, bounds.y, 1 / bounds.z, [range.x, range.y], mid.x, mid.z) - top) < 0.02, 'roof height');
          eq(world.weather!.isOccludedAt(mid.x, top - 1, mid.z), true, 'roof occluded');
          eq(world.weather!.isOccludedAt(mid.x, top + 1, mid.z), false, 'above the roof wet');
          ok(renderSum(scene, cam).lit > 0, 'occluded world rendered');
          const glass: THREE.Mesh[] = [];
          world.root.traverse((o) => { if (/_(pane|backing_)/.test(((o as THREE.Mesh).material as THREE.Material | undefined)?.name ?? '')) glass.push(o as THREE.Mesh); });
          ok(glass.length >= 2 && glass.every((m) => !m.castShadow), 'neither pane nor backing casts: ' + glass.map((m) => +m.castShadow));
          // Two halls share a pendant batch. The clustered lanterns see both complete pendants.
          // The indoor source sees the other copy and its own hood, without the cage or flames.
          renderer.shadowMap.enabled = true;
          world.setTimeStage('night');
          cam.position.set(mid.x, hall.min.y + 6, mid.z); cam.lookAt(mid.x, hall.min.y, mid.z - 2);
          await world.streamAround(cam);
          const pendants = world.root.getObjectByName('library/std/asset/furniture/pendant.ashfox')!.children;
          const shell = world.root.getObjectByName('kit.hall')!.children.find(m => m.castShadow) as THREE.InstancedMesh;
          const shellSize = shell.geometry.index.count;
          const runs = new Map<string, Set<number>>();
          let sunlight = 0;
          const casts = new Map<string, Set<string>>();
          const pose = new THREE.Matrix4(), direct = renderer.renderBufferDirect;
          renderer.renderBufferDirect = function(camera, scene, geometry, material, object, group) {
            const wall = geometry.attributes.position === shell.geometry.attributes.position;
            if (wall && material.isMeshDepthMaterial && object.count === 2)
              sunlight = Math.min(geometry.drawRange.count, shellSize);
            if (material.isMeshDistanceMaterial && (wall || pendants.some(m => m.geometry === geometry))) {
              const { start, count } = geometry.drawRange;
              for (let i = 0; i < (object.count ?? 1); i++) {
                pose.identity();
                if (object.isInstancedMesh) object.getMatrixAt(i, pose);
                const origin = pose.premultiply(object.matrixWorld).elements;
                const copy = [camera.position.toArray(), Math.floor(origin[12]), Math.floor(origin[14])].join('/');
                const ranges = wall ? runs : casts;
                if (!ranges.has(copy)) ranges.set(copy, new Set());
                for (let j = start; j < Math.min(geometry.index.count, start + count); j++)
                  ranges.get(copy).add(wall ? j : geometry.id + '/' + j);
              }
            }
            direct.call(this, camera, scene, geometry, material, object, group);
          };
          for (const slot of [0, 1, 0]) {
            const box = hallBox(world.root, slot), centre = box.getCenter(new THREE.Vector3());
            cam.position.set(centre.x, box.min.y + 6, centre.z);
            cam.lookAt(centre.x, box.min.y, centre.z - 2);
            await world.streamAround(cam);
            casts.clear(); runs.clear();
            for (let i = 0; i < 8; i++) { world.update(0.1, cam); renderSum(scene, cam); }
            // The other ten lanterns, the walls and the second placement still cast.
            eq([...runs.values()].map(s => shellSize - s.size).sort().join(','), '0,0,0,120', 'lantern exclusions');
            // 366 housing indices and two 36-index flames. Only one pair loses 96 cage indices and both flames.
            eq([...casts.values()].map(s => s.size).sort().join(','), '270,438,438,438', 'pendant shadow coverage');
          }
          eq(sunlight, shellSize, 'sunlight keeps both complete halls');
          renderer.renderBufferDirect = direct;
          renderer.shadowMap.enabled = false;
          // The gallery changes from cool daylight to warm lamplight, then back.
          // The active lamps can raise both channels at night.
          cam.position.set(mid.x, top, mid.z + 114); await world.streamAround(cam);
          const pane = glass.find(m => m.material.name.endsWith('_backing_gallery')) as THREE.InstancedMesh;
          const at = new THREE.Matrix4(); pane.getMatrixAt(0, at);
          const view = new THREE.OrthographicCamera(-10,10,10,-10,0.1,80);
          view.position.set(3,0,0).applyMatrix4(at); view.lookAt(new THREE.Vector3(0,0,0).applyMatrix4(at));
          const [day, night, again] = ['noon','night','noon'].map(stage => {
            world.setTimeStage(stage); world.updateStill(cam);
            const { px } = renderSum(pane, view);
            return [0,2].map(c => Math.max(...px.filter((_,i) => i%4===c)));
          });
          ok(day[1] > day[0] && night[0] > night[1] && night[0] > day[0] && night[0] < 200 &&
            day[0] === again[0] && day[1] === again[1],
            'distant pane ' + [day, night, again]);
          world.dispose(); rt.dispose();
        }

        // 2c. Explicit precipIntensity 0 stays silent; omitted legacy activates rain & snowstorm.
        {
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, renderer, fetchFn });
          const world = await mount(rt);
          const meta = world.root.userData.worldMeta;
          meta.worldState = {
            ...meta.worldState,
            weatherPresets: [
              p.clearProfile,
              { preset: 'dry_rain', climates: ['temperate'], fogMultiplier: 1.2, windSpeed: 3, precipIntensity: 0, precipKind: 'rain' },
              { preset: 'dry_snow', climates: ['tundra'], fogMultiplier: 1.2, windSpeed: 2, precipIntensity: 0, precipKind: 'snow' },
              { preset: 'rain', precipKind: 'rain', climates: ['temperate'], fogMultiplier: 1.6, windSpeed: 4 },
              { preset: 'snowstorm', precipKind: 'snow', climates: ['tundra'], fogMultiplier: 1.8, windSpeed: 5 },
            ],
          };
          cam.position.set(14, 4, 14); cam.lookAt(14, 4, 0);
          for (const preset of ['clear', 'dry_rain', 'dry_snow'] as const) {
            world.setWeather(preset); world.update(20, cam);
            eq(world.weather!.getStats().drawCalls, 0, preset + ' draws 0');
            eq(world.weather!.getStats().splashesEnabled, false, preset + ' splashes off');
            eq(world.weather!.getStats().occlusionAllocated, false, preset + ' no occlusion');
          }
          for (const [preset, kind] of [['rain', 'rain'], ['snowstorm', 'snow']] as const) {
            world.setWeather(preset); world.update(25, cam);
            ok(world.weather!.getStats().intensity > 0.9, preset + ' intensity');
            eq(world.weather!.getStats().kind, kind, preset + ' kind');
            ok(renderSum(scene, cam).lit > 0, preset + ' rasterized');
          }
          world.dispose(); rt.dispose();
        }

        // 2d. Camera rig + translated loadWorld({ parent }) alignment + chimney smoke + failure + remount.
        {
          const scene = new THREE.Scene();
          const worldParent = new THREE.Group(); worldParent.position.set(100, 10, -50); scene.add(worldParent);
          const broken = (async (url: string) =>
            new Response(url.endsWith('scene.json') ? 'broken' : files.get(url)!.slice())) as typeof fetch;
          const badRt = createAshfoxRuntime({ scene, renderer, fetchFn: broken });
          let failed = '';
          try { await mount(badRt, { parent: worldParent }); } catch (e) { failed = String(e); }
          ok(/scene\.json is not the bytes/.test(failed), 'corrupt world file failure propagated: ' + failed);
          eq(worldParent.children.length, 0, 'failed world load leaves nothing');
          badRt.dispose();

          const rt = createAshfoxRuntime({ scene, renderer, fetchFn });
          const world = await mount(rt, { parent: worldParent, quality: 'mobile' });
          const hall = hallBox(world.root), mid = hall.getCenter(new THREE.Vector3());
          cam.position.set(mid.x + 10, hall.max.y + 4, mid.z + 10); cam.lookAt(mid);
          await world.streamAround(cam);
          world.update(1, cam);
          const smoke = world.root.getObjectByName('ashfoxWorldParticles')?.getObjectByName('ashfoxWorldParticles_puff_alpha') as THREE.Mesh;
          ok((smoke.geometry as THREE.InstancedBufferGeometry).instanceCount > 0, 'chimney smoke of a placed hall');
          world.setWeather('rain');
          const rig = new THREE.Group(); rig.position.set(mid.x + 6, 32, mid.z + 6);
          const rigCam = new THREE.PerspectiveCamera(60, 1, 0.1, 4000);
          rigCam.position.set(4, 1, 4); rig.add(rigCam); scene.add(rig);
          world.update(10, rigCam);
          const u = ((world.weather!.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms;
          const vol = u.uVolumeOrigin!.value as THREE.Vector3;
          const occB = u.uOcclusionBounds!.value as THREE.Vector4;
          // Both stand around the camera as the parent sees it, not as the scene does.
          const eye = worldParent.worldToLocal(rigCam.getWorldPosition(new THREE.Vector3()));
          ok(Math.abs(vol.x - (eye.x - 15)) < 0.01 && Math.abs(vol.y - (eye.y - 6)) < 0.01 && Math.abs(vol.z - (eye.z - 15)) < 0.01, 'volOrigin');
          ok(Math.abs(occB.x - (eye.x - 16)) < 0.6 && Math.abs(occB.y - (eye.z - 16)) < 0.6, 'occBounds');
          const moved = hallBox(world.root), at = moved.getCenter(new THREE.Vector3());
          eq(world.weather!.isOccludedAt(at.x, moved.max.y - 1, at.z), true, 'shifted roof occluded');
          eq(world.weather!.isOccludedAt(at.x, moved.max.y + 1, at.z), false, 'shifted sky wet');
          ok(renderSum(scene, rigCam).lit > 0, 'shifted world rendered');
          world.dispose();

          // Remount on same parent produces deterministic frame & tears down cleanly.
          const remount = await mount(rt, { parent: worldParent, quality: 'mobile' });
          remount.setWeather('rain'); remount.update(10, rigCam);
          ok(renderSum(scene, rigCam).lit > 0, 'remounted shifted world rendered');
          remount.dispose(); rt.dispose();
        }

        // 2e. Live atmosphere + weather transition agrees on fog/wet reflections & recovers on clear.
        {
          const scene = new THREE.Scene(), rt = createAshfoxRuntime({ scene, renderer, fetchFn });
          const world = await mount(rt, { camera: cam, enableAtmosphere: true });
          const fog = () => (scene.fog as THREE.FogExp2).density, env = () => world.atmosphere!.getWaterEnv();
          world.setWeather('clear'); world.update(1, cam); const [dryFog, dryEnv] = [fog(), env().rainIntensity];
          world.setWeather('rain'); world.update(2, cam); const [rainFog, rainEnv] = [fog(), env().rainIntensity];
          ok(rainFog > dryFog && rainEnv > dryEnv && env().aerial!.uAerialFogDensity.value === rainFog, 'single rain fog');
          world.setWeather('clear'); world.update(3, cam);
          ok(Math.abs(fog() - dryFog) < 1e-6 && env().rainIntensity < rainEnv, 'fog recovered & rain decaying');
          world.update(30, cam); ok(Math.abs(env().rainIntensity - dryEnv) < 1e-3, 'water env rain recovered');
          world.dispose(); rt.dispose();
        }

        eq(renderer.info.memory.textures - baseTex, 0, 'zero leaked GPU textures');
        eq(renderer.info.memory.geometries - baseGeo, 0, 'zero leaked GPU geometries');
        return { ok: true, glErr: gl.getError() };
      } finally {
        renderer.dispose();
        renderer.forceContextLoss();
      }
    }
    `,
    { fixture: await crowdedHallFixture(), clearProfile: environment.profiles.clear },
  );
  assert.equal(res.ok, true);
  assert.equal(res.glErr, 0);
};

const run = async (): Promise<void> => {
  await testWeatherFixGpu();
  console.log('worldweatherfix: occlusion/budget + real WebGL2 FrontSide rain & regional world ok');
};

registerTest(run());
