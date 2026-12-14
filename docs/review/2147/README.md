# Interior cutaways

Each PNG compares 72a8103da (left) with the furniture migration (right).
The two archive floors have separate views. Both sides use Three.js GLTFLoader,
the same lights and a cut plane 2.35 blocks above the floor with lower LODs hidden.

The table uses buildStructureGlbBytes with all LODs, once before Meshopt
initialization and once after waitForMeshoptEncoder. Each pair is parent → candidate.
inspectGlbPerformance reports two samplers on both sides for every structure.

| Structure           | Bytes before initialization | Bytes with Meshopt | Live calls |
| ------------------- | --------------------------: | -----------------: | ---------: |
| carousel_pavilion   |           6149360 → 5892392 |  4599692 → 4440512 |      8 → 8 |
| cliff_archive       |           8551792 → 8030672 |  6121324 → 5799616 |      6 → 6 |
| hillside_greenhouse |           6421576 → 5833000 |  4902944 → 4458868 |      6 → 5 |
| kiln_hall           |           6841024 → 5456656 |  5624372 → 4368368 |      6 → 5 |
| tidal_observatory   |           6112128 → 5465544 |  5177824 → 4617660 |      6 → 5 |

## Furniture and clutter geometry

The seven sheets compare 37 built-in furniture kinds, the Gothic sofa variant and 39 clutter items.
For each pair, the left view uses the boxes from `72a8103da`. The right view uses the corresponding
model's authored cubes under `packages/library/std/asset/furniture/`. Both views use the same
orthographic scale, neutral material and lighting. Scale varies between pairs. These are geometry
studies. They exclude texture, shading effects from the game and hook behavior.

The parent uses seed 1, north facing, zero organic jitter and rustic furniture except for the Gothic
pew. The table, counter, sofa, bench, fireplace, cabinet, shelving, wardrobe, loom, terminal variants,
wall shelf, barrel rack, tool rack and quench trough use two blocks by one. The bed uses one by two.
The corner counter and rug use two by two. Other kinds use their defaults. Clutter uses each
descriptor's local geometry before surface packing.

The dining comparison uses the standard `DiningSet` arrangement with a north-facing
`spruce_dining_table`, four `oak_chair` placements and one `brass_tankard` from the lodge fixture.
Triangle counts below describe the geometry shown, at 12 triangles per box before face removal
or batching. The planter and jug each grow from two boxes to four. The planter separates the trunk
and side foliage from the pot and crown. The jug gains a foot and lip alongside its body and handle.

| Sheet            | Parent               | Replacement         | Parent triangles | Replacement triangles |
| ---------------- | -------------------- | ------------------- | ---------------: | --------------------: |
| [A](props_a.png) | `table`              | `side_table`        |              264 |                    72 |
| [A](props_a.png) | `dining_set`         | `DiningSet`         |             1776 |                   504 |
| [A](props_a.png) | `low_table`          | `low_table`         |              228 |                    72 |
| [A](props_a.png) | `counter`            | `counter`           |               96 |                    60 |
| [A](props_a.png) | `l_counter`          | `corner_counter`    |              132 |                    84 |
| [A](props_a.png) | `sofa`               | `parlor_sofa`       |              240 |                   120 |
| [A](props_a.png) | `sofa (gothic)`      | `chapel_pew`        |              120 |                    60 |
| [A](props_a.png) | `chair`              | `oak_chair`         |              252 |                    96 |
| [A](props_a.png) | `swivel_chair`       | `desk_chair`        |              204 |                   204 |
| [A](props_a.png) | `stool`              | `tap_stool`         |              120 |                    72 |
| [A](props_a.png) | `cushion`            | `floor_cushion`     |               24 |                    36 |
| [A](props_a.png) | `rug`                | `rug`               |              120 |                   108 |
| [B](props_b.png) | `bed`                | `single_bed`        |              240 |                   108 |
| [B](props_b.png) | `nightstand`         | `nightstand`        |              132 |                    84 |
| [B](props_b.png) | `shelving`           | `shelving`          |              288 |                    84 |
| [B](props_b.png) | `wall_shelf`         | `wall_shelf`        |               48 |                    36 |
| [B](props_b.png) | `terminal`           | `metal_terminal`    |              204 |                    96 |
| [B](props_b.png) | `console_terminal`   | `console_terminal`  |              204 |                    96 |
| [B](props_b.png) | `fireplace`          | `fireplace`         |              360 |                   108 |
| [B](props_b.png) | `barrel_rack`        | `barrel_rack`       |              204 |                   108 |
| [B](props_b.png) | `display_case`       | `display_case`      |              132 |                    84 |
| [B](props_b.png) | `cabinet`            | `cabinet`           |              120 |                   108 |
| [B](props_b.png) | `wardrobe`           | `wardrobe`          |              120 |                   108 |
| [B](props_b.png) | `holo_screen`        | `holo_screen`       |              108 |                   108 |
| [C](props_c.png) | `pendant`            | `pendant`           |               60 |                    48 |
| [C](props_c.png) | `chandelier`         | `chandelier`        |               96 |                    48 |
| [C](props_c.png) | `cooking_stove`      | `basalt_stove`      |              180 |                    96 |
| [C](props_c.png) | `pot_rack`           | `pot_rack`          |              108 |                   108 |
| [C](props_c.png) | `washstand`          | `washstand`         |              144 |                   144 |
| [C](props_c.png) | `loom`               | `loom`              |              132 |                   132 |
| [C](props_c.png) | `woodpile`           | `woodpile`          |              108 |                   108 |
| [C](props_c.png) | `grain_sacks`        | `linen_grain_sacks` |               84 |                    84 |
| [C](props_c.png) | `linen_basket`       | `linen_basket`      |              108 |                   108 |
| [C](props_c.png) | `spice_shelf`        | `spice_shelf`       |               96 |                    96 |
| [C](props_c.png) | `tool_rack`          | `tool_rack`         |              108 |                   108 |
| [C](props_c.png) | `quench_trough`      | `quench_trough`     |               96 |                    96 |
| [D](props_d.png) | `anvil`              | `anvil`             |               96 |                    96 |
| [D](props_d.png) | `bench`              | `oak_bench`         |               60 |                    48 |
| [D](props_d.png) | `ceramic_pitcher`    | `handled_pitcher`   |               36 |                    48 |
| [D](props_d.png) | `wooden_bowl`        | `fruit_bowl`        |               24 |                    36 |
| [D](props_d.png) | `folded_linen`       | `linen_stack`       |               36 |                    36 |
| [D](props_d.png) | `candle_stub`        | `candle`            |               36 |                    36 |
| [D](props_d.png) | `stacked_tomes`      | `bound_tomes`       |               36 |                    36 |
| [D](props_d.png) | `herb_jar`           | `footed_herb_jar`   |               36 |                    36 |
| [D](props_d.png) | `lacquer_tray`       | `rimmed_tray`       |               36 |                    36 |
| [D](props_d.png) | `ceramic_vase`       | `footed_vase`       |               36 |                    36 |
| [D](props_d.png) | `rolled_scroll`      | `sealed_scroll`     |               48 |                    36 |
| [D](props_d.png) | `bonsai_dish`        | `potted_bonsai`     |               36 |                    48 |
| [E](props_e.png) | `paper_lantern`      | `ringed_lantern`    |               36 |                    36 |
| [E](props_e.png) | `minimal_books`      | `book_stack`        |               36 |                    36 |
| [E](props_e.png) | `coffee_carafe`      | `handled_carafe`    |               48 |                    48 |
| [E](props_e.png) | `desk_planter`       | `birch_planter`     |               24 |                    48 |
| [E](props_e.png) | `table_lamp`         | `desk_lamp`         |               48 |                    48 |
| [E](props_e.png) | `photo_stand`        | `framed_photo`      |               36 |                    36 |
| [E](props_e.png) | `datapad`            | `lit_datapad`       |               24 |                    36 |
| [E](props_e.png) | `sample_canister`    | `metal_canister`    |               48 |                    36 |
| [E](props_e.png) | `holo_puck`          | `beam_projector`    |               36 |                    36 |
| [E](props_e.png) | `tool_tray`          | `hammer_tray`       |               36 |                    48 |
| [E](props_e.png) | `diag_beacon`        | `pole_beacon`       |               24 |                    36 |
| [E](props_e.png) | `brass_candlestick`  | `lit_candlestick`   |               48 |                    48 |
| [F](props_f.png) | `apothecary_vials`   | `glowing_vials`     |               36 |                    48 |
| [F](props_f.png) | `astrolabe`          | `mounted_astrolabe` |               36 |                    48 |
| [F](props_f.png) | `coiled_gauges`      | `coil_meter`        |               36 |                    36 |
| [F](props_f.png) | `terracotta_amphora` | `handled_amphora`   |               48 |                    48 |
| [F](props_f.png) | `incense_brazier`    | `coal_brazier`      |               36 |                    36 |
| [F](props_f.png) | `trencher_plate`     | `oak_trencher`      |               36 |                    36 |
| [F](props_f.png) | `tankard`            | `brass_tankard`     |               36 |                    48 |
| [F](props_f.png) | `bread_loaf`         | `scored_loaf`       |               36 |                    36 |
| [F](props_f.png) | `ledger_coins`       | `open_ledger`       |               48 |                    36 |
| [F](props_f.png) | `cutting_board`      | `board_and_knife`   |               36 |                    36 |
| [F](props_f.png) | `smithy_tools`       | `smiths_hammer`     |               36 |                    48 |
| [F](props_f.png) | `iron_ingots`        | `ingot_stack`       |               36 |                    36 |
| [G](props_g.png) | `water_jug`          | `handled_jug`       |               24 |                    48 |
| [G](props_g.png) | `parchment_ink`      | `quill_and_ink`     |               36 |                    36 |
| [G](props_g.png) | `spice_jars`         | `spice_set`         |               36 |                    48 |
| [G](props_g.png) | `brass_scales`       | `balance_scales`    |               60 |                    84 |
| [G](props_g.png) | `craft_wares`        | `crafts_shelf`      |               36 |                    48 |
