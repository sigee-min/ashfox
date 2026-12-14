'use strict';

// In gallery order. A 3D preview can load either one GLB or a streamed world.
const domains = new Map([
  ['model', { label: 'studioModels', preview: '3d', format: 'glb' }],
  ['structure', { label: 'studioStructures', preview: '3d', format: 'glb' }],
  ['world', { label: 'studioWorlds', preview: '3d', format: 'world' }],
  ['vfx', { label: 'studioVfx', preview: '3d', format: 'glb' }],
  ['sprite', { label: 'studioSprites', preview: 'pixel', format: 'png' }],
  ['tile', { label: 'studioTiles', preview: 'pixel', format: 'png' }],
  ['sound', { label: 'studioSounds', preview: 'wave', format: 'wav' }],
]);

const DOMAIN_IDS = Object.freeze([...domains.keys()]);
const galleryDomain = (id) => {
  const domain = domains.get(id);
  if (!domain) throw new Error(`Unknown gallery domain: ${id}`);
  return domain;
};
const is3dDomain = (id) => galleryDomain(id).preview === '3d';
const is2dDomain = (id) => galleryDomain(id).preview === 'pixel';

module.exports = { DOMAIN_IDS, galleryDomain, is3dDomain, is2dDomain };
