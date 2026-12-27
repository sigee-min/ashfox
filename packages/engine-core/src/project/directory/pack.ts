/** Java pack format from which only min_format/max_format metadata is read. */
export const MODERN_RESOURCE_PACK_FORMAT_MINIMUM = 65;

/** Delivery declarations reference named exports, never generated disk paths. */
export interface JavaResourcePack {
  readonly name: string;
  readonly format: 'minecraft_java';
  readonly directory: string;
  /** Informational project version; format fields below control emitted bytes. */
  readonly minecraftVersion: string;
  readonly metadata: Readonly<{
    format: 'range';
    description: string;
    minFormat: readonly [number, number];
    maxFormat: readonly [number, number];
  }>;
  readonly itemDefinitions: 'modern';
  readonly archive: boolean;
  readonly icon: string | null;
  readonly models: readonly string[];
  readonly items: readonly Readonly<{
    source: string;
    id: string;
    parent: 'generated' | 'handheld';
  }>[];
  readonly sounds: readonly Readonly<{
    source: string;
    id: string;
    replace: boolean;
    subtitle: string | null;
    volume: number;
    pitch: number;
    stream: boolean;
    /**
     * Delivered channel layout. Minecraft Java only spatializes mono sounds:
     * `mono` downmixes stereo sources; `stereo` keeps a non-positional stereo
     * OGG for UI or music events.
     */
    channels: 'mono' | 'stereo';
    variants: 'all' | readonly Readonly<{ id: string; weight: number }>[];
  }>[];
}

/** Engine-neutral files and runtime catalog. Import settings are explicit hints. */
export interface GameAssetPack {
  readonly name: string;
  readonly format: 'game_assets';
  readonly directory: string;
  readonly archive: boolean;
  readonly audio: 'wav' | 'ogg';
  readonly unitsPerMeter: number;
  readonly pixelsPerUnit: number;
  readonly impacts?: string;
  readonly ui?: {
    readonly palette: string;
    readonly theme: string;
    readonly themes: readonly {
      readonly id: string;
      readonly base?: string;
      readonly ramps?: Readonly<Record<string, readonly string[]>>;
      readonly spacing?: Readonly<Record<string, number>>;
      readonly padding?: Readonly<Record<string, readonly number[]>>;
    }[];
    readonly roles: Readonly<
      Record<string, { sprite: string; font: string; color: string; frame?: string }>
    >;
    readonly fonts: Readonly<
      Record<
        string,
        {
          source: string;
          samples?: readonly string[];
          labels?: Readonly<Record<string, string>>;
          ranges?: readonly (readonly [number, number])[];
          fallbacks?: readonly string[];
          pageSize?: number;
        }
      >
    >;
  };
  readonly spriteFilter: 'nearest' | 'linear';
  readonly assets: readonly Readonly<{ id: string; source: string; path: string }>[];
}
export type DirectoryPack = JavaResourcePack | GameAssetPack;
