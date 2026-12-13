import contracts from '@ashfox/internal-contracts';
import {
  CAMERA_FOCUS_MODES,
  CAMERA_PRESET_IDS,
} from '../../../../packages/library/sdk/spec/camera.ts';
import { LOOK_PRESET_IDS, LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look.ts';

const { readAshfoxIdent, readAshfoxString, skipAshfoxSpace } = contracts;

// Index only block delimiters and scalar spans. Keep comments, string literals,
// other previews and authored lens values byte-for-byte when editing one field.
function tokens(source) {
  const result = [];
  for (let i = 0; i < source.length;) {
    const { next: start, unclosedComment } = skipAshfoxSpace(source, i);
    if (unclosedComment) throw new Error('Unclosed comment');
    if (start === source.length) break;
    const literal = readAshfoxString(source, start);
    const text = readAshfoxIdent(source, start) ?? source[start];
    i = literal?.next ?? start + text.length;
    result.push({ text: literal ? literal.value : text, start, end: i, literal: !!literal });
  }
  return result;
}

function indexSource(source) {
  const stack = [{ blocks: [], fields: new Map() }];
  const input = tokens(source);
  for (const [i, token] of input.entries()) {
    if (token.literal) continue;
    const parent = stack.at(-1);
    if (token.text === '{') {
      const previous = input[i - 1]?.text;
      const kind = input[i - 2]?.text;
      const named = kind === 'preview' || kind === 'world';
      const block = {
        start: token.start,
        kind: named ? kind : previous,
        name: named ? previous : 'default',
        blocks: [],
        fields: new Map(),
      };
      parent.blocks.push(block);
      stack.push(block);
    } else if (token.text === '}') {
      stack.pop().end = token.start;
    } else if (token.text === '=' && input[i + 2]?.text === ';') {
      parent.fields.set(input[i - 1].text, input[i + 1]);
    }
  }
  const world = stack[0].blocks.find((b) => b.kind === 'world');
  if (!world || world.end === undefined) throw new Error('Expected a world');
  return world;
}

const previewsOf = (world) => world.blocks.filter((block) => block.kind === 'preview');
const lensOf = (preview) => preview?.blocks.find((block) => block.kind === 'camera');
const choices = {
  preset: CAMERA_PRESET_IDS,
  focus: CAMERA_FOCUS_MODES,
  quality: Object.keys(LOOK_QUALITY_TIERS),
  look: LOOK_PRESET_IDS,
};

export function writeWorldPreview(source, name, key, value) {
  if (!Object.hasOwn(choices, key) || !choices[key].includes(value))
    throw new Error('Invalid preview selection');
  const world = indexSource(source);
  const view = previewsOf(world).find((b) => b.name === name);
  if (!view && name !== 'default') throw new Error('Unknown preview');
  const camera = key === 'preset' || key === 'focus';
  const block = camera ? lensOf(view) : view;
  const field = block?.fields.get(key);
  if (field) return source.slice(0, field.start) + value + source.slice(field.end);
  const at = (block ?? view ?? world).end;
  let line = key + ' = ' + value + ';';
  if (camera && !block) line = 'camera { ' + line + ' }';
  if (!view) line = 'preview { ' + line + ' }';
  return source.slice(0, at) + ' ' + line + ' ' + source.slice(at);
}

function selector(title, options, current, change) {
  const label = document.createElement('label');
  label.textContent = title + ' ';
  const select = document.createElement('select');
  for (const value of options) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value || '—';
    option.disabled = !value;
    option.selected = value === current;
    select.append(option);
  }
  select.addEventListener('change', () => change(select.value));
  label.append(select);
  return label;
}

// Named previews with an authored lens are reusable user camera designs.
// Copy the complete source block, including advanced fields the panel never interprets.
export function applyCameraDesign(source, name, design) {
  const world = indexSource(source);
  const views = previewsOf(world);
  const view = views.find((p) => p.name === name);
  const from = lensOf(views.find((p) => p.name === design));
  if (!from || (!view && name !== 'default')) throw new Error('Unknown camera design');
  const block = source.slice(from.start, from.end + 1);
  const lens = lensOf(view);
  if (lens) return source.slice(0, lens.start) + block + source.slice(lens.end + 1);
  const at = (view ?? world).end;
  const text = view ? ' camera ' + block + ' ' : ' preview { camera ' + block + ' } ';
  return source.slice(0, at) + text + source.slice(at);
}

export function mountCameraPanel(panel, source, write, name = 'default') {
  const world = indexSource(source);
  const previews = previewsOf(world);
  const names = new Set(['default', ...previews.map((p) => p.name)]);
  const view = previews.find((p) => p.name === name);
  const controls = [
    selector('Preview', [...names], name, (next) => mountCameraPanel(panel, source, write, next)),
  ];
  if (view?.fields.get('camera')?.text !== 'top') {
    const designs = previews.filter((p) => p !== view && lensOf(p)).map((p) => p.name);
    if (designs.length)
      controls.push(
        selector('Camera design', ['', ...designs], '', (design) => {
          const edited = applyCameraDesign(source, name, design);
          write(edited);
          mountCameraPanel(panel, edited, write, name);
        }),
      );
    for (const [key, values] of Object.entries(choices)) {
      const block = key === 'preset' || key === 'focus' ? lensOf(view) : view;
      const value = block?.fields.get(key)?.text ?? '';
      controls.push(
        selector(key, ['', ...values], value, (next) => {
          const edited = writeWorldPreview(source, name, key, next);
          write(edited);
          mountCameraPanel(panel, edited, write, name);
        }),
      );
    }
  }
  panel.replaceChildren(...controls);
}
