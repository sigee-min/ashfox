import { withRealPack } from './sdkreal';

export const withSdkWorld = (check: Parameters<typeof withRealPack>[1]) =>
  withRealPack(
    {
      sources: ['worlds/lantern_harbor'],
      assets: [
        {
          kind: 'world',
          id: 'world.lantern_harbor',
          source: 'lantern_harbor',
          path: 'worlds/harbor',
        },
      ],
    },
    check,
  );
