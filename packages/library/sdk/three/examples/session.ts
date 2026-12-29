// One session owns one world, its inventory and one in-memory save slot.
import * as THREE from 'three';
import {
  createAshfoxRuntime,
  type AshfoxRegionalWorldHandle,
  type AshfoxUi,
} from '../adapters/v185';

// Independent examples for hosts that need routed input or multi-slot transactions.
export { PlayerInput } from './gameplay/view/input';
export { InputFocus } from './ux/focus';
export { TextEntry } from './ux/feedback/entry';
export { Feedback } from './ux/feedback';
export { ContainerPair, CraftQueue, HoldSelector, type CraftCommand } from './ux/workflows';

type Point = readonly [number, number, number];
type Block = NonNullable<ReturnType<AshfoxRegionalWorldHandle['pickBlock']>>;
interface Harbor {
  chest: string;
  sites: { eye: Point; cell: Point; facing: number }[];
  panels: Point[];
  bag: number;
  art: { ribbon: string };
}

class Stores {
  site = 0;
  bag: number;
  contents = new Map<string, number>();
  slot?: { bytes: Uint8Array; bag: number; contents: Map<string, number> };
  readonly id: number;
  constructor(
    readonly world: AshfoxRegionalWorldHandle,
    readonly data: Harbor,
  ) {
    const id = world.blockId(data.chest);
    if (!id) throw new Error('Unknown chest block: ' + data.chest);
    this.id = id;
    this.bag = data.bag;
  }
  get view() {
    return this.data.sites[this.site]!;
  }
  pick() {
    const [x, y, z] = this.view.cell;
    return this.world.pickBlock([x + 0.5, y + 0.95, z + 0.5], [0, -1.95, 0]);
  }
  door() {
    const edits: Block[] = [];
    for (const cell of this.data.panels) {
      const [x, y, z] = cell;
      // Trace across the doorway and along the wall for the swung panel.
      const hit =
        this.world.pickBlock([x + 0.5, y + 0.5, z + 0.999], [0, 0, -0.998]) ??
        this.world.pickBlock([x + 0.999, y + 0.5, z + 0.5], [-0.998, 0, 0]);
      if (!hit || String(hit.cell) !== String(cell)) return 'Door unavailable';
      edits.push({ ...hit, state: hit.state ^ 1 });
    }
    return this.write(edits, 'Door changed');
  }
  write(edits: Block[], message: string) {
    const result = this.world.applyEdits(this.world.revision, edits);
    return 'failure' in result ? 'Edit refused' : message;
  }
  act(key: string) {
    const { world, contents } = this;
    if (key === 'KeyS') {
      this.slot = {
        bytes: world.save(),
        bag: this.bag,
        contents: new Map(contents),
      };
      return 'Saved';
    }
    if (key === 'KeyL') {
      const save = this.slot;
      if (!save || 'failure' in world.restore(world.revision, save.bytes)) return 'Load refused';
      this.contents = new Map(save.contents);
      this.bag = save.bag;
      return 'Restored';
    }
    if (key === 'KeyO') return this.door();
    const hit = this.pick();
    if (!hit) return 'No support';
    const chest = hit.blockId === this.id && hit.cell[1] === this.view.cell[1];
    if (key === 'KeyP' || key === 'KeyX') return this.install(hit, chest, key === 'KeyX');
    if (!chest) return 'Place a chest';
    if (key === 'KeyE') return this.write([{ ...hit, state: hit.state ^ 1 }], '');
    if (!(hit.state & 1)) return 'Open first';
    const address = String(hit.cell);
    const count = contents.get(address) ?? 0;
    const n = key === 'KeyD' ? 1 : -1;
    if (n > this.bag || count + n < 0) return 'Empty';
    contents.set(address, count + n);
    this.bag -= n;
    return n > 0 ? 'Deposited' : 'Retrieved';
  }
  install(hit: Block, chest: boolean, remove: boolean) {
    const { world, contents } = this;
    const [x, y, z] = hit.cell;
    if (!chest && (remove || y + 1 !== this.view.cell[1])) return 'No free site';
    const cell: Point = chest ? hit.cell : [x, y + 1, z];
    const result = world.applyEdits(world.revision, [
      {
        cell,
        blockId: remove ? 0 : this.id,
        facing: remove ? 0 : this.view.facing,
        state: 0,
      },
    ]);
    if ('failure' in result) return 'Edit refused';
    // Even an identical installation is a new container.
    this.bag += contents.get(String(cell)) ?? 0;
    contents.delete(String(cell));
    return remove ? 'Removed' : 'Installed';
  }
  labels(message: string) {
    const hit = this.pick();
    const open = hit?.blockId === this.id && hit.state & 1;
    const item = open ? 'Chest ' + (this.contents.get(String(hit.cell)) ?? 0) : 'Bag ' + this.bag;
    return [
      ['항구 장비', this.data.chest, item, message].filter(Boolean).join('   /   '),
      open ? 'E Close    D Deposit    F Retrieve' : 'P Install    E Open    X Remove',
      '1 2 Site    O Door    S Save    L Load',
    ];
  }
}

function overlay(ui: AshfoxUi, ribbon: string) {
  const scene = new THREE.Scene(),
    camera = new THREE.OrthographicCamera(0, 1, 0, -1, 0, 10);
  camera.position.z = 1;
  const screen = ui.atlas.createScreen(3);
  scene.add(screen.mesh);
  let mesh: ReturnType<AshfoxUi['draw']> | undefined,
    last = '';
  const gap = ui.tokens.themes[ui.tokens.defaultTheme]!.spacing!.gap!;
  function clear() {
    mesh?.removeFromParent();
    mesh?.geometry.dispose();
  }
  return {
    scene,
    camera,
    dispose() {
      clear();
      screen.dispose();
    },
    update(lines: string[], width: number, height: number) {
      const key = [...lines, width, height].join('/');
      if (key === last) return;
      last = key;
      clear();
      camera.right = width;
      camera.bottom = -height;
      camera.updateProjectionMatrix();
      const scale = Math.max(1, Math.floor(Math.min(width / 560, height / 340)));
      const rows = Math.floor(height / scale);
      const center = Math.floor(width / (2 * scale));
      const labels = lines.map((text, i) => {
        const run = ui.measure('body', text);
        const y = [gap, rows - 54 - gap, rows - 26 - gap][i]!;
        const half = Math.ceil(run.width / 2) + 12;
        screen.put(i, ribbon, {
          x: center - half,
          y,
          w: 2 * half,
          h: 24,
          scale,
        });
        return {
          run,
          x: (center - half + 12) * scale,
          y: (y + 6) * scale,
          scale,
          tint: i === 0 ? 0xf4d58a : 0xf4f0e3,
        };
      });
      screen.advance(0);
      mesh = ui.draw(labels);
      scene.add(mesh);
    },
  };
}

export async function playHarbor(parent: HTMLElement, root: URL, scenario: URL, stage?: string) {
  const data: Harbor = await (await fetch(scenario)).json();
  const renderer = new THREE.WebGLRenderer({ antialias: false });
  const scene = new THREE.Scene(),
    camera = new THREE.PerspectiveCamera(48, 1, 0.05, 1500);
  const audioListener = new THREE.AudioListener();
  camera.add(audioListener);
  const runtime = createAshfoxRuntime({
    scene,
    camera,
    renderer,
    audioListener,
    manifestUrl: new URL('ux/manifest.json', root).href,
  });
  const aim = (site: Harbor['sites'][number]) => {
    const [x, y, z] = site.cell;
    camera.position.fromArray(site.eye);
    camera.lookAt(x + 0.5, y + 0.43, z + 0.5);
    camera.updateMatrixWorld();
  };
  aim(data.sites[0]!);
  const world = await runtime.loadWorld(new URL('current.json', root).href, {
    camera,
  });
  if (stage !== undefined) world.setTimeStage(stage);
  const ui = await runtime.loadUi();
  if (!ui) throw new Error('Quay UI required');
  const game = new Stores(world, data),
    hud = overlay(ui, data.art.ribbon);
  const canvas = parent.appendChild(renderer.domElement);
  let message = '',
    last = performance.now();
  const input = (event: KeyboardEvent) => {
    if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    void audioListener.context.resume();
    if (event.code === 'Digit1' || event.code === 'Digit2') {
      game.site = event.code === 'Digit1' ? 0 : 1;
      aim(game.view);
      message = '';
    } else if (
      ['KeyS', 'KeyL', 'KeyO', 'KeyP', 'KeyX', 'KeyE', 'KeyD', 'KeyF'].includes(event.code)
    )
      message = game.act(event.code);
  };
  window.addEventListener('keydown', input);
  renderer.setAnimationLoop((now) => {
    const width = parent.clientWidth,
      height = parent.clientHeight;
    if (!width || !height) return;
    if (width !== canvas.width || height !== canvas.height) {
      renderer.setSize(width, height);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    }
    world.update(Math.min((now - last) / 1000, 0.1), camera);
    last = now;
    world.render(camera);
    hud.update(game.labels(message), width, height);
    renderer.autoClear = false;
    renderer.render(hud.scene, hud.camera);
    renderer.autoClear = true;
  });
  return () => {
    renderer.setAnimationLoop(null);
    window.removeEventListener('keydown', input);
    hud.dispose();
    runtime.dispose();
    renderer.dispose();
    canvas.remove();
  };
}
