use super::*;

// Expose validated records. No host walks a palette's wire layout.
#[unsafe(no_mangle)]
pub extern "C" fn palette(base: u32, first: i32) -> i32 {
    run(|s| {
        s.building()?;
        let mut p = Palette::decode(&s.input)?;
        // A terrain section always uses the shared half-tick dictionary.
        if first == -2 && p.fractions() != [0.5] {
            return Err(Error::Palette);
        }
        if first >= 0
            && s.palettes
                .get(first as usize)
                .ok_or(Error::Palette)?
                .fractions()
                != p.fractions()
        {
            return Err(Error::Palette);
        }
        let out = &mut s.summary;
        out.clear();
        out.extend([p.faces().len() as u32, 0, p.fractions().len() as u32, 0]);
        out.extend(p.fractions().iter().map(|v| v.to_bits()));
        for f in p.faces() {
            out.extend([f.material, f.uv, f.rule]);
        }
        for i in 1..=u16::MAX {
            let Some(row) = p.state(i) else { break };
            out[1] += 1;
            let material = row
                .boxes()
                .iter()
                .max_by_key(|b| b.high[1])
                .map_or(u32::MAX, |b| p.faces()[b.faces[3] as usize].material);
            out.extend([row.collision, row.transmission, material]);
        }
        // Cumulative box ends follow the reference triples, then twelve words per box.
        let states = out[1] as usize;
        let start = out.len();
        out.resize(start + states, 0);
        for i in 0..states {
            let boxes = p.state((i + 1) as u16).unwrap().boxes();
            out[3] += boxes.len() as u32;
            out[start + i] = out[3];
            for b in boxes {
                out.extend(b.low.map(u32::from));
                out.extend(b.high.map(u32::from));
                out.extend(b.faces.map(u32::from));
            }
        }
        if first == -2 {
            p.link_ground()?;
        }
        p.offset_materials(base)?;
        let id = s.palettes.len();
        s.palettes.push(Box::leak(Box::new(Arc::new(p))));
        Ok(id)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn summary() -> i32 {
    run(|s| Ok(s.summary.as_ptr() as usize))
}

#[unsafe(no_mangle)]
pub extern "C" fn grid(
    index: usize,
    x: i32,
    y: i32,
    z: i32,
    a: i32,
    b: i32,
    c: i32,
    bx: i32,
    by: i32,
    bz: i32,
    collect: bool,
) -> i32 {
    run(|s| {
        s.building()?;
        let &p = s.palettes.get(index).ok_or(Error::Palette)?;
        let brick = Brick::decode(p.clone(), &s.input)?;
        let mut occupied = false;
        for (i, &id) in brick.cells().iter().enumerate() {
            if id == 0 {
                continue;
            }
            occupied = true;
            let i = i as i32;
            if !(x..a).contains(&(i % 16))
                || !(y..b).contains(&(i / 256))
                || !(z..c).contains(&(i / 16 % 16))
            {
                return Err(Error::Coordinate);
            }
        }
        if !occupied {
            return Err(Error::Occupancy);
        }
        // External support references consume the validated occupancy.
        s.summary.clear();
        for &word in brick.occupancy() {
            s.summary.extend([word as u32, (word >> 32) as u32]);
        }
        if collect {
            s.section.push(([bx, by, bz], brick));
        }
        Ok(s.summary.as_ptr() as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn check_pages() -> i32 {
    run(|s| {
        s.building()?;
        ashfox_voxel_core::check_pages(std::mem::take(&mut s.section))?;
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn placement() -> i32 {
    run(|s| {
        s.building()?;
        let p = Placement::decode(&s.input)?;
        s.summary.clear();
        s.summary
            .extend([p.id as u32, (p.id >> 32) as u32, p.yaw() as u32]);
        s.summary.extend(p.translation.map(|v| v as u32));
        Ok(s.summary.as_ptr() as usize)
    })
}
