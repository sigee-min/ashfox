import type {
  InteriorArchitectureSpec,
  InteriorRoomPalette,
  StyleDna,
  StyleDnaArch,
} from './contract';

export type RoomFinishRole = 'barn' | 'smithy' | 'tent' | 'cottage' | 'kitchen' | 'hall';

export interface ResolvedRoomProfile {
  readonly finishRole: RoomFinishRole;
  readonly forgeDetail: boolean;
}

interface RoomProfileInput {
  readonly kind: string;
  readonly room_id: string;
  readonly room_palette?: InteriorRoomPalette;
  readonly bounds_from?: readonly [number, number, number];
  readonly bounds_to?: readonly [number, number, number];
  readonly area?: number;
}

export type HouseholdTrade =
  'innkeeper' | 'smith' | 'farmer' | 'scholar' | 'merchant' | 'soldier' | 'cleric';

export type WealthTier = 'humble' | 'modest' | 'prosperous';

export interface HouseholdProfile {
  readonly trade: HouseholdTrade;
  readonly wealth: WealthTier;
  readonly householdSize: number;
}

const BARN_RE = /barn|stall|stable|thresh|hay|shed|pen/i;
const SMITHY_RE = /smith|forge|foundry|smelt|kiln/i;
const TENT_RE = /tent|camp|bivouac|pavilion/i;
const KITCHEN_RE = /kitchen|pantry|scullery|bakehouse|larder/i;
const CANVAS_TILES = new Set(['white_wool', 'plaster_cream', 'plaster_white', 'sandstone']);

/** Classifies a room's architectural finish role from its kind, name, and authored palette. */
export const classifyRoomFinishRole = (
  roomKind: string,
  roomName: string,
  palette?: InteriorRoomPalette,
  area = 64,
): RoomFinishRole => {
  const k = roomKind.toLowerCase();
  const n = roomName.toLowerCase();
  if (
    TENT_RE.test(n) ||
    ((k === 'command' || k === 'barracks') && CANVAS_TILES.has(palette?.wall ?? ''))
  ) {
    return 'tent';
  }
  if (k === 'barn' || k === 'stable' || BARN_RE.test(n)) return 'barn';
  if (k === 'smithy' || k === 'forge' || SMITHY_RE.test(n)) return 'smithy';
  if (k === 'kitchen' || KITCHEN_RE.test(n)) return 'kitchen';
  if (k === 'storage' && area < 45) return 'barn';
  if (k === 'living' && area <= 72) return 'cottage';
  return 'hall';
};

const resolveRoomArea = (input: RoomProfileInput): number => {
  if (input.area !== undefined) return input.area;
  if (input.bounds_from && input.bounds_to) {
    return Math.max(
      1,
      (input.bounds_to[0] - input.bounds_from[0] - 1) *
        (input.bounds_to[2] - input.bounds_from[2] - 1),
    );
  }
  return 64;
};

/** Resolves the canonical architectural room profile and forge-detail capability. */
export const resolveRoomProfile = (input: RoomProfileInput): ResolvedRoomProfile => {
  const finishRole = classifyRoomFinishRole(
    input.kind,
    input.room_id,
    input.room_palette,
    resolveRoomArea(input),
  );
  return {
    finishRole,
    forgeDetail: finishRole === 'smithy',
  };
};

const ROLE_DEFAULT_ARCH: Readonly<Partial<Record<RoomFinishRole, InteriorArchitectureSpec>>> = {
  barn: {
    floor_pattern: 'packed_earth',
    baseboard: 'none',
    wainscot: 'none',
    molding: 'none',
    ceiling: 'open_truss',
  },
  smithy: {
    floor_pattern: 'flagstone',
    baseboard: 'stone_plinth',
    wainscot: 'none',
    molding: 'none',
    ceiling: 'open_truss',
  },
  tent: {
    floor_pattern: 'plank',
    baseboard: 'none',
    wainscot: 'none',
    molding: 'none',
    ceiling: 'open_truss',
  },
  kitchen: {
    floor_pattern: 'flagstone',
    baseboard: 'trim',
    wainscot: 'none',
    molding: 'none',
    ceiling: 'beamed',
  },
  cottage: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'none',
    molding: 'none',
    ceiling: 'beamed',
  },
};

/** Returns a role-appropriate architectural default when the room is utilitarian or humble. */
export const roleDefaultArchitecture = (
  role: RoomFinishRole,
  archFallback: InteriorArchitectureSpec,
): InteriorArchitectureSpec => ROLE_DEFAULT_ARCH[role] ?? archFallback;

/** Checks whether an interior's finish layers are architecturally appropriate for its room role. */
export const checkFinishAppropriateness = (
  roomKind: string,
  roomName: string,
  arch: InteriorArchitectureSpec,
  palette?: InteriorRoomPalette,
  area = 64,
): { readonly passed: boolean; readonly reason: string } => {
  const role = classifyRoomFinishRole(roomKind, roomName, palette, area);
  if (role === 'barn' && arch.wainscot !== 'none') {
    return {
      passed: false,
      reason: `Barn/stable room "${roomName}" uses ${arch.wainscot} wainscot instead of bare planks.`,
    };
  }
  if (role === 'tent' && (arch.wainscot !== 'none' || arch.baseboard === 'stone_plinth')) {
    return {
      passed: false,
      reason: `Military tent "${roomName}" uses permanent ${arch.wainscot}/${arch.baseboard} trim.`,
    };
  }
  if (role === 'smithy' && arch.wainscot === 'paneled') {
    return {
      passed: false,
      reason: `Smithy/forge "${roomName}" uses ornate wood paneled wainscot near a forge.`,
    };
  }
  return { passed: true, reason: `Finishes match ${role} room role.` };
};

const tradeForRoom = (roomKind: string, roomName: string, arch: StyleDnaArch): HouseholdTrade => {
  const role = classifyRoomFinishRole(roomKind, roomName);
  if (role === 'smithy' || roomKind === 'workshop') return 'smith';
  if (role === 'barn') return 'farmer';
  if (role === 'tent' || roomKind === 'command' || roomKind === 'barracks') return 'soldier';
  if (roomKind === 'tavern') return 'innkeeper';
  if (roomKind === 'chapel' || roomKind === 'shrine') return 'cleric';
  if (roomKind === 'study' || roomKind === 'library' || arch === 'gothic') return 'scholar';
  return role === 'cottage' ? 'farmer' : 'merchant';
};

/** Derives a deterministic household profile driving vignette & clutter storytelling. */
export const deriveHouseholdProfile = (
  roomKind: string,
  roomName: string,
  dna: StyleDna,
  area: number,
  seed: number,
): HouseholdProfile => {
  const trade = tradeForRoom(roomKind, roomName, dna.arch);
  const role = classifyRoomFinishRole(roomKind, roomName, undefined, area);
  const wealth: WealthTier =
    role === 'barn' || role === 'tent' || role === 'cottage'
      ? 'humble'
      : area >= 90 || roomKind === 'tavern' || dna.arch === 'gothic'
        ? 'prosperous'
        : 'modest';
  const baseSize = roomKind === 'tavern' || roomKind === 'barracks' ? 4 : area >= 80 ? 3 : 2;
  const householdSize = Math.max(
    1,
    Math.min(4, baseSize - (Math.abs(seed) % 2 === 1 && baseSize > 2 ? 1 : 0)),
  );
  return { trade, wealth, householdSize };
};
