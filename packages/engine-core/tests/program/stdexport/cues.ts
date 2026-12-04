import type { StdModule } from './scan';

/**
 * The std cue contract: a std motion may cue `sound "<id>"` only when some std sound module
 * exports `seq <id>` (authors declare it as `sound <id> { seq play = kit.<id>; ... }`), and
 * `vfx "<id>"` only when some std vfx module exports a recipe whose snake_case name is `<id>`
 * (authors declare it as `vfx <id> { use kit.<Recipe>; }`).
 */
export interface CompiledClipCues {
  readonly owner: string;
  readonly cues: readonly { readonly kind: string; readonly name: string }[];
}

const snakeCase = (name: string): string =>
  name.replace(/(?<=[a-z0-9])([A-Z])/gu, '_$1').toLowerCase();

export const stdCueVocabulary = (modules: ReadonlyMap<string, StdModule>) => {
  const sound = new Map<string, string>();
  const vfx = new Map<string, string>();
  for (const module of modules.values()) {
    for (const decl of module.exports) {
      if (decl.kind === 'seq' && module.spec.startsWith('std/sound/')) {
        sound.set(decl.name, module.spec);
      } else if (decl.kind === 'recipe' && module.spec.startsWith('std/vfx/')) {
        vfx.set(snakeCase(decl.name), module.spec);
      }
    }
  }
  return { sound, vfx };
};

/** Returns one message per compiled std motion cue whose id std does not declare. */
export const checkStdCues = (
  modules: ReadonlyMap<string, StdModule>,
  clips: readonly CompiledClipCues[],
): string[] => {
  const vocab = stdCueVocabulary(modules);
  const out = new Set<string>();
  for (const clip of clips) {
    for (const cue of clip.cues) {
      if (cue.kind === 'sound' && !vocab.sound.has(cue.name)) {
        out.add(`${clip.owner}: sound "${cue.name}" has no std \`export seq ${cue.name}\``);
      } else if (cue.kind === 'vfx' && !vocab.vfx.has(cue.name)) {
        out.add(`${clip.owner}: vfx "${cue.name}" has no std recipe named ${cue.name}`);
      }
    }
  }
  return [...out].sort();
};
