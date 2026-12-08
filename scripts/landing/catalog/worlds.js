'use strict';

const WORLD_ENTRIES = [
  {
    id: 'aethelgard_openworld',
    genre: 'fantasy',
    category: 'openworld',
    featured: true,
    name: { en: 'Aethelgard Openworld', ko: '에델가드 오픈월드' },
    summary: {
      en: '256m streamed multi-region fantasy world combining continent plains, arid canyon spire, harbor archipelago, paved highways, and ferry routes.',
      ko: '대륙 평야, 사막 협곡 첨탑, 항구 군도, 포장 가도 및 페리 항로가 결합된 256m 스트리밍 판타지 오픈월드.',
    },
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
    genre: 'fantasy',
    category: 'basin',
    featured: true,
    name: { en: 'Frostspire Basin', ko: '프로스트스파이어 분지' },
    summary: {
      en: '256m landlocked alpine caldera and terraced meadow basin crowned by a snow-draped central massif, tumbling cascades, and settlement keeps.',
      ko: '만년설 중앙 산괴, 폭포와 고산 호수, 분지 정착지가 어우러진 256m 내륙 분지 오픈월드.',
    },
    tags: ['world', 'basin', 'alpine', 'ridged-spire', 'glacier', 'rivers', 'lakes', 'landlocked'],
  },
  {
    id: 'thornhold_basin',
    genre: 'fantasy',
    category: 'basin',
    featured: true,
    name: { en: 'Thornhold Basin', ko: '손홀드 분지' },
    summary: {
      en: '256m enclosed basin with a flattened hold on the valley floor, forested rim hills, and a single southern pass leading to a goblin warren gate.',
      ko: '평탄한 분지 바닥의 요새, 숲으로 덮인 테두리 능선, 고블린 소굴 관문으로 이어지는 남쪽 협곡 하나로 이루어진 256m 분지 월드.',
    },
    tags: ['world', 'basin', 'settlement', 'pass', 'siege', 'landlocked'],
  },
  {
    id: 'metro_crossing',
    genre: 'modern',
    category: 'city',
    featured: true,
    name: { en: 'Metro Crossing', ko: '메트로 크로싱' },
    summary: {
      en: '384m streamed contemporary city grid featuring a stepped concrete-and-glass skyline, neon back-alleys, commuters, curbside parked cars, and animated arterial traffic.',
      ko: '단계형 콘크리트·유리 스카이라인, 네온 뒷골목, 통근자, 도로변 주차 차량과 간선도로 교통이 어우러진 384m 현대 도시 오픈월드.',
    },
    tags: ['world', 'modern', 'city', 'grid', 'neon', 'vehicles', 'commuters', 'streaming'],
  },
];

module.exports = { WORLD_ENTRIES };
