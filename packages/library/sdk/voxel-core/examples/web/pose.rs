//! One arena of immutable rigs and shared motion tracks. Calls return complete poses in one linear-memory block.
use ashfox_pose::*;
use std::cell::RefCell;
#[derive(Default)]
struct Bridge {
    rig: std::sync::Arc<Rig>,
    saved: Vec<Option<std::sync::Arc<Rig>>>,
    bytes: Vec<u8>,
    input: Vec<f64>,
    output: Vec<f32>,
    scratch: PoseScratch,
}
thread_local! {static DATA:RefCell<Bridge>=RefCell::default();}
#[unsafe(no_mangle)]
pub extern "C" fn pose_bytes(n: usize) -> usize {
    DATA.with_borrow_mut(|b| {
        b.bytes.resize(n, 0);
        b.bytes.as_mut_ptr() as usize
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn pose_input(n: usize) -> usize {
    DATA.with_borrow_mut(|b| {
        b.input.resize(n, 0.);
        b.input.as_mut_ptr() as usize
    })
}
fn run(f: impl FnOnce(&mut Bridge) -> Result<usize>) -> i32 {
    DATA.with_borrow_mut(|b| match f(b) {
        Ok(p) => p as i32,
        Err(e) => {
            b.bytes = e.into_bytes();
            -(b.bytes.len() as i32)
        }
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn pose_open(json: usize, bin: usize) -> i32 {
    run(|b| {
        let bytes = &b.bytes;
        let raw = bytes.get(json..json + bin).ok_or("invalid buffer")?;
        let zones: Option<Vec<GameHitZone>> =
            serde_json::from_slice(&bytes[json + bin..]).map_err(|e| e.to_string())?;
        b.rig = std::sync::Arc::new(if json == 0 && zones.is_none() {
            read_motion(raw)?
        } else if json == 0 {
            read_rig(raw, zones.unwrap_or_default())?
        } else {
            let doc = serde_json::from_slice(&bytes[..json]).map_err(|e| e.to_string())?;
            read_document(&doc, raw, zones.unwrap_or_default())?
        });
        b.bytes = serde_json::to_vec(&b.rig).map_err(|e| e.to_string())?;
        Ok(b.bytes.len())
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn pose_store() -> i32 {
    run(|b| {
        let i = b
            .saved
            .iter()
            .position(Option::is_none)
            .unwrap_or(b.saved.len());
        if i == b.saved.len() {
            b.saved.push(None);
        }
        b.saved[i] = Some(b.rig.clone());
        Ok(i)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn pose_select(i: usize, release: bool) -> i32 {
    run(|b| {
        let slot = b.saved.get_mut(i).ok_or("unknown pose")?;
        let rig = slot.as_ref().ok_or("released pose")?;
        if release {
            if std::sync::Arc::ptr_eq(&b.rig, rig) {
                b.rig = Default::default();
            }
            *slot = None;
        } else {
            b.rig = rig.clone();
        }
        Ok(0)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn pose_join() -> i32 {
    run(|b| {
        let mut next = (*b.rig).clone();
        for &id in &b.input {
            let set = b
                .saved
                .get(id as usize)
                .and_then(Option::as_ref)
                .ok_or("unknown motion")?;
            next.attach(set)?;
        }
        b.bytes = serde_json::to_vec(&next).map_err(|e| e.to_string())?;
        b.rig = std::sync::Arc::new(next);
        Ok(b.bytes.len())
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn pose_clock(seconds: f64, duration: f64, looping: bool) -> i32 {
    run(|b| {
        let (cycles, time) = local_time(seconds, duration, looping)?;
        b.input.resize(2, 0.);
        b.input.copy_from_slice(&[cycles as f64, time]);
        Ok(b.input.as_ptr() as usize)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn pose_sample(n: usize, controls: bool) -> i32 {
    run(|b| {
        let c = if controls {
            serde_json::from_slice(&b.bytes).map_err(|e| e.to_string())?
        } else {
            Controls::default()
        };
        let mut input = b.input.as_slice();
        let mut selections = Vec::new();
        let mut args = Vec::new();
        for _ in 0..n {
            let (row, tail) = input.split_at_checked(7).ok_or("missing layer")?;
            let (ids, tail) = tail
                .split_at_checked(row[6] as usize)
                .ok_or("missing selection")?;
            if [row[0], row[5]]
                .into_iter()
                .chain(ids.iter().copied())
                .any(|n| n < 0. || n.fract() != 0.)
            {
                return Err("invalid selection index".into());
            }
            selections.push(ids.iter().map(|&i| i as usize).collect::<Vec<_>>());
            args.push(row);
            input = tail;
        }
        let layers: Vec<_> = args
            .iter()
            .zip(&selections)
            .map(|(r, ids)| Layer {
                clip: r[0] as usize,
                seconds: r[1],
                weight: r[2] as f32,
                looping: r[3] != 0.,
                additive: r[4] != 0.,
                group: r[5] as usize,
                selected: (r[6] >= 0.).then_some(ids.as_slice()),
            })
            .collect();
        let pose = evaluate_layers(&b.rig, &layers, &c)?;
        b.output.resize(b.rig.joints.len() * 26, 0.);
        pose.write_transforms(&mut b.output)?;
        Ok(b.output.as_ptr() as usize)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn pose_hits() -> i32 {
    run(|b| {
        let (zones, id, bone, point): (
            Vec<GameHitZone>,
            Option<String>,
            Option<String>,
            Option<Vec3>,
        ) = serde_json::from_slice(&b.bytes).map_err(|e| e.to_string())?;

        let mut matrices = b
            .input
            .chunks_exact(16)
            .map(|m| Mat4::from_cols_array(&std::array::from_fn(|i| m[i] as f32)));
        let world = matrices.next().ok_or("missing instance")?;
        let pose = Pose::from_world(&b.rig, matrices.collect())?;
        let shapes = hitzones_for(&pose, world, &zones)?;
        let hit = match_zone(&shapes, id.as_deref(), bone.as_deref(), point);
        b.bytes = serde_json::to_vec(&(hit, shapes)).map_err(|e| e.to_string())?;
        Ok(b.bytes.len())
    })
}

/// Clip and time columns followed by optional instance matrices.
#[unsafe(no_mangle)]
pub extern "C" fn pose_batch(n: usize, zones: bool) -> i32 {
    run(|b| {
        if n.checked_mul(if zones { 18 } else { 2 }) != Some(b.input.len()) {
            return Err("invalid pose columns".into());
        }
        let width = b.rig.joints.len() * 26 + if zones { b.rig.zones.len() * 16 } else { 0 };
        let length = n
            .checked_mul(width)
            .filter(|&k| k <= (1 << 26))
            .ok_or("pose capacity")?;
        b.output
            .try_reserve(length.saturating_sub(b.output.len()))
            .map_err(|_| "pose capacity")?;
        b.output.resize(length, 0.);
        for i in 0..n {
            let clip = b.input[i];
            if clip < 0. || clip.fract() != 0. {
                return Err("invalid clip".into());
            }
            let instance = zones.then(|| {
                [Mat4::from_cols_array(&std::array::from_fn(|j| {
                    b.input[2 * n + 16 * i + j] as f32
                }))]
            });
            Samples {
                clips: &[clip as usize],
                seconds: &[b.input[n + i]],
                instances: instance.as_ref().map(|m| m.as_slice()),
            }
            .at(
                &b.rig,
                0,
                &mut b.scratch,
                &mut b.output[i * width..(i + 1) * width],
            )?;
        }
        Ok(b.output.as_ptr() as usize)
    })
}
