import { parseUnitScalar, soundAssignments, type SoundParser } from './sourceBlock';
import { choice, number, soundBlock, SoundError } from './validate';
import {
  LAYERS,
  materials,
  MATERIAL_ACTIONS,
  effectControls,
  keys,
  controlsSchema,
  layerFields,
  type Layer,
  type Control,
  type EffectControls,
} from './effectSchema';
export const readEffectControls = (raw: unknown): EffectControls => {
  const fields = soundBlock(raw, controlsSchema, 'recipe.sfx');
  const result = {} as Record<Control, number>;
  for (const key of keys)
    result[key] = number(
      fields[key] === undefined ? effectControls[key].initial : fields[key],
      0,
      1,
      'recipe.sfx.' + key,
    );
  return result;
};

const mapped = (controls: EffectControls, key: Control) => {
  const { low, high } = effectControls[key];
  return low + (high - low) * controls[key];
};

const parseSlots = (cursor: SoundParser) => {
  const slots = new Map<Layer, Record<string, unknown>>();
  const fields: Record<string, unknown> = Object.create(null);
  cursor.take('{');
  cursor.statements(() => {
    const pos = cursor.index;
    const key = cursor.field();
    cursor.mark('recipe.sfx.' + key, pos);
    const slot = LAYERS.find((layer) => layer === key);
    if (slot) {
      if (slots.has(slot)) cursor.failAt(cursor.span(pos), 'duplicate layer ' + slot);
      const value = soundAssignments(cursor, slot, layerFields, 'recipe.sfx.' + slot);
      if (value.duration === undefined)
        cursor.failAt(cursor.span(pos), slot + ' requires duration');
      slots.set(slot, value);
      return;
    }
    if (Object.hasOwn(fields, key)) cursor.failAt(cursor.span(pos), 'duplicate sfx field ' + key);
    cursor.take('=');
    if (Object.hasOwn(effectControls, key)) fields[key] = parseUnitScalar(cursor, 'raw');
    else if (key === 'bank') fields.bank = cursor.dotted();
    else if (key === 'material' || key === 'action') fields[key] = cursor.name();
    else cursor.failAt(cursor.span(pos), 'unknown sfx field ' + key);
    cursor.take(';');
  });
  cursor.take('}');
  if (!slots.size) cursor.fail('sfx requires at least one layer');
  for (const slot of slots.values())
    if (
      typeof slot.sweetener === 'string' &&
      LAYERS.some((key) => slots.has(key) && slot.sweetener === 'sfx_' + key)
    )
      cursor.fail('sweetener requires a declared voice');
  return { slots, fields };
};

const layerVoice = (
  layer: Layer,
  controls: EffectControls,
  material: string | undefined,
  strike: (typeof MATERIAL_ACTIONS)[number],
  loop: boolean,
) => {
  const size = mapped(controls, 'size');
  const hardness = mapped(controls, 'hardness');
  const gain = { env: 'ad', attack: 0 };
  if (layer === 'body')
    return {
      source: {
        kind: 'material',
        material,
        pitch: 165,
        size,
        hardness,
        damping: mapped(controls, 'damping'),
        strike,
        stereoSpread: 0.4,
      },
      gain: { ...gain, curve: 'linear' },
    };
  if (layer === 'transient')
    return {
      source: { kind: 'noise', color: 'pink' },
      lowpass: 1500 + 9000 * hardness,
      gain: { ...gain, curve: 'exp', peak: 0.22 },
    };
  const velocity = {
    domain: 'linear',
    interpolation: 'smooth',
    points: loop
      ? [
          { at: 0, value: 0.95 },
          { at: 0.35, value: 1.14 },
          { at: 0.7, value: 1.05 },
          { at: 1, value: 0.95 },
        ]
      : [
          { at: 0, value: 0.5 },
          { at: 0.42, value: 1.7 },
          { at: 1, value: 0.2 },
        ],
  };
  return {
    source: {
      kind: 'whoosh',
      velocity,
      thickness: size * 0.2,
      noiseTone: hardness,
      ...(loop && { sweepPan: 0 }),
    },
    ...(loop ? { lowpass: 2100 } : { eq: { low: { hz: 500, db: 11 } } }),
    gain: loop ? 0.5 : { env: 'ad', attack: 0.008, peak: 0.45 },
  };
};

export const parseEffect = (cursor: SoundParser, duplicate: boolean) => {
  if (duplicate) cursor.fail('duplicate sfx');
  cursor.mark('recipe.sfx', cursor.index - 1);
  const { slots, fields } = parseSlots(cursor);
  const { material, action, bank, ...values } = fields;
  if (!slots.has('body') && (material || action || bank))
    cursor.fail('material, action and bank require body');
  try {
    const role = slots.has('body') ? choice(material, materials, 'recipe.sfx.material') : undefined;
    const strike = choice(action ?? 'mallet', MATERIAL_ACTIONS, 'recipe.sfx.action');
    const controls = readEffectControls(values);
    return { slots, controls, profile: typeof bank === 'string' ? bank : role, strike };
  } catch (error) {
    if (error instanceof SoundError) return cursor.report(error);
    throw error;
  }
};

export const lowerEffect = (
  { slots, controls, profile, strike }: ReturnType<typeof parseEffect>,
  loop: boolean,
) => {
  const voices = [];
  const sequences = [];
  const pitch = mapped(controls, 'variation');
  for (const layer of LAYERS) {
    const slot = slots.get(layer);
    if (!slot) continue;
    const id = 'sfx_' + layer;
    const timing = { at: 0, duration: slot.duration, gain: mapped(controls, 'intensity') };
    const steps: Record<string, unknown>[] = [
      {
        id: 'primary',
        voice: id,
        ...timing,
        ...(layer !== 'transient' && { vary: { pitchCents: [-pitch, pitch] } }),
      },
    ];
    if (slot.sweetener) steps.push({ id: 'sweetener', voice: slot.sweetener, ...timing });
    sequences.push({ id, exported: false, value: { layer, start: slot.at ?? 0, steps } });
    voices.push({
      id,
      exported: false,
      value: layerVoice(layer, controls, profile, strike, loop),
    });
  }
  return { controls, voices, sequences };
};
