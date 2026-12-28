const motions = {
  resident: ['idle', 'walk', 'sit', 'work'],
  flight: ['glide', 'flap'],
  animal: ['idle', 'walk', 'feed'],
  vehicle: [],
} as const;

export const worldContent = () => ({ motions });
