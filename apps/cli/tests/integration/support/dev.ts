import assert from 'node:assert/strict';
import fs from 'node:fs';

export interface DevState {
  readonly revision: number;
  readonly ok: boolean;
  readonly kind: string;
  readonly selected: string;
  readonly products: readonly { readonly id: string }[];
  readonly png?: string;
  readonly vfx?: unknown;
}

export const readDevState = async (url: string): Promise<DevState> =>
  (await (await fetch(`${url}/api/state`)).json()) as DevState;

export const waitForRevision = async (
  url: string,
  after: number,
  ready: () => boolean = () => true,
): Promise<DevState> => {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline;) {
    const state = await readDevState(url);
    if (state.revision > after && ready()) return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`dev revision did not advance past ${after}`);
};

export const editSource = (
  file: string,
  mutate: (source: string, file: string) => string,
): void => {
  const before = fs.readFileSync(file, 'utf8');
  const after = mutate(before, file);
  assert.notEqual(after, before, `edit made no change to ${file}`);
  fs.writeFileSync(file, after);
};

export const replaceText = (file: string, from: string, to: string): void =>
  editSource(file, (source) => {
    assert.ok(source.includes(from), `${file} lacks ${from}`);
    return source.replace(from, to);
  });

export const bumpHexColor = (source: string, file = 'source'): string => {
  const match = /#([0-9a-f]{6})\b/i.exec(source);
  assert.ok(match, `${file} lacks a #rrggbb color literal`);
  const next = ((parseInt(match[1]!, 16) + 0x010101) & 0xffffff).toString(16).padStart(6, '0');
  return `${source.slice(0, match.index)}#${next}${source.slice(match.index + 7)}`;
};
