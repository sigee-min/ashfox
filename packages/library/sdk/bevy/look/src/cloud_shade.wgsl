// Cloud transmittance over the plane across the sun, written once a frame. Bevy multiplies it into
// every direct sunlight term as the light texture of the sun. The density is the sky's own.

struct AshfoxCloudShade {
    // xyz = centre of the map, w = half its side (m).
    center: vec4<f32>,
    // Axes of the light texture: the right and up of the sun.
    right: vec4<f32>,
    up: vec4<f32>,
    // xyz = toward the sun, w = cloud altitude (m).
    sun: vec4<f32>,
    // Coverage, density, contrast and storm.
    deck: vec4<f32>,
    // x = the clock of the sky (s).
    time: vec4<f32>,
}

@group(0) @binding(0) var<uniform> shade: AshfoxCloudShade;
@group(0) @binding(1) var shade_map: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(8, 8, 1)
fn cloud_shade(@builtin(global_invocation_id) id: vec3<u32>) {
    let size = textureDimensions(shade_map);
    if any(id.xy >= size) { return; }
    // Bevy reads the texel at uv = local.xy * (-0.5, 0.5) + 0.5.
    let local = (vec2<f32>(id.xy) + 0.5) / vec2<f32>(size) * vec2<f32>(-2.0, 2.0) + vec2<f32>(1.0, -1.0);
    let p = shade.center.xyz + (shade.right.xyz * local.x + shade.up.xyz * local.y) * shade.center.w;
    // Every point of one sun ray below the deck has the same shade, so take it at height zero.
    let ground = p - shade.sun.xyz * (p.y / max(shade.sun.y, 0.08));
    let through = ashfoxCloudTransmittance(
        ground, shade.sun.xyz, shade.sun.w, shade.deck.x, shade.deck.y, shade.deck.z, shade.deck.w,
        shade.time.x, ASHFOX_CLOUD_WIND_DIR, ASHFOX_CLOUD_WIND_SPEED, 6,
    );
    // The texture repeats; a clear rim joins its sides without a seam.
    let rim = smoothstep(0.9, 1.0, max(abs(local.x), abs(local.y)));
    textureStore(shade_map, id.xy, vec4<f32>(mix(through, 1.0, rim)));
}
