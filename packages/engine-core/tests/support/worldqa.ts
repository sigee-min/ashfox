import type { WorldProduct } from '../../src/compiler/world/contract';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from './world';

export const quickWorld = (id: string, body: string): WorldProduct =>
  compileTestWorld(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, `${id}.ashfox`));
