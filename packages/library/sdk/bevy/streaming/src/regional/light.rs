use super::light_spec::*;

/// Keep the two sky samples and the validated codes in the native mesh.
#[cfg(feature = "render")]
#[deny(dead_code)]
pub(super) const fn bind_light_st(bytes: &[u8], sky: [u8; 2]) -> Option<[u8; 4]> {
    if read_light_st(bytes).is_none() {
        return None;
    }
    Some([sky[0], sky[1], bytes[0], bytes[1]])
}

/// Decode raw _LIGHT_ST into linear RGB multipliers and block irradiance
/// in light levels. The last two bytes are independent face extents.
pub const fn read_light_st(bytes: &[u8]) -> Option<[f32; 4]> {
    let &[rgb, block, _, _] = bytes else {
        return None;
    };
    let lamp = block as f32 / LIGHT_BAKE_BLOCK_LIGHT_SUBDIVISIONS as f32;
    if lamp > LIGHT_BAKE_BLOCK_LIGHT_LEVELS as f32 {
        return None;
    }
    let mut levels = [1., 1., 1., lamp];
    let mut packed = rgb;
    let mut i = 0;
    while i < 3 {
        let index = packed & ((1 << LIGHT_TINT_TINT_BITS) - 1);
        if index >= LIGHT_BAKE_TINT_LEVELS {
            return None;
        }
        levels[i] += index as f32 * LIGHT_BAKE_TINT_STEP;
        packed >>= LIGHT_TINT_TINT_BITS;
        i += 1;
    }
    if packed != 0 {
        return None;
    }
    Some(levels)
}
