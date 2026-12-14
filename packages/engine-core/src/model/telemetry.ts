import type { JointBinding, SocketRole } from './joint';
export type GrainMode = 'clustered' | 'soft' | 'fur' | 'wood' | 'cloth' | 'brushed' | 'none';

export interface ChartAuthoringTelemetry {
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly visibleTexels: number;
  readonly authoredDeltaTexels: number;
  readonly aoTexels: number;
  readonly protectedTexels: number;
  readonly tonalArea: number;
  readonly distinctRoles: number;
  readonly regionGrainModes: Readonly<Record<string, GrainMode>>;
  readonly faceSymmetry: Readonly<Record<string, number>>;
}

export interface TextureAuthoringTelemetry {
  readonly textureId: string;
  readonly tone: 'none' | 'voxel' | 'painterly';
  readonly defaultGrain: GrainMode;
  readonly charts: readonly ChartAuthoringTelemetry[];
}

interface SocketAuthoringTelemetry {
  readonly role?: SocketRole;
  readonly boneId: string;
  readonly fromPort: string;
  readonly toPort: string;
}

interface AnchorAuthoringTelemetry {
  readonly role?: 'seat';
  readonly id: string;
  readonly jointId: string;
  readonly offset: readonly [number, number, number];
}

export interface RigSocketAuthoringTelemetry {
  readonly role?: SocketRole;
  readonly id: string;
  readonly contract: string;
  readonly jointId: string;
  readonly origin: readonly [number, number, number];
  readonly xAxis?: readonly [number, number, number];
  readonly upAxis?: readonly [number, number, number];
  readonly zAxis?: readonly [number, number, number];
}

interface BoneRoleAuthoringTelemetry extends JointBinding {
  readonly boneId: string;
  readonly semanticJoint: string;
}

export interface GripFrameTelemetry {
  readonly origin: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
}

export interface AssetAuthoringTelemetry {
  readonly waivers?: import('../../../library/sdk/language/audit').AuditWaivers;
  readonly motionPurposes?: Readonly<Record<string, import('./motion').MotionPurpose>>;
  readonly textures: Readonly<Record<string, TextureAuthoringTelemetry>>;
  readonly armor?: boolean;
  readonly rigContract?: string;
  readonly sockets?: readonly SocketAuthoringTelemetry[];
  readonly anchors?: readonly AnchorAuthoringTelemetry[];
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
  readonly boneRoles?: readonly BoneRoleAuthoringTelemetry[];
  readonly grip?: GripFrameTelemetry;
}
