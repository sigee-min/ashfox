import RAPIER from '@dimforge/rapier3d-compat';

// Separate esbuild entry (dist/landing/physics.js): publishes Rapier for platform/physics.js.
globalThis.AshfoxRapier = RAPIER;
