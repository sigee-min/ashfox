import type { LinearTriple } from './contract';
import { hexToLinear } from '../colorSpace';

/** Vibrant natural block-world meadow, soil, snow, and sand palettes. */
export const GROUND_PALETTES = {
  grassDeep: hexToLinear('#3f782c'),
  grassMid: hexToLinear('#4f8f36'),
  grassLight: hexToLinear('#61a342'),
  grassClover: hexToLinear('#70b24c'),
  grassDry: hexToLinear('#68a040'),

  soilDark: hexToLinear('#5d412d'),
  soilMid: hexToLinear('#725138'),
  soilWarm: hexToLinear('#845e40'),
  soilPodzol: hexToLinear('#8f6848'),

  pathDark: hexToLinear('#7b5f42'),
  pathMid: hexToLinear('#8f704e'),
  pathLight: hexToLinear('#a0805c'),
  pathGrit: hexToLinear('#797265'),

  sandShadow: hexToLinear('#bfa97c'),
  sandMid: hexToLinear('#ceb98c'),
  sandLight: hexToLinear('#dcc99d'),
  sandShell: hexToLinear('#e5d7b2'),

  terraDeep: hexToLinear('#8b4e33'),
  terraMid: hexToLinear('#a86340'),
  terraOchre: hexToLinear('#be7c51'),
  terraPale: hexToLinear('#cb9065'),

  mossDeep: hexToLinear('#376c2a'),
  mossMid: hexToLinear('#478234'),
  mossLight: hexToLinear('#5a9642'),

  lichenDark: hexToLinear('#5f6749'),
  lichenMid: hexToLinear('#747c5b'),
  lichenWarm: hexToLinear('#8a8b69'),

  snowShadow: hexToLinear('#ccd7e4'),
  snowMid: hexToLinear('#dee7f0'),
  snowBright: hexToLinear('#edf2f7'),
} as const satisfies Record<string, LinearTriple>;

/** Natural stone, canyon limestone, riverbed Voronoi pebble, basalt, and timber palettes. */
export const STONE_PALETTES = {
  // Bright warm limestone/quartz/slate river cobbles matching shoreline target reference.
  pebbleQuartz: hexToLinear('#ded8cc'),
  pebbleCream: hexToLinear('#cbc3b5'),
  pebbleWarm: hexToLinear('#b5ab9c'),
  pebbleSlate: hexToLinear('#98938b'),
  pebbleDark: hexToLinear('#847f77'),
  pebbleSilt: hexToLinear('#7b746a'),

  rockDark: hexToLinear('#555b63'),
  rockMid: hexToLinear('#686e77'),
  rockLight: hexToLinear('#7b818a'),
  rockPale: hexToLinear('#8e939b'),

  cliffSlate: hexToLinear('#61666e'),
  cliffLimestone: hexToLinear('#8c8579'),
  cliffOchre: hexToLinear('#9c8469'),
  cliffShadow: hexToLinear('#484c53'),

  basaltDeep: hexToLinear('#292c32'),
  basaltMid: hexToLinear('#393d45'),
  basaltLight: hexToLinear('#4a4f58'),

  caveDark: hexToLinear('#3b4048'),
  caveMid: hexToLinear('#4c525b'),
  caveLight: hexToLinear('#5e646e'),

  cobbleDark: hexToLinear('#605e5a'),
  cobbleMid: hexToLinear('#78756f'),
  cobbleLight: hexToLinear('#8d8981'),
  mortarDark: hexToLinear('#4b4946'),

  archDark: hexToLinear('#757069'),
  archMid: hexToLinear('#8d877f'),
  archLight: hexToLinear('#a29b91'),
  archMortar: hexToLinear('#58544f'),

  ashDark: hexToLinear('#2d2b30'),
  ashMid: hexToLinear('#3d3a40'),
  ashRust: hexToLinear('#57443d'),

  timberDark: hexToLinear('#5c3e28'),
  timberMid: hexToLinear('#795438'),
  timberLight: hexToLinear('#8e6545'),
  timberSeam: hexToLinear('#462e1d'),

  asphaltDark: hexToLinear('#2c3036'),
  asphaltMid: hexToLinear('#383d44'),
  asphaltAgg: hexToLinear('#555b64'),

  concreteShadow: hexToLinear('#8d9094'),
  concreteMid: hexToLinear('#a4a7aa'),
  concreteLight: hexToLinear('#b6b9bc'),
  concreteSeam: hexToLinear('#707377'),
} as const satisfies Record<string, LinearTriple>;
