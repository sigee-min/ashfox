'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { listShowcaseWorkspaces } = require('./workspaces');

// These translations describe the works. Only workspace entries create cards.
const captions = {
  climbing_gecko: [
    '도마뱀붙이',
    'nature',
    'Watch the feet grip as the tail swings.',
    '꼬리를 흔들며 발끝으로 매달립니다.',
  ],
  clockwork_tram: [
    '태엽 전차',
    'modern',
    'A rooftop collector moves above the carriage.',
    '전차 지붕 위에서 집전기가 움직입니다.',
  ],
  gliding_ray: [
    '활공하는 가오리',
    'nature',
    'Broad fins roll through a slow glide.',
    '넓은 지느러미를 너울거리며 활공합니다.',
  ],
  orchard_automaton: [
    '과수원 로봇',
    'fantasy',
    'A mechanical helper reaches out to harvest fruit.',
    '과일을 수확하려고 기계 팔을 뻗습니다.',
  ],
  port_sailor: [
    '항구 선원',
    'fantasy',
    'A dock sailor in a navy coat and cap idles, walks, sits, and hauls cargo.',
    '남색 코트와 모자를 쓴 선원이 쉬고, 걷고, 앉으며 화물을 나릅니다.',
  ],
  tideline_heron: [
    '물가의 왜가리',
    'nature',
    'Follow the curve of the neck as the bird fishes.',
    '물고기를 노리는 왜가리의 목이 휘어집니다.',
  ],
  carousel_pavilion: [
    '회전목마 정자',
    'fantasy',
    'An octagonal hall under a steep pyramid roof.',
    '가파른 피라미드 지붕 아래 팔각형 홀이 있습니다.',
  ],
  cliff_archive: [
    '절벽 서고',
    'fantasy',
    'Look beneath the ridge of a long gabled roof.',
    '긴 박공지붕 아래의 서고를 살펴보세요.',
  ],
  hillside_greenhouse: [
    '언덕 온실',
    'nature',
    'Daylight enters along the length of the growing room.',
    '길게 뻗은 재배실에 햇살이 들어옵니다.',
  ],
  kiln_hall: [
    '가마 작업장',
    'modern',
    'A wide firing room framed by a low gable.',
    '낮은 박공지붕 아래 넓은 소성실을 두었습니다.',
  ],
  tidal_observatory: [
    '조석 관측소',
    'fantasy',
    'Cut through the spire to see the chart table.',
    '첨탑을 잘라 안쪽의 해도 탁자를 살펴보세요.',
  ],
  fantasy_harbor: [
    '판타지 항구',
    'fantasy',
    'Stone quays, timber piers, and terraced roofs climb toward a coastal ridge.',
    '돌 부두와 나무 선착장, 계단식 지붕이 해안 능선을 따라 이어집니다.',
  ],
  watershed_frontier: [
    '물길을 따라',
    'nature',
    'Follow the river from a mountain lake past two villages to the tidal flats.',
    '산정 호수에서 두 마을을 지나 갯벌까지 강을 따라 내려가 보세요.',
  ],
  aurora_pulse: [
    '오로라 파동',
    'fantasy',
    'Three ribbons of light flare and fade.',
    '세 줄기의 빛이 피어났다 사라집니다.',
  ],
  firefly_spiral: [
    '반딧불 나선',
    'nature',
    'Fine trails curl into a spiral.',
    '가느다란 빛줄기가 나선으로 말립니다.',
  ],
  prismatic_ripple: [
    '프리즘 물결',
    'fantasy',
    'Bands of color spread from a single point.',
    '한 점에서 여러 빛깔의 띠가 퍼집니다.',
  ],
  sand_eddy: [
    '모래 소용돌이',
    'nature',
    'A brief twist of airborne sand.',
    '모래가 잠시 소용돌이치며 떠오릅니다.',
  ],
  spore_bloom: [
    '포자 개화',
    'nature',
    'A luminous cap scatters a cloud of spores.',
    '빛나는 갓에서 포자가 퍼져 나갑니다.',
  ],
  column_basalt: [
    '주상 현무암',
    'nature',
    'Repeat the stone pattern across a path.',
    '돌무늬를 길 위에 이어 붙여 보세요.',
  ],
  enamel_meter: [
    '법랑 계기판',
    'ui',
    'A miniature gauge for a control panel.',
    '제어판에 쓰는 작은 계기입니다.',
  ],
  glazed_courtyard: [
    '유약 타일 마당',
    'modern',
    'Glazed paving repeats across the courtyard.',
    '유약을 바른 타일이 마당을 채웁니다.',
  ],
  moss_brick: [
    '이끼 벽돌',
    'nature',
    'Green growth breaks up the brick courses.',
    '벽돌 사이사이에 초록 이끼가 자랍니다.',
  ],
  reed_mat: [
    '갈대 돗자리',
    'nature',
    'A woven floor covering with repeating strands.',
    '갈대를 엮은 결이 반복되는 바닥재입니다.',
  ],
  seed_pouch: [
    '씨앗 주머니',
    'nature',
    'A small inventory item for planting season.',
    '파종 철에 쓰는 작은 소지품입니다.',
  ],
  shell_badge: [
    '조개 배지',
    'ui',
    'A coastal emblem for a collection screen.',
    '수집 화면에 쓰는 바닷가 문양입니다.',
  ],
  stitched_panel: [
    '박음질 패널',
    'ui',
    'Resize the panel while keeping the corners intact.',
    '모서리 모양을 유지하며 패널 크기를 조절합니다.',
  ],
  tidal_mud: [
    '갯벌',
    'nature',
    'Soft sediment forms a continuous shoreline.',
    '부드러운 퇴적층이 해안을 따라 이어집니다.',
  ],
  wayfinder_dial: [
    '길잡이 나침반',
    'ui',
    'A pocket dial for navigation.',
    '방향을 찾는 휴대용 나침반입니다.',
  ],
  evening_marsh: [
    '저녁 습지',
    'nature',
    'Calls drift over reeds and water in a continuous loop.',
    '갈대와 물소리 위로 울음소리가 반복됩니다.',
  ],
  ferry_bell: [
    '나루터 종',
    'modern',
    'A resonant departure signal.',
    '출항을 알리는 종이 울립니다.',
  ],
  glass_chime: [
    '유리 풍경',
    'fantasy',
    'A ceramic note answers the ringing glass.',
    '유리의 울림에 도자기 소리가 화답합니다.',
  ],
  leaf_steps: [
    '낙엽 위의 걸음',
    'nature',
    'Two footsteps crunch through leaves and twigs.',
    '두 걸음에 낙엽과 잔가지가 바스락거립니다.',
  ],
  wind_tunnel: [
    '바람 통로',
    'nature',
    'A looping rush of air in stereo.',
    '바람이 지나는 소리가 스테레오로 반복됩니다.',
  ],
};

const describe = (id, sourcePath) => {
  const [ko, genre, enText, koText] = captions[id];
  const words = id.split('_');
  const en = words.map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
  const source = fs.readFileSync(path.resolve(__dirname, '../..', sourcePath), 'utf8');
  const peak = source.match(/\bpreview\s+peak\s*\{[^}]*\btime\s*=\s*([\d.]+)s\s*;/u);
  return {
    id,
    sourcePath,
    genre,
    category: words.at(-1),
    name: { en, ko },
    summary: { en: enText, ko: koText },
    tags: [genre, ...words],
    ...(peak ? { peakTimeSec: Number(peak[1]) } : {}),
  };
};

const entriesFor = (relative) => {
  const workspace = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../..', relative), 'utf8'));
  const exports = new Map(workspace.exports.map((item) => [item.name, item.entry]));
  const entries = workspace.packages.flatMap((pkg) =>
    pkg.manifest.entries.map((entry) => {
      const target = exports.get(entry.name);
      if (target?.packageName !== pkg.name || target.entryName !== entry.name)
        throw new Error(`Missing public export for ${entry.name}`);
      exports.delete(entry.name);
      return describe(
        entry.name,
        path.posix.join(path.posix.dirname(relative), pkg.root, entry.path),
      );
    }),
  );
  if (exports.size || workspace.exports.length !== entries.length)
    throw new Error('Showcase entries require exactly one export each');
  return entries;
};

const ASSET_CATALOG = listShowcaseWorkspaces().flatMap(entriesFor);
module.exports = { ASSET_CATALOG, captions };
