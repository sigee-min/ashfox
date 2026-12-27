//! Native pack audio. Enable the `audio` feature and add AshfoxPlugins after
//! DefaultPlugins for device output. MinimalPlugins leaves the device closed.
//! Insert `AshfoxSounds` with the loaded manifest, and use a Bevy SpatialListener
//! on the camera. One world unit is a metre unless AudioPlugin changes the scale.
//! Removing the resource retires both pending loads and playing voices.
mod policy;
pub use policy::*;
#[cfg(feature = "audio")]
mod graph;
#[cfg(feature = "audio")]
mod playback;
#[cfg(feature = "audio")]
mod room;
#[cfg(feature = "audio")]
pub use graph::SoundSource;
#[cfg(feature = "audio")]
pub use playback::*;

#[cfg(not(feature = "audio"))]
pub(crate) fn report_disabled(
    mut events: bevy::prelude::MessageReader<bevy::asset::AssetEvent<crate::AshfoxGameManifest>>,
    packs: bevy::prelude::Res<bevy::asset::Assets<crate::AshfoxGameManifest>>,
) {
    for event in events.read() {
        if let bevy::asset::AssetEvent::Added { id } = event
            && let Some(pack) = packs.get(*id)
            && pack
                .assets
                .iter()
                .any(|a| matches!(a, ashfox_bevy_foundation::GameAssetEntry::Sound { .. }))
        {
            eprintln!(
                "Ashfox pack contains sounds. Enable the ashfox-bevy `audio` feature for playback."
            );
        }
    }
}
