import contracts from '@ashfox/internal-contracts';
import { CAMERA_FOCUS_MODES } from '../../../../packages/library/sdk/spec/camera.ts';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look.ts';

const { readAshfoxIdent, readAshfoxString, readAshfoxUnitSuffix } = contracts;

function skipSpace(source, offset) {
  const { next, unclosedComment } = contracts.skipAshfoxSpace(source, offset);
  if (unclosedComment) throw new Error('Unclosed comment');
  return next;
}

// Jump between structural characters without tokenizing terrain or nested assets.
function skipBlock(source, offset) {
  const boundary = /[{}"/]/g;
  boundary.lastIndex = offset;
  let depth = 1;
  while (boundary.test(source)) {
    const at = boundary.lastIndex - 1;
    switch (source[at]) {
      case '{':
        depth++;
        break;
      case '}':
        if (--depth === 0) return boundary.lastIndex;
        break;
      case '"':
        boundary.lastIndex = readAshfoxString(source, at)?.next ?? boundary.lastIndex;
        break;
      case '/':
        boundary.lastIndex = Math.max(boundary.lastIndex, skipSpace(source, at));
        break;
    }
  }
  throw new Error('Unclosed block');
}

const number = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/uy;

function tokenAt(source, start) {
  const literal = readAshfoxString(source, start);
  if (literal) return { text: literal.value, start, end: literal.next, literal: true };
  number.lastIndex = start;
  if (number.test(source)) {
    const unit = readAshfoxUnitSuffix(source, number.lastIndex);
    const end = unit?.next ?? number.lastIndex;
    return { text: source.slice(start, end), start, end };
  }
  const text = readAshfoxIdent(source, start) ?? source[start];
  return { text, start, end: start + text.length };
}

function openBlock(stack, before, previous, start) {
  const parent = stack.at(-1);
  const kind = previous?.text;
  const named = !before?.literal && before?.text;
  if (!parent && (named === 'world' || kind === 'world')) return { previews: new Map() };
  if (parent?.previews && (named === 'preview' || kind === 'preview')) {
    const name = named === 'preview' ? kind : 'default';
    const view = { fields: new Map() };
    parent.previews.set(name, view);
    return view;
  }
  if (stack.length === 2 && kind === 'camera') {
    parent.lens = { start, fields: new Map() };
    return parent.lens;
  }
}

// Keep only the innermost scalar's span so edits preserve groups and comments.
function scalarAssignment(tokens) {
  if (tokens.length < 3 || tokens[1].literal || tokens[1].text !== '=') return;
  let left = 2,
    right = tokens.length - 1;
  while (
    left < right &&
    !tokens[left].literal &&
    tokens[left].text === '(' &&
    !tokens[right].literal &&
    tokens[right].text === ')'
  ) {
    left++;
    right--;
  }
  if (left === right) return { key: tokens[0].text, value: tokens[left] };
}

function readStatement(source, offset) {
  const tokens = [];
  while (offset < source.length) {
    const start = skipSpace(source, offset);
    if (start === source.length) break;
    const token = tokenAt(source, start);
    offset = token.end;
    if (!token.literal && '{};'.includes(token.text)) return { tokens, delimiter: token };
    tokens.push(token);
  }
  throw new Error('Expected a world');
}

function closeBlock(stack, end) {
  const block = stack.pop();
  if (!block) throw new Error('Unexpected closing brace');
  block.end = end;
  return block;
}

// Keep offsets into the exact source so comments and advanced lens fields survive edits.
function indexSource(source) {
  const stack = [];
  for (let offset = 0; offset < source.length;) {
    const { tokens, delimiter } = readStatement(source, offset);
    offset = delimiter.end;
    if (delimiter.text === '{') {
      const child = openBlock(stack, tokens.at(-2), tokens.at(-1), delimiter.start);
      if (child) stack.push(child);
      else offset = skipBlock(source, offset);
    } else if (delimiter.text === '}') {
      const block = closeBlock(stack, delimiter.start);
      if (block.previews) return { source, world: block };
    } else {
      const field = scalarAssignment(tokens);
      if (field) stack.at(-1)?.fields?.set(field.key, field.value);
    }
  }
  throw new Error('Expected a world');
}

const choices = {
  preset: null,
  focus: CAMERA_FOCUS_MODES,
  quality: Object.keys(LOOK_QUALITY_TIERS),
  look: null,
};

// Each inspector owns just its current revision. Direct source edits share the
// same lookup policy without displacing an inspector's active source.
function createRevisionReader() {
  let revision;
  return (source) => {
    if (revision?.source !== source) revision = indexSource(source);
    return revision;
  };
}

const readRevision = createRevisionReader();

export function writeWorldPreview(source, name, key, value) {
  return editField(readRevision(source), name, key, value);
}

const isLensField = (key) => key === 'preset' || key === 'focus';
const fieldBlock = (view, key) => (isLensField(key) ? view?.lens : view);

function editField({ source, world }, name, key, value) {
  if (
    !Object.hasOwn(choices, key) ||
    !(choices[key]?.includes(value) ?? /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)?$/u.test(value))
  )
    throw new Error('Invalid preview selection');
  const view = world.previews.get(name);
  if (!view && name !== 'default') throw new Error('Unknown preview');
  const block = fieldBlock(view, key);
  const field = block?.fields.get(key);
  if (field) return source.slice(0, field.start) + value + source.slice(field.end);
  const at = (block ?? view ?? world).end;
  let line = key + ' = ' + value + ';';
  if (isLensField(key) && !block) line = 'camera { ' + line + ' }';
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
  return copyDesign(readRevision(source), name, design);
}

function copyDesign({ source, world }, name, design) {
  const view = world.previews.get(name);
  const from = world.previews.get(design)?.lens;
  if (!from || (!view && name !== 'default')) throw new Error('Unknown camera design');
  const block = source.slice(from.start, from.end + 1);
  const lens = view?.lens;
  if (lens) return source.slice(0, lens.start) + block + source.slice(lens.end + 1);
  const at = (view ?? world).end;
  const text = view ? ' camera ' + block + ' ' : ' preview { camera ' + block + ' } ';
  return source.slice(0, at) + text + source.slice(at);
}

export function createCameraPanel(panel) {
  const read = createRevisionReader();
  let active;
  function render(revision, name, write) {
    const select = (next) => {
      if (active === select) render(revision, next, write);
    };
    const change = (edit) => {
      if (active !== select) return;
      const text = edit();
      if (text === revision.source) return;
      const next = read(text);
      write(text);
      render(next, name, write);
    };
    active = select;
    renderControls(panel, revision, name, select, change);
  }
  return (source, write) => render(read(source), 'default', write);
}

function renderControls(panel, revision, name, select, change) {
  const { previews } = revision.world;
  const names = new Set(['default', ...previews.keys()]);
  const view = previews.get(name);
  const controls = [selector('Preview', [...names], name, select)];
  if (view?.fields.get('camera')?.text === 'top') return panel.replaceChildren(...controls);
  const designs = [];
  for (const [id, preview] of previews) {
    if (preview !== view && preview.lens) designs.push(id);
  }
  if (designs.length)
    controls.push(
      selector('Camera design', ['', ...designs], '', (design) =>
        change(() => copyDesign(revision, name, design)),
      ),
    );
  for (const [key, values] of Object.entries(choices)) {
    const block = fieldBlock(view, key);
    const value = block?.fields.get(key)?.text ?? '';
    if (!values) {
      const input = document.createElement('input');
      input.value = value;
      input.setAttribute('aria-label', key);
      input.addEventListener('change', () =>
        change(() => editField(revision, name, key, input.value)),
      );
      controls.push(input);
      continue;
    }
    controls.push(
      selector(key, ['', ...values], value, (next) =>
        change(() => editField(revision, name, key, next)),
      ),
    );
  }
  panel.replaceChildren(...controls);
}
