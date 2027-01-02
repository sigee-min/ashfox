//! Headless integration contract tests for `ashfox-bevy-foundation` (no window, renderer, or GPU).

#[cfg(feature = "client")]
mod glb;
#[cfg(feature = "client")]
mod glb_limits;
mod origin;
mod world;

#[derive(bevy::ecs::resource::Resource)]
struct Log<T>(Vec<T>);

#[cfg(feature = "client")]
fn glb(doc: &str, bin: &[u8]) -> Vec<u8> {
    let (mut j, mut b) = (doc.as_bytes().to_vec(), bin.to_vec());
    j.resize((j.len() + 3) & !3, b' ');
    if !b.is_empty() {
        b.resize((b.len() + 3) & !3, 0);
        let bh = [b.len() as u32, 0x004E_4942];
        b.splice(0..0, bh.into_iter().flat_map(u32::to_le_bytes));
    }
    let h = [0x4654_6C67, 2, 20 + j.len() + b.len(), j.len(), 0x4E4F_534A];
    j.splice(0..0, h.into_iter().flat_map(|n| (n as u32).to_le_bytes()));
    [j, b].concat()
}
