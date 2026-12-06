import { deepFreeze } from '../immutable';
import type { VfxPalette } from './contract';

export const VFX_PALETTES: Readonly<
  Record<'EmberSolar' | 'ArcaneViolet' | 'StormCyan' | 'HearthGold', VfxPalette>
> = deepFreeze({
  EmberSolar: {
    name: 'EmberSolar',
    core: '#fff7d6',
    mid: '#ff6b1a',
    edge: '#59120c',
    smoke: '#2b2326',
  },
  ArcaneViolet: {
    name: 'ArcaneViolet',
    core: '#f8f2ff',
    mid: '#a855f7',
    edge: '#3b0764',
    smoke: '#1f162e',
  },
  StormCyan: {
    name: 'StormCyan',
    core: '#ecfeff',
    mid: '#06b6d4',
    edge: '#0e4166',
    smoke: '#182430',
  },
  HearthGold: {
    name: 'HearthGold',
    core: '#fffbeb',
    mid: '#f59e0b',
    edge: '#7c2d12',
    smoke: '#2e2420',
  },
});
