export const runeBricksSource = (outputs = '') => `ashfox 1
model rune_bricks {
  import "std/model/grain" as grains;
  ${outputs}
  settings { density = 16; forward = north; profile = block; }
  resource BlockRig : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton BlockSkeleton : BlockRig { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = BlockSkeleton;
  resource BlockSkin : surface_contract { chart block { layout = box; coverage = opaque; } material = opaque; }
  surface stone: BlockSkin {
    material = opaque;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#555963, #777c88, #999faa); dark = (#32353d, #484c57, #616673); rune = #48d1ff; }
      tone painterly;
      stamp glyph { size = (4px, 4px); rect rune { at = (1px, 0px); size = (2px, 1px); mirror = y; fill = rune; } rect rune_2 { at = (0px, 1px); size = (1px, 2px); mirror = x; fill = rune; } }
      chart block { layout = box; fill = base; roughness = 0.85; grain = grains.soft; pattern gradient { to = dark; axis = y; space = local; soft = 0.25; } pattern border { paint = dark; width = 1px; edges = all; } pattern ao { strength = 0.35; radius = 1u; } face north { stamp glyph { at = (6px, 6px); protect = true; } } }
    }
  }
  component BlockBody {
    requires rig skeleton: BlockRig;
    requires surface skin: BlockSkin;
    bind bone root to skeleton.root;
    geometry { bone root { cube main { at = (-8u, 0u, -8u); size = (16u, 16u, 16u); surface = skin.block; } } }
  }
  use block_mesh : BlockBody { skeleton = BlockRig; skin = stone; }
}`;
