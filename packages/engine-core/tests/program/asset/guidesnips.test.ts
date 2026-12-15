import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { compileDirectoryWorkspace } from '../../support/camera';

// Gate: every Ashfox source snippet in the user guides (en + ko) and every motion snippet in
// the language reference compiles. Complete `ashfox 1` files compile as written; motion and
// `track` excerpts compile inside a fixture model. Elided excerpts must be listed below.

const ROOT = resolve(__dirname, '../../../../..');
const GUIDE_DIRS = ['docs/guides', 'docs/translations/ko/guides'];
const LANGUAGE_DIR = 'docs/language';
const SOURCE_START =
  /^(ashfox 1|export |motion |track |model |module |sprite |sound |vfx |stamp )/u;

/** Excerpts that elide surrounding source (`...` or a "continues here" comment) by design. */
const ELIDED = new Set([
  'docs/guides/animation.md:model shorebird {',
  'docs/guides/observe.md:model fox {',
  'docs/guides/observe.md:model marker {',
  'docs/guides/precision-modeling.md:stamp eye { size = (3px, 3px); rect outline { x = 0px; y = 0px; width = 3px; height = 1px; mirror = y; fill = outline; } dot outline_2 { at = (0px, 1px); fill = outline; } rect iris { x = 1px; y = 1px; width = 2px; height = 1px; fill = iris; } }',
]);

const FIXTURE_HEAD = `ashfox 1
model snippet {
  resource CreatureRig : rig_contract {
    joint root { parent = none; role = root; channels = (position, rotation, scale); }
    joint torso { parent = root; role=chest; channels = (position, rotation, scale); }
    joint head { parent = torso; role = head; channels = rotation; }
    joint wing_left { parent = torso; role=wing;limb=wing;side=left; channels = rotation; }
    joint wing_right { parent = torso; role=wing;limb=wing;side=right; channels = rotation; }
    joint thigh_l { parent = root; role=upper_limb;limb=leg;side=left; channels = rotation; }
    joint shin_l { parent = thigh_l; role=lower_limb;limb=leg;side=left; channels = rotation; }
    joint foot_l { parent = shin_l; role=end_limb;limb=leg;side=left; channels = rotation; }
    joint tail_1 { parent = torso; role = tail; channels = rotation; }
    joint tail_2 { parent = tail_1; role = tail; channels = rotation; }
    chain tail = [tail_1, tail_2];
    ik_limb leg_l { chain = [thigh_l, shin_l]; pole = (0, 0, -1); ground = 0u; }
    anchor foot_l { joint = foot_l; offset = (0u, -1u, 0u); }
  }
  skeleton Skel : CreatureRig {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind torso { parent_origin = (0u, 8u, 0u); }
    bind head { parent_origin = (0u, 4u, 0u); }
    bind wing_left { parent_origin = (-2u, 2u, 0u); }
    bind wing_right { parent_origin = (2u, 2u, 0u); }
    bind thigh_l { parent_origin = (-1u, 8u, 0u); }
    bind shin_l { parent_origin = (0u, -4u, 0u); }
    bind foot_l { parent_origin = (0u, -4u, 0u); }
    bind tail_1 { parent_origin = (0u, 0u, 2u); }
    bind tail_2 { parent_origin = (0u, 0u, 2u); }
  }
  resource Skin : surface_contract { chart skull { layout = box; coverage = opaque; } chart body { layout = box; coverage = opaque; } material = opaque; }
  surface skin : Skin {
    material = opaque;
    texture atlas {
      atlas = (32px, 32px); density = 1; background = fur; background_alpha = 255;
      palette { ink = #151921; glint = #f8f3eb; fur = (#6e4219, #8b5a2b, #ab7644); }
      stamp glance { size = (4px,2px); rect iris { x = 0px; y = 0px; width = 1px; height = 2px; mirror = x; fill = ink; } dot shine { at = (0px,0px); mirror = x; fill = glint; } }
      chart skull { layout = box; fill = fur; face east { stamp glance { at = (0px,1px); face_role = eye; } } }
      chart body { layout = box; fill = fur; grain = none; }
    }
  }
  component Body {
    requires rig r : CreatureRig;
    requires surface s : Skin;
    bind bone root to r.root; bind bone torso to r.torso; bind bone head to r.head;
    bind bone wing_left to r.wing_left; bind bone wing_right to r.wing_right;
    bind bone thigh_l to r.thigh_l; bind bone shin_l to r.shin_l; bind bone foot_l to r.foot_l;
    bind bone tail_1 to r.tail_1; bind bone tail_2 to r.tail_2;
    geometry {
      bone root {
        cube hub { origin = (-1u, 0u, -1u); size = (2u, 2u, 2u); surface = s.body; }
        bone torso { bone head { cube skull { origin = (-2u,10u,-2u); size = (4u,4u,4u); surface = s.skull; } } bone wing_left {} bone wing_right {} bone tail_1 { bone tail_2 {} } }
        bone thigh_l { bone shin_l { bone foot_l {} } }
      }
    }
  }
`;

const fixtureFor = (motions: string, names: readonly string[]): string => `${FIXTURE_HEAD}
${motions}
  settings { density = 16; forward = north; profile = creature; }
  skeleton = Skel;
  motions = [${names.join(', ')}];
  use Body { r = CreatureRig; s = skin; }
}
`;

const BUCKETS: Readonly<Record<string, string>> = {
  model: 'models',
  sprite: 'sprites',
  sound: 'sounds',
  structure: 'structures',
  vfx: 'vfx',
  world: 'worlds',
};

const compileSource = (source: string): readonly unknown[] => {
  const unit = /^(model|sprite|sound|structure|vfx|world) (\w+) \{/mu.exec(source);
  const kind = unit?.[1] ?? 'model';
  const id = unit?.[2] ?? 'snippet';
  const root = `assets/${BUCKETS[kind]}`;
  const config = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'snippet',
    packages: [
      {
        name: 'snippet',
        root,
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: id, path: `${id}.ashfox` }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const result = compileDirectoryWorkspace(config, [{ path: `${root}/${id}.ashfox`, source }]);
  return result.ok ? [] : result.diagnostics;
};

const snippets = (dir: string): { readonly label: string; readonly body: string }[] =>
  readdirSync(join(ROOT, dir))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .flatMap((name) => {
      const path = join(ROOT, dir, name);
      const markdown = readFileSync(path, 'utf8');
      return [...markdown.matchAll(/```(?:text|ashfox)\n([\s\S]*?)```/gu)]
        .map((match) => match[1]!)
        .filter((body) => SOURCE_START.test(body))
        .map((body) => ({ label: `${relative(ROOT, path)}:${body.split('\n')[0]}`, body }));
    });

let motionIndex = 0;
const motionExcerpt = (body: string): { readonly source: string; readonly name: string } => {
  const named = /^(?:export )?motion (\w+) : CreatureRig \{/u.exec(body);
  if (named) return { source: body.replace(/^export /u, ''), name: named[1]! };
  motionIndex += 1;
  const name = `excerpt_${motionIndex}`;
  const source = `motion ${name} : CreatureRig {\n  duration = 1.6s; fps = 20; loop = loop;\n${body}}\n`;
  return { source, name };
};

const checked: string[] = [];
const guideSnippets = GUIDE_DIRS.flatMap(snippets);
const languageMotions = snippets(LANGUAGE_DIR).filter((s) => /^(export )?motion /u.test(s.body));
for (const { label, body } of [...guideSnippets, ...languageMotions]) {
  if (ELIDED.has(label)) continue;
  let diagnostics: readonly unknown[];
  if (body.startsWith('ashfox 1')) diagnostics = compileSource(body);
  else if (/^(export )?motion |^track /u.test(body)) {
    const excerpt = motionExcerpt(body);
    diagnostics = compileSource(fixtureFor(excerpt.source, [excerpt.name]));
  } else {
    assert.fail(`${label}: snippet is neither a complete source, a motion, nor a listed excerpt.`);
  }
  assert.deepEqual(diagnostics, [], `${label}: guide snippet must compile`);
  checked.push(label);
}
assert.ok(
  checked.some((label) => label.startsWith('docs/guides/animation.md:export motion stride')),
  'the animation guide procedural snippet is gated',
);
for (const label of ELIDED) {
  assert.ok(
    guideSnippets.some((snippet) => snippet.label === label),
    `${label}: stale elided-excerpt entry`,
  );
}
console.log(`guide snippets ok (${checked.length} compiled)`);
