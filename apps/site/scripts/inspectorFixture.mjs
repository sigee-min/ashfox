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
  control('Preview').change('closeup');
  assert.ok(control('preset').children.some((o) => o.value === 'portrait_subject' && o.selected));
  control('Preview').change('default');
  control('Camera design').change('closeup');
  control('focus').change('subject');
  control('quality').change('high');
  control('look').change('golden_hour');
  raw.click();
  const edited = code.textContent;
  assert.ok(edited.includes(design));
  assert.match(
    edited,
    /preview \{ camera \{ preset = portrait_subject; fov = 54;\s+focus = subject;/,
  );
  assert.match(edited, /quality = high;\s+look = golden_hour;/);
  await button.click();
  assert.equal(writes[0], edited);
  await inspector.render(null);
  assert.equal(camera.hidden, true);
  await inspector.render(world);
  assert.equal(requests.length, 1);
  assert.equal(code.textContent, edited);
}
