import * as THREE from 'three';

/**
 * Outdoor atmosphere for world previews: a procedural sky dome (gradient, sun disc,
 * drifting cloud layer), a sky-baked environment map, a shadow-casting sun that
 * follows the camera, and exponential fog matched to the horizon. Everything is
 * derived from the compiled `worldState.timeStages`, so the viewer stays a consumer
 * of world data rather than a second source of truth.
 */

const SKY_RADIUS = 1500;
const SHADOW_SPAN = 72;
const SHADOW_MAP = 2048;
// Viewer preview time: a little past noon toward golden hour reads with more form
// than flat overhead light while keeping the authored palette recognisable.
const PREVIEW_STAGE_BLEND = 0.32;

const FALLBACK_STAGE = Object.freeze({
  skyColor: '#5c93d4',
  horizonColor: '#c6dff4',
  fogColor: '#cfe4f7',
  fogDensity: 0.0012,
  ambientRgb: [0.88, 0.91, 0.96],
  sunAzimuthDeg: 205,
  sunElevationDeg: 58,
});

const lerp = (a, b, t) => a + (b - a) * t;
const mixHex = (a, b, t) => new THREE.Color(a).lerp(new THREE.Color(b), t);

const resolvePreviewStage = (worldState) => {
  const stages = Array.isArray(worldState?.timeStages) ? worldState.timeStages : [];
  const named = (name) => stages.find((s) => s.stage === name);
  // The compiled default stage is the authored look; only a noon default leans toward
  // golden hour for form, every other default previews exactly as authored.
  const authored = named(worldState?.defaultStage);
  if (authored && authored.stage !== 'noon') {
    const amb = authored.ambientRgb || FALLBACK_STAGE.ambientRgb;
    return {
      sky: new THREE.Color(authored.skyColor || FALLBACK_STAGE.skyColor),
      horizon: new THREE.Color(authored.horizonColor || FALLBACK_STAGE.horizonColor),
      fog: mixHex(
        authored.fogColor || FALLBACK_STAGE.fogColor,
        authored.horizonColor || FALLBACK_STAGE.horizonColor,
        0.4,
      ),
      fogDensity: authored.fogDensity ?? FALLBACK_STAGE.fogDensity,
      ambient: new THREE.Color(amb[0], amb[1], amb[2]),
      azimuth: authored.sunAzimuthDeg ?? FALLBACK_STAGE.sunAzimuthDeg,
      elevation: Math.max(8, authored.sunElevationDeg ?? FALLBACK_STAGE.sunElevationDeg),
    };
  }
  const noon = authored || named('noon') || named('day') || stages[1] || FALLBACK_STAGE;
  const late = named('golden_hour') || noon;
  const t = late === noon ? 0 : PREVIEW_STAGE_BLEND;
  const ambient = (noon.ambientRgb || FALLBACK_STAGE.ambientRgb).map((v, i) =>
    lerp(v, (late.ambientRgb || noon.ambientRgb || FALLBACK_STAGE.ambientRgb)[i], t),
  );
  // Palette stays on the day stage (blending toward golden hour greys it out); only
  // the sun angle and warmth lean toward the later stage.
  return {
    sky: mixHex(noon.skyColor || FALLBACK_STAGE.skyColor, '#2f6fc4', 0.25),
    horizon: mixHex(noon.horizonColor || FALLBACK_STAGE.horizonColor, '#ffffff', 0.1),
    fog: mixHex(noon.fogColor || FALLBACK_STAGE.fogColor, noon.horizonColor || '#c6dff4', 0.4),
    fogDensity: lerp(noon.fogDensity ?? 0.0012, late.fogDensity ?? 0.0012, t),
    ambient: new THREE.Color(ambient[0], ambient[1], ambient[2]),
    azimuth: lerp(noon.sunAzimuthDeg ?? 205, late.sunAzimuthDeg ?? 205, t),
    elevation: Math.max(18, lerp(noon.sunElevationDeg ?? 58, late.sunElevationDeg ?? 58, t)),
  };
};

const SKY_VERTEX = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    vec4 p = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * p;
    gl_Position.z = gl_Position.w; // pin to the far plane
  }
`;

const SKY_FRAGMENT = /* glsl */ `
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uHaze;
  uniform vec3 uGround;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uTime;
  uniform float uCloudCover;
  varying vec3 vDir;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
               mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + 11.7; a *= 0.5; }
    return v;
  }

  void main() {
    vec3 dir = normalize(vDir);
    float h = dir.y;
    float up = clamp(h, 0.0, 1.0);

    // Zenith -> horizon gradient with a soft haze band that matches the fog colour.
    vec3 col = mix(uHorizon, uZenith, pow(up, 0.42));
    col = mix(col, uHaze, exp(-up * 22.0) * 0.7);
    // Below the horizon fade to a darkened haze so distant terrain edges disappear.
    col = mix(col, mix(uHaze, uGround, 0.35), smoothstep(0.0, -0.18, h));

    float sd = max(dot(dir, uSunDir), 0.0);
    col += uSunColor * (pow(sd, 6.0) * 0.18 + pow(sd, 48.0) * 0.35);

    // Drifting cumulus layer projected onto a flat ceiling.
    if (h > 0.0 && uCloudCover > 0.0) {
      vec2 uv = dir.xz / (h + 0.08) * 0.9 + vec2(uTime * 0.012, uTime * 0.004);
      float n = fbm(uv);
      float cover = smoothstep(1.0 - uCloudCover, 1.0 - uCloudCover + 0.32, n);
      float thick = smoothstep(0.35, 0.95, fbm(uv * 1.7 + 3.1));
      vec3 lit = mix(vec3(1.0), uSunColor, 0.22) * (1.0 + pow(sd, 4.0) * 0.6);
      vec3 shade = mix(uHorizon, uZenith, 0.45) * 0.82;
      vec3 cloud = mix(lit, shade, thick * 0.55);
      float fade = smoothstep(0.02, 0.22, h);
      col = mix(col, cloud, cover * fade * 0.92);
    }

    float disc = smoothstep(0.99955, 0.99975, sd);
    col += uSunColor * disc * 6.0;
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const createSkyMaterial = () =>
  new THREE.ShaderMaterial({
    name: 'world_sky',
    uniforms: {
      uZenith: { value: new THREE.Color() },
      uHorizon: { value: new THREE.Color() },
      uHaze: { value: new THREE.Color() },
      uGround: { value: new THREE.Color() },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uSunColor: { value: new THREE.Color() },
      uTime: { value: 0 },
      uCloudCover: { value: 0.42 },
    },
    vertexShader: SKY_VERTEX,
    fragmentShader: SKY_FRAGMENT,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });

const SHADOW_EXCLUDE = /water|canopy|vfx|sky|flora/i;

export const createWorldAtmosphere = (scene, renderer) => {
  const skyMaterial = createSkyMaterial();
  const sky = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, 48, 24), skyMaterial);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = -1000;

  const sun = new THREE.DirectionalLight('#fff4e2', 3.1);
  sun.name = 'ashfoxWorldSun';
  sun.castShadow = true;
  sun.shadow.mapSize.set(SHADOW_MAP, SHADOW_MAP);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.06;
  sun.shadow.radius = 2.5;
  const cam = sun.shadow.camera;
  cam.left = -SHADOW_SPAN;
  cam.right = SHADOW_SPAN;
  cam.top = SHADOW_SPAN;
  cam.bottom = -SHADOW_SPAN;
  cam.near = 1;
  cam.far = 520;
  cam.updateProjectionMatrix();

  const hemi = new THREE.HemisphereLight('#bcd6f5', '#5b5240', 0.85);
  hemi.name = 'ashfoxWorldSkyFill';

  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky, sun, sun.target, hemi);
  group.visible = false;
  scene.add(group);

  const sunDir = new THREE.Vector3(0, 1, 0);
  const focus = new THREE.Vector3();
  const forward = new THREE.Vector3();
  const lightSpace = new THREE.Matrix4();
  const tmp = new THREE.Vector3();
  let attached = false;
  let enabled = false;
  let fog = null;
  let envRT = null;
  let savedEnvironment = null;
  let savedEnvironmentIntensity = 1;
  let worldRoot = null;
  let worldSize = 256;
  let elapsed = 0;
  const on = () => attached && enabled;

  const bakeEnvironment = () => {
    envRT?.dispose();
    const envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), skyMaterial);
    envScene.add(envSky);
    const pmrem = new THREE.PMREMGenerator(renderer);
    envRT = pmrem.fromScene(envScene, 0, 0.1, 100);
    pmrem.dispose();
    envSky.geometry.dispose();
  };

  const prepareMeshes = (root) => {
    root.traverse((obj) => {
      if (!obj.isMesh) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      const names = `${obj.name} ${mats.map((m) => m?.name || '').join(' ')}`;
      const additive = mats.some((m) => m?.blending === THREE.AdditiveBlending);
      const translucent = mats.some((m) => m?.transparent && m.opacity < 0.95);
      const skip = additive || translucent || SHADOW_EXCLUDE.test(names);
      obj.castShadow = !skip;
      obj.receiveShadow = !additive;
      for (const m of mats) {
        if (!m || !('envMapIntensity' in m)) continue;
        // Voxel terrain carries metal/roughness maps tuned for studio light; keep the
        // sky reflection from turning flat ground into a mirror.
        m.envMapIntensity = /terrain|road/i.test(m.name) ? 0.55 : 0.8;
      }
    });
  };

  /**
   * Applies a resolved stage (`{sky, horizon, fog, ambient}` colours plus fogDensity, azimuth,
   * elevation in degrees). Below the horizon the light becomes a dim, cool moon at a mirrored
   * elevation so shadows stay readable; the sky disc keeps the true sun direction.
   */
  const applyStage = (stage) => {
    const daylight = Math.min(1, Math.max(0, (stage.elevation + 6) / 24));
    const lightEl = stage.elevation >= 0 ? stage.elevation : Math.max(18, -stage.elevation + 10);
    const az = THREE.MathUtils.degToRad(stage.azimuth);
    const el = THREE.MathUtils.degToRad(lightEl);
    sunDir.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).normalize();
    const trueEl = THREE.MathUtils.degToRad(stage.elevation);
    const warmth = 1 - Math.min(1, Math.max(0, (lightEl - 18) / 50));
    const sunColor = new THREE.Color('#fff6e8').lerp(new THREE.Color('#ffc98f'), warmth * 0.6);
    if (daylight < 1) sunColor.lerp(new THREE.Color('#9fb2e8'), 1 - daylight);

    const u = skyMaterial.uniforms;
    u.uZenith.value.copy(stage.sky).multiplyScalar(0.92);
    u.uHorizon.value.copy(stage.horizon);
    u.uHaze.value.copy(stage.fog);
    u.uGround.value.copy(stage.fog).multiplyScalar(0.55);
    u.uSunDir.value
      .set(Math.sin(az) * Math.cos(trueEl), Math.sin(trueEl), Math.cos(az) * Math.cos(trueEl))
      .normalize();
    u.uSunColor.value.copy(sunColor).multiplyScalar(0.2 + 0.8 * daylight);

    sun.color.copy(sunColor);
    sun.intensity = lerp(0.45, 2.6 + (1 - warmth) * 0.7, daylight);
    hemi.color.copy(stage.sky).lerp(new THREE.Color('#ffffff'), 0.45);
    hemi.groundColor.copy(stage.fog).multiplyScalar(0.42).lerp(new THREE.Color('#5a4a32'), 0.5);
    hemi.intensity = 0.55 + 0.4 * stage.ambient.getHSL({ h: 0, s: 0, l: 0 }).l;

    // Authored densities are tuned for a full-scale world; scale to this footprint so
    // the far rim dissolves into the horizon haze instead of a hard cut.
    const density = (1.15 / worldSize) * Math.sqrt(Math.max(0.4, stage.fogDensity / 0.0012));
    if (fog) {
      fog.color.copy(stage.fog);
      fog.density = density;
    } else fog = new THREE.FogExp2(stage.fog.clone(), density);
    if (on() && renderer) renderer.setClearColor(fog.color, 1);
  };

  /**
   * Time-of-day hook for `platform/sky.js`: applies a plain stage (`skyColor`, `horizonColor`,
   * `fogColor` hex, `fogDensity`, `ambientRgb`, `sunAzimuthDeg`, `sunElevationDeg`). Re-bakes
   * the environment map only with `{ bake: true }`. Returns false while detached.
   */
  const setStage = (plain, { bake = false } = {}) => {
    if (!attached || !plain) return false;
    const amb = plain.ambientRgb || FALLBACK_STAGE.ambientRgb;
    applyStage({
      sky: new THREE.Color(plain.skyColor || FALLBACK_STAGE.skyColor),
      horizon: new THREE.Color(plain.horizonColor || FALLBACK_STAGE.horizonColor),
      fog: new THREE.Color(plain.fogColor || FALLBACK_STAGE.fogColor),
      fogDensity: plain.fogDensity ?? FALLBACK_STAGE.fogDensity,
      ambient: new THREE.Color(amb[0], amb[1], amb[2]),
      azimuth: plain.sunAzimuthDeg ?? FALLBACK_STAGE.sunAzimuthDeg,
      elevation: plain.sunElevationDeg ?? FALLBACK_STAGE.sunElevationDeg,
    });
    if (bake) {
      // Swap the live environment in place so detach still restores the pre-world one.
      const live = envRT && scene.environment === envRT.texture;
      bakeEnvironment();
      if (live) scene.environment = envRT.texture;
    }
    return true;
  };

  const attach = (root) => {
    worldRoot = root;
    worldSize = root?.userData?.worldMeta?.size || 256;
    fog = null;
    applyStage(resolvePreviewStage(root?.userData?.worldMeta?.worldState));

    bakeEnvironment();
    prepareMeshes(root);
    attached = true;
    if (enabled) applyEnabled();
  };

  const applyEnabled = () => {
    const on = attached && enabled;
    group.visible = on;
    if (on) {
      if (scene.environment !== envRT.texture) {
        savedEnvironment = scene.environment;
        savedEnvironmentIntensity = scene.environmentIntensity;
      }
      scene.environment = envRT.texture;
      scene.environmentIntensity = 0.7;
      scene.background = null;
      scene.fog = fog;
      renderer.setClearColor(fog.color, 1);
    } else if (envRT && scene.environment === envRT.texture) {
      scene.environment = savedEnvironment;
      scene.environmentIntensity = savedEnvironmentIntensity;
    }
  };

  const setEnabled = (next) => {
    enabled = Boolean(next);
    applyEnabled();
    return attached && enabled;
  };

  const detach = () => {
    enabled = false;
    applyEnabled();
    attached = false;
    worldRoot = null;
    fog = null;
    envRT?.dispose();
    envRT = null;
  };

  /** Keeps the sky centred on the viewer and the sun's shadow box on what it sees. */
  const update = (camera, delta = 0) => {
    if (!attached || !enabled || !camera) return;
    elapsed += delta;
    skyMaterial.uniforms.uTime.value = elapsed;
    sky.position.copy(camera.position);

    camera.getWorldDirection(forward);
    forward.y = 0;
    if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1);
    forward.normalize();
    focus.copy(camera.position).addScaledVector(forward, SHADOW_SPAN * 0.55);
    if (worldRoot) {
      // Keep the focus near ground level so the shadow box covers terrain, not sky.
      focus.y = Math.min(focus.y, camera.position.y - 4);
    }

    // Snap the focus to shadow texels in light space to stop shimmering while moving.
    lightSpace.lookAt(tmp.set(0, 0, 0), sunDir.clone().negate(), new THREE.Vector3(0, 1, 0));
    const inv = lightSpace.clone().invert();
    tmp.copy(focus).applyMatrix4(inv);
    const texel = (SHADOW_SPAN * 2) / SHADOW_MAP;
    tmp.x = Math.round(tmp.x / texel) * texel;
    tmp.y = Math.round(tmp.y / texel) * texel;
    focus.copy(tmp.applyMatrix4(lightSpace));

    sun.target.position.copy(focus);
    sun.position.copy(focus).addScaledVector(sunDir, 260);
    sun.target.updateMatrixWorld();
  };

  const dispose = () => {
    detach();
    scene.remove(group);
    sky.geometry.dispose();
    skyMaterial.dispose();
    sun.shadow.map?.dispose();
  };

  return {
    attach,
    detach,
    setEnabled,
    update,
    isAttached: () => attached,
    isActive: () => attached && enabled,
    setStage,
    /** Restores the world's own preview stage after a game drove the time of day. */
    resetStage: () => {
      if (!attached) return false;
      applyStage(resolvePreviewStage(worldRoot?.userData?.worldMeta?.worldState));
      const live = envRT && scene.environment === envRT.texture;
      bakeEnvironment();
      if (live) scene.environment = envRT.texture;
      return true;
    },
    rebake: () => {
      if (!attached) return;
      bakeEnvironment();
      applyEnabled();
    },
    getWaterEnv: () => ({
      sunDir,
      sunColor: sun.color,
      skyColor: skyMaterial.uniforms.uZenith.value,
      horizonColor: skyMaterial.uniforms.uHorizon.value,
      fogColor: fog?.color ?? skyMaterial.uniforms.uHorizon.value,
      fogDensity: attached && enabled && fog ? fog.density : 0,
    }),
    dispose,
  };
};
