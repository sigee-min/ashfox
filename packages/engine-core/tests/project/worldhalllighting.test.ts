import { registerTest } from '../support/pending';
import { runHallScene } from '../../../sdk/tests/support/regionalworld';

registerTest(
  runHallScene(`
    const decodeTexel = (tex: THREE.DataTexture, ox: number, oz: number, span: number, range: [number, number], wx: number, wz: number) => {
      const res = tex.image.width as number, cell = span / res;
      const base = (Math.floor((wz - oz) / cell) * res + Math.floor((wx - ox) / cell)) * 4;
      const d = tex.image.data as Uint8Array;
      return d[base + 3]! < 128 ? -Infinity : range[0] + ((d[base]! * 256 + d[base + 1]!) / 65535) * range[1];
    };
    const spot = (slot: number, x: number, y: number, z: number) =>
      new THREE.Vector3(x, y, z).applyMatrix4(halls[slot].pose).toArray();
        // 2b. Placed buildings stay packed & occluded on GPU.
        {
          const scene = new THREE.Scene();
          renderer.shadowMap.enabled = true;
          // Prewarming builds every surface program; the draws below build the ones the checks read.
          renderer.compile = () => new Set();
          let shell = '', fail = false, transient = false;
          const gate = Promise.withResolvers<void>();
          const rt = createAshfoxRuntime({ scene, renderer, fetchFn: async (url, init) => {
            if (transient && records.some(t => t.pack && String(url).endsWith(t.pack.path))) {
              transient = false;
              throw new Error('tile interrupted');
            }
            if (url === shell) {
              await gate.promise;
              if (fail) throw new Error('hall delivery failed');
            }
            return fetchFn(url, init);
          } });
          // Attach the atmosphere after loading. Pass cameras per view to avoid warming unused programs.
          cam.position.set(48, 30, 60); cam.lookAt(48, 100, 60); cam.updateMatrixWorld();
          const world = await rt.loadWorld('current.json', { camera: cam, transcoder, quality: 'high', enableAtmosphere: false, lighting: {maxLights:2, shadowLights:1} });
          cam.lookAt(0, 10, 0); cam.updateMatrixWorld();
          const now = Date.now;
          Date.now = () => 0;
          transient = true;
          const interrupted = await world.streamAround(cam);
          ok(!interrupted.readyForView && interrupted.lastError?.includes('tile interrupted'), 'tile failure ' + JSON.stringify(interrupted));
          Date.now = now;
          const recovered = await world.streamAround(cam);
          ok(recovered.readyForView && !recovered.failed, 'tile recovered ' + recovered.lastError);
          const hall = hallBox(world.root), mid = hall.getCenter(new THREE.Vector3()), top = hall.max.y;
          cam.position.set(mid.x + 10, top + 4, mid.z + 10); cam.lookAt(mid.x, top, mid.z);
          const prefix = 'generations/' + world.revision.baseDigest + '/';
          const text = new TextDecoder().decode(files.get(prefix + 'index.jsonl'));
          const pendant = JSON.parse(text.split(String.fromCharCode(10))[0]).archetypes.find(a => a.id === 'pendant');
          const glass: THREE.Mesh[] = [];
          world.root.traverse((o) => {
            const extras = ((o as THREE.Mesh).material as THREE.Material | undefined)?.userData;
            if (extras?.ashfoxPane || extras?.ashfoxBackingRoom) glass.push(o as THREE.Mesh);
          });
          ok(glass.length >= 2 && glass.every((m) => !m.castShadow), 'neither pane nor backing casts: ' + glass.map((m) => +m.castShadow));
          const inside = cam.clone(), far = cam.clone();
          inside.position.set(mid.x, hall.min.y + 6, mid.z); far.position.y = top + 160;
          await world.updateStill(far);
          shell = prefix + pendant.files.find(f => f.role === 'exterior.glb').path;
          await world.updateStill(cam);
          ok(world.stats().readyForView, 'prefetch is optional');
          await world.updateStill(inside);
          ok(!world.stats().readyForView, 'pending hall furniture');
          await world.updateStill(far); await world.updateStill(inside);
          fail = true; gate.resolve();
          const failed = await world.streamAround(inside);
          ok(!failed.readyForView && failed.lastError?.includes('hall delivery failed'), 'required hall failure');
          await world.updateStill(far); fail = false;
          const backing = () => {
            let panel: THREE.InstancedMesh | undefined;
            world.root.traverse(o => {
              const m = o as THREE.InstancedMesh;
              if (m.count && m.material?.userData?.ashfoxBackingRoom === 'gallery') panel = m;
            });
            return panel!;
          };
          const band = cam.clone(); band.position.set(mid.x, top + 64, mid.z);
          const cover = () => backing().geometry.getAttribute('color').getW(0);
          await world.streamAround(band);
          const cold = cover();
          ok((await world.streamAround(inside)).readyForView, 'prepared hall recovered');
          await world.updateStill(band);
          ok(cold > 0 && cold < 1 && cold === cover(), 'still window coverage ' + [cold, cover()]);
          await world.updateStill(cam);
          // Submit frames for exposure and rain stats. No sky is baked before the first picture.
          renderer.setSize(1, 1, false);
          const direct = renderer.renderBufferDirect;
          renderer.renderBufferDirect = () => {};
          world.attachAtmosphere(renderer);
          await world.updateStill(inside); world.render(inside);
          const target = world.postStats!.exposureEv;
          await world.updateStill(far); world.render(far);
          const outdoor = world.postStats!.exposureEv;
          world.update(1/30, inside);
          ok(world.render(inside, { cameraCut: true }) && !world.stats().readyForView, 'cut while loading');
          // The unfurnished shell already meters committed light. Its gain can exceed the room's.
          ok(world.postStats!.exposureEv !== target, 'cut waits for the hall');
          await world.streamAround(inside);
          world.update(1/30, inside); world.render(inside);
          ok(world.stats().readyForView && world.postStats!.exposureEv === target, 'first ready exposure');
          inside.position.set(...spot(0, 8, 1.5, 11));
          world.update(1/30, inside); world.render(inside);
          const moving = world.postStats!.exposureEv;
          await world.updateStill(inside); world.render(inside);
          const eave = world.postStats!.exposureEv;
          ok((moving - eave) * (moving - target) < 0, 'ordinary exposure adapts ' + [target, moving, eave]);
          const meta = world.root.userData.worldMeta, state = meta.worldState;
          meta.worldState = { ...state, timeStages: state.timeStages.map(k => ({ ...k, photometry: { ...k.photometry, sunLux: 0 } })) };
          world.setTimeStage('noon'); await world.updateStill(inside); world.render(inside);
          ok(world.postStats!.exposureEv > eave, 'removing sun increases gain under the eave');
          meta.worldState = state; world.setTimeStage('noon');
          inside.position.copy(cam.position);
          world.update(1/30, inside); world.render(inside);
          eq(world.postStats!.exposureEv, outdoor, 'teleport resets exposure');
          world.update(1/30, cam); world.render(cam);
          eq(world.postStats!.exposureEv, outdoor, 'independent outdoor camera');
          world.setWeather('rain');
          world.update(10, cam);
          const u = ((world.weather!.group.getObjectByName('ashfoxWorldWeather_precip') as THREE.Mesh).material as THREE.ShaderMaterial).uniforms;
          const ws = world.weather!.getStats();
          eq(ws.splashesEnabled, true, 'rain splashes enabled');
          ok(ws.visibleSplashes > 0 && ws.visibleParticles <= ws.maxParticles && ws.drawCalls === 2, 'splashes budgeted');
          const range = u.uOcclusionRange!.value as THREE.Vector2;
          const bounds = u.uOcclusionBounds!.value as THREE.Vector4;
          const tex = u.uOcclusionMap!.value as THREE.DataTexture;
          const roof = spot(0, 0, 10.5, 0)[1];
          ok(Math.abs(decodeTexel(tex, bounds.x, bounds.y, 1 / bounds.z, [range.x, range.y], mid.x, mid.z) - roof) < 0.02, 'roof height');
          // Clear the rain so the cool daylight stays distinct from the warm lamps.
          world.setWeather('clear');
          renderer.renderBufferDirect = direct;
          renderer.setSize(64, 64, false);
          // Two halls share a pendant batch. The clustered lanterns see both housings.
          // The indoor source sees only the other pendant.
          world.setTimeStage('night');
          cam.position.set(mid.x, hall.min.y + 6, mid.z); cam.lookAt(mid.x, hall.min.y, mid.z - 2);
          ok((await world.streamAround(cam)).readyForView, 'night view settled');
          await world.updateStill(cam);
          scene.traverse(o => { if (o.isDirectionalLight) o.shadow.mapSize.setScalar(128); });
          const pendants = world.root.getObjectByName(pendant.id)!.children;
          let control=false, drawing=false;
          const voxelDepth = new Set<string>();
          let sunlight = 0;
          const probes = new Map<string, WebGLQuery>();
          const casts = new Map<string, Set<string>>();
          const pose = new THREE.Matrix4();
          const skyward = cam.clone();
          skyward.position.set(mid.x, top + 10, mid.z);
          const ground = new Map<THREE.Mesh, number>();
          // Count ground submissions first, then rasterize both shadow and receiver passes.
          renderer.renderBufferDirect = function(camera, scene, geometry, material, object, group) {
            if (camera === skyward && object.parent?.name.startsWith('tile_') && material.userData.ashfoxWater === undefined)
              ground.set(object, Math.min(geometry.drawRange.count, geometry.index.count));
            if (material.isMeshDepthMaterial && object.castShadow) sunlight++;
            if ((material.isMeshDepthMaterial || material.isMeshDistanceMaterial) &&
                ['voxel_wall', 'voxel_ground'].includes(object.material.name)) {
              eq(material.side, THREE.DoubleSide, 'voxel contact depth');
              voxelDepth.add(object.material.name);
            }
            // Probe both sides of the three-high lantern strip with the scheduled light's distance material.
            if (material.isMeshDistanceMaterial && !geometry.attributes._sky_edge &&
                object.worldToLocal(camera.position.clone()).distanceTo(new THREE.Vector3(7.5,5.25,5.5)) < .01 && !probes.size) {
              const view = new THREE.OrthographicCamera(-.08,.08,.08,-.08,.01,.7);
              const prior = object.modelViewMatrix.clone(), { depthTest, depthWrite } = material;
              material.depthTest = material.depthWrite = false;
              for (const side of [-1,1]) for (const y of [4,5,6]) {
                const point = (z:number) => object.localToWorld(new THREE.Vector3(7.5,y+.5,z));
                view.position.copy(point(5+side*1.4)); view.lookAt(point(5)); view.updateMatrixWorld();
                object.modelViewMatrix.multiplyMatrices(view.matrixWorldInverse,object.matrixWorld);
                const q=gl.createQuery()!; probes.set([side,y].join(),q);
                gl.beginQuery(gl.ANY_SAMPLES_PASSED,q);
                direct.call(renderer,view,scene,geometry,material,object,null);
                gl.endQuery(gl.ANY_SAMPLES_PASSED);
              }
              Object.assign(material, { depthTest, depthWrite });
              object.modelViewMatrix.copy(prior);
            }
            if (material.isMeshDistanceMaterial && pendants.some(m => m.geometry === geometry)) {
              const { start, count } = geometry.drawRange;
              for (let i = 0; i < (object.count ?? 1); i++) {
                pose.identity();
                if (object.isInstancedMesh) object.getMatrixAt(i, pose);
                const origin = pose.premultiply(object.matrixWorld).elements;
                const copy = [camera.position.toArray(), Math.floor(origin[12]), Math.floor(origin[14])].join('/');
                if (!casts.has(copy)) casts.set(copy, new Set());
                for (let j = start; j < Math.min(geometry.index.count, start + count); j++)
                  casts.get(copy).add(geometry.id + '/' + j);
              }
              if(control) return;
            }
            // A software GPU takes seconds to build each surface program: shade only what the crops read.
            if (drawing && (camera !== cam || object.material.name === 'voxel_wall'))
              direct.call(renderer, camera, scene, geometry, material, object, group);
          };
          skyward.lookAt(mid);
          renderer.render(scene, skyward);
          const tiles = [...ground.keys()].filter(t => t.geometry.index!.count).sort((a, b) => a.geometry.index!.count - b.geometry.index!.count);
          // Only a tile of 5120 triangles or more is worth its own test against the camera.
          const [small, large] = [tiles[0]!, tiles.at(-1)!], culled = (t: THREE.Mesh) => t.geometry.index!.count >= 3 * 5120;
          ok(!culled(small) && culled(large), 'ground tiles on both sides of the limit');
          for (const tile of [small, large]) {
            const count = Math.min(tile.geometry.drawRange.count, tile.geometry.index!.count);
            const box = new THREE.Box3().setFromObject(tile);
            box.getCenter(skyward.position);
            skyward.position.y = box.max.y + 1;
            for (const up of [true, false]) {
              ground.clear();
              skyward.lookAt(skyward.position.clone().add(new THREE.Vector3(0, up ? 1 : -1, 0)));
              renderer.render(scene, skyward);
              eq(ground.get(tile), up && tile === large ? 0 : count, 'ground submission follows the current camera');
            }
          }
          drawing=true;
          await world.streamAround(cam.position.toArray());
          // The first pass removes the housings from the distance draw for a self-free reference.
          const hit=world.pickBlock(spot(0,7,3,6),[0,2,0]);
          eq(hit?.state,1,'lit ceiling fixture');
          let reference;
          for (const frame of [0,1,2]) {
            control=frame===0;
            if(frame) ok(world.applyEdits(world.revision,[{...hit,state:frame-1}]).revision,'switch '+frame);
            await world.updateStill(cam); casts.clear();
            const px=renderSum(scene,cam).px;
            const slots=[];
            scene.traverse(o=>{if(o.isPointLight && o.castShadow)slots.push(o.position.toArray().join())});
            const crops=[10,44].map(y=>[...px.slice(y*256+88,y*256+152)].filter((_,i)=>i%4===0));
            const where = 'Three hall ' + world.revision.baseDigest + ' frame ' + frame;
            const owner = spot(0, 7, ...(frame === 1 ? [2.25, 5] : [4.3125, 6])).join();
            eq(slots.join(), owner, where + ' shadow owner');
            const copy = slot => casts.get([owner, ...[0,2].map(i => Math.floor(spot(slot, 7, 0, 6)[i]))].join('/'))?.size ?? 0;
            eq(copy(1), 366, where + ' peer housing');
            eq(copy(0), frame === 1 ? 366 : 0, where + ' own housing');
            if (control) reference = crops;
            else crops.forEach((row,i) => {
              const view = where + (i ? ' wall' : ' floor');
              if (frame === 1) ok(row.some((v,j)=>v < reference[i][j]),view + ' must dim ' + row);
              else eq(row.join(),reference[i].join(),view + ' self-free crop');
            });
          }
          for(let i=0;i<60 && [...probes.values()].some(q=>!gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE));i++) await new Promise(requestAnimationFrame);
          const coverage=[...probes.values()].map(q=>{const cast=gl.getQueryParameter(q,gl.QUERY_RESULT);gl.deleteQuery(q);return Number(cast)});
          eq(coverage.join(), '1,1,1,1,0,1', 'only the declared middle housing is absent from the positive face');
          eq(voxelDepth.size, 2, 'wall and terrain shadow draws');
          ok(sunlight > 0, 'sunlight casts through the day and night cycle');
          const farSplits = [];
          scene.traverse(o => { if (o.isDirectionalLight && o.castShadow) farSplits.push(o.shadow.camera); });
          farSplits.shift();
          let pages = 0;
          renderer.renderBufferDirect = (camera, _, geometry, material) => {
            if (farSplits.includes(camera) && material.isMeshDepthMaterial && geometry.attributes._sky_edge) pages++;
          };
          cam.position.set(0, 30, 12); cam.lookAt(0, 5, 0); await world.streamAround(cam);
          await world.updateStill(cam); renderSum(scene, cam);
          const cell = [-1, Math.ceil(world.heightAt(-1, 0)), 0];
          for (const material of ['terrain.GrassTopSurface', 'structure:bricks']) for (const action of ['place', 'break']) {
            const edit = world.applyEdits(world.revision, [{ facing: 0, state: 0, cell, blockId: action === 'break' ? 0 : world.blockId(material) }]);
            ok('revision' in edit, action + ' terrain edit ' + material);
            ok((await world.streamAround(cam)).readyForView, 'terrain edit published');
            let blocks = 0;
            world.root.traverse(o => {
              if (o.visible && o.isMesh && o.geometry.attributes._sky_edge && o.material.name === 'voxel_wall' && o.castShadow) blocks++;
            });
            eq(blocks, Number(material === 'structure:bricks' && action === 'place'), 'block caster on terrain');
            for (const changed of [true, false]) {
              pages = 0;
              world.update(0, cam); renderSum(scene, cam);
              eq(pages > 0, changed, action + ' static sun pages');
            }
          }
          renderer.renderBufferDirect = direct;
          // Resolve HDR radiance before checking for clipping on the 8-bit canvas.
          renderer.toneMapping = THREE.AgXToneMapping;
          cam.position.set(mid.x, top, mid.z + 114); await world.streamAround(cam);
          // By day the gallery that looks to -x is the cool one; the view ends before the other hall.
          const pane = backing(), at = new THREE.Matrix4();
          for (let n = 0; n < pane.count && !(pane.getMatrixAt(n, at), at.elements[0]! < 0); n++);
          const view = new THREE.OrthographicCamera(-10,10,10,-10,0.1,80);
          view.position.set(3,0,0).applyMatrix4(at); view.lookAt(new THREE.Vector3(0,0,0).applyMatrix4(at));
          view.far = 2 * view.position.distanceTo(new THREE.Vector3().applyMatrix4(at)); view.updateProjectionMatrix();
          const paneAt = async stage => {
            world.setTimeStage(stage); await world.updateStill(cam);
            const { px } = renderSum(pane, view);
            return [0,2].map(c => Math.max(...px.filter((_,i) => i%4===c)));
          };
          const night = await paneAt('night'), day = await paneAt('noon'), again = await paneAt('night');
          ok(day[1] > day[0] && night[0] > night[1] && night[0] > day[0] && night[0] < 255 &&
            night[0] === again[0] && night[1] === again[1],
            'distant pane ' + [night, day, again]);
          world.dispose(); rt.dispose();
        }
`),
);
