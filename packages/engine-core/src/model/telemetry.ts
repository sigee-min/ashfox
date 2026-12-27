import type { AuditWaivers } from '../audit/gates';
import type { SocketRole } from './joint';

export interface ChartAuthoringTelemetry {
  readonly id: string;
  readonly layout: 'box' | 'flat';
  readonly visibleTexels: number;
  readonly authoredDeltaTexels: number;
  readonly aoTexels: number;
  readonly protectedTexels: number;
  readonly tonalArea: number;
  readonly distinctRoles: number;
  readonly faceSymmetry: Readonly<Record<string, number>>;
}

export interface TextureAuthoringTelemetry {
  readonly textureId: string;
  readonly tone: 'none' | 'voxel' | 'painterly';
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
  readonly assist?: string;
  readonly links?: readonly string[];
  readonly role?: SocketRole;
  readonly id: string;
  readonly contract: string;
  readonly jointId: string;
  readonly origin: readonly [number, number, number];
  readonly xAxis?: readonly [number, number, number];
  readonly upAxis?: readonly [number, number, number];
  readonly zAxis?: readonly [number, number, number];
}

export const rigSocketProps = ({ contract, role, assist, links }: RigSocketAuthoringTelemetry) => ({
  ...(assist && { assist }),
  ...(links && { root: links[0]!, bend: links[1]!, end: links[2]! }),
  contract,
  ...(role && { role }),
});

export interface GripFrameTelemetry {
  readonly origin: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
}

export interface AssetAuthoringTelemetry {
  readonly waivers?: AuditWaivers;
  readonly textures: Readonly<Record<string, TextureAuthoringTelemetry>>;
  readonly armor?: boolean;
  readonly rigContract?: string;
  readonly sockets?: readonly SocketAuthoringTelemetry[];
  readonly anchors?: readonly AnchorAuthoringTelemetry[];
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
  readonly spaces?: readonly import('../../../library/sdk/spec/gameNested').GameSpace[];
  readonly grip?: GripFrameTelemetry;
}
