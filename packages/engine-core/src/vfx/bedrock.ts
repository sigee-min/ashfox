import { burstLayout, isFragment } from './flipbook';
import type { CompiledVfx } from './contract';
import { encodeCanonicalPng } from '../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../textures/textureRecipe/raster';
import { VFX_UNIT_SCALE, type VfxBlendMode, type VfxEmitterSpec, type VfxRecipe } from './contract';
import { resolveEmitterShape, type ResolvedEmitterShape } from './emitterShape';
import { paletteRampStops } from './particleCurves';
import { bakedParticleCount } from './particles';
import { num, bedrockSpawnWindow, lifeCurveMolang } from './particleTiming';

const BEDROCK_COMPONENT = {
  emitter_shape_custom: 'minecraft:emitter_shape_custom',
  emitter_shape_box: 'minecraft:emitter_shape_box',
  emitter_shape_point: 'minecraft:emitter_shape_point',
  emitter_lifetime_expression: 'minecraft:emitter_lifetime_expression',
  particle_initial_speed: 'minecraft:particle_initial_speed',
  particle_initial_spin: 'minecraft:particle_initial_spin',
  particle_lifetime_expression: 'minecraft:particle_lifetime_expression',
  particle_motion_dynamic: 'minecraft:particle_motion_dynamic',
  particle_appearance_billboard: 'minecraft:particle_appearance_billboard',
  particle_appearance_tinting: 'minecraft:particle_appearance_tinting',
  emitter_rate_steady: 'minecraft:emitter_rate_steady',
} as const;

/**
 * Minecraft Bedrock `.particle.json` lowering. This module is the single authority for
 * the Bedrock particle output: it emits the particle specs, every texture they reference,
 * and an explicit list of authored behaviour Bedrock cannot express (never a silent drop).
 */

interface BedrockParticleSpec {
  readonly format_version: '1.10.0';
  readonly particle_effect: {
    readonly description: {
      readonly identifier: string;
      readonly basic_render_parameters: {
        readonly material: 'particles_add' | 'particles_alpha';
        readonly texture: string;
      };
    };
    readonly components: Readonly<Record<string, unknown>>;
  };
}

/** One resource-pack file; `path` is relative to the resource-pack root. */
interface BedrockParticleFile {
  readonly path: string;
  readonly spec: BedrockParticleSpec;
}

interface BedrockParticleTexture {
  readonly path: string;
  readonly png: Uint8Array;
}

/** Authored behaviour the Bedrock lowering cannot express. */
interface BedrockParticleLoss {
  readonly subject: string;
  readonly feature: string;
  readonly detail: string;
}

export interface BedrockParticlePack {
  readonly particles: readonly BedrockParticleFile[];
  readonly textures: readonly BedrockParticleTexture[];
  readonly losses: readonly BedrockParticleLoss[];
}

const safeToken = (value: string): string => value.toLowerCase().replace(/[^a-z0-9_]/g, '_');

const bedrockMaterial = (blend: VfxBlendMode): 'particles_add' | 'particles_alpha' => {
  if (blend === 'blend') return 'particles_alpha';
  return 'particles_add';
};

const scaleCurve = (curve: string | number, factor: number): string | number =>
  typeof curve === 'number' ? curve * factor : `(${curve}) * ${num(factor)}`;

/** Authored pixels to Bedrock blocks: the same scale the GLB export applies. */
const px = (value: number): number => value * VFX_UNIT_SCALE;
const pxVec = (v: readonly [number, number, number]): number[] => [px(v[0]), px(v[1]), px(v[2])];

/** Bedrock's per-particle uniform randoms in [0, 1), fixed at particle creation. */
const R1 = 'variable.particle_random_1';
const R2 = 'variable.particle_random_2';
const R3 = 'variable.particle_random_3';

/** Uniform unit vector, the Molang mirror of `randomUnitVec3` (Molang trig is in degrees). */
const UNIT_Z = `(2 * ${R1} - 1)`;
const UNIT_R = `math.sqrt(math.max(0, 1 - ${UNIT_Z} * ${UNIT_Z}))`;
const unitDirection = [
  `${UNIT_R} * math.cos(${R2} * 360)`,
  UNIT_Z,
  `${UNIT_R} * math.sin(${R2} * 360)`,
];

const plus = (base: number, expr: string): string => (base === 0 ? expr : `${num(base)} + ${expr}`);

const customShape = (
  offset: readonly number[],
  local: readonly [string, string, string],
  direction: readonly (string | number)[],
): Readonly<Record<string, unknown>> => ({
  [BEDROCK_COMPONENT.emitter_shape_custom]: {
    offset: [plus(offset[0]!, local[0]), plus(offset[1]!, local[1]), plus(offset[2]!, local[2])],
    direction,
  },
});

/** Cone: disc position and a circular tilt up to the authored angle (`spawnCone`). */
const coneShape = (offset: readonly number[], p: ResolvedEmitterShape) => {
  const radius = `${num(px(p.radius))} * math.sqrt(${R1})`;
  const phi = `${R2} * 360`;
  const tilt = `${num(p.angleDeg)} * math.sqrt(${R3})`;
  return customShape(
    offset,
    [`${radius} * math.cos(${phi})`, '0', `${radius} * math.sin(${phi})`],
    [
      `math.sin(${tilt}) * math.cos(${phi})`,
      `math.cos(${tilt})`,
      `math.sin(${tilt}) * math.sin(${phi})`,
    ],
  );
};

/** Ring/arc: radius band, sweep and upward lift (`spawnRingOrArc`). */
const ringShape = (offset: readonly number[], p: ResolvedEmitterShape, isArc: boolean) => {
  const outer = p.radius;
  const inner = p.innerRadius;
  const r = `(${num(px(inner))} + ${num(px(outer - inner))} * ${R1})`;
  const sweep = isArc ? p.sweepDeg : 360;
  const theta = isArc ? `((${R2} - 0.5) * ${num(sweep)})` : `(${R2} * ${num(sweep)})`;
  const lift = `(0.15 + 0.35 * ${R3})`;
  const norm = `math.sqrt(1 + ${lift} * ${lift})`;
  return customShape(
    offset,
    [`${r} * math.cos(${theta})`, '0', `${r} * math.sin(${theta})`],
    [`math.cos(${theta}) / ${norm}`, `${lift} / ${norm}`, `math.sin(${theta}) / ${norm}`],
  );
};

const shapeComponent = (emitter: VfxEmitterSpec): Readonly<Record<string, unknown>> => {
  const p = resolveEmitterShape(emitter.shape, emitter.shapeParams);
  const offset = pxVec(p.offset);
  if (emitter.shape === 'sphere') {
    // Uniform-volume radius along the outward unit direction.
    const r = `${num(px(p.radius))} * math.pow(${R3}, ${num(1 / 3)})`;
    return customShape(
      offset,
      [`${r} * ${unitDirection[0]}`, `${r} * ${unitDirection[1]}`, `${r} * ${unitDirection[2]}`],
      unitDirection,
    );
  }
  if (emitter.shape === 'cone') return coneShape(offset, p);
  if (emitter.shape === 'ring' || emitter.shape === 'arc') {
    return ringShape(offset, p, emitter.shape === 'arc');
  }
  if (emitter.shape === 'box') {
    const s = p.size;
    return {
      [BEDROCK_COMPONENT.emitter_shape_box]: {
        offset,
        half_dimensions: pxVec([s[0] * 0.5, s[1] * 0.5, s[2] * 0.5]),
        surface_only: false,
        direction: unitDirection,
      },
    };
  }
  return { [BEDROCK_COMPONENT.emitter_shape_point]: { offset, direction: unitDirection } };
};

/** Pre-sampled OKLab stops from the same sampler as the baked GLB colours. */
const colorGradient = (emitter: VfxEmitterSpec, recipe: VfxRecipe): Record<string, string> => {
  const gradient: Record<string, string> = {};
  for (const stop of paletteRampStops(recipe.palette, emitter.colorOverLife)) {
    gradient[stop.t.toFixed(3)] = stop.hex;
  }
  return gradient;
};

/**
 * Activation over the emitter clock. A loop recipe evaluates its birth window in the loop phase
 * [0, D), so every iteration re-emits the same births.
 */
const activationExpression = (recipe: VfxRecipe, emitter: VfxEmitterSpec): string | number => {
  const window = bedrockSpawnWindow(emitter);
  if (recipe.loop !== 'loop') {
    const age = 'variable.emitter_age';
    return `${age} >= ${num(emitter.startTime)} && ${age} < ${num(emitter.startTime + window)}`;
  }
  const d = recipe.durationSeconds;
  if (window >= d) return 1;
  const age = `math.mod(variable.emitter_age, ${num(d)})`;
  const s = ((emitter.startTime % d) + d) % d;
  const e = s + window;
  return e > d
    ? `${age} >= ${num(s)} || ${age} < ${num(e - d)}`
    : `${age} >= ${num(s)} && ${age} < ${num(e)}`;
};

const lifetimeComponent = (recipe: VfxRecipe, emitter: VfxEmitterSpec): Record<string, unknown> => {
  return {
    [BEDROCK_COMPONENT.emitter_lifetime_expression]: {
      activation_expression: activationExpression(recipe, emitter),
      expiration_expression:
        recipe.loop === 'loop' ? 0 : `variable.emitter_age >= ${num(recipe.durationSeconds)}`,
    },
  };
};

const collectLosses = (emitter: VfxEmitterSpec, out: BedrockParticleLoss[]): void => {
  const subject = `emitter ${emitter.id}`;
  if (isFragment(emitter.particle))
    out.push({
      subject,
      feature: 'fragment',
      detail: 'Bedrock billboards drop mesh depth and 3D rotation',
    });
  if (emitter.particle === 'puff')
    out.push({ subject, feature: 'flipbook', detail: 'Bedrock uses the first dust cell' });
  if (emitter.emissiveOverLife || (emitter.emissive ?? 1) !== 1) {
    out.push({
      subject,
      feature: 'emissive',
      detail: 'linear HDR gain is dropped',
    });
  }
  if (emitter.turbulence) {
    out.push({ subject, feature: 'turbulence', detail: 'curl-noise motion is not expressible' });
  }
  if (emitter.vortex) {
    out.push({ subject, feature: 'vortex', detail: 'swirl and radial pull are not expressible' });
  }
  if (emitter.secondary)
    out.push({ subject, feature: 'secondary', detail: 'child fragment tracks are dropped' });
  if (emitter.ground) {
    out.push({ subject, feature: 'ground', detail: 'ground plane bounce/friction is dropped' });
  }
  if ((emitter.velocityStretch ?? 0) > 0) {
    out.push({
      subject,
      feature: 'velocityStretch',
      detail: 'particles face their velocity but are not elongated by speed',
    });
  }
};

/** Per-particle motion: speed, spin, lifetime, gravity and drag (authored px to blocks). */
const motionComponents = (emitter: VfxEmitterSpec): Record<string, unknown> => {
  const spin = emitter.spinSpeedDeg ?? 0;
  return {
    [BEDROCK_COMPONENT.particle_initial_speed]: `math.random(${num(px(emitter.speedMin))}, ${num(px(emitter.speedMax))})`,
    ...(spin !== 0
      ? {
          [BEDROCK_COMPONENT.particle_initial_spin]: {
            rotation: 0,
            rotation_rate: `(math.random(0, 1) > 0.5 ? 1 : -1) * ${num(spin)}`,
          },
        }
      : {}),
    [BEDROCK_COMPONENT.particle_lifetime_expression]: {
      max_lifetime: `math.random(${num(emitter.lifeMin)}, ${num(emitter.lifeMax)})`,
    },
    [BEDROCK_COMPONENT.particle_motion_dynamic]: {
      linear_acceleration: [0, px(emitter.gravity), 0],
      linear_drag_coefficient: emitter.drag,
    },
  };
};

/** Billboard size curve, facing and palette tint over life. */
const appearanceComponents = (
  recipe: VfxRecipe,
  emitter: VfxEmitterSpec,
): Record<string, unknown> => {
  // Particle meshes span one authored pixel per unit of size; billboard size is a half-extent.
  const { side, frameSize } = burstLayout(emitter);
  const inset = side === frameSize ? 0 : 1;
  const halfSize = scaleCurve(lifeCurveMolang(emitter.sizeOverLife), px(0.5));
  return {
    [BEDROCK_COMPONENT.particle_appearance_billboard]: {
      size: [halfSize, halfSize],
      facing_camera_mode: (emitter.velocityStretch ?? 0) > 0 ? 'direction_y' : 'lookat_xyz',
      uv: {
        texture_width: side,
        texture_height: side,
        uv: [inset, inset],
        uv_size: [frameSize, frameSize],
      },
    },
    [BEDROCK_COMPONENT.particle_appearance_tinting]: {
      color: {
        interpolant: 'variable.particle_age / variable.particle_lifetime',
        gradient: colorGradient(emitter, recipe),
      },
    },
  };
};

const allocateEmitters = (emitters: readonly VfxEmitterSpec[]) => {
  const entries = emitters.map((emitter) => ({ emitter, token: safeToken(emitter.id) }));
  const reserved = new Set(entries.map(({ token }) => token));
  const nextSuffix = new Map<string, number>();

  return entries.map(({ emitter, token }) => {
    let suffix = nextSuffix.get(token);
    if (suffix === undefined) {
      nextSuffix.set(token, 2);
      return { emitter, token };
    }

    let candidate: string;
    do {
      candidate = `${token}_${suffix}`;
      suffix += 1;
    } while (reserved.has(candidate));
    nextSuffix.set(token, suffix);
    reserved.add(candidate);
    return { emitter, token: candidate };
  });
};

const lowerEmitter = (
  recipe: VfxRecipe,
  emitter: VfxEmitterSpec,
  particleName: string,
): BedrockParticleFile => {
  const count = bakedParticleCount(emitter);
  const spec: BedrockParticleSpec = {
    format_version: '1.10.0',
    particle_effect: {
      description: {
        identifier: `ashfox:${particleName}`,
        basic_render_parameters: {
          material: bedrockMaterial(emitter.blendMode),
          texture: `textures/particle/${particleName}`,
        },
      },
      components: {
        [BEDROCK_COMPONENT.emitter_rate_steady]: {
          spawn_rate: Math.max(1, Math.round(count / bedrockSpawnWindow(emitter))),
          max_particles: count,
        },
        ...lifetimeComponent(recipe, emitter),
        ...shapeComponent(emitter),
        ...motionComponents(emitter),
        ...appearanceComponents(recipe, emitter),
      },
    },
  };
  return Object.freeze({ path: `particles/${particleName}.particle.json`, spec });
};

/** Deterministically lower a VFX recipe into a self-contained Bedrock resource-pack fragment. */
export const lowerBedrockParticles = (
  recipe: VfxRecipe,
  compiled: CompiledVfx,
): BedrockParticlePack => {
  const losses: BedrockParticleLoss[] = [];
  for (const element of recipe.elements) {
    losses.push({
      subject: `element ${element.id}`,
      feature: 'element',
      detail: 'mesh elements ship only in the GLB; Bedrock particles cannot carry them',
    });
  }
  const safeName = safeToken(recipe.name);
  const entries = allocateEmitters(recipe.emitters);
  const particles = entries.map(({ emitter, token }) => {
    collectLosses(emitter, losses);
    return lowerEmitter(recipe, emitter, `${safeName}_${token}`);
  });
  const textures = entries.map(({ token }, index) => {
    const { width, height, rgba } = compiled.particleBursts[index]!.atlas;
    return {
      path: `textures/particle/${safeName}_${token}.png`,
      png: encodeCanonicalPng(createCanonicalTextureRaster(width, height, rgba)),
    };
  });
  return Object.freeze({
    particles: Object.freeze(particles),
    textures: Object.freeze(textures),
    losses: Object.freeze(losses),
  });
};
