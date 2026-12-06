'use strict';

const DOCS_TOPICS = Object.freeze(
  [
    {
      topic: 'agent',
      title: 'Agent Quick Guide',
      description: 'End-to-end coding agent setup, CLI loop, and delivery workflow',
      source: 'agent.md',
    },
    {
      topic: 'grammar',
      title: 'DSL Overview',
      description: 'Unified ashfox 1 source units, value types, and domain syntax summary',
      source: 'language/README.md',
    },
    {
      topic: 'model',
      title: 'Model Syntax',
      description:
        '3D geometry primitives (cube, plane, taper, wedge, cylinder), expressions, and assembly',
      source: 'language/model.md',
    },
    {
      topic: 'rig',
      title: 'Rigs, Components, and Sockets',
      description:
        'Rig contracts, skeleton parent_origin bindings, component ports, and socket frames',
      source: 'language/components.md',
    },
    {
      topic: 'surface',
      title: 'Surfaces, Textures, and PBR',
      description: 'Surface contracts, OKLCH ramps, charts, stamps, AO, and PBR roughness/metallic',
      source: 'language/textures.md',
    },
    {
      topic: 'animation',
      title: 'Animation and Motion',
      description:
        'Motions, curves, procedural waves, IK foot locking, secondary physics, combat, and cues',
      source: 'guides/animation.md',
    },
    {
      topic: 'vfx',
      title: 'VFX Syntax',
      description:
        'Geometric VFX primitives, procedural textures, dissolve strips, and voxel_burst emitters',
      source: 'language/vfx.md',
    },
    {
      topic: 'sprite',
      title: 'Sprite Syntax',
      description:
        '2D item/tile/icon/decal sprites, OKLCH ramps, shapes, patterns, and selective outlines',
      source: 'language/sprites.md',
    },
    {
      topic: 'sound',
      title: 'Sound Syntax',
      description:
        'True-stereo procedural audio synthesis, voices, sequences, gapless loops, and mastering',
      source: 'language/sounds.md',
    },
    {
      topic: 'structure',
      title: 'Structure Syntax',
      description:
        'Buildings, furnished interiors, runtime lights, roofs, Minecraft .nbt, and GLB export',
      source: 'language/structures.md',
    },
    {
      topic: 'world',
      title: 'World Syntax',
      description:
        'Multi-region geomorphology, hydraulic erosion, rivers, settlements, roads, scatter, and chunked GLB export',
      source: 'language/worlds.md',
    },
    {
      topic: 'hooks',
      title: 'Hooks and Schemas',
      description:
        'Typed schema, anchor, volume, cue, meta, zone, .hooks.json, and engine bindings',
      source: 'language/hooks.md',
    },
    {
      topic: 'sdk',
      title: 'Runtime SDKs (Three.js, Unity, Godot)',
      description:
        'Zero-dependency runtime SDK codegen (--sdk three|unity|godot), anchors, cues, LODs, and audio loops',
      source: 'guides/sdk.md',
    },
  ].map((entry) => Object.freeze(entry)),
);

const DOCS_TOPIC_IDS = Object.freeze(DOCS_TOPICS.map((entry) => entry.topic));

const findDocsTopic = (topic) => DOCS_TOPICS.find((entry) => entry.topic === topic);

module.exports = {
  DOCS_TOPICS,
  DOCS_TOPIC_IDS,
  findDocsTopic,
};
