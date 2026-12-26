import { resolveSpriteLayout } from '#ashfox-three';
import layout from './layout.json';

const gear = ['sword', 'shield', 'pack'];
const items = ['potion', 'key', 'coin'];
const supplies = [...gear, ...items];
const icon = (key) => (key === 'pack' ? 'bag' : key) + '_24';
const actionKeys = [
  'talk',
  'bag',
  'cast',
  'back',
  'gear',
  'items',
  ...supplies,
  'strength',
  'scroll',
  'auto',
  'equip',
];

const meters = ['health', 'mana', 'cast', 'cooldown'];

const clamp = (n) => Math.min(1, Math.max(0, n));

export function createQuay(atlas) {
  const screen = atlas.createScreen(128),
    effects = atlas.createBatch(8);
  const frames = atlas.doc.sprites,
    first = new Map();
  for (const [id, f] of Object.entries(frames)) if (!first.has(f.sprite)) first.set(f.sprite, id);
  const slots = new Map(),
    active = new Map(),
    playing = new Map();
  const game = {
    page: 'field',
    focus: 'talk',
    hover: '',
    held: '',
    selected: 'sword',
    equipped: '',
    auto: false,
    strength: 0.5,
    scroll: 0,
    hp: 1,
    cast: 0,
    reduced: false,
    disabled: '',
    size: 'normal',
  };
  let scale = 1,
    viewport = [640, 360];
  const events = [];
  function play(slot, clip) {
    if (game.reduced) {
      playing.delete(slot);
      return;
    }
    playing.set(slot, effects.play(slot, clip));
  }
  function activate(key) {
    if (key === 'talk' || key === 'bag' || key === 'back') {
      game.page = key === 'talk' ? 'dialogue' : key === 'bag' ? 'inventory' : 'field';
      game.focus = key === 'talk' ? 'bag' : key === 'bag' ? game.selected : 'talk';
      game.hover = '';
      if (game.page === 'field') playing.delete(0);
      else play(0, game.page + '#open');
    } else if (supplies.includes(key)) game.selected = key;
    else if (key === 'gear' || key === 'items') {
      const group = key === 'gear' ? gear : items;
      if (!group.includes(game.selected)) game.selected = group[0];
      game.focus = key;
    } else if (key === 'equip') game.equipped = game.selected;
    else if (key === 'auto') game.auto = !game.auto;
    else if (key === 'cast' && !game.cast) game.cast = 2;
  }
  function command(kind, key, value) {
    const node = active.get(key);
    switch (kind) {
      case 'motion':
        game.reduced = key === 'off';
        if (game.reduced) {
          playing.clear();
        }
        break;
      case 'resize':
        game.size = key;
        break;
      case 'damage':
        game.hp = value;
        const amount = 10 + Math.round(40 * game.strength);
        play(3, 'digit_' + Math.floor(amount / 10) + '#critical');
        play(4, 'digit_' + (amount % 10) + '#critical');
        play(5, 'hit#impact');
        break;
      case 'focus':
        game.focus = key;
        game.hover = '';
        break;
      case 'value':
        game[key] = clamp(value);
        break;
      case 'hover':
        game.hover = key;
        break;
      case 'leave':
        game.hover = '';
        break;
      case 'enable':
        game.disabled = '';
        break;
      case 'disable':
        game.disabled = key;
        break;
    }
    if (kind === 'activate' && key === 'back' && playing.has(0)) {
      events.push('activate back');
      activate(key);
      return;
    }
    if (node && ['press', 'release', 'cancel', 'activate', 'disable'].includes(kind)) {
      const edge = kind === 'disable' ? undefined : kind;
      const r = node.control.input(
        {
          ...node.input,
          enabled: kind !== 'disable' && node.input.enabled,
          inside: kind === 'press' || key === game.hover || value === 1,
          focused: kind === 'activate' || key === game.focus,
        },
        edge,
      );
      game.held = r.captured ? key : '';
      if (r.action) {
        events.push(r.action + ' ' + key);
        if (r.action === 'activate') activate(key);
      }
    }
  }
  function tick(dt, width = 640, height = 360) {
    scale = Math.max(1, Math.floor(Math.min(width / 640, height / 360)));
    viewport = [Math.floor(width / scale), Math.floor(height / scale)];
    const ox = Math.floor((viewport[0] - 640) / 2),
      oy = Math.floor((viewport[1] - 360) / 2);
    for (const [slot] of playing) {
      const pose = effects.advance(slot, dt);
      for (const m of pose.events) events.push(m.name);
      if (pose.stopped) playing.delete(slot);
      else playing.set(slot, pose);
    }
    const previous = game.cast;
    game.cast = Math.max(0, game.cast - dt);
    if (previous > 1.5 && game.cast <= 1.5)
      command('damage', 'health', Math.max(0.1, game.hp - 0.3));
    if (previous > 0 && !game.cast && game.auto) activate('cast');
    active.clear();
    let i = 0;
    const at = (x, y, w, h) => ({ x: x + ox, y: y + oy, w, h });
    function put(key, id, x, y, w, h, input = {}, clip) {
      const isGauge = meters.includes(id);
      const f = frames[first.get(id) ?? id],
        box = { ...at(x, y, w ?? f.width, h ?? f.height), scale, clip };
      let node = slots.get(i);
      if (!node || node.id !== id) {
        const control = isGauge ? screen.gauge(i, id, box) : screen.put(i, id, box);
        if (!isGauge) control.onMarker = (_, name) => events.push(name);
        node = { id, control };
        slots.set(i, node);
      } else if (
        ['x', 'y', 'w', 'h', 'scale'].some((k) => box[k] !== node.box[k]) ||
        ['x', 'y', 'w', 'h'].some((k) => box.clip?.[k] !== node.box.clip?.[k])
      )
        node.control.place(box);
      i++;
      node.box = box;
      if (isGauge) {
        if (node.value !== input.value || node.reduced !== game.reduced) {
          node.control.update(input.value, 1, id === 'health' && input.value <= 0.25, game.reduced);
          node.value = input.value;
          node.reduced = game.reduced;
        }
        return;
      }
      const flags = {
        enabled: key !== 'locked' && key !== game.disabled,
        hover: key === game.hover,
        focused: key === game.focus,
        reducedMotion: game.reduced,
        ...input,
      };
      node.input = flags;
      if (key) active.set(key, node);
      node.control.input(flags);
      const pose =
        frames[
          node.control.frame('pressed') ??
            node.control.frame('value') ??
            node.control.frame('hover') ??
            node.control.frame('idle')
        ] ?? f;
      return pose.nineSlice ? resolveSpriteLayout(pose, box.w, box.h).sockets : pose.sockets;
    }
    const page = game.page === 'inventory' && game.size !== 'normal' ? game.size : game.page;
    for (const [name, id, x, y, w, h, label] of layout[page]) {
      const showingItems = items.includes(game.selected);
      const key =
        name === 'current'
          ? game.selected
          : showingItems && gear.includes(name)
            ? items[gear.indexOf(name)]
            : name;
      if (meters.includes(id)) {
        put(null, id, x, y, w, h, { value: id === 'health' ? game.hp : 0.75 });
        continue;
      }
      if (key === 'panel' && playing.has(0) && !playing.get(0).frame.endsWith('#ready')) {
        put(null, playing.get(0).frame, x, y, w, h);
        break;
      }
      const owner = key === 'pick' ? 'label_' + game.selected : id;
      const q = put(key, owner, x, y, w, h, {
        selected: key === game.selected || key === (showingItems ? 'items' : 'gear'),
        checked: key === game.equipped || (key === 'auto' && game.auto),
        value:
          key === 'ring'
            ? clamp(game.cast / 1.5)
            : key === 'scroll' || key === 'strength'
              ? game[key]
              : 0,
      });
      if (label) {
        const name =
          'label_' + (key === 'equip' && game.equipped === game.selected ? 'done' : label);
        const anchor = q['art:content'];
        put(
          null,
          name,
          x + Math.floor(anchor.x) - Math.floor(frames[name].trim.w / 2),
          y + Math.floor(anchor.y) - 6,
        );
      }
      if (supplies.includes(key)) {
        const a = q['surface:item'];
        put(null, icon(key), x + Math.floor(a.x) - 12, y + Math.floor(a.y) - 12);
      }
      if (key === 'strength' || key === 'scroll') {
        const thumb = key === 'scroll',
          a = q[thumb ? 'art.thumb:content' : 'art.handle:content'];
        put(
          null,
          thumb ? 'scroll_thumb' : 'slider_handle',
          x + Math.floor(a.x) - (thumb ? 7 : 10),
          y + Math.floor(a.y) - (thumb ? 18 : 10),
          null,
          null,
          { focused: key === game.focus, hover: key === game.hover },
        );
      }
    }
    if (active.has('scroll'))
      supplies.forEach((item, j) => {
        const y = 100 + j * 32 - Math.round(game.scroll * 64),
          clip = at(364, 100, 116, 128);
        put(null, icon(item), 364, y, null, null, {}, clip);
        put(null, 'label_' + item, 396, y + 8, null, null, {}, clip);
      });
    if (game.page === 'field') {
      if (game.equipped) {
        put(null, 'hotbar_slot', 456, 312);
        put(null, icon(game.equipped), 460, 316);
      }
      if (game.cast)
        put(null, game.cast > 1.5 ? 'cast' : 'cooldown', 256, 308, null, null, {
          value: game.cast > 1.5 ? (2 - game.cast) * 2 : game.cast / 1.5,
        });
      for (const [slot, x, y] of [
        [3, 312, 134],
        [4, 322, 134],
        [5, 304, 164],
      ])
        if (playing.has(slot)) put(null, playing.get(slot).frame, x, y);
      if (previous > 0 && game.cast === 0)
        active.get('ring').control.input({ value: 0, reducedMotion: game.reduced }, 'activate');
    }
    while (slots.size > i) {
      const last = slots.size - 1;
      screen.remove(last);
      slots.delete(last);
    }
    screen.advance(dt);
  }
  function hit(x, y) {
    return [...active].find(([k, n]) => actionKeys.includes(k) && n.control.hit(x, y))?.[0] ?? '';
  }
  function pointer(kind, x, y, touch = false) {
    const key = hit(x, y),
      target = game.held || key;
    game.hover = touch ? '' : key;
    if (!target) return;
    if (kind === 'press' || (kind === 'move' && game.held)) {
      const box = active.get(target).box;
      if (target === 'strength') command('value', target, (x / scale - box.x - 8) / 128);
      if (target === 'scroll') command('value', target, (y / scale - box.y - 16) / 96);
    }
    if (kind !== 'move') command(kind, target, Number(target === key));
  }
  function navigate(key) {
    const list = [...active.keys()].filter((k) => actionKeys.includes(k));
    if (key === 'accept') command('activate', game.focus);
    else if (key === 'back') {
      if (game.page !== 'field') command('activate', 'back');
    } else if ((key === 'left' || key === 'right') && ['scroll', 'strength'].includes(game.focus))
      command('value', game.focus, game[game.focus] + (key === 'left' ? -0.125 : 0.125));
    else if (list.length)
      command(
        'focus',
        list[
          (list.indexOf(game.focus) + (key === 'up' || key === 'left' ? -1 : 1) + list.length) %
            list.length
        ],
      );
  }
  return {
    screen,
    game,
    command,
    tick,
    pointer,
    navigate,
    events,
    active,
    dispose() {
      screen.dispose();
      effects.dispose();
    },
  };
}
