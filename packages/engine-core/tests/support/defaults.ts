import { providers } from '../../src/project/stdlib/providers';
const { name, manifest } = providers[0];
export const cameraSpec = name + manifest.defaults.camera.slice(1);
export const lookSpec = name + manifest.defaults.look.slice(1);
export const ambientSpec = name + manifest.defaults.ambient.slice(1);
