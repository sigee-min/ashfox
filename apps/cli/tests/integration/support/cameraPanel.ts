// Exercise the same change listeners as the inspector, including revision invalidation.
const { createCameraPanel } = require('../../../../site/src/studio/camera.js') as {
  createCameraPanel(panel: {
    replaceChildren(): void;
  }): (source: string, write: (text: string) => void) => void;
};
class Control {
  textContent = '';
  ariaLabel = '';
  value = '';
  input?: Control;
  change?: () => void;
  append(child: Control) {
    this.input = child;
  }
  addEventListener(_event: string, change: () => void) {
    this.change = change;
  }
}
export function writeWorldPreview(source: string, name: string, key: string, value: string) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let result = source;
  const controls = new Map<string, Control>();
  const choose = (label: string, text: string) => {
    const input = controls.get(label);
    if (!input?.change) throw new Error('Missing camera control ' + label);
    input.value = text;
    input.change();
  };
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { createElement: () => new Control() },
    });
    createCameraPanel({
      replaceChildren(...items: Control[]) {
        controls.clear();
        for (const item of items)
          controls.set(
            item.ariaLabel || item.textContent.trim(),
            item.ariaLabel ? item : item.input!,
          );
      },
    })(source, (text) => {
      result = text;
    });
    if (name !== 'default') choose('Preview', name);
    choose(key, value);
    return result;
  } finally {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}
export const applyCameraDesign = (source: string, name: string, design: string) =>
  writeWorldPreview(source, name, 'Camera design', design);
