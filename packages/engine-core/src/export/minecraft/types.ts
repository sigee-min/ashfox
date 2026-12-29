export type MinecraftAnimationVector = [number, number, number];

export interface MinecraftAnimationKeyframe {
  vector?: MinecraftAnimationVector;
  pre?: MinecraftAnimationVector;
  post?: MinecraftAnimationVector;
  lerp_mode?: 'linear' | 'step' | 'catmullrom';
}

type MinecraftAnimationTimeline = Record<
  string,
  MinecraftAnimationVector | MinecraftAnimationKeyframe
>;

export type MinecraftAnimationChannel = MinecraftAnimationVector | MinecraftAnimationTimeline;

export interface MinecraftBoneAnimation {
  position?: MinecraftAnimationChannel;
  rotation?: MinecraftAnimationChannel;
  scale?: MinecraftAnimationChannel;
}

export interface MinecraftAnimationEffect {
  effect: string;
}

export interface MinecraftActorAnimation {
  loop?: true | 'hold_on_last_frame';
  animation_length: number;
  bones?: Record<string, MinecraftBoneAnimation>;
  sound_effects?: Record<string, MinecraftAnimationEffect | MinecraftAnimationEffect[]>;
  particle_effects?: Record<string, MinecraftAnimationEffect | MinecraftAnimationEffect[]>;
}

export interface MinecraftActorAnimationFile {
  format_version: '1.8.0';
  animations: Record<string, MinecraftActorAnimation>;
}

export interface MinecraftAnimationCompileOptions {
  formatVersion: '1.8.0';
  dialect: 'bedrock' | 'geckolib5';
}
