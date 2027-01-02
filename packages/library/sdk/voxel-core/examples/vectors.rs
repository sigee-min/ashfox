use ashfox_voxel_core::*;
use std::sync::Arc;

#[cfg_attr(test, test)]
fn main() -> Result<(), Error> {
    let mut bytes = vec![1, 0, 0, 0, 63, 4, 0];
    for (id, rule) in [0u32, 0, 2, 1].into_iter().enumerate() {
        bytes.extend([id as u32, 0, rule].map(u32::to_le_bytes).concat());
    }
    bytes.extend([6, 0]);
    for (id, key) in [0, 1, 2, 3, 0, 0].into_iter().enumerate() {
        let h = if id < 4 { 64 } else { 1 };
        let count = if id == 5 { 2 } else { 1 };
        bytes.extend([0; 8]);
        bytes.extend([count, 0, 0, 0, 64, h, 64]);
        bytes.extend([key, 0].repeat(6));
    }
    bytes.extend([1, 1, 0, 64, 64, 64]);
    bytes.extend([0; 12]);
    #[cfg(not(target_arch = "wasm32"))]
    let trace = std::env::var_os("ASHFOX_VOXEL_VECTORS").is_some();
    #[cfg(not(target_arch = "wasm32"))]
    if trace {
        println!("{bytes:?}");
    }
    let pal = Arc::new(Palette::decode(&bytes).unwrap());
    let empty = Brick::empty(pal.clone());
    let corrupt = [(0, 64), (6, 9), (65, 0), (69, 2), (72, 9), (220, 0)];
    for (at, v) in corrupt {
        let mut bad = bytes.clone();
        bad[at] = v;
        assert!(Palette::decode(&bad).is_err());
    }
    let boxes = [[1., 0., 3., 5., 6., 9.], [2., 1., 3., 8., 9., 10.]];
    assert!(Block::custom("bad", 0, &boxes).is_err());
    assert!(Block::custom("bad", 1, &[[0.; 6]; 3]).is_err());
    let mut placement = [0; 21];
    placement[20] = 1;
    let turn = Placement::decode(&placement).unwrap();
    let cell = turn.world_cell([1, 0, 16]).unwrap();
    assert_eq!(address(cell), ([-2, 0, 0], 31));
    placement[12] = 17;
    let raised = Placement::decode(&placement).unwrap();
    assert_eq!(raised.world_cell([1, -1, 16]), Ok([-17, 15, 1]));
    placement[20] = 4;
    assert!(Placement::decode(&placement).is_err());
    let mut out = vec![[0; 2]; 12 * CELLS];
    let mut mesh = Mesher::new(out.len()).unwrap();
    let mut seed = 4265u32;
    for case in 0..8 {
        let mut b = empty.clone();
        for i in 0..CELLS {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let p = (i + i / 16 + i / 256) % 2;
            // A partial checkerboard and a three-block corner produce 6,062 quads.
            let dense = if i < 2016 { p } else { 0 };
            let value = [0, 1, p, 1 + p, seed as usize % 7, 3, 4, dense][case];
            b.set(i, value as u16).unwrap();
        }
        if case == 7 {
            b.set(3840, 1)?;
            b.set(3841, 2)?;
            b.set(3856, 2)?;
        }
        let mut raw = vec![0; BRICK_BYTES];
        b.write(&mut raw).unwrap();
        let restored = Brick::decode(pal.clone(), &raw).unwrap();
        #[cfg(not(target_arch = "wasm32"))]
        if trace && case == 7 {
            let n = mesh.mesh(&b, [None; 6], &mut out)?;
            assert_eq!(out[..n].iter().filter(|q| q[0] >> 30 != 3).count(), 6062);
            println!("[{raw:?},{:?}]", &out[..n]);
        }
        raw[0] ^= 1;
        assert!(Brick::decode(pal.clone(), &raw).is_err());
        assert!(Brick::decode(pal.clone(), &raw[1..]).is_err());
        assert!(b.set(0, 7).is_err() && b.set(CELLS, 0).is_err());
        for wrap in [false, true] {
            let halo = [wrap.then_some(&b); 6];
            let n = mesh.mesh(&b, halo, &mut out).unwrap();
            let mut copy = out[..n].to_vec();
            assert_eq!(mesh.mesh(&restored, halo, &mut copy), Ok(n));
            assert_eq!(copy, out[..n]);
            compare(&b, wrap, &copy);
        }
        if case == 1 {
            let mut page = [[42; 2]];
            assert!(mesh.mesh(&b, [None; 6], &mut page).is_err());
            let mut zero = Mesher::new(0).unwrap();
            assert!(zero.mesh(&b, [None; 6], &mut page).is_err());
            assert_eq!(page, [[42; 2]]);
        }
    }
    assert_eq!(empty.cells()[0], 0);
    // Slide two touching states through the same IDs, then revisit the first
    // topology with different endpoint ranks and materials.
    for width in [10u8, 32] {
        let mut stream = Mesher::new(out.len())?;
        let mut refused = Mesher::new(1)?;
        let mut plateau = None;
        let mut page = [[42; 2]; 1];
        for i in 0..=512 {
            let mut data = vec![63];
            for r in 1..64 {
                data.extend((r as f32 / 64.).to_le_bytes());
            }
            data.extend(&bytes[5..55]);
            data.extend([2, 0]);
            for code in [i, i + 1] {
                data.extend([0; 8]);
                data.push(width);
                for x in 0..width {
                    let h = 1 + (((code % 512) >> (x % 9)) & 1) as u8;
                    let lo = x + 4 + (i % 3) as u8;
                    data.extend([lo, 0, 0, lo + 1, h, 64]);
                    data.extend([(x + (i % 3) as u8) % 2, 0].repeat(6));
                }
            }
            let mut b = Brick::empty(Arc::new(Palette::decode(&data)?));
            b.set(0, 1)?;
            b.set(16, 2)?;
            assert_eq!(refused.mesh(&b, [None; 6], &mut page), Err(Error::Capacity));
            assert_eq!(page, [[42; 2]]);
            let count = stream.mesh(&b, [None; 6], &mut out)?;
            if i >= 256 {
                let bytes = (stream.surface_bytes(), refused.surface_bytes());
                assert_eq!(*plateau.get_or_insert(bytes), bytes);
            }
            if i % 64 == 0 {
                let mut fresh = vec![[0; 2]; count];
                assert_eq!(Mesher::new(count)?.mesh(&b, [None; 6], &mut fresh)?, count);
                assert_eq!(out[..count], fresh);
            }
        }
    }
    // Two opposite octants per cell, plus two isolated pairs of different materials.
    let end = bytes.len();
    bytes[end - 33..end - 30].fill(1);
    bytes[end - 16] = 1;
    let mut detail = Brick::empty(Arc::new(Palette::decode(&bytes)?));
    for i in [3840, 3844] {
        detail.set(i, 1)?;
        detail.set(i + 1, 2)?;
    }
    for i in 0..(PAGE_RECORDS - 20) / 12 - 1 {
        detail.set(i, 6)?;
    }
    for n in [PAGE_RECORDS - 12, PAGE_RECORDS, PAGE_RECORDS + 12] {
        assert_eq!(mesh.mesh(&detail, [None; 6], &mut out)?, n);
        assert_eq!(
            check_pages(vec![([0; 3], detail.clone())]).is_ok(),
            n <= PAGE_RECORDS
        );
        detail.set((n - 20) / 12, 6)?;
    }
    let light = Light {
        emission: 4,
        loss: 255,
    };
    let blocks = [
        Block::link("wall", &pal, 1, &[1], &[light], [0, 0])?,
        Block::link("wall", &pal, 2, &[1], &[light], [0, 0])?,
    ];
    let mut base = empty.clone();
    base.set(0, 1)?;
    let tiles = [Tile {
        demand: Demand::Draw,
        key: [0; 3],
        placement: raised,
        lighting: Lighting::Unlit,
        base: Some(base.cells()),
    }];
    let budget = Budget {
        resident: 2,
        pages: 1,
        records: out.len(),
        edits: 2,
        steps: CELLS,
    };
    let mut expected = Revision {
        world: "w",
        digest: "d",
        generation: 1,
        revision: 0,
    };
    let mut mixed = base.clone();
    mixed.set(2, 2)?;
    mixed.set(4, 3)?;
    let rows = [
        blocks[0],
        Block::link("wall_cutout", &pal, 4, &[1], &[light], [0, 0])?,
        Block::link("wall_pane", &pal, 3, &[1], &[light], [0, 0])?,
    ];
    let mut batch = tiles;
    batch[0].base = Some(mixed.cells());
    for lighting in [Lighting::Unlit, Lighting::Ground(&[0, 0])] {
        batch[0].lighting = lighting;
        let scene = World::open(expected, &rows, &batch, budget)?;
        let scene = Projection::subscribe(&scene, budget)?;
        let (_, quads, ends) = scene.geometry(0).unwrap();
        assert_eq!(ends, &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 18]);
        assert_eq!(quads.len(), 18);
    }
    // A rotated room at half-block elevation. Look out along local +X.
    let mut shell = [0; CELLS];
    for (i, value) in shell.iter_mut().enumerate() {
        let radius = [i % 16, i / 16 % 16, i / 256].map(|p| p.abs_diff(8));
        *value = u16::from(radius.into_iter().max() == Some(2));
    }
    batch[0].base = Some(&shell);
    batch[0].lighting = Lighting::Unlit;
    let mut room_budget = budget;
    room_budget.steps *= 16;
    let mut room = Arc::new(World::open(expected, &rows, &batch, room_budget)?);
    let cell = Cell(0, [10, 8, 8]);
    for after in [0, 1, 3, 2, 1] {
        let before = room.cell(cell)?;
        let edits = [Edit {
            cell,
            before,
            after,
        }];
        let commit = room.commit(next(&room), &edits, &[], &[], &mut || false)?;
        room = commit.snapshot;
        let sight = room.room_view(0, [-8.5, 17., 8.5]).unwrap();
        for z in [32., -32.] {
            let target = Bounds {
                min: [-9., 16., z],
                max: [-8., 18., z + 1.],
            };
            assert_eq!(sight.intersects(target), z > 0. && after != 1);
        }
        assert!(room.room_view(0, [-8.5, 17., 14.5]).is_none());
    }
    let mut terrain = tiles;
    let proxy = Block::resolved("wall", &pal, 1, 1, light, [0, 0], Surface::default())?
        .with_boxes(&[[-8., -8., -8., 24., 24., 24.]])?;
    let rows = [proxy];
    let flat = [Tile {
        placement: Placement::decode(&[0; 21])?,
        ..tiles[0]
    }];
    {
        let mut ground = Palette::decode(&bytes)?;
        ground.link_ground()?;
        let air = Light {
            emission: 0,
            loss: 1,
        };
        let plants = [
            Block::link("grass", &ground, 4, &[0], &[air], [63; 2])?,
            blocks[0],
        ];
        let mut cells = [0; CELLS];
        cells[0] = 2;
        let field = [Tile {
            base: Some(&cells),
            lighting: Lighting::Ground(&[0, 0]),
            ..flat[0]
        }];
        let w = World::open(expected, &plants, &field, budget)?;
        let cell = Cell(0, [0, 1, 0]);
        let live = edit_cell(&w, cell, 0, 1)?.snapshot;
        assert_eq!(live.cell(cell)?, 1);
        assert!(live.cell_box(cell, 0)?.is_none());
        let view = Projection::subscribe(&live, budget)?;
        let (page, quads, _) = view.geometry(0).unwrap();
        assert_eq!(quads.len(), 10);
        for (i, q) in quads.iter().enumerate() {
            let face = page.palette().faces()[(q[1] >> 21) as usize];
            assert_eq!(face.uv & 255 == Face::CROSSED, i >= 6);
            // Only a plant names the material it stands on.
            assert_eq!(face.uv >> 8 != 0, i >= 6);
        }
        // A plant is lit from its own side of the cell: behind a wall lies no light.
        let (mut rows, mut sides) = ([[0; 4]; 40], Vec::new());
        ground_vertices(&mut rows, quads, page.palette().faces(), |_, side| {
            sides.push(side);
            Ok([0; 4])
        })?;
        let own = [1, 0, 5, 4].map(|side| [side; 4]);
        assert_eq!(sides[24..], own.as_flattened()[..]);
        // An edit that ends the contact takes the plant along, across a brick border too:
        // removed, bottom slab, stair, block without collision, then top slab and full block.
        let solid =
            |name, state, mask| Block::link(name, &ground, state, &[mask], &[light], [0, 0]);
        let top = Block::resolved("s4", &ground, 1, 1, light, [0, 0], Surface::default())?
            .with_boxes(&[[0., 8., 0., 16., 16., 16.]])?;
        let kinds = [
            plants[0],
            solid("s0", 2, 1)?,
            solid("s1", 5, 1)?,
            solid("s2", 6, 1)?,
            solid("s3", 1, 0)?,
            top,
            solid("s5", 3, 1)?,
        ];
        let mut high = [0; CELLS];
        high[3840] = 2;
        let mut deep = field;
        deep[0].base = Some(&high);
        let leaf = GroundLeaf {
            at: [0; 2],
            side: 16,
            demand: Demand::Simulation,
        };
        let deep = World::open(expected, &kinds, &deep, budget)?.with_ground(vec![leaf])?;
        let (foot, root) = (Cell(0, [0, 15, 0]), Cell(0, [0, 16, 0]));
        let planted = edit_cell(&deep, root, 0, 1)?.snapshot;
        for (after, kept) in [(0, 0), (3, 0), (4, 0), (5, 0), (6, 1), (7, 1)] {
            let edited = edit_cell(&planted, foot, 2, after)?.snapshot;
            assert_eq!(edited.cell(root)?, kept, "ground {after}");
            // The saved cut carries the removal, and the cut before the edit returns both.
            for (from, cut) in [(&deep, &edited), (&edited, &planted)] {
                let loaded = reload(from, cut)?;
                assert_eq!(loaded.cell(root)?, cut.cell(root)?);
                assert_eq!(loaded.cell(foot)?, cut.cell(foot)?);
            }
        }
        let both = [(foot, 2), (root, 1)].map(|(cell, before)| Edit {
            cell,
            before,
            after: 0,
        });
        let commit = planted.commit(next(&planted), &both, &[], &[], &mut || false)?;
        assert_eq!(commit.diff.cells, both);
        let eye = [0.5, 2.5, 0.5];
        let down = [0., -2., 0.];
        assert_eq!(live.ray(eye, down, u32::MAX)?.unwrap().cell, cell);
        assert_eq!(live.ray(eye, down, 1)?.unwrap().cell, Cell(0, [0; 3]));
        let loaded = reload(&w, &live)?;
        assert_eq!(loaded.cell(cell)?, 1);
        let cleared = edit_cell(&loaded, cell, 1, 0)?.snapshot;
        assert_eq!(cleared.cell(Cell(0, [0; 3]))?, 2);
        assert_eq!(cleared.delta().count(), 0);

        // Pair the mask with a solid tile. A joined crown stands on recessed walls of it.
        let mut paired = bytes.clone();
        paired[5] += 1;
        paired.splice(
            7 + 4 * 12..7 + 4 * 12,
            [4u32, 0, 0].map(u32::to_le_bytes).concat(),
        );
        let leaves = Palette::decode(&paired)?;
        let surface = Surface {
            flags: 4,
            albedo: [0.; 3],
        };
        let leaf = Block::resolved("oak", &leaves, 4, 0, air, [63; 2], surface)?;
        let rows = [plants[0], leaf];
        let w = World::open(expected, &rows, &field, budget)?;
        for (above, opaque, total) in [(1, 4, 76), (2, 10, 146)] {
            let live = edit_cell(&w, cell, 0, above)?.snapshot;
            let view = Projection::subscribe(&live, budget)?;
            let (page, quads, ends) = view.geometry(0).unwrap();
            assert_eq!((ends[5], quads.len()), (opaque, total));
            for q in &quads[..opaque as usize] {
                let face = page.palette().faces()[(q[1] >> 21) as usize];
                let wall = [Face::CROSSED, Face::BACKING][above as usize - 1];
                assert_eq!(face.uv, wall);
            }
            let tiers: Vec<_> = quads[opaque as usize..]
                .iter()
                .map(|&q| sprig_tier(q))
                .collect();
            assert!(tiers.is_sorted_by(|a, b| a >= b) && tiers.contains(&Some(0)));
            assert!(tiers.iter().all(|t| t.is_some()));
        }
        // A leaf that leaves or returns where four bricks meet, at negative cells too, reaches
        // every crown that a world stored in that state would draw otherwise.
        let keys = [[-1, -1], [-1, 0], [0, -1], [0, 0]];
        let canopy = |hole: bool| {
            keys.map(|[kx, kz]| -> [u16; CELLS] {
                std::array::from_fn(|i| {
                    let p = [(i % 16) as i32 + 16 * kx, (i / 16 % 16) as i32 + 16 * kz];
                    let leaf = p.iter().all(|v| (-2..2).contains(v)) && (4..7).contains(&(i / 256));
                    2 * u16::from(leaf && !(hole && p == [0, 0] && i / 256 == 5))
                })
            })
        };
        let stored = [canopy(false), canopy(true)];
        let budget = Budget {
            resident: 8,
            pages: 4,
            records: 4 * out.len(),
            ..budget
        };
        let mut worlds = Vec::new();
        for bases in &stored {
            let pages = std::array::from_fn::<_, 4, _>(|i| Tile {
                key: [keys[i][0], 0, keys[i][1]],
                base: Some(&bases[i]),
                ..field[0]
            });
            worlds.push(Arc::new(World::open(expected, &rows, &pages, budget)?));
        }
        let mut w = worlds[0].clone();
        let mut view = Projection::subscribe(&w, budget)?;
        for (before, after, same) in [(2, 0, 1), (0, 2, 0)] {
            let next = edit_cell(&w, Cell(0, [0, 5, 0]), before, after)?;
            w = next.snapshot;
            view.consume(&w, &next.diff)?.publish();
            let fresh = Projection::subscribe(&worlds[same], budget)?;
            for i in 0..4 {
                assert_eq!(view.geometry(i).unwrap().1, fresh.geometry(i).unwrap().1);
            }
        }
        let patched = |at: usize, v: u8| {
            let mut bytes = paired.clone();
            bytes[at] = v;
            Palette::decode(&bytes)
        };
        let (closed_first, other) = (patched(7, 4)?, patched(7 + 4 * 12, 9)?);
        let single = |p, id| Block::resolved("bud", p, id, 0, air, [63; 2], Surface::default());
        let twin = Block::resolved("bud", &other, 4, 0, air, [63; 2], surface)?;
        let mut pair = [leaves.faces()[3], leaves.faces()[4]];
        pair[1].uv |= Face::BACKING;
        let shut = single(&closed_first, 1)?;
        let open = [single(&leaves, 4)?, single(&leaves, 2)?];
        for [a, b] in [[shut; 2], open, [twin; 2]] {
            let mut cells = [0; CELLS];
            (cells[0], cells[1]) = (1, 2);
            for edited in [false, true] {
                cells[256] = if edited { 0 } else { 3 };
                let (rows, mut field) = ([a, b, leaf], field);
                field[0].base = Some(&cells);
                let mut w = Arc::new(World::open(expected, &rows, &field, budget)?);
                if edited {
                    w = edit_cell(&w, cell, 0, 3)?.snapshot;
                }
                let view = Projection::subscribe(&w, budget)?;
                let page = view.geometry(0).unwrap().0;
                let state = page.palette().state(page.cells()[256]).unwrap();
                let k = state.boxes()[0].faces[0] as usize;
                assert_eq!(page.palette().faces()[k..k + 2], pair);
            }
        }
        for broken in [Palette::decode(&bytes)?, patched(7 + 4 * 12 + 8, 1)?] {
            let oak = Block::resolved("oak", &broken, 4, 0, air, [63; 2], surface)?;
            let rows = [plants[0], oak];
            let w = World::open(expected, &rows, &field, budget)?;
            assert!(Projection::subscribe(&w, budget).is_err_and(|e| e == Error::Palette));
        }
        // 2,046 single faces, a closed one first, leave room for one pair which two crowns share.
        for n in [2046u16, 2047] {
            let mut full = vec![0];
            full.extend(n.to_le_bytes());
            full.extend([4u32, 0, 0].map(u32::to_le_bytes).concat());
            for i in 1..u32::from(n) {
                full.extend([100 + i, 0, 0].map(u32::to_le_bytes).concat());
            }
            full.extend(n.div_ceil(6).to_le_bytes());
            for s in 0..n.div_ceil(6) {
                full.extend([0; 8]);
                full.extend([1, 0, 0, 0, 64, 64, 64]);
                (0..6).for_each(|d| full.extend((s * 6 + d).min(n - 1).to_le_bytes()));
            }
            let full = Palette::decode(&full)?;
            let mut rows = (1..=n.div_ceil(6))
                .map(|id| Block::resolved("bud", &full, id, 0, air, [63; 2], Surface::default()))
                .collect::<Result<Vec<_>, _>>()?;
            rows.extend([leaf, leaf]);
            let cells = std::array::from_fn(|i| if i < rows.len() { i as u16 + 1 } else { 0 });
            let mut field = field;
            field[0].base = Some(&cells);
            let w = World::open(expected, &rows, &field, budget)?;
            assert_eq!(Projection::subscribe(&w, budget).is_ok(), n == 2046);
        }
    }
    let mut lower = empty.clone();
    for i in 0..2724 {
        lower.set(i, ((i + i / 16 + i / 256) % 2) as u16)?;
    }
    for z in [3, 7, 11] {
        for x in 3..11 {
            lower.set(3840 + z * 16 + x, 1)?;
        }
    }
    let mut upper = empty.clone();
    upper.set(3 * 16 + 3, 1)?;
    let mut pair = [tiles[0]; 2];
    pair[0].key[1] = -1;
    pair[0].base = Some(lower.cells());
    pair[1].base = Some(upper.cells());
    let cmd = Command {
        expected,
        sequence: 1,
    };
    let budget2 = Budget { pages: 2, ..budget };
    let w = World::open(expected, &blocks[..1], &pair, budget2)?;
    let edit = Edit {
        cell: Cell(raised.id, [3, 0, 7]),
        before: 0,
        after: 1,
    };
    let result = w.commit(cmd, &[edit], &[], &[], &mut || false)?;
    let count = |view: &Projection| {
        (0..2)
            .map(|i| view.geometry(i).unwrap().1.len())
            .sum::<usize>()
    };
    let live = count(&Projection::subscribe(&w, budget2)?);
    let complete = Projection::subscribe(&result.snapshot, budget2)?;
    let needed = live + count(&complete);
    assert_eq!(complete.geometry(0).unwrap().1.len(), 8194);
    for records in [live, needed - 1, needed, needed + 1] {
        let mut view = Projection::subscribe(&w, Budget { records, ..budget2 })?;
        let before = view.geometry(0).unwrap().1.to_vec();
        if records < needed {
            assert!(matches!(
                view.consume(&result.snapshot, &result.diff),
                Err(Error::BrickCapacity {
                    resource: PageResource::ResidentRecords,
                    ..
                })
            ));
            assert_eq!(view.geometry(0).unwrap().1, before);
        } else {
            view.consume(&result.snapshot, &result.diff)?.publish();
            assert_eq!(view.geometry(0).unwrap().1, complete.geometry(0).unwrap().1);
        }
        assert_eq!(result.snapshot.cell(edit.cell)?, 1);
        assert_eq!(w.revision(), expected);
        assert_eq!(w.cell(edit.cell)?, 0);
    }
    let mut beam = empty.clone();
    for x in 0..8 {
        beam.set(4080 + x, 1)?;
    }

    for n in [1, 2, 5] {
        let mut ends = empty.clone();
        let mut diagonal = pair;
        diagonal[0].base = Some(beam.cells());
        diagonal[1].key = [0, 0, 1];
        for x in 0..n {
            ends.set(x, 1 + (x % 2) as u16)?;
        }
        diagonal[1].base = Some(ends.cells());
        diagonal[1].demand = Demand::Halo;
        let evicted = World::open(expected, &blocks, &diagonal, budget2)?;
        let view = Projection::subscribe(&evicted, budget2)?;
        assert_eq!(view.geometry(0).unwrap().1.len(), 6);
        diagonal[1].demand = Demand::Draw;
        let scene = World::open(expected, &blocks, &diagonal, budget2)?;
        let mut view = Projection::subscribe(&scene, budget2)?;
        let (_, q, ranges) = view.geometry(0).unwrap();
        let mut cuts = Vec::new();
        for (i, &[a, b]) in q.iter().enumerate() {
            if a >> 30 != 3 {
                continue;
            }
            let [lo, hi] = quad_owner(q, i)?;
            let face = ((lo >> 30) * 2 + (hi >> 20 & 1)) as usize;
            assert!((ranges[face - 1]..ranges[face]).contains(&(i as u32)));
            assert_eq!(hi & 1023, 511);
            if face == 5 {
                cuts.extend([b & 1023, b >> 10].into_iter().filter(|&v| v != 0));
            }
        }
        assert_eq!(cuts, (1..=n as u32).map(|x| 64 * x).collect::<Vec<_>>());
        let edit = Edit {
            cell: Cell(raised.id, [0, 0, 16]),
            before: 1,
            after: 0,
        };
        let edit = scene.commit(cmd, &[edit], &[], &[], &mut || false)?;
        let pending = view.consume(&edit.snapshot, &edit.diff)?;
        if n == 1 {
            assert_eq!(pending.geometry(1).unwrap().1.len(), 6);
        }
    }
    for edge in [
        [3 << 30, 1],
        [3 << 30 | 2, 1],
        [3 << 30 | 1, 64],
        [3 << 30 | 1, 2 | 1 << 10],
    ] {
        assert!(quad_owner(&[[0, 63], edge], 1).is_err());
    }
    let mixed = blocks
        .into_iter()
        .chain(Block::custom("widget", 0x24, &boxes)?)
        .collect::<Vec<_>>();
    let mut installed = Arc::new(World::open(expected, &mixed, &flat, budget)?);
    let cell = Cell(0, [0; 3]);
    for state in [2, 5] {
        for facing in 0..4 {
            let value = CellValue {
                block_id: 2,
                facing,
                state,
            };
            let after = installed.resolve(value, 1)?;
            let before = installed.cell(cell)?;
            installed = edit_cell(&installed, cell, before, after)?.snapshot;
            assert_eq!(installed.delta().next(), Some(DeltaCell { cell, value }));
            let bounds = installed.cell_box(cell, 0)?.unwrap();
            let [x, y, z] = core::array::from_fn(|i| (bounds.min[i] + bounds.max[i]) / 2.);
            let hit = installed.ray([x, y, z], [0., 1., 0.], 1)?.unwrap();
            assert_eq!(hit.cell, cell);
            assert_eq!(installed.ray([0., 0., 0.], [0., 1., 0.], 1)?, None);
        }
    }
    let world = World::open(expected, &rows, &flat, budget)?;
    let diagonal = [64. / 3f64.sqrt(); 3];
    assert_eq!(world.ray([2.; 3], diagonal, 1)?, None);
    let hit = world.ray([-36.5; 3], diagonal, 1)?.unwrap();
    assert_eq!(hit.time, 36. / diagonal[0]);
    assert_eq!(hit.normal, [-1, 0, 0]);
    for axis in 0..3 {
        for sign in [-1, 1] {
            let mut origin = [-0.5; 3];
            origin[axis] = 0.5 + 2. * f64::from(sign);
            let mut normal = [0; 3];
            normal[axis] = sign;
            let v = normal.map(|n| -2. * f64::from(n));
            let h = world.ray(origin, v, 1)?.unwrap();
            assert_eq!((h.cell, h.time, h.normal), (Cell(0, [0; 3]), 0.5, normal));
            let inside = world.ray([1.25; 3], v, 1)?.unwrap();
            assert_eq!((inside.time, inside.normal), (0., [0; 3]));
        }
    }
    terrain[0].lighting = Lighting::Ground(&[0, 0]);
    for (state, phase) in [(1, 0), (5, 128)] {
        let rows = [Block::link("wall", &pal, state, &[1], &[light], [0, 0])?];
        let ground = World::open(expected, &rows, &terrain, budget)?;
        let ground = Projection::subscribe(&ground, budget)?;
        let (brick, quads, _) = ground.geometry(0).unwrap();
        let side = quads.iter().find(|q| q[0] >> 30 == 2).unwrap();
        assert_eq!(brick.palette().faces()[(side[1] >> 21) as usize].uv, phase);
    }
    let mut floating = flat;
    floating[0].lighting = Lighting::Ground(&[255, 16]);
    let sky_budget = Budget {
        pages: 2,
        steps: 65536,
        ..budget
    };
    let mut faces = vec![[0; 2]; 6 * CELLS];
    // Two cells under a solid roof, opening onto x = 0 in the next page.
    let mut porch = [1; CELLS];
    let mut sky = [0; CELLS];
    porch[286..288].fill(0);
    porch[334] = 0; // Sealed pockets at x=14 and z=4,6.
    porch[366] = 0;
    sky[286..288].copy_from_slice(&[152, 210]);
    let mut stop = [0; CELLS];
    stop[272] = 1;
    let albedo = [0.; 3];
    let surface = Surface { flags: 3, albedo };
    let mut rock = light;
    rock.emission = 0;
    let stone = [Block::resolved("wall", &pal, 1, 1, rock, [0, 0], surface)?];
    let mut cap = sky_budget;
    cap.pages = 3;
    cap.resident = 3;
    let building = |id, x| {
        let mut t = flat[0];
        t.lighting = Lighting::Structure {
            size: [16; 3],
            sky: &sky,
            mask: None,
        };
        t.base = Some(&porch);
        t.placement.id = id;
        t.placement.translation[0] = x;
        t
    };
    // A ground page can include the building's own shadow without covering its air.
    let mut ground = floating[0];
    ground.base = Some(empty.cells());
    let mut field = [4, 0].repeat(2 * CELLS);
    field[2 * (6 * 16 + 2 * 256) + 1] = 10;
    ground.lighting = Lighting::Ground(&field);
    let rooms = [ground, building(2, -14)];
    let mut w = Arc::new(World::open(expected, &stone, &rooms, cap)?);
    let mut view = Projection::subscribe(&w, cap)?;
    for (x, sky) in [(0, 152), (1, 210), (2, 4), (1, 210), (0, 152)] {
        let got = view.environment_light([x, 2, 1], |_| true)?;
        assert_eq!(got, Some([sky, 0]));
    }
    for (z, lamp) in [(4, 0), (6, 10)] {
        let got = view.environment_light([0, 2, z], |_| true)?;
        assert_eq!(got, Some([0, lamp]));
    }
    for (before, after) in [(0, 1), (1, 0)] {
        let next = edit_cell(&w, Cell(0, [0, 4, 1]), before, after)?;
        w = next.snapshot;
        view.consume(&w, &next.diff)?.publish();
        view.shade(1, &mut faces)?;
        let at = [0, 2, 1];
        let sky = faces[CELLS + 285][0];
        assert_eq!(sky == 152, after == 0);
        assert_eq!(view.environment_light(at, |_| true)?.unwrap()[0], sky);
        let mut pages = [vec![], vec![]];
        for (i, page) in pages.iter_mut().enumerate() {
            view.environment_page(i, page)?;
        }
        let web = w.directory_light(at, |_| true, |i, j| pages[i].get(j).copied())?;
        assert_eq!(web.unwrap()[0], sky);
    }
    for (mut blocker, layer) in [
        (floating[0], 0),
        (floating[0], 3),
        (building(1, 0), 0),
        (building(1, 0), 3),
    ] {
        blocker.key[1] = layer;
        if let Lighting::Structure { ref mut size, .. } = blocker.lighting {
            size[1] += 16 * layer;
        }
        let cell = Cell(blocker.placement.id, [0, 16 * layer + 1, 1]);
        let face = CELLS + 285;
        let check = |faces: &[[u8; 2]], value, cold| {
            assert_eq!(faces[face][0], value, "{cell:?}");
            if layer > 0 {
                // The continuing wall samples exterior sky and rain above the opening.
                let shaded = if cold { 0 } else { 226 };
                assert_eq!(faces[CELLS + 543][0], if value == 0 { shaded } else { 255 });
            }
        };
        let mut tiles = [blocker, building(2, -16), building(3, 32)];
        let mut w = World::open(expected, &stone, &tiles, cap)?;
        for (page, value) in [(None, 0), (Some(empty.cells()), 152), (None, 0)] {
            tiles[0].base = page;
            w = w.reopen(expected, &stone, &tiles, cap)?;
            Projection::subscribe(&w, cap)?.shade(1, &mut faces)?;
            check(&faces, value, page.is_none());
        }
        tiles[0].base = Some(&stop);
        let mut w = Arc::new(w.reopen(expected, &stone, &tiles, cap)?);
        let mut view = Projection::subscribe(&w, cap)?;
        view.shade(1, &mut faces)?;
        check(&faces, 0, false);
        for (before, after, value) in [(1, 0, 152), (0, 1, 0)] {
            let next = edit_cell(&w, cell, before, after)?;
            w = next.snapshot;
            let draw = view.consume(&w, &next.diff)?;
            let slot = draw.dirty().iter().position(|d| d.tile == 1).unwrap();
            draw.shade(slot, &mut faces)?;
            check(&faces, value, false);
            draw.publish();
            for p in [&view, &Projection::subscribe(&w, cap)?] {
                for (i, v) in [(1, value), (2, 152)] {
                    p.shade(i, &mut faces)?;
                    check(&faces, v, false);
                }
            }
        }
    }
    // A slit through adjoining cells crosses the brick seam. Opposite halves seal it.
    let mut slabs = bytes[..55].to_vec();
    slabs.extend([3, 0]);
    for bounds in [
        [0, 0, 0, 64, 1, 64],
        [0, 1, 0, 64, 64, 64],
        [0, 0, 0, 1, 64, 64],
    ] {
        slabs.extend([0; 8]);
        slabs.push(1);
        slabs.extend(bounds);
        slabs.extend([0; 12]);
    }
    let p = Palette::decode(&slabs)?;
    let mut gates = stone.to_vec();
    for (n, s) in [(1, "x"), (2, "y"), (3, "z")] {
        let gate = Block::resolved(s, &p, n, 1, rock, [0, 0], surface)?;
        gates.push(gate);
    }
    let mut tunnel = [porch, [0; CELLS]];
    tunnel[0][287] = 2;
    tunnel[1][272] = 2;
    let pair = [0, 1].map(|i| Tile {
        key: [i as i32, 0, 0],
        base: Some(&tunnel[i]),
        lighting: Lighting::Structure {
            size: [32, 16, 16],
            sky: &[0],
            mask: None,
        },
        ..building(1, 0)
    });
    let mut w = Arc::new(World::open(expected, &gates, &pair, cap)?);
    let mut view = Projection::subscribe(&w, cap)?;
    let gate = Cell(1, [16, 1, 1]);
    for after in [3, 2, 4, 2, 1, 2] {
        let next = edit_cell(&w, gate, w.cell(gate)?, after)?;
        w = next.snapshot;
        view.consume(&w, &next.diff)?.publish();
        for p in [&view, &Projection::subscribe(&w, cap)?] {
            p.shade(0, &mut faces)?;
            assert_eq!(faces[CELLS + 285][0] > 0, after == 2);
            // The recessed top sees the slit, but the solid ceiling cannot transmit it.
            assert_eq!(faces[3 * CELLS + 287][0] > 0, after == 2);
            assert_eq!(faces[3 * CELLS + 543][0], 0);
            assert_eq!(faces[3 * CELLS + 31][0], 0);
        }
    }
    // A house of two bricks across four ground tiles, with terrain in a door over a cellar.
    let mut field = [255, 16].repeat(2 * CELLS);
    field[1024..1536].fill(0); // The lower half tick is solid in the door.
    let mut ground = Palette::decode(&bytes)?;
    ground.link_ground()?;
    let clear = Light { loss: 1, ..rock };
    gates.push(Block::link("zinnia", &ground, 4, &[0], &[clear], [63; 2])?);
    (cap.pages, cap.resident) = (6, 6);
    let corners = [[-1, 0, -1], [-1, 0, 0], [0, 0, -1], [0; 3]];
    let country = |cell: &dyn Fn([i32; 3]) -> u16| {
        corners.map(|key| {
            core::array::from_fn::<_, CELLS, _>(|j| {
                let p = [j % 16, j / 256, j / 16 % 16];
                cell([0, 1, 2].map(|a| 16 * key[a] + p[a] as i32))
            })
        })
    };
    let mut house = [[0; CELLS]; 2];
    for i in (0..144).filter(|i| i % 72 != 8) {
        house[i % 18 / 16][i % 18 % 16 + 16 * (i / 18 % 4) + 256 * (i / 72)] = 1;
    }
    let (size, sky, mask) = ([18, 2, 4], &[255][..], None);
    let walls = Lighting::Structure { size, sky, mask };
    for yaw in 0..4 {
        placement[20] = yaw;
        let mut frame = Placement::decode(&placement)?;
        frame.id = 1;
        frame.translation = [[-9, 0, -2], [2, 0, -9], [9, 0, 2], [-2, 0, 9]][yaw as usize];
        let door = frame.world_cell([8, 0, 0])?;
        let [x, _, z] = frame.world_cell([15, 0, -1])?;
        // Beside the wall, farther out, in the outer ring, and the height of a roof.
        for (near, far, rim, roof, low, high) in [
            (0, 0, 0, 0, 255, 255),
            (2, 2, 2, 0, 255, 255),
            (5, 1, 1, 0, 255, 255), // Plants between the house and a bank,
            (0, 5, 1, 0, 255, 255), // and at it and one cell away.
            (0, 0, 0, 3, 2, 254),
            (2, 2, 2, 3, 2, 254),
            (3, 3, 3, 0, 2, 254),
            (2, 2, 1, 2, 0, 0),
            (3, 3, 1, 0, 0, 0),
            (3, 2, 2, 2, 0, 0), // Opposite halves do not touch.
        ] {
            let land = country(&|[x, y, z]| {
                let (u, v) = if yaw % 2 == 0 { (x, z) } else { (z, x) };
                let gap = (-9 - u).max(u - 8).max(-2 - v).max(v - 1);
                match (y, gap) {
                    (0 | 1, _) if [x, z] == [door[0], door[2]] => near * y as u16,
                    (1, 1..5) => [near, far, far, rim][gap as usize - 1],
                    _ => u16::from(y == 0 || (y == roof && gap < 5)),
                }
            });
            let mut tiles = [flat[0]; 6];
            for (i, t) in tiles.iter_mut().enumerate() {
                if i < 4 {
                    (t.key, t.base) = (corners[i], Some(&land[i]));
                    t.lighting = Lighting::Ground(if near == 2 { &field } else { &[255, 16] });
                } else {
                    (t.key[0], t.base) = (i as i32 - 4, Some(&house[i - 4]));
                    (t.placement, t.lighting) = (frame, walls);
                }
            }
            let mut w = Arc::new(World::open(expected, &gates, &tiles, cap)?);
            let mut view = Projection::subscribe(&w, cap)?;
            let side = Cell(0, [x, 1, z]);
            let steps = if high == 255 { 4 } else { 1 };
            for state in [near, 1, 0, near].into_iter().take(steps) {
                let next = edit_cell(&w, side, w.cell(side)?, state)?;
                w = next.snapshot;
                view.consume(&w, &next.diff)?.publish();
                for p in [&view, &Projection::subscribe(&w, cap)?] {
                    let mut out = [vec![[0; 2]; 6 * CELLS], faces.clone()];
                    p.shade(4, &mut out[0])?;
                    p.shade(5, &mut out[1])?;
                    let at = |f: usize, x: usize, z: usize| {
                        out[x / 16][f * CELLS + 256 + x % 16 + 16 * z][0]
                    };
                    let (door, cellar) = (at(4, 8, 1), out[0][4 * CELLS + 24][0]);
                    assert!(near == 3 || door >= low / 2 && (near != 2 || cellar == 0));
                    let ends = (0..4).flat_map(|z| [at(0, 0, z), at(1, 17, z)]);
                    let long = (0..18).flat_map(|x| [at(4, x, 0), at(5, x, 3)]);
                    for (i, light) in ends.chain(long).enumerate() {
                        let high = if (i, state) == (38, 1) { 0 } else { high };
                        let lit = low.min(high)..=high;
                        assert!(i == 24 || lit.contains(&light), "{yaw} {i} {light}");
                    }
                    for i in 0..4 {
                        let (page, quads, _) = p.geometry(i).unwrap();
                        let faces = page.palette().faces();
                        let plant = |q: &Quad| faces[(q[1] >> 21) as usize].uv & 64 != 0;
                        for q in quads.iter().filter(|q| q[0] >> 30 < 3 && plant(q)) {
                            let mut row = [[0; 4]; 4];
                            ground_vertices(&mut row, &[*q], faces, |at, f| p.corner(i, at, f))?;
                            assert!(row.iter().all(|light| light[0] > 32), "{row:?}");
                        }
                    }
                }
            }
        }
    }
    tunnel[1][272] = 4;
    let mask = SkyMask::new(&gates, &tunnel[1])?;
    for (pose, offset, lit) in [
        (flat[0].placement, [16, 0, 0], false),
        (flat[0].placement, [16, -1, 0], true),
        (flat[0].placement, [16, 1, 0], false),
        (turn, [18, 0, 1], true),
    ] {
        let mut other = building(2, 0);
        other.base = None;
        other.placement = pose;
        other.placement.id = 2;
        other.placement.translation = offset;
        let cold = World::open(expected, &gates, &[other], cap)?;
        let at = [16.25, 0., 1.25];
        assert_eq!(cold.rain_top(at, |_| true), Err(Error::Unavailable));
        assert!(cold.rain_top([16.25, 32., 1.25], |_| true)? < 32.);
        if let Lighting::Structure { mask: slot, .. } = &mut other.lighting {
            *slot = Some(&mask);
        }
        let pair = [
            Tile {
                base: Some(&tunnel[0]),
                ..building(1, 0)
            },
            other,
        ];
        let w = World::open(expected, &gates, &pair, cap)?;
        Projection::subscribe(&w, cap)?.shade(0, &mut faces)?;
        assert_eq!(faces[CELLS + 285][0] > 0, lit);
        assert_eq!(w.rain_top(at, |_| true)?, 2. + f64::from(offset[1]) * 0.5);
    }
    for (width, center) in [(13, 80), (15, 60), (17, 42)] {
        let mut plates = vec![[0; CELLS]; if width > 16 { 4 } else { 1 }];
        for x in 0..width {
            for z in 0..width {
                let page = &mut plates[2 * (x / 16) + z / 16];
                let i = x % 16 + 16 * (z % 16);
                page[i] = 1;
                page[i + 1024] = 1;
            }
        }
        let middle = 17 * (width / 2);
        plates[0][middle + 1024] = 0;
        let mut tiles = Vec::new();
        for (i, page) in plates.iter().enumerate() {
            let mut tile = building(1, 0);
            tile.key = [i as i32 / 2, 0, i as i32 % 2];
            tile.base = Some(page);
            if let Lighting::Structure { ref mut size, .. } = tile.lighting {
                *size = [width as i32, 5, width as i32];
            }
            tiles.push(tile);
        }
        cap.pages = tiles.len();
        cap.resident = tiles.len();
        let w = World::open(expected, &stone, &tiles, cap)?;
        let m = width as i32 / 2;
        let roof = edit_cell(&w, Cell(1, [m, 4, m]), 0, 1)?;
        Projection::subscribe(&roof.snapshot, cap)?.shade(0, &mut faces)?;
        assert_eq!(faces[3 * CELLS + middle][0], center);
    }
    // A cover at y=18 shelters the air below it, which keeps two wall
    // cells dry, across the brick edge at y=16. Placing and removing it matches a fresh load.
    let at = |y: usize| 64 + 256 * (y % 16);
    let mut wall = [[0; CELLS]; 2];
    let mut open = [[255; CELLS]; 2];
    for y in 0..17 {
        (wall[y / 16][at(y)], open[y / 16][at(y)]) = (1, 0);
    }
    let stack = [0, 1].map(|i| Tile {
        key: [0, i as i32, 0],
        base: Some(&wall[i]),
        lighting: Lighting::Structure {
            size: [16, 32, 16],
            sky: &open[i],
            mask: None,
        },
        ..building(1, 0)
    });
    let w = World::open(
        expected,
        &stone,
        &[
            stack[0],
            Tile {
                base: None,
                ..stack[1]
            },
        ],
        cap,
    )?;
    // Nothing is shaded before the upper brick is resident.
    let early = Projection::subscribe(&w, cap).err();
    assert_eq!(early, Some(Error::Unavailable));
    let mut w = Arc::new(w.reopen(expected, &stone, &stack, cap)?);
    let mut view = Projection::subscribe(&w, cap)?;
    for (before, after) in [(0, 0), (0, 1), (1, 0)] {
        if before != after {
            let next = edit_cell(&w, Cell(1, [0, 18, 4]), before, after)?;
            w = next.snapshot;
            let draw = view.consume(&w, &next.diff)?;
            assert!(draw.dirty().iter().any(|d| d.tile == 0));
            draw.publish();
        }
        let fresh = Projection::subscribe(&w, cap)?;
        let mut loaded = faces.clone();
        for (y, dry) in [(14, 0), (15, after), (16, after)] {
            view.shade(y / 16, &mut faces)?;
            fresh.shade(y / 16, &mut loaded)?;
            assert!(faces == loaded, "{y} {after}");
            assert_eq!(faces[at(y)][0] & 1 == 0, dry == 1, "{y} {after}");
        }
    }
    // Ground fills the lower half of the cell before the foot, so rain reaches its open half.
    // The roof ends covered air above a wall of `high` cells. A third cell down is wet.
    let mut soil = [0; CELLS];
    soil[..256].fill(1);
    for (high, roof, wet) in [(1, false, 1), (1, true, 0), (2, true, 0), (3, true, 1)] {
        let mut foot = [0; CELLS];
        let mut air = [255; CELLS];
        for y in (0..high).chain(roof.then_some(high + 1)) {
            (foot[at(y)], air[at(y)]) = (1, 0);
        }
        if roof {
            air[at(high)] = 200;
        }
        let mut house = building(2, 4);
        house.base = Some(&foot);
        house.placement.translation[1] = 1;
        house.lighting = Lighting::Structure {
            size: [8, 16, 8],
            sky: &air,
            mask: None,
        };
        let mut ground = floating[0];
        ground.base = Some(&soil);
        let w = World::open(expected, &stone, &[ground, house], cap)?;
        Projection::subscribe(&w, cap)?.shade(1, &mut faces)?;
        assert_eq!(faces[at(0)][0] & 1, wet);
    }
    let row = Coverage {
        key: [0; 3],
        solid: false,
        edited: false,
        visible: false,
        reachable: false,
        pinned: false,
    };
    let mut ground = [[0; 3], [1, 1, 0], [1, 3, 0]].map(|key| Coverage { key, ..row });
    ground[0].visible = true;
    let plan = terrain_demand(&ground, ground.len(), &[])?;
    assert!(plan.baked[2] == Demand::Halo);
    let mask = SkyMask::new(&mixed, &shell)?;
    placement[0] = 7;
    placement[12] = 33;
    for yaw in 0..4 {
        placement[20] = yaw;
        placement[8] = 16 * u8::from(matches!(yaw, 1 | 2));
        placement[16] = 16 * u8::from(yaw >= 2);
        let frame = Placement::decode(&placement)?;
        let size = [16; 3];
        let demand = structure_demand(&[row], &[], &plan.sky, frame, size)?[0];
        let sample = |demand, base, mask| {
            let building = Tile {
                placement: frame,
                lighting: Lighting::Structure {
                    sky: &[255],
                    size,
                    mask,
                },
                demand,
                base,
                ..floating[0]
            };
            let w = World::open(expected, &mixed, &[floating[0], building], sky_budget)?;
            Projection::subscribe(&w, sky_budget)?.corner(0, [8, 32, 8], 3)
        };
        let reference = sample(Demand::Halo, Some(&shell), None)?;
        assert!(reference[0] < 255 && demand == Demand::Sky);
        assert_eq!(sample(demand, None, Some(&mask))?, reference);
        assert!(matches!(
            sample(Demand::Absent, None, None),
            Err(Error::MissingSky { owner: 7, .. })
        ));
    }
    let sparse_world = World::open(expected, &mixed, &floating, sky_budget)?.with_ground(
        [[-1, -1], [-1, 0], [0, -1], [0, 0]]
            .map(|at| GroundLeaf {
                at,
                side: 32,
                demand: Demand::Draw,
            })
            .to_vec(),
    )?;
    let mut sparse_world = Arc::new(sparse_world);
    let mut view = Projection::subscribe(&sparse_world, sky_budget)?;
    let cell = Cell(0, [8, 8192, 8]);
    for (before, after) in [(0, 1), (1, 3), (3, 0)] {
        let result = edit_cell(&sparse_world, cell, before, after)?;
        assert_eq!(sparse_world.cell(cell)?, before);
        sparse_world = result.snapshot;
        view.consume(&sparse_world, &result.diff)?.publish();
        assert_eq!(sparse_world.cell(cell)?, after);
        assert_eq!(view.corner(0, [8, 31, 8], 3)?[0] < 255, after == 1);
        assert_eq!(sparse_world.resident(), 1 + usize::from(after != 0));
        assert_eq!(
            sparse_world
                .ray([8.2, 9000., 8.5], [0., -9001., 0.], 1)?
                .map(|h| h.cell),
            (after != 0).then_some(cell)
        );
    }
    // All eight incident bricks read the shared vertex. Compare each face
    // against a fresh bake, including when only light crosses the boundary.
    let pages: [_; 8] = core::array::from_fn(|k| Tile {
        key: [2, 1, 0].map(|b| ((k >> b) & 1) as i32 - 1),
        base: Some(empty.cells()),
        ..floating[0]
    });
    let limits = Budget {
        resident: 8,
        pages: 8,
        ..sky_budget
    };
    let dark = Light {
        emission: 0,
        ..light
    };
    let wall = [Block::link("wall", &pal, 1, &[1], &[dark], [0, 0])?];
    let unlit = pages.map(|t| Tile {
        lighting: Lighting::Unlit,
        ..t
    });
    let signed = World::open(expected, &wall, &unlit, limits)?;
    let batch = [0, -1].map(|x| Edit {
        cell: Cell(0, [x, 8, 8]),
        before: 0,
        after: 1,
    });
    let pins = unlit.map(|t| Tile {
        demand: Demand::Simulation,
        ..t
    });
    let pinned = World::open(expected, &wall, &pins, limits)?;
    let mut empty = Projection::subscribe(&pinned, limits)?;
    let update = pinned.commit(cmd, &batch, &[], &[], &mut || false)?;
    empty.consume(&update.snapshot, &update.diff)?.publish();
    assert_eq!(empty.resident(), 0);
    for e in batch {
        assert_eq!(update.snapshot.cell(e.cell)?, e.after);
    }
    let committed = signed.commit(cmd, &batch, &[], &[], &mut || false)?;
    assert_eq!(
        committed.diff.bricks,
        [Cell(0, [-1, 0, 0]), Cell(0, [0; 3])]
    );
    assert_eq!(committed.snapshot.change_count(), 2);
    let mut subscriber = Projection::subscribe(&signed, limits)?;
    let draw = subscriber.consume(&committed.snapshot, &committed.diff)?;
    draw.publish();
    for e in batch {
        assert_eq!(subscriber.cell(e.cell)?, committed.snapshot.cell(e.cell)?);
    }
    for [x, y, z] in [[0, 0, 0], [0, 0, 2]] {
        let mut field = vec![0; 26 * 26 * 6];
        let start = 5 * ((13 + z) * 26 + 13 + x) + 1 + 2 * y;
        field[start..start + 2].fill(1);
        diffuse_sky(&mut field, 26, 5)?;
        let w = World::open(expected, &wall, &pages, limits)?;
        let mut view = Projection::subscribe(&w, limits)?;
        let change = Edit {
            cell: Cell(0, [x as i32, y as i32, z as i32]),
            before: 0,
            after: 1,
        };
        let result = w.commit(
            Command {
                expected,
                sequence: 1,
            },
            &[change],
            &[],
            &[],
            &mut || false,
        )?;
        let pending = view.consume(&result.snapshot, &result.diff)?;
        for face in 0..6 {
            let mut sum = 0u16;
            let mut n = 0;
            for k in 0..8 {
                if k >> (face / 2) & 1 == face & 1 && !([x, y, z] == [0; 3] && k == 7) {
                    let at = 5 * ((12 + (k >> 2)) * 26 + 12 + (k & 1)) + ((k >> 1) & 1);
                    sum += u16::from(field[at]);
                    n += 1;
                }
            }
            let fresh = ((sum + n / 2) / n) as u8;
            if fresh == 255 {
                continue;
            }
            for (i, t) in pages.iter().enumerate() {
                let slot = pending
                    .dirty()
                    .iter()
                    .position(|d| d.tile == i)
                    .expect("missing sky neighbour");
                let [a, b, c] = t.key;
                assert_eq!(
                    pending.corner(slot, [-16 * a, -32 * b, -16 * c], face)?[0],
                    fresh
                );
            }
        }
    }
    let mut hall = vec![0; 42 * 42 * 43];
    for (j, c) in hall[..42 * 42 * 42].chunks_exact_mut(42).enumerate() {
        if [j % 42, j / 42].iter().any(|&v| v == 0 || v == 41) {
            c.fill(1);
        }
        c[40..].fill(1);
    }
    diffuse_sky(&mut hall, 42, 42)?;
    assert_eq!(hall[42 * (21 * 42 + 21)], 0);
    let mut surface = tiles[0];
    surface.demand = Demand::Halo;
    let mut missing = surface;
    missing.base = None;
    let evicted = [missing];
    missing.key = [1, 0, 0];
    let mut sparse = [missing, surface, missing];
    sparse[0].key = [0, -1, 0];
    let mut w = Arc::new(World::open(expected, &blocks, &tiles, budget)?);
    let mut view = Projection::subscribe(&w, budget)?;
    {
        let incomplete = World::open(expected, &blocks, &[tiles[0], missing], budget)?;
        assert!(matches!(
            Projection::subscribe(&incomplete, budget),
            Err(Error::Unavailable)
        ));
        let all = [blocks[0], proxy];
        let reach = World::open(expected, &all, &sparse, budget)?;
        let cast = reach.ray([-0.5, 9., 15.5], [0., 0.25, 0.], 1);
        assert_eq!(cast, Err(Error::Unavailable));
        let limits = Limits {
            revisions: 2,
            ..Limits::default()
        };
        let local = World::limited(expected, &blocks, &sparse, budget, limits)?;
        assert_eq!(local.resident(), 1);
        let min = [-0.5, 40., 0.5];
        let probe = Bounds {
            min,
            max: min.map(|x| x + 0.1),
        };
        let down = [0., -200., 0.];
        assert_eq!(local.sweep(probe, down, 1)?.unwrap().time, 30.5 / 200.);
        assert_eq!(local.ray(min, down, 1)?.unwrap().time, 30.5 / 200.);
        let mut absent = sparse;
        absent[1].base = None;
        let cold = World::open(expected, &blocks, &absent, budget)?;
        for max in [None, Some([probe.max])] {
            let casts = Casts {
                min: &[min],
                max: max.as_ref().map(|m| m.as_slice()),
                displacement: &[down],
                mask: &[1],
            };
            assert_eq!(casts.at(&cold, 0), Err(Error::Unavailable));
            assert_eq!(casts.at(&local, 0)?.unwrap().time, 30.5 / 200.);
        }
        assert_eq!(cold.ray(min, [0., -10., 0.], 1)?, None);
        assert_eq!(cold.sweep(probe, down, 1), Err(Error::Unavailable));
        assert_eq!(cold.sweep(probe, [0., -10., 0.], 1)?, None);

        let edge = Edit {
            cell: Cell(raised.id, [15, 0, 0]),
            before: 0,
            after: 1,
        };
        let sequence = 1;
        let cmd = Command { expected, sequence };
        let cues = [CueRef {
            cell: edge.cell,
            index: 0,
        }];
        let result = local.commit(cmd, &[edge], &cues, &[], &mut || false)?;
        assert_eq!(result.diff.cues, cues);
        let pin = result.snapshot;
        let next = Command {
            expected: pin.revision(),
            sequence: 2,
        };
        let empty = || Delta {
            world: "w",
            digest: "d",
            revision: 0,
            cells: &[],
        };
        let undo = || pin.restore(next, empty(), &[], &mut || false);
        assert_eq!(undo().err(), Some(Error::Capacity));
        assert_eq!(local.cell(edge.cell), Ok(0));
        let missing = Cell(raised.id, [16, 0, 0]);
        assert_eq!(local.cell(missing), Err(Error::Unavailable));
        assert_eq!(local.cell(Cell(raised.id, [32, 0, 0])), Ok(0));
        drop(local);
        let restored = undo()?;
        assert!(restored.diff.cues.is_empty());
        assert_eq!(restored.snapshot.cell(edge.cell)?, 0);
        let mut full = budget;
        full.resident = 0;
        assert!(matches!(
            World::open(expected, &blocks, &sparse, full),
            Err(Error::Capacity)
        ));
    }
    // Neighbouring bricks and a second placement repeat the same local offsets.
    let blank = Brick::empty(pal.clone());
    let mut east = blank.clone();
    east.set(15, 1)?;
    let page = |id, x, base| {
        let mut t = flat[0];
        t.placement.id = id;
        t.placement.translation[1] = 4 * id as i32;
        t.key[0] = x;
        t.base = base;
        t
    };
    let seam = [
        page(0, -1, Some(east.cells())),
        page(0, 0, Some(blank.cells())),
        page(0, 1, None),
        page(2, 0, Some(east.cells())),
    ];
    let cut = Revision {
        revision: 0,
        ..expected
    };
    let near = World::open(
        cut,
        &blocks,
        &seam,
        Budget {
            resident: 3,
            ..budget
        },
    )?;
    let edited = edit_cell(&near, Cell(0, [-1, 0, 0]), 1, 0)?.snapshot;
    let west = Ok(Some((Cell(0, [-1, 0, 0]), 0.5, [1, 0, 0])));
    let placed = Ok(Some((Cell(2, [15, 0, 0]), 0.4375, [-1, 0, 0])));
    for (min, size, v, want) in [
        ([8., 0.5, 0.5], 0., [-16., 0., 0.], west),
        ([8., 0.25, 0.25], 0.5, [-16., 0., 0.], west),
        ([2., 0.5, 2.5], 0., [-4., 0., -4.], west),
        ([0.25; 3], 0.5, [-0.5, 0., -0.5], west),
        ([8., 0.5, 0.5], 0., [16., 0., 0.], Err(Error::Unavailable)),
        ([8., 4.5, 0.5], 0., [16., 0., 0.], placed),
        ([8., 0.5, 0.5], 0., [0., 0., 5000.], Err(Error::Capacity)),
    ] {
        let max = (size > 0.).then(|| min.map(|x| x + size));
        for (w, want) in [
            (&near, want),
            (&*edited, if want == west { Ok(None) } else { want }),
        ] {
            let hit = w.cast(min, max, v, 1, |_| true);
            assert_eq!(hit.map(|h| h.map(|h| (h.cell, h.time, h.normal))), want);
        }
    }
    // Casts ask the placements on their way: one every 32 blocks, a twin of the third, one unloaded.
    let many: Vec<_> = (1..=40)
        .map(|id| {
            let base = (id != 20).then_some(east.cells());
            let mut t = page(id, 0, base);
            t.placement.translation = [32 * if id == 40 { 3 } else { id as i32 }, 0, 0];
            t
        })
        .collect();
    let row = World::open(
        cut,
        &blocks,
        &many,
        Budget {
            resident: 40,
            ..budget
        },
    )?;
    let hit = |id, time| Ok(Some((Cell(id, [15, 0, 0]), time)));
    for (x, dx, want) in [
        (20., 8., Ok(None)),
        (40., 16., hit(1, 7. / 16.)),
        (40., 128., hit(1, 7. / 128.)),
        (180., -160., hit(5, 4. / 160.)),
        (100., 16., hit(3, 11. / 16.)),
        (64., -16., hit(1, 1.)),
        (636., 16., Err(Error::Unavailable)),
        (0., -1e6, Ok(None)),
        (1e6, -1e6, Err(Error::Capacity)),
    ] {
        let cast = row.ray([x, 0.5, 0.5], [dx, 0., 0.], 1);
        assert_eq!(cast.map(|h| h.map(|h| (h.cell, h.time))), want);
        let max = [x + 0.25, 0.75, 0.75];
        let sweep = row.cast([x - 0.25, 0.25, 0.25], Some(max), [dx, 0., 0.], 1, |_| true);
        assert_eq!(
            sweep.map(|h| h.map(|h| h.cell)),
            want.map(|h| h.map(|h| h.0))
        );
    }
    let other = row.cast([100., 0.5, 0.5], None, [16., 0., 0.], 1, |id| id != 3)?;
    assert_eq!(other.map(|h| h.cell.0), Some(40));
    // A face between two placements is a link.
    let pair = [(1, 0), (2, 16)].map(|(id, x)| {
        let mut t = page(id, 0, Some(blank.cells()));
        t.placement.translation = [x, 0, 0];
        t
    });
    let pair = World::open(cut, &blocks, &pair, budget)?;
    assert_eq!(pair.links(Cell(1, [15, 8, 8]), Network::Openings)?, 63);
    // The descending ray reads a later cell of the cold brick first.
    let mut path = Traversal::new(f64::INFINITY, false, CELLS);
    let start = [8., 4.125, 0.5];
    let ray = Bounds {
        min: start,
        max: start,
    };
    path.visit(&near, 0, ray, [16., -4., 0.], None, |_, _| Ok(0.))?;
    assert_eq!(path.unknown(), 0.5);
    let cell = Cell(raised.id, [15; 3]);
    for (sequence, before, after) in [(1, 0, 1), (2, 1, 0), (3, 0, 1)] {
        let cmd = Command { expected, sequence };
        let e = Edit {
            cell,
            before,
            after: after * 2,
        };
        let run = &mut || false;
        assert!(w.commit(cmd, &[e, e], &[], &[], run).is_err());
        assert!(w.commit(cmd, &[e], &[], &[], &mut || true).is_err());
        assert_eq!(w.cell(cell)?, before);
        let result = w.commit(cmd, &[e], &[], &[], run)?;
        w = result.snapshot;
        expected = w.revision();
        view.consume(&w, &result.diff)?.publish();
        assert!(w.commit(cmd, &[e], &[], &[], run).is_err());
        assert_eq!(w.cell(cell)?, after);
        let (brick, quads, ends) = view.geometry(0).unwrap();
        let mut start = 0;
        for (span, &end) in ends.iter().enumerate() {
            for i in start..end as usize {
                let [lo, hi] = quad_owner(quads, i)?;
                let rule = brick.palette().faces()[(hi >> 21) as usize].rule;
                assert_eq!(span / 6, rule.min(2) as usize);
                if rule < 2 {
                    assert_eq!(span % 6, ((lo >> 30) * 2 + ((hi >> 20) & 1)) as usize);
                }
            }
            start = end as usize;
        }
        assert_eq!(start, quads.len());
        assert_eq!(brick.cells()[CELLS - 1], after);
        assert_eq!(brick.palette().fractions(), pal.fractions());
        compare(brick, false, quads);
        #[cfg(not(target_arch = "wasm32"))]
        if trace {
            println!("[{sequence},{before},{after},{quads:?}]");
        }
        assert_eq!(view.light(Cell(raised.id, [14, 15, 15]))?, 3 * after as u8);
        assert_eq!(w.links(cell, Network::Navigation)? == 0, after == 1);
        let hit = w.ray([-15.5, 23.75, 14.5], [0., 0., 2.], 1)?;
        assert_eq!(hit.map(|h| h.time), (after == 1).then_some(0.25));
    }
    let mut stale = expected;
    stale.generation += 1;
    let replace = |revision, cancel| w.replacement(revision, &evicted, &mut || cancel);
    assert_eq!(replace(stale, false).err(), Some(Error::Stale));
    assert_eq!(replace(expected, true).err(), Some(Error::Cancelled));
    let away = replace(expected, false)?;
    assert_eq!(away.cell(cell), Err(Error::Unavailable));
    let min = [-15.5, 23.75, 14.5];
    let v = [0., 0., 2.];
    let bounds = Bounds {
        min,
        max: min.map(|x| x + 0.1),
    };
    assert_eq!(away.ray(min, v, 1), Err(Error::Unavailable));
    assert_eq!(away.sweep(bounds, v, 1), Err(Error::Unavailable));
    assert_eq!(
        away.links(cell, Network::Navigation),
        Err(Error::Unavailable)
    );
    assert!(away.delta().eq(w.delta()));
    let back = away.replacement(expected, &tiles, &mut || false)?;
    assert_eq!(back.cell(cell), w.cell(cell));
    let fresh = Projection::subscribe(&back, budget)?;
    assert_eq!(fresh.light_page(0), view.light_page(0));
    assert_eq!(fresh.geometry(0).unwrap().1, view.geometry(0).unwrap().1);
    assert_eq!(
        back.links(cell, Network::Navigation)?,
        w.links(cell, Network::Navigation)?
    );
    assert_eq!(back.ray(min, v, 1)?, w.ray(min, v, 1)?);
    assert_eq!(back.sweep(bounds, v, 1)?, w.sweep(bounds, v, 1)?);
    assert_eq!(back.revision(), expected);
    Ok(())
}

fn edit_cell<'a>(w: &World<'a>, cell: Cell, before: u16, after: u16) -> Result<Commit<'a>, Error> {
    let edit = Edit {
        cell,
        before,
        after,
    };
    w.commit(next(w), &[edit], &[], &[], &mut || false)
}

fn next<'a>(w: &World<'a>) -> Command<'a> {
    let expected = w.revision();
    let sequence = expected.revision + 1;
    Command { expected, sequence }
}

// A new reader of `from` takes the saved cut of `cut`.
fn reload<'a>(from: &World<'a>, cut: &World<'a>) -> Result<Arc<World<'a>>, Error> {
    let cells = cut.delta().collect::<Vec<_>>();
    let saved = Delta {
        world: "w",
        digest: "d",
        revision: cut.cut(),
        cells: &cells,
    };
    Ok(from
        .restore(next(from), saved, &[], &mut || false)?
        .snapshot)
}

// Expand both sides independently onto the fixture's half-block lattice.
fn compare(brick: &Brick, wrap: bool, quads: &[Quad]) {
    let mut cells = vec![0; 32 * 32 * 32];
    for (i, c) in cells.iter_mut().enumerate() {
        let (x, y, z) = (i % 32, i / 1024, i / 32 % 32);
        let id = brick.cells()[x / 2 + 16 * (z / 2) + 256 * (y / 2)];
        let filled = y.is_multiple_of(2) || id == 6 && x % 2 == 1;
        *c = if id < 5 { id } else { u16::from(filled) };
    }
    let mut expected = vec![[0; 6]; cells.len()];
    for (i, &id) in cells.iter().enumerate() {
        for (d, s) in [1, 1, 1024, 1024, 32, 32].into_iter().enumerate() {
            let t = i / s % 32;
            let next = (t + if d.is_multiple_of(2) { 31 } else { 1 }) % 32;
            let j = i - t * s + next * s;
            let edge = t.abs_diff(next) > 1;
            let other = if !wrap && edge { 0 } else { cells[j] };
            let inside = !edge && t / 2 == next / 2;
            if other == 0 || !inside && (other == 4 || other == 3 && id != 3) {
                expected[i][d] = id;
            }
        }
    }
    let half = |r: usize| r / 64 * 2 + [0, 1][r % 64];
    for &[a, b] in quads {
        if a >> 30 == 3 {
            continue;
        }
        let (axis, sign) = ((a >> 30) as usize, (b >> 20 & 1) as usize);
        let mut p = [0usize, 10, 20].map(|s| (a as usize >> s) & 1023);
        p[axis] += sign;
        let (u, v) = [(2, 1), (0, 2), (0, 1)][axis];
        let mut q = p.map(half);
        q[axis] -= sign;
        for y in half(p[v])..half(p[v] + (b as usize >> 10 & 1023) + 1) {
            q[v] = y;
            for x in half(p[u])..half(p[u] + (b as usize & 1023) + 1) {
                q[u] = x;
                let face = &mut expected[q[0] + 32 * q[2] + 1024 * q[1]][axis * 2 + sign];
                assert_eq!(*face, (b >> 21) as u16 + 1);
                *face = 0;
            }
        }
    }
    assert!(expected.iter().all(|v| *v == [0; 6]));
}
