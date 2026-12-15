import contracts from '@ashfox/internal-contracts';
import { mock } from 'node:test';
import assert from 'node:assert/strict';

export const element = () => {
  const handlers = new Map();
  const children = [];
  let html = '';
  return {
    dataset: {},
    children,
    textContent: '',
    disabled: false,
    hidden: false,
    title: '',
    get innerHTML() {
      return html;
    },
    set innerHTML(value) {
      html = value;
      children.length = 0;
    },
    append: (...nodes) => children.push(...nodes),
    replaceChildren: (...nodes) => children.splice(0, children.length, ...nodes),
    change(value) {
      this.value = value;
      handlers.get('change')();
    },
    setAttribute() {},
    addEventListener: (type, fn) => handlers.set(type, fn),
    // Bypass DOM disabled/hidden behavior to exercise the event guard too.
    click: () => handlers.get('click')?.(),
  };
};

export async function exerciseCamera({ inspector, requests, camera, code, raw, button, writes }) {
  const world = {
    id: 'bay',
    domain: 'world',
    outputHref: '/media/catalog/bay.json',
    sourceHref: '/bay.ashfox',
    sourcePath: 'bay.ashfox',
  };
  const pending = inspector.render(world);
  assert.equal(camera.hidden, true);
  const design = 'camera { preset = portrait_subject; fov = 54; }';
  requests[0].resolve(new Response(`ashfox 1 world bay { preview closeup { ${design} } }`));
  await pending;
  assert.equal(camera.hidden, false);
  const control = (key) =>
    camera.children.find((label) => label.textContent.trim() === key)?.children[0];
  const input = (key) => camera.children.find((child) => child.ariaLabel === key);
  control('Preview').change('closeup');
  assert.equal(input('preset').value, 'portrait_subject');
  control('Preview').change('default');
  control('Camera design').change('closeup');
  assert.equal(input('preset').value, 'portrait_subject');
  input('preset').change('harbor_portrait');
  control('focus').change('subject');
  control('quality').change('high');
  input('look').change('bay_sunset');
  assert.equal(input('preset').value, 'harbor_portrait');
  assert.equal(input('look').value, 'bay_sunset');
  raw.click();
  const edited = code.textContent;
  assert.ok(edited.includes(design));
  assert.match(
    edited,
    /preview \{ camera \{ preset = harbor_portrait; fov = 54;\s+focus = subject;/,
  );
  assert.match(edited, /quality = high;\s+look = bay_sunset;/);
  await button.click();
  assert.equal(writes[0], edited);
  await inspector.render(null);
  assert.equal(camera.hidden, true);
  await inspector.render(world);
  assert.equal(requests.length, 1);
  assert.equal(code.textContent, edited);
  await exerciseRevisions({ inspector, requests, control, button, writes }, world);
}

async function exerciseRevisions({ inspector, requests, control, button, writes }, world) {
  const terrain =
    'terrain { nested { label = "}"; /* } */ points = (' +
    '-123456.789, 123456.789, '.repeat(8192) +
    '0); } // {\n}';
  const lens =
    '{ focus /* } */ = auto_center; fov = 54.1234567890123456789012345678901234567890; }';
  const source = `ashfox 1 world coast { ${terrain}
    preview near { camera ${lens} }
    preview far { camera { focus = distance; } }
  }`;
  const asset = { ...world, id: 'coast', sourceHref: '/coast.ashfox' };
  const scan = mock.method(contracts, 'skipAshfoxSpace');
  const builds = () => scan.mock.calls.filter(({ arguments: [, offset] }) => offset === 0).length;
  const checkCopy = async (expected, count) => {
    await button.click();
    assert.equal(writes.at(-1), expected);
    assert.equal(builds(), count);
  };
  try {
    const load = inspector.render(asset);
    requests.at(-1).resolve(new Response(source));
    await load;
    const visits = scan.mock.callCount();
    assert.ok(visits < 64, 'skip numeric terrain and consume the decimal as one token');
    await inspector.render(asset);
    for (let i = 0; i < 20; i++) {
      control('Preview').change('near');
      control('Preview').change('far');
    }
    assert.equal(scan.mock.callCount(), visits);
    await checkCopy(source, 1);
    control('Camera design').change('near');
    const copied = source.replace('{ focus = distance; }', lens);
    await checkCopy(copied, 2);
    control('Preview').change('near');
    control('focus').change('subject');
    const edited = copied.replace('auto_center', 'subject');
    await checkCopy(edited, 3);
    const stale = control('focus');
    const replacement = edited.replace(terrain, '/* replaced */');
    const loadNext = inspector.render({ ...world, id: 'next', sourceHref: '/next.ashfox' });
    requests.at(-1).resolve(new Response(replacement));
    await loadNext;
    stale.change('distance');
    control('Preview').change('far');
    await checkCopy(replacement, 4);
    control('focus').change('distance');
    await checkCopy(replacement.replace('auto_center', 'distance'), 5);
  } finally {
    scan.mock.restore();
  }
}
