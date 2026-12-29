//! Open a compiler-produced current.json with a cumulative read budget in bytes.
use ashfox_spatial::{RangeSource, open};
use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::Path,
};

struct Files<'a>(&'a Path);
impl RangeSource for Files<'_> {
    fn read(&mut self, path: &str, offset: u64, out: &mut [u8]) -> io::Result<u64> {
        let mut file = File::open(self.0.join(path))?;
        file.seek(SeekFrom::Start(offset))?;
        file.read_exact(out)?;
        Ok(file.metadata()?.len())
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let file = args.next().ok_or("expected current.json")?;
    let budget = args
        .next()
        .map(|v| v.parse())
        .transpose()?
        .unwrap_or(ashfox_spatial::voxels::core::Limits::DEFAULT.bytes as u64);
    let descriptor = std::fs::read(&file)?;
    let mut files = Files(Path::new(&file).parent().ok_or("missing directory")?);
    let snapshot = futures_lite::future::block_on(open(&descriptor, &mut files, 1, budget))?;
    let world = snapshot.voxels().world();
    println!(
        "{}: {} placements, {} bytes",
        world.revision().world,
        snapshot.placements().len(),
        snapshot.loaded_bytes()
    );
    let hit = world
        .ray([0., 64., 0.], [0., -96., 0.], u32::MAX)
        .map_err(|e| format!("ground unavailable: {e:?}"))?;
    println!("Ground at origin: {hit:?}");
    Ok(())
}
