import assert from 'node:assert/strict';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
} from '../../../engine-core/src';
import { closedHalves } from '../../../engine-core/src/compiler/structure/mesh/occluder';
import { resolveGridState } from '../../../engine-core/src/compiler/structure/tiles';
import { LIGHT_SOLID } from '../../../engine-core/src/lighting/voxelLight';
import {
  decodePrimitive,
  parseGlb,
  readAccessorBytes,
} from '../../../engine-core/tests/support/glb';
import { testStructureCatalog } from '../../../engine-core/tests/support/look';
import { runBrowserModule } from '../../../engine-core/tests/support/chromeHarness';
import { registerTest } from '../../../engine-core/tests/support/pending';

/** A ring of roof stairs, `inset` blocks in from the walls, each rising toward the middle. */
const ring = (inset: number): string => {
  const [a, b, y] = [1 + inset, 9 - inset, 4 + inset];
  return [
    ['south', a, a, b, a],
    ['north', a, b, b, b],
    ['east', a, a + 1, a, b - 1],
    ['west', b, a + 1, b, b - 1],
  ]
    .map(
      ([side, x0, z0, x1, z1]) =>
        `box { from = (${x0}b, ${y}b, ${z0}b); to = (${x1}b, ${y}b, ${z1}b); block = ${side}; }`,
    )
    .join('\n');
};
const stair = (side: string) => `${side} = oak_stairs(facing = ${side}, half = bottom);`;
const PALETTE = {
  wall: 'stone_bricks',
  lamp: 'glowstone',
  glass: 'glass',
  open: 'oak_door(facing = north, half = lower, hinge = left, open = true)',
  top: 'oak_door(facing = north, half = upper, hinge = left, open = true)',
};
/** A sealed room with one lamp under a stair roof; `extra` changes it. */
const room = (extra: string) => {
  const body = `
  box { from = (0b, 0b, 0b); to = (10b, 0b, 10b); block = wall; }
  box { from = (1b, 1b, 1b); to = (9b, 3b, 1b); block = wall; }
  box { from = (1b, 1b, 9b); to = (9b, 3b, 9b); block = wall; }
  box { from = (1b, 1b, 2b); to = (1b, 3b, 8b); block = wall; }
  box { from = (9b, 1b, 2b); to = (9b, 3b, 8b); block = wall; }
  ${[0, 1, 2, 3].map(ring).join('\n')}
  set { at = (5b, 8b, 5b); block = wall; }
  set { at = (5b, 2b, 5b); block = lamp; }
  ${extra}`;
  const used = Object.entries(PALETTE)
    .filter(([key]) => body.includes(`block = ${key};`))
    .map(([key, block]) => `${key} = ${block};`);
  const stairs = ['south', 'north', 'east', 'west'].map(stair);
  return `ashfox 1\nstructure lamp_room { size = (11b, 9b, 11b);
  palette { ${[...used, ...stairs].join(' ')} } ${body} }`;
};

const build = (source: string): Uint8Array => {
  const units = new Map([['room.ashfox', parseStructureSource(source, 'room.ashfox')]]);
  const made = compileStructureUnits(testStructureCatalog, 'room.ashfox', units, {}, (_o, s) => s);
  return buildStructureGlbBytes(made, { includeLods: false });
};

interface Vertex {
  readonly at: readonly number[];
  readonly normal: readonly number[];
  readonly block: number;
  readonly sky: number;
}

const verticesOf = (glb: Uint8Array): Vertex[] => {
  const { doc, bin } = parseGlb(glb);
  return doc.nodes.flatMap((node) =>
    (node.mesh === undefined ? [] : doc.meshes[node.mesh]!.primitives).flatMap((primitive, at) => {
      const { positions, normals } = decodePrimitive(doc, bin, node, at);
      const sky = readAccessorBytes(doc, bin, primitive.attributes._SKY_EDGE!);
      const light = readAccessorBytes(doc, bin, primitive.attributes._LIGHT_ST!);
      return Array.from({ length: positions.length / 3 }, (_, i) => ({
        at: [...positions.subarray(i * 3, i * 3 + 3)],
        normal: [...normals.subarray(i * 3, i * 3 + 3)],
        sky: sky[i * 4]! + 256 * sky[i * 4 + 1]!,
        block: light[i * 4 + 1]!,
      }));
    }),
  );
};

/** Past the walls, on their outer face or on top of the roof. */
const outside = ({ at: [x, y, z], normal: [nx, ny, nz] }: Vertex): boolean =>
  [x!, z!].some((v, i) => Math.abs(v) > 4.6 || (Math.abs(v) > 4.4 && v * [nx!, nz!][i]! > 0.5)) ||
  (ny! > 0.5 && y! > 4.2);

const OCCLUDERS: readonly (readonly [string, boolean, string])[] = [
  ['a sealed room', false, 'box { from = (2b, 4b, 2b); to = (8b, 4b, 8b); block = wall; }'],
  ['a window', true, 'set { at = (5b, 2b, 1b); block = glass; }'],
  [
    'an open door',
    true,
    'set { at = (5b, 1b, 1b); block = open; } set { at = (5b, 2b, 1b); block = top; }',
  ],
];

const run = async (): Promise<void> => {
  // Half a cell at a time: an opaque slab fills its half, a cut-out one holds it and stops nothing.
  const block = { block: 'oak_slab', properties: { type: 'bottom' } };
  const slab = resolveGridState(testStructureCatalog.blocks, block);
  const cut = { ...slab, descriptor: { ...slab.descriptor, layer: 'cutout' as const } };
  const halves = (closed: number) => [
    { holds: true, closed },
    { holds: false, closed: 0 },
  ];
  assert.deepEqual(closedHalves(slab), halves(LIGHT_SOLID), 'an opaque slab');
  assert.deepEqual(closedHalves(cut), halves(0), 'a cut-out slab');
  for (const width of [3, 14])
    for (const pad of [0, 1])
      for (const face of [0, 1, 4, 5]) {
        const [axis, sign, depth] = [face >> 1, face % 2 ? 1 : -1, 2 + pad] as const;
        const point = (x: number, y: number, z: number) =>
          '(' + (axis ? [x, y, z] : [z, y, x]).map((v) => v + 'b').join(',') + ')';
        const wall = sign > 0 ? 0 : depth - 1;
        const start = Number(width === 14);
        const vertices = verticesOf(
          build(`ashfox 1
      structure porch { size = ${point(width, 3, depth)}; palette { rock = stone_bricks; }
      box { from = ${point(0, 0, wall)}; to = ${point(width - 1, 2, wall)}; block = rock; }
      box { from = ${point(start, 2, wall + sign)}; to = ${point(width - 1, 2, wall + sign)}; block = rock; } }`),
        );
        const front = vertices.filter((v) => v.normal[axis] === sign && v.at[1]! < 1.9);
        assert.ok(front.length);
        for (const v of front) {
          const x = v.at[2 - axis]! + width / 2;
          if (Math.abs(x - start) < 0.01 && start) continue;
          assert.equal(v.sky, x < start ? 65535 : 224);
        }
      }
  for (const [name, escapes, extra] of OCCLUDERS) {
    const vertices = verticesOf(build(room(extra)));
    assert.ok(
      vertices.some((v) => !outside(v) && v.block > 0),
      `${name} is dark inside`,
    );
    if (!escapes)
      assert.ok(
        vertices
          .filter((v) => !outside(v) && v.at[1]! > 1.1 && v.at[1]! < 3.9)
          .every((v) => !v.sky),
      );
    const lit = vertices.filter((v) => outside(v) && v.block > 0);
    assert.equal(lit.length > 0, escapes, `${name}: ${lit.length} lit outside`);
  }
  const pixels = await runBrowserModule(`
    import * as T from 'three';
    import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
    import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
    import './packages/library/sdk/three/adapters/v185';
    import { RegionalResidency } from './packages/library/sdk/three/core/regionalResidency';
    import { createRegionalDraw, createRegionalModels } from './packages/library/sdk/three/core/regionalDraw';
    import { createWorldLighting } from './packages/library/sdk/three/core/worldLights';
    import { regionalFixtures } from './packages/library/sdk/three/core/regionalFixtures';
    export async function run() {
      // The second glowing block on each facade has no switch.
      const geometry = mergeGeometries([0,1].map(x=>new T.BoxGeometry(.8,.8,.8).translate(x,0,0)));
      const bulbs = new T.Mesh(geometry,new T.MeshStandardMaterial({emissive:0xffffff}));
      const backing = new T.Mesh(new T.BoxGeometry(.8,.8,.8),new T.MeshStandardMaterial({name:'renamed',userData:{ashfoxBackingRoom:'r'}}));
      backing.userData.ashfoxRole = 'window_backing';
      backing.position.y = 3;
      const bytes = await new GLTFExporter().parseAsync(new T.Group().add(bulbs,backing), {binary:true});
      const id = 'bulb', noop = ()=>{};
      const header = {blockMeters:1,arrays:{},archetypes:[{id:'room',pivot:[0,0],
        bounds:{min:[-1,-1,-1],max:[2,4,1]},files:[{role:'exterior.glb',bytes:bytes.byteLength}],
        targets:[{key:id,role:'exterior',faces:[[0,0,0,36]],exclude:[],joints:[]}],
        lights:[{id,appearance:{id:'interior',weight:1,halo:true},sourceKind:'building',room:'r',position:[1.5,3.5,1.5],radius:6,color:'#ffffff',intensity:6,members:[{id,target:0}]}],
        interior:{origin:[0,1,0],rooms:[{id:'r',clear:[0,16,0,64,80,64],
          openings:[{kind:'window',transmits:true,beyond:'exterior',clearArea:256,outward:[0,0,1]}],
          emitters:[{id,at:[24,40,24],defaultOn:false}]}]}}]};
      const residency = new RegionalResidency(2 * bytes.byteLength);
      let fail = true;
      const file = () => { if (fail) throw Error('lost'); return new Uint8Array(bytes); };
      const models = createRegionalModels({residency,index:{header},file},
        {release:noop,layers:noop},(_,err)=>{throw err},new AbortController().signal,noop,noop);
      const owner = new AbortController();
      for (const role of ['exterior','interior']) {
        const part = {id:role+'/0/0/0',layers:[],file:{bytes:bytes.byteLength}};
        const load = () => models.fragment(0,part,owner.signal);
        fail = true;
        await load().then(()=>{throw Error('missing failure')},e=>{if(e.message!=='lost')throw e});
        fail = false;
        await load();
      }
      if (residency.bytes!==2*bytes.byteLength) throw Error('fragment charge');
      owner.abort();
      if (residency.bytes!==0) throw Error('fragment release');
      await models.load(0);
      const root = new T.Scene(), renderer = new T.WebGLRenderer();
      const draw = createRegionalDraw({root,design:(_,base)=>base,atmosphere:noop,bindFlora:noop,
        pomOptions:()=>({quality:'mobile'}),uniformsOf:noop,compile:noop},header,models.models);
      const placements = [0,2].map(x=>({id:String(x),archetype:0,x,y:0,z:0,turn:0}));
      const tile = {root:new T.Group(),tile:{level:0},meshes:[],placements,plants:[]};
      const camera = new T.OrthographicCamera(-.5,3.5,.5,-.5,.1,10);
      camera.position.z = 2;
      const target = new T.WebGLRenderTarget(4,1), bytesOut = new Uint8Array(16);
      renderer.setRenderTarget(target);
      const pool = createWorldLighting(new T.Group(), undefined, {maxLights:0});
      const frames = [null,'0','2','0','0',null,null].map((owner,frame)=>{
        if (frame===0 || frame===4 || frame===6) {
          if (frame===4) placements.reverse();
          draw.show(tile,true);
          draw.flush();
        }
        const active = regionalFixtures(header,placements,new Map(owner ? [[owner+'/bulb',true]] : []),()=>false);
        pool.setLights(active); pool.update(camera,0); draw.lightWindows(pool.rooms.windows);
        renderer.render(root,camera);
        renderer.readRenderTargetPixels(target,0,0,4,1,bytesOut);
        return [renderer.info.render.calls,...[0,4,8,12].map(i=>bytesOut[i])];
      });
      const design = header.archetypes[0], lamp = design.lights[0], room = design.interior.rooms[0];
      camera.position.y = 5;
      renderer.setRenderTarget(target);
      // Both turns, elevated placements, switched, unswitched, clustered and replaced.
      for (const p of placements) { p.turn = p.x+1; p.y = 4; }
      for (const [mode,expected] of [
        ['switch',[16,0]], ['replace',[0,0]], ['plain',[16,16]],
        ['cluster',[16,16]], ['day',[16,16]], ['night',[16,16]], ['absent',[0,0]],
      ]) {
        if (mode==='replace') placements[0] = {...placements[0],id:'new'};
        if (mode==='plain') room.emitters = [];
        if (mode==='cluster') lamp.members.push({id:'other',target:1});
        if (mode==='absent') design.lights = [];
        placements.reverse();
        draw.show(tile,true);
        draw.flush();
        const active = regionalFixtures(header,placements,new Map([['0/bulb',true]]),()=>false);
        pool.setLights(active);
        pool.setSchedule({emissionLevel:mode==='day'?0:1});
        pool.update(camera,0); draw.lightWindows(pool.rooms.windows);
        if (mode==='day' || mode==='night') {
          camera.position.y = 2;
          renderer.render(root,camera);
          renderer.readRenderTargetPixels(target,0,0,4,1,bytesOut);
          if (bytesOut[0] !== 255) throw Error(mode+' surface '+bytesOut[0]);
          camera.position.y = 5;
        }
        renderer.render(root,camera);
        renderer.readRenderTargetPixels(target,0,0,4,1,bytesOut);
        const actual = [bytesOut[0],bytesOut[8]];
        if (String(actual)!==String(expected)) throw Error(mode+' backing '+actual+' expected '+expected);
      }
      pool.dispose();
      draw.dispose(); models.dispose(); target.dispose(); renderer.dispose();
      return frames;
    }`);
  const left = [1, 255, 255, 0, 255];
  const off = [1, 0, 255, 0, 255];
  assert.deepEqual(pixels, [off, left, [1, 0, 255, 255, 255], left, left, off, off]);
};

registerTest(run());
