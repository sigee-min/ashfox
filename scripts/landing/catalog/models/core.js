'use strict';

const { modelEntry: m } = require('./shared');

const CORE_MODEL_ENTRIES = [
  m(
    ['griffin_boss', 'fantasy', 'creature', 'Griffin Boss', '그리핀 보스'],
    'Articulated winged guardian built on std/model/rig/winged_quadruped with three motions.',
    'std/model/rig/winged_quadruped 기반으로 제작된 깃털 날개와 세 가지 동작의 보스 크리처입니다.',
    ['creature', 'winged', 'rig', 'glb', 'fantasy'],
    { featured: true },
  ),
  m(
    ['red_fox', 'nature', 'creature', 'Red Fox', '붉은여우'],
    'Articulated quadruped fox on std/model/rig/quadruped with tail wag, trot, gallop, and bite.',
    'std/model/rig/quadruped 기반의 다관절 사족 여우와 꼬리 흔들기·속보·질주 동작을 담았습니다.',
    ['creature', 'quadruped', 'rig', 'glb', 'nature'],
  ),
  m(
    ['goblin_raider', 'fantasy', 'character', 'Goblin Raider', '고블린 약탈자'],
    'Biped fighter sharing goblin_kit with shield, blade, and combat animations.',
    '공유 goblin_kit과 방패·검 지오메트리, 전투 동작이 결합된 복셀 캐릭터입니다.',
    ['character', 'combat', 'rig', 'glb', 'fantasy'],
  ),
  m(
    ['goblin_pyromancer', 'fantasy', 'character', 'Goblin Pyromancer', '고블린 화염술사'],
    'Variant character swapping skin and staff over the same goblin_kit rig.',
    '동일한 goblin_kit 위에 화염 스킨과 지팡이를 교체한 변형 캐릭터입니다.',
    ['character', 'variant', 'magic', 'glb', 'fantasy'],
  ),
  m(
    ['goblin_frost', 'fantasy', 'character', 'Goblin Frost', '서리 고블린'],
    'Scaled frost-variant goblin compiled from goblin_variant.ashfox over shared goblin_kit.',
    '공유 goblin_kit 위에 서리 스킨과 1.2x 체격 변형을 적용한 고블린 변형 캐릭터입니다.',
    ['character', 'variant', 'frost', 'glb', 'fantasy'],
  ),
  m(
    ['treasure_chest', 'fantasy', 'prop', 'Treasure Chest', '보물 상자'],
    'Oak and brass loot chest with articulated lid_open motion and loot hooks.',
    '뚜껑 개폐 애니메이션과 전리품 훅을 갖춘 참나무·황동 보물 상자입니다.',
    ['prop', 'loot', 'glb', 'fantasy'],
  ),
  m(
    ['wall_lantern', 'fantasy', 'prop', 'Wall Lantern', '벽걸이 랜턴'],
    'Forged iron wall lantern prop with emissive amber glass core.',
    '철제 프레임과 발광 호박색 유리 코어로 구성된 스태틱 프롭 3D 모델입니다.',
    ['prop', 'static', 'lighting', 'glb', 'fantasy'],
  ),
  m(
    ['iron_helm', 'fantasy', 'armor', 'Iron Helm', '강철 투구'],
    'Brushed steel and brass knight helmet built on std/model/armor/helm with PBR edge wear.',
    'std/model/armor/helm 기반의 브러시드 강철·황동 엣지웨어 기사 투구입니다.',
    ['armor', 'helm', 'pbr', 'metal', 'glb'],
  ),
  m(
    ['knight_paladin', 'fantasy', 'character', 'Knight Paladin', '성기사 팔라딘'],
    'Armored biped caster wielding crystal staff and kite shield with spellcast motions.',
    '수정 지팡이와 방패를 장착하고 시전 모션을 갖춘 중장갑 캐릭터입니다.',
    ['character', 'knight', 'caster', 'glb', 'fantasy'],
  ),
  m(
    ['archmage', 'fantasy', 'character', 'Arcane Archmage', '아케인 대마법사'],
    'High caster hero in indigo vestments and gilded mitre crown with canonical -Z staff cast motions.',
    '남색 예복과 황금 관모를 갖춘 대마법사 플래그십 영웅으로 -Z 정방향 지팡이 시전 모션을 담았습니다.',
    ['character', 'mage', 'caster', 'hero', 'glb', 'fantasy'],
    { featured: true },
  ),
  m(
    ['sky_harpy', 'fantasy', 'creature', 'Sky Harpy', '하늘 하피'],
    'Feathered winged avian creature with articulated pinions, tail fan, and glide cycle.',
    '관절 깃털 날개와 꼬리 깃, 활강·날갯짓 애니메이션을 갖춘 비행 크리처입니다.',
    ['creature', 'winged', 'rig', 'glb', 'fantasy'],
  ),
  m(
    ['fox_scout', 'nature', 'creature', 'Fox Scout', '여우 정찰병'],
    'Articulated quadruped fox scout with goggles, pack, and agile quadruped gaits.',
    '고글·배낭과 다관절 사족 보행·질주 동작을 갖춘 정찰 여우 크리처입니다.',
    ['creature', 'quadruped', 'fox', 'glb', 'nature'],
  ),
  m(
    ['goblin_sapper', 'fantasy', 'character', 'Goblin Sapper', '고블린 공병'],
    'Nimble biped demolitions scout carrying lit fuse charges with sprint and toss motions.',
    '도화선 폭탄을 휴대하고 질주·투척 애니메이션을 갖춘 고블린 캐릭터입니다.',
    ['character', 'goblin', 'throwable', 'glb', 'fantasy'],
  ),
  m(
    ['gelatin_slime', 'fantasy', 'creature', 'Gelatin Slime', '젤라틴 슬라임'],
    'Translucent layered slime creature with floating core and elastic hop animation.',
    '내부 코어가 비치는 반투명 외피와 탄성 도약 모션을 갖춘 슬라임 크리처입니다.',
    ['creature', 'slime', 'rig', 'glb', 'fantasy'],
  ),
  m(
    ['spore_shroom', 'nature', 'creature', 'Spore Shroom', '포자 버섯몬'],
    'Bouncy woodland mushroom creature on std/model/rig/mushroom with cute monster motions.',
    'std/model/rig/mushroom 기반의 통통 튀는 동작과 피격 모션을 담은 버섯 크리처입니다.',
    ['creature', 'mushroom', 'nature', 'glb'],
  ),
  m(
    ['abyssal_colossus', 'dungeon', 'creature', 'Abyssal Colossus', '심연의 거신'],
    'Multi-limbed crystal-core dungeon boss on std/model/rig/boss_multi with ground slam.',
    'std/model/rig/boss_multi 기반의 다지 관절과 수정 코어를 갖춘 보스 크리처입니다.',
    ['creature', 'boss', 'dungeon', 'glb'],
  ),
];

module.exports = { CORE_MODEL_ENTRIES };
