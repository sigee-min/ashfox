/// Exposed-linear HDR bloom, applied before the display transform.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BloomPlan {
    /// Peak channel where the soft knee begins.
    pub onset: f32,
    /// Half-width of the transition to linear extraction.
    pub knee: f32,
    /// Additive energy of the filtered excess. Zero disables bloom.
    pub energy: f32,
}
