import fs from 'node:fs';
import path from 'node:path';

export const writeDevImports = (root: string, sprite: string, vfx: string): void => {
  fs.writeFileSync(
    sprite,
    fs
      .readFileSync(path.join(root, 'docs/showcase/assets/sprites/seed_pouch.ashfox'), 'utf8')
      .replace(
        'sprite seed_pouch {',
        'sprite seed_pouch {\n  import "std/sprite/item/resource" as resource;',
      )
      .replace('material = tint_c;', 'material = resource.gold_ingot;'),
  );
  fs.writeFileSync(
    vfx,
    fs
      .readFileSync(path.join(root, 'docs/showcase/assets/vfx/prismatic_ripple.ashfox'), 'utf8')
      .replace(
        'vfx prismatic_ripple {',
        'vfx prismatic_ripple {\n  import "std/vfx/element/arcane" as arcane;',
      )
      .replace(/palette \{.*\}/, 'palette = arcane.RuneCyan;'),
  );
};
