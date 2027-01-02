import { registerTest } from '../support/pending';
import { runHallScene } from '../../../sdk/tests/support/regionalworld';
import { UNREAD } from '../../../sdk/tests/support/worldatmo';

registerTest(
  runHallScene(`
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
            weather.update(0.016, [1, 1, 1], wind, cam);
            const mesh = weather.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh;
            eq((mesh.material as THREE.ShaderMaterial).side, THREE.FrontSide, 'FrontSide culling enabled');
            const r1 = renderSum(scene, cam);
            const r2 = renderSum(scene, cam);
            ok(r1.lit > 10, label + ' FrontSide rain rasterized pixels: ' + r1.lit);
            ok(r1.px.every((v, i) => v === r2.px[i]), label + ' deterministic rain frame');
          }
          weather.dispose();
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

          const warnings: string[] = [];
          const rt = createAshfoxRuntime({ scene, renderer, fetchFn, onDiagnostic: d => warnings.push(d.message) });
          const world = await mount(rt, { parent: worldParent, quality: 'mobile', lighting: { shadowLights: 2 } });
          eq(warnings.length, 0, 'mobile without atmosphere has no shadow slots');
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
          const from = world.root.worldToLocal(at.clone().setY(moved.max.y + 1));
          const roof = world.pickBlock(from.toArray(), [0, -32, 0])!.cell[1] + 1;
          const height = world.root.localToWorld(from.setY(roof)).y;
          eq(world.weather!.isOccludedAt(at.x, height - 1, at.z), true, 'shifted roof occluded');
          eq(world.weather!.isOccludedAt(at.x, height + 1, at.z), false, 'shifted sky wet');
          ok(renderSum(scene, rigCam).lit > 0, 'shifted world rendered');
          world.dispose();

          // Remount on same parent produces deterministic frame & tears down cleanly.
          const remount = await mount(rt, { parent: worldParent, lighting: { shadowLights: 1 } });
          ok(warnings.length === 1 && warnings[0].includes('point') && !warnings[0].includes('sun'), 'point only');
          remount.setWeather('rain'); remount.update(10, rigCam);
          ok(renderSum(scene, rigCam).lit > 0, 'remounted shifted world rendered');
          remount.dispose(); rt.dispose();
        }

        // 2e. Live atmosphere + weather transition agrees on fog/wet reflections & recovers on clear.
        {
          ${UNREAD}
          // No check in this block reads rendered pixels or baked IBL; keep linking and submitting every draw.
          const unread = unreadDraws(renderer);
          unread(/^/);
          const warnings: string[] = [], scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, renderer, fetchFn, onDiagnostic: d => warnings.push(d.message) });
          const world = await mount(rt, { camera: cam, enableAtmosphere: true });
          world.attachAtmosphere(renderer, cam);
          ok(warnings[0]?.includes('sun') && !warnings[0].includes('point') &&
            warnings[0].includes('renderer.shadowMap.enabled = true'), 'sun only');
          const fog = () => (scene.fog as THREE.FogExp2).density, env = () => world.atmosphere!.getWaterEnv();
          world.setWeather('clear'); world.update(1, cam); const [dryFog, dryEnv] = [fog(), env().rainIntensity];
          world.setWeather('rain'); world.update(2, cam); const [rainFog, rainEnv] = [fog(), env().rainIntensity];
          ok(rainFog > dryFog && rainEnv > dryEnv && env().aerial!.uAerialFogDensity.value === rainFog, 'single rain fog');
          world.setWeather('clear'); world.update(3, cam);
          ok(Math.abs(fog() - dryFog) < 1e-6 && env().rainIntensity < rainEnv, 'fog recovered & rain decaying');
          world.update(30, cam); ok(Math.abs(env().rainIntensity - dryEnv) < 1e-3, 'water env rain recovered');
          eq(warnings.length, 1, 'one warning per attachment');
          eq(renderer.shadowMap.enabled, false, 'host owns shadows');
          world.dispose(); rt.dispose();
          unread();
        }
`),
);
