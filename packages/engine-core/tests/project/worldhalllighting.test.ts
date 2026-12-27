import { registerTest } from '../support/pending';
import { runHallScene } from '../support/regionalworld';

registerTest(
  runHallScene(`
    const decodeTexel = (tex: THREE.DataTexture, ox: number, oz: number, span: number, range: [number, number], wx: number, wz: number) => {
      const res = tex.image.width as number, cell = span / res;
      const base = (Math.floor((wz - oz) / cell) * res + Math.floor((wx - ox) / cell)) * 4;
      const d = tex.image.data as Uint8Array;
      return d[base + 3]! < 128 ? -Infinity : range[0] + ((d[base]! * 256 + d[base + 1]!) / 65535) * range[1];
    };
        // 2b. Placed buildings stay packed & occluded on GPU.
        {
          const scene = new THREE.Scene();
          const rt = createAshfoxRuntime({ scene, renderer, fetchFn });
          // The atmosphere comes after the buildings stand, as a still of a world does it.
          const world = await mount(rt, { camera: cam, quality: 'high', enableAtmosphere: false, lighting: {maxLights:2, shadowLights:2} });
          const hall = hallBox(world.root), mid = hall.getCenter(new THREE.Vector3()), top = hall.max.y;
          cam.position.set(mid.x + 10, top + 4, mid.z + 10); cam.lookAt(mid.x, top, mid.z);
          await world.streamAround(cam);
          // A change to a resident column is invisible until its frame, even when replies arrive out of order.
          const { RegionalEdits } = await import('./packages/library/sdk/spec/regionalIndex');
          const ticket = { ...world.revision, revision: 1 }, prefix = 'generations/' + ticket.baseDigest + '/';
          const text = new TextDecoder().decode(files.get(prefix + 'index.jsonl'));
          const source = await RegionalEdits.open(ticket.world, ticket.generation, text, files.size, Array.from(files.values()).reduce((n,b)=>n+b.length,0));
          const { createRoomLight } = await import('./packages/library/sdk/three/core/worldInteriorLighting');
          const rooms = createRoomLight(() => []);
          const interior = JSON.parse(text.split(String.fromCharCode(10))[0]).archetypes.find(a => a.interior?.rooms.length).interior;
          const op = interior.rooms.flatMap(r => r.openings).find(o => o.kind === 'window' && o.beyond === 'exterior');
          for (const yaw of [0, Math.PI]) {
            const matrix = new THREE.Matrix4().makeRotationY(yaw);
            const eye = new THREE.Vector3(...op.rect.slice(0,3)).lerp(new THREE.Vector3(...op.rect.slice(3)),0.5)
              .multiplyScalar(1/16).add(new THREE.Vector3(...interior.origin)).applyMatrix4(matrix);
            rooms.setRooms([{id:'home',interior,matrix}],1);
            for (const revealSplit of [0.2,0.8]) {
              op.revealSplit = revealSplit;
              rooms.moveLeaf('home',interior,1);
              rooms.update(scene,eye,0,undefined,new Map(),{minShift:0,maxShift:1},0);
              ok(rooms.ev === Number(revealSplit > 0.5), 'exterior exposure ' + [yaw,revealSplit,rooms.ev]);
            }
          }
          rooms.dispose();
          const leaf = world.shownTiles().find(t => !t.level && t.sections.nav)!;
          const side = Math.sqrt(leaf.sections.height!.length / 2), midCell = side / 2;
          const x = leaf.x * side + midCell, z = leaf.z * side + midCell, cols = [[x,z] as const];
          const keys = source.dependencies(cols), records = keys.map(k => source.tile(k)!);
          const replies = records.map((t,i) => ({ key: keys[i]!, ticket, bytes: files.get(prefix+t.pack.path)!.slice() }));
          const owner = records.findIndex(t => !t.level), nav = records[owner]!.sections.nav!, bytes = replies[owner]!.bytes;
          const hash = async (data: Uint8Array) => 'sha256:' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)), b => b.toString(16).padStart(2,'0')).join('');
          const cell = midCell * side + midCell, before = world.isWalkableAt(x,z);
          bytes[nav.offset + (cell >> 3)] ^= 1 << (cell & 7);
          Object.assign(nav, {sha256: await hash(bytes.subarray(nav.offset, nav.offset + nav.length))});
          Object.assign(records[owner]!.pack, {sha256: await hash(bytes)});
          const prepare = () => world.prepareEdit(ticket, cols, records, replies.reverse());
          const stale = await prepare(), publish = await prepare();
          let refused = false;
          try { stale(); } catch { refused = true; }
          ok(refused && world.isWalkableAt(x,z) === before, 'superseded frame leaves walkability unchanged');
          refused = false;
          try { world.spatial.batch(publish); } catch { refused = true; }
          ok(refused && world.revision.revision === 0, 'a pinned query rejects publication');
          (await prepare())();
          eq(world.spatial.revision, world.revision, 'contacts and draws share a revision');
          eq(world.isWalkableAt(x,z), !before, 'resident navigation changed at frame boundary');
          eq(world.revision.revision, 1, 'exactly one frame published');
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
          world.root.traverse((o) => {
            const extras = ((o as THREE.Mesh).material as THREE.Material | undefined)?.userData;
            if (extras?.ashfoxPane || extras?.ashfoxBackingRoom) glass.push(o as THREE.Mesh);
          });
          ok(glass.length >= 2 && glass.every((m) => !m.castShadow), 'neither pane nor backing casts: ' + glass.map((m) => +m.castShadow));
          // Two halls share a pendant batch. The clustered lanterns see both complete pendants.
          // The indoor source sees only the other pendant.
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
          const skyward = cam.clone();
          skyward.position.set(mid.x, top + 10, mid.z);
          const ground = new Map<THREE.Mesh, number>();
          renderer.renderBufferDirect = function(camera, scene, geometry, material, object, group) {
            if (camera === skyward && object.parent?.name.startsWith('tile_') && material.name !== 'world_water')
              ground.set(object, Math.min(geometry.drawRange.count, geometry.index.count));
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
          skyward.lookAt(mid);
          renderSum(scene, skyward);
          const tiles = [...ground.keys()].sort((a, b) => a.geometry.index!.count - b.geometry.index!.count);
          for (const tile of [tiles[0]!, tiles.at(-1)!]) {
            const count = Math.min(tile.geometry.drawRange.count, tile.geometry.index!.count);
            const box = new THREE.Box3().setFromObject(tile);
            box.getCenter(skyward.position);
            skyward.position.y = box.max.y + 1;
            for (const up of [true, false]) {
              ground.clear();
              skyward.lookAt(skyward.position.clone().add(new THREE.Vector3(0, up ? 1 : -1, 0)));
              renderSum(scene, skyward);
              eq(ground.get(tile), up && tile !== tiles[0] ? 0 : count, 'ground submission follows the current camera');
            }
          }
          for (const slot of [0, 1, 0]) {
            const box = hallBox(world.root, slot), centre = box.getCenter(new THREE.Vector3());
            cam.position.set(centre.x, box.min.y + 6, centre.z);
            cam.lookAt(centre.x, box.min.y, centre.z - 2);
            await world.streamAround(cam);
            world.updateStill(cam); casts.clear(); runs.clear();
            for (let i = 0; i < 8; i++) { world.update(0.1, cam); renderSum(scene, cam); }
            // The other ten lanterns, the walls and the second placement still cast.
            eq([...runs.values()].map(s => shellSize - s.size).sort().join(','), '0,0,0,120', 'lantern exclusions');
            // Three complete copies with 366 housing and 72 flame indices each.
            eq([...casts.values()].map(s => s.size).sort().join(','), '438,438,438', 'pendant shadow coverage');
          }
          eq(sunlight, shellSize, 'sunlight keeps both complete halls');
          renderer.renderBufferDirect = direct;
          renderer.shadowMap.enabled = false;
          // Clear the rain so the cool daylight stays distinct from the warm lamps.
          world.setWeather('clear');
          // Resolve HDR radiance before checking for clipping on the 8-bit canvas.
          renderer.toneMapping = THREE.AgXToneMapping;
          cam.position.set(mid.x, top, mid.z + 114); await world.streamAround(cam);
          const pane = glass.find(m => m.material.userData.ashfoxBackingRoom === 'gallery') as THREE.InstancedMesh;
          // By day the gallery that looks to -x is the cool one; the view ends before the other hall.
          const at = new THREE.Matrix4();
          for (let n = 0; n < pane.count && !(pane.getMatrixAt(n, at), at.elements[0]! < 0); n++);
          const view = new THREE.OrthographicCamera(-10,10,10,-10,0.1,80);
          view.position.set(3,0,0).applyMatrix4(at); view.lookAt(new THREE.Vector3(0,0,0).applyMatrix4(at));
          view.far = 2 * view.position.distanceTo(new THREE.Vector3().applyMatrix4(at)); view.updateProjectionMatrix();
          const [day, night, again] = ['noon','night','noon'].map(stage => {
            world.setTimeStage(stage); world.updateStill(cam);
            const { px } = renderSum(pane, view);
            return [0,2].map(c => Math.max(...px.filter((_,i) => i%4===c)));
          });
          ok(day[1] > day[0] && night[0] > night[1] && night[0] > day[0] && night[0] < 255 &&
            day[0] === again[0] && day[1] === again[1],
            'distant pane ' + [day, night, again]);
          world.dispose(); rt.dispose();
        }
`),
);
