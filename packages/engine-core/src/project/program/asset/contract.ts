import type { AuditWaivers } from '../../../audit/gates';
import type { SocketRole } from '../../../model/joint';
import type { JointBinding } from '../../../model/joint';
import type { AssetTraits } from '../syntax/schemas';
import type { TypedDesign } from '../syntax/schemas';
import type { ChartBody, ProgramExpr, ProgramProperty, SourceTexture } from '../syntax/contract';
import type { SourceSpan } from '../../source/contract';
import type { AssetQualityProfile, ModelBudgetProfile } from '../../../model/compiled';
import type { HitZoneShape } from '../../../model/hitzone';
import type { RawDeclaredOutput } from '../../directory/declarations';
import type { LookBlockSpec } from '../../directory/lookDecl';
import type { RawDeclaredPreview } from '../../directory/previewDecl';
import type {
  ASHFOX_ASSET_GRAMMAR,
  AssetDiagnostic,
  AssetFrameDecl,
  AssetImportDecl,
  AssetMotionChannel,
  AssetPropertyDecl,
  AssetQualifiedName,
  AssetValueType,
} from './baseTypes';
export * from './baseTypes';

export interface AssetJointLimitsDecl {
  readonly kind: 'limits';
  readonly pitch: readonly [ProgramExpr, ProgramExpr] | null;
  readonly yaw: readonly [ProgramExpr, ProgramExpr] | null;
  readonly roll: readonly [ProgramExpr, ProgramExpr] | null;
  readonly span: SourceSpan;
}

export interface AssetJointDecl extends JointBinding {
  readonly kind: 'joint';
  readonly optional?: boolean;
  readonly id: string;
  readonly parent: AssetQualifiedName | null;
  readonly frame: AssetFrameDecl | null;
  readonly channels: readonly AssetMotionChannel[];
  readonly mirror: AssetQualifiedName | null;
  readonly limits: AssetJointLimitsDecl | null;
  readonly span: SourceSpan;
}

export interface AssetChainDecl {
  readonly kind: 'chain';
  readonly bounds?: readonly [ProgramExpr, ProgramExpr];
  readonly id: string;
  readonly joints: readonly AssetQualifiedName[];
  readonly span: SourceSpan;
}

export interface AssetIkLimbDecl {
  readonly kind: 'ik-limb';
  readonly id: string;
  readonly chain: readonly [AssetQualifiedName, AssetQualifiedName];
  readonly endEffector: AssetQualifiedName | null;
  readonly pole: ProgramExpr | null;
  readonly ground: ProgramExpr | null;
  readonly mirror: AssetQualifiedName | null;
  readonly span: SourceSpan;
}

export interface AssetAnchorDecl {
  readonly role?: 'seat';
  readonly kind: 'anchor';
  readonly id: string;
  readonly joint: AssetQualifiedName;
  readonly offset: ProgramExpr | null;
  readonly span: SourceSpan;
}

export interface AssetSocketContractDecl {
  readonly clearanceMin?: ProgramExpr;
  readonly clearanceMax?: ProgramExpr;
  readonly role?: SocketRole;
  readonly kind: 'socket-contract';
  readonly exported: boolean;
  readonly id: string;
  readonly handedness: 'right' | 'left';
  readonly frame: AssetFrameDecl | null;
  readonly span: SourceSpan;
}

export interface AssetSocketDecl {
  readonly chain?: string;
  readonly assist?: string;
  readonly kind: 'socket';
  readonly id: string;
  readonly contract: AssetQualifiedName;
  readonly joint: AssetQualifiedName;
  readonly capacity: 'one' | 'many';
  readonly frame: AssetFrameDecl | null;
  readonly span: SourceSpan;
}

export interface AssetRigContractDecl {
  readonly hitzones: readonly AssetHitzoneDecl[];
  readonly profiles: readonly {
    id: string;
    source: string;
    properties: readonly AssetPropertyDecl[];
    span: SourceSpan;
  }[];
  readonly masks: readonly (import('../../../../../library/sdk/language/poseBindings').PoseMask & {
    readonly span: SourceSpan;
  })[];
  readonly kind: 'rig-contract';
  readonly exported: boolean;
  readonly id: string;
  readonly handedness: 'right' | 'left';
  readonly frame: AssetFrameDecl | null;
  readonly joints: readonly AssetJointDecl[];
  readonly sockets: readonly AssetSocketDecl[];
  readonly chains: readonly AssetChainDecl[];
  readonly ikLimbs: readonly AssetIkLimbDecl[];
  readonly anchors: readonly AssetAnchorDecl[];
  readonly span: SourceSpan;
}

export interface AssetBindDecl {
  readonly kind: 'bind';
  readonly joint: string;
  readonly parentOrigin: ProgramExpr | null;
  readonly frame: AssetFrameDecl | null;
  readonly span: SourceSpan;
}

export interface AssetSkeletonDecl {
  readonly kind: 'skeleton';
  readonly exported: boolean;
  readonly id: string;
  readonly implements: AssetQualifiedName;
  readonly reference?: AssetQualifiedName;
  readonly binds: readonly AssetBindDecl[];
  readonly span: SourceSpan;
}

export interface AssetComponentJointBind {
  readonly kind: 'component-joint-bind';
  readonly geometryBone: string;
  readonly rigJoint: AssetQualifiedName;
  readonly span: SourceSpan;
}

export interface AssetComponentSocketBind {
  readonly kind: 'component-socket-bind';
  readonly port: string;
  readonly geometryBone: string;
  readonly frame: AssetFrameDecl | null;
  readonly span: SourceSpan;
}

export interface AssetComponentParamDecl {
  readonly kind: 'component-param';
  readonly id: string;
  readonly type: AssetValueType;
  readonly defaultValue?: ProgramExpr | null;
  readonly span: SourceSpan;
}

export interface AssetSurfaceContractDecl {
  readonly kind: 'surface-contract';
  readonly exported: boolean;
  readonly id: string;
  readonly charts: readonly AssetChartAbiDecl[];
  readonly material: 'opaque' | 'cutout' | 'double' | null;
  readonly span: SourceSpan;
}

export interface AssetStyleDecl extends ChartBody {
  readonly kind: 'style';
  readonly exported: boolean;
  readonly id: string;
  readonly span: SourceSpan;
}
export interface AssetSurfaceDecl {
  readonly kind: 'surface';
  readonly exported: boolean;
  readonly id: string;
  readonly contract: AssetQualifiedName | null;
  readonly texture: SourceTexture | null;
  readonly material: 'opaque' | 'cutout' | 'double' | null;
  readonly materialProperties?: readonly AssetPropertyDecl[];
  readonly span: SourceSpan;
}

export interface AssetChartAbiDecl {
  readonly kind: 'chart-abi';
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly size: ProgramExpr | null;
  readonly coverage: 'opaque' | 'binary' | 'optional';
  readonly span: SourceSpan;
}

export type AssetGeometryProperty = Omit<ProgramProperty, 'kind'> & {
  readonly kind: 'geometry-property';
};

export interface AssetGeometrySurfaceBind {
  readonly kind: 'geometry-surface-bind';
  readonly surfacePort: string;
  readonly chart: string;
  readonly span: SourceSpan;
}

export interface AssetFacePatch {
  readonly second?: boolean;
  readonly id: string;
  readonly face: string;
  readonly at: ProgramExpr;
  readonly initial: string;
  readonly frames: readonly {
    readonly key: string;
    readonly rows: readonly string[];
  }[];
  readonly span: SourceSpan;
}

export interface AssetGeometryBlock {
  readonly collision?: import('../../../model/identity').CollisionBoxes;
  readonly patches?: readonly AssetFacePatch[];
  readonly kind: 'geometry-block';
  readonly keyword: keyof typeof import('./geometryKinds').geometryKinds;
  readonly id: string;
  readonly statements: readonly AssetGeometryStatement[];
  readonly span: SourceSpan;
}

export type AssetGeometryStatement =
  AssetGeometryProperty | AssetGeometrySurfaceBind | AssetGeometryBlock;

export interface AssetGeometryPayload {
  readonly kind: 'geometry';
  readonly statements: readonly AssetGeometryStatement[];
  readonly span: SourceSpan;
}

export interface AssetPortDecl {
  readonly kind: 'port';
  readonly direction: 'requires' | 'provides';
  readonly domain: 'rig' | 'surface' | 'socket';
  readonly id: string;
  readonly type: AssetQualifiedName;
  readonly capacity: 'one' | 'many' | null;
  readonly span: SourceSpan;
}

export interface AssetComponentDecl {
  readonly kind: 'component';
  readonly exported: boolean;
  readonly id: string;
  readonly parameters: readonly AssetComponentParamDecl[];
  readonly ports: readonly AssetPortDecl[];
  readonly jointBindings: readonly AssetComponentJointBind[];
  readonly socketBindings: readonly AssetComponentSocketBind[];
  readonly geometry: AssetGeometryPayload;
  readonly span: SourceSpan;
}

import type { AssetMotionDecl, AssetModulePoseDecl, AssetTracksDecl } from './motionDecls';
export * from './motionDecls';

export interface AssetAssemblyUse {
  readonly kind: 'use';
  readonly component: AssetQualifiedName;
  readonly id: string;
  readonly parameterSets: readonly AssetParamSetDecl[];
  readonly span: SourceSpan;
}

export interface AssetParamSetDecl {
  readonly kind: 'param-set';
  readonly id: string;
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
}

export interface AssetAssemblyConnect {
  readonly kind: 'connect';
  readonly from: AssetQualifiedName;
  readonly to: AssetQualifiedName;
  readonly span: SourceSpan;
}

export interface AssetSettingsDecl {
  readonly kind: 'settings';
  readonly density: ProgramExpr | null;
  readonly forward: 'north' | 'south' | 'east' | 'west' | null;
  readonly profile: AssetQualityProfile | null;
  readonly budgetProfile?: ModelBudgetProfile;
  readonly crowd?: ProgramExpr | null;
  readonly crowdFps?: ProgramExpr | null;
  readonly span: SourceSpan;
}

export interface AssetVariantDecl {
  readonly kind: 'variant';
  readonly id: string;
  readonly properties: readonly AssetPropertyDecl[];
  readonly span: SourceSpan;
}

export interface AssetHitzoneDecl {
  readonly kind: 'hitzone';
  readonly id: string;
  readonly bone: AssetQualifiedName;
  readonly shape: HitZoneShape;
  readonly multiplier: ProgramExpr | null;
  readonly tag: string | null;
  readonly span: SourceSpan;
}

export interface AssetMotionBinding {
  readonly action: string;
  readonly purpose?: import('../../../model/motion').MotionPurpose;
  readonly binding?: AssetQualifiedName;
  readonly span: SourceSpan;
}

export interface AssetStatesDecl {
  readonly initial: string;
  readonly poses: readonly {
    name: string;
    code: ProgramExpr;
    entries: readonly import('./motionDecls').AssetPoseEntryDecl[];
  }[];
  readonly transitions: readonly {
    from: string;
    to: string;
    properties: readonly AssetPropertyDecl[];
    span: SourceSpan;
  }[];
  readonly span: SourceSpan;
}

export interface AssetAssemblyDecl {
  readonly states?: AssetStatesDecl;
  readonly kind: 'asset';
  readonly exported: boolean;
  readonly id: string;
  readonly settings: AssetSettingsDecl | null;
  /** The concrete skeleton implementation selected for this assembly. */
  readonly skeleton: AssetQualifiedName | null;
  readonly motions: readonly AssetMotionBinding[];
  readonly uses: readonly AssetAssemblyUse[];
  readonly connections: readonly AssetAssemblyConnect[];
  readonly variants?: readonly AssetVariantDecl[];
  readonly hitzones?: readonly AssetHitzoneDecl[];
  readonly span: SourceSpan;
}

export interface AssetDesignField {
  readonly id: string;
  readonly type: AssetValueType;
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
}

export interface AssetDesignCheck {
  readonly id: string;
  readonly value: ProgramExpr;
  readonly span: SourceSpan;
}

export interface AssetDesignDecl {
  readonly kind: 'design';
  readonly typedDesign: TypedDesign | null;
  readonly exported: boolean;
  readonly id: string;
  readonly fields: readonly AssetDesignField[];
  readonly checks: readonly AssetDesignCheck[];
  readonly span: SourceSpan;
}

export interface AssetStampDecl {
  readonly kind: 'stamp';
  readonly exported: boolean;
  readonly id: string;
  readonly parameters: readonly string[];
  readonly body: import('../syntax/contract').StampBody;
  readonly span: SourceSpan;
}

export interface AssetMaskDecl {
  readonly kind: 'mask';
  readonly exported: boolean;
  readonly id: string;
  readonly shapes: readonly import('../../../textures/shape/contract').MaskPrimitive[];
  readonly span: SourceSpan;
}
export interface AssetGrainDecl {
  readonly kind: 'grain';
  readonly exported: boolean;
  readonly id: string;
  readonly recipe: import('../syntax/contract').GrainRecipe;
  readonly span: SourceSpan;
}

export type AssetDeclaration =
  | AssetGrainDecl
  | AssetStampDecl
  | AssetMaskDecl
  | AssetDesignDecl
  | AssetSocketContractDecl
  | AssetRigContractDecl
  | AssetSkeletonDecl
  | AssetSurfaceContractDecl
  | AssetStyleDecl
  | AssetSurfaceDecl
  | AssetComponentDecl
  | AssetModulePoseDecl
  | AssetTracksDecl
  | AssetMotionDecl
  | AssetAssemblyDecl;

interface AssetModuleUnit {
  readonly kind: 'module';
  readonly id: string;
  readonly imports: readonly AssetImportDecl[];
  readonly declarations: readonly AssetDeclaration[];
  readonly span: SourceSpan;
}

interface AssetRootUnit {
  readonly waivers?: AuditWaivers;
  readonly kind: 'asset';
  readonly id: string;
  readonly imports: readonly AssetImportDecl[];
  readonly declarations: readonly AssetDeclaration[];
  readonly outputs: readonly RawDeclaredOutput[];
  readonly previews: readonly RawDeclaredPreview[];
  readonly traits: AssetTraits;
  readonly look: LookBlockSpec;
  readonly span: SourceSpan;
}

export type AssetSourceUnit = AssetModuleUnit | AssetRootUnit;

export interface AssetSourceParseResult {
  readonly path: string;
  readonly source: string;
  readonly grammar: typeof ASHFOX_ASSET_GRAMMAR;
  readonly unit: AssetSourceUnit | null;
  readonly diagnostics: readonly AssetDiagnostic[];
}
