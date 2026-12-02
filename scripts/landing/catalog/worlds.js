'use strict';

const WORLD_ENTRIES = [
  {
    id: 'aethelgard_openworld',
    slug: 'aethelgard-openworld',
    exportId: 'aethelgard_openworld',
    domain: 'world',
    genre: 'fantasy',
    category: 'openworld',
    featured: true,
    name: { en: 'Aethelgard Openworld', ko: '에델가드 오픈월드' },
    summary: {
      en: '256m streamed multi-region fantasy world combining continent plains, arid canyon spire, harbor archipelago, paved highways, and ferry routes.',
      ko: '대륙 평야, 사막 협곡 첨탑, 항구 군도, 포장 가도 및 페리 항로가 결합된 256m 스트리밍 판타지 오픈월드.',
    },
    sourcePath: 'showcase/assets/worlds/aethelgard_openworld.ashfox',
    sourceHref: '/showcase/assets/worlds/aethelgard_openworld.ashfox',
    outputFile: 'worlds/aethelgard-openworld/aethelgard_openworld.world.json',
    outputHref: '/media/catalog/worlds/aethelgard-openworld/aethelgard_openworld.world.json',
    thumbHref: '/media/catalog/thumbs/aethelgard-openworld.png',
    motions: [],
    tags: [
      'world',
      'openworld',
      'continent',
      'canyon',
      'archipelago',
      'settlements',
      'roads',
      'ferry',
    ],
  },
  {
    id: 'frostspire_basin',
    slug: 'frostspire-basin',
    exportId: 'frostspire_basin',
    domain: 'world',
    genre: 'fantasy',
    category: 'basin',
    featured: true,
    name: { en: 'Frostspire Basin', ko: '프로스트스파이어 분지' },
    summary: {
      en: '256m landlocked alpine caldera and terraced meadow basin crowned by a snow-draped central massif, tumbling cascades, and settlement keeps.',
      ko: '만년설 중앙 산괴, 폭포와 고산 호수, 분지 정착지가 어우러진 256m 내륙 분지 오픈월드.',
    },
    sourcePath: 'showcase/assets/worlds/frostspire_basin.ashfox',
    sourceHref: '/showcase/assets/worlds/frostspire_basin.ashfox',
    outputFile: 'worlds/frostspire_basin/frostspire_basin.world.json',
    outputHref: '/media/catalog/worlds/frostspire_basin/frostspire_basin.world.json',
    thumbHref: '/media/catalog/thumbs/frostspire-basin.png',
    motions: [],
    tags: ['world', 'basin', 'alpine', 'ridged-spire', 'glacier', 'rivers', 'lakes', 'landlocked'],
  },
];

module.exports = { WORLD_ENTRIES };
