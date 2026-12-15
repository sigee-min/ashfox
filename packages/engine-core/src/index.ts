export * from './exports/model';
export * from './exports/workspace';
export * from './exports/exportCore';
export {
  compileModelToPropBundle,
  type ModelPropBundle,
  type PropBounds,
} from './export/targets/gltf/world/worldModelProp';
export * from './exports/domains';
export { describeLanguage } from './project/program/syntax/language';
export type { LanguageDescription } from '@ashfox/internal-contracts';
