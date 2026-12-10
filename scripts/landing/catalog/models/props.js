'use strict';

const { modelEntry: m } = require('./shared');

const PROP_MODEL_ENTRIES = [
  m(
    ['war_banner', 'fantasy', 'prop', 'War Banner', '군기'],
    'Staked heraldic war banner with crossbar, swallowtail cloth, and brass finial.',
    '가로대와 제비꼬리 천, 황동 장식을 갖춘 전장용 문장 군기 프롭입니다.',
    ['prop', 'banner', 'siege', 'fantasy', 'glb'],
  ),
  m(
    ['siege_brazier', 'fantasy', 'prop', 'Siege Brazier', '공성 화로'],
    'Iron tripod brazier with a flared bowl, brass rim, and glowing coal bed.',
    '세 발 철제 받침과 넓은 화로, 황동 테두리, 달아오른 숯을 갖춘 프롭입니다.',
    ['prop', 'brazier', 'siege', 'fantasy', 'glb'],
  ),
  m(
    ['palisade_wall', 'fantasy', 'prop', 'Palisade Wall', '목책'],
    'Sharpened timber stake palisade section braced by lashed cross rails.',
    '끝을 깎은 통나무 말뚝을 밧줄로 묶은 가로대로 고정한 목책 구간입니다.',
    ['prop', 'palisade', 'siege', 'fantasy', 'glb'],
  ),
  m(
    ['siege_ladder', 'fantasy', 'prop', 'Siege Ladder', '공성 사다리'],
    'Tall oak assault ladder with six rungs and iron wall hooks.',
    '여섯 개의 가로대와 철제 걸쇠를 갖춘 참나무 공성 사다리입니다.',
    ['prop', 'ladder', 'siege', 'fantasy', 'glb'],
  ),
  m(
    ['siege_ram', 'fantasy', 'prop', 'Goblin Siege Ram', '고블린 공성 망치'],
    'Wheeled covered battering ram with a horned iron head on swinging chains, crew stations, and a gate-breach strike.',
    '사슬에 매달린 뿔 달린 철제 머리와 승무원 위치, 성문 파괴 타격을 갖춘 바퀴 달린 지붕형 공성 망치입니다.',
    ['vehicle', 'siege', 'goblin', 'fantasy', 'glb'],
  ),
  m(
    ['spike_barricade', 'fantasy', 'prop', 'Spike Barricade', '가시 바리케이드'],
    'Lashed pine log bristling with sharpened stakes and steel spear heads, with a hazard zone and repair hooks.',
    '날카로운 말뚝과 강철 창날을 박아 묶은 통나무 바리케이드로, 위험 구역과 수리 훅을 갖췄습니다.',
    ['prop', 'barricade', 'siege', 'hazard', 'fantasy', 'glb'],
  ),
  m(
    ['alarm_bell', 'fantasy', 'prop', 'Alarm Bell', '경종'],
    'Bronze watch bell on a timber yoke with a pull rope, ring animation, and a raid-start interaction hook.',
    '당김 줄과 타종 애니메이션, 습격 시작 상호작용 훅을 갖춘 목재 받침대 위의 청동 경종입니다.',
    ['prop', 'bell', 'interactive', 'fantasy', 'glb'],
  ),
  m(
    ['gold_coin_pile', 'fantasy', 'prop', 'Gold Coin Pile', '금화 더미'],
    'Heaped minted gold coins with stacked rouleaux, loose coins, and a sapphire, plus loot idle and collect clips.',
    '쌓인 금화 더미와 동전 기둥, 흩어진 동전, 사파이어를 담고 전리품 대기·획득 동작을 갖췄습니다.',
    ['prop', 'loot', 'gold', 'pickup', 'fantasy', 'glb'],
  ),
  m(
    ['coin_pouch', 'fantasy', 'prop', 'Coin Pouch', '동전 주머니'],
    'Cord-tied leather coin purse with a ruffled neck, brass tag, and a peeking coin for loot pickups.',
    '끈으로 묶은 가죽 동전 주머니로 주름진 입구와 황동 꼬리표, 삐져나온 동전을 갖춘 전리품입니다.',
    ['prop', 'loot', 'gold', 'pickup', 'fantasy', 'glb'],
  ),
  m(
    ['goblin_war_totem', 'fantasy', 'prop', 'Goblin War Totem', '고블린 전쟁 토템'],
    'Skull-crowned goblin pole on a stone cairn with a frenzy pulse, idle sway, and a destructible topple.',
    '돌무더기 위에 해골 왕관을 얹은 고블린 장대로, 광란 맥동과 흔들림, 파괴 시 쓰러짐 동작을 갖췄습니다.',
    ['prop', 'totem', 'goblin', 'destructible', 'fantasy', 'glb'],
  ),
  m(
    ['mercenary_weapon_rack', 'fantasy', 'prop', 'Mercenary Weapon Rack', '용병 무기 거치대'],
    'Timber camp rack of leaning spears, swords, a war axe, and a nasal helm with an armory interaction.',
    '기대 세운 창과 검, 전투 도끼, 코가리개 투구를 걸어 둔 목재 무기 거치대로 무기고 상호작용을 갖췄습니다.',
    ['prop', 'weapons', 'camp', 'interactive', 'fantasy', 'glb'],
  ),
  m(
    ['ore_outcrop', 'nature', 'nature', 'Crystal Ore Outcrop', '광석 노두'],
    'Layered basalt boulder embedded with faceted glowing mineral crystal veins.',
    '현무암 암반에 다면체 발광 광물 결정이 박혀 있는 자연 채굴 오브젝트입니다.',
    ['nature', 'rock', 'crystal', 'glb'],
  ),
  m(
    ['berry_thicket', 'nature', 'nature', 'Berry Thicket', '산딸기 덤불'],
    'Forageable woodland berry bush with glossy fruit clusters and wind sway motion.',
    '채집 가능한 열매 송이와 바람 흔들림(wind_sway) 모션을 담은 덤불 프롭입니다.',
    ['nature', 'foliage', 'bush', 'glb'],
  ),
  m(
    ['town_signpost', 'fantasy', 'prop', 'Town Signpost', '마을 이정표'],
    'Timber and cobblestone directional road sign with brass inlays and heraldic crest.',
    '조약돌 받침대와 참나무 방향판, 황동 장식이 적용된 RPG 마을 이정표입니다.',
    ['prop', 'signpost', 'rpg', 'fantasy', 'glb'],
  ),
  m(
    ['knight_sword', 'fantasy', 'prop', 'Knight Broadsword', '기사 대검'],
    'Display-ready forged broadsword with brass crossguard, fuller groove, and leather grip.',
    '황동 코등이와 혈조, 가죽 손잡이 디테일을 갖춘 3D 무기 프롭입니다.',
    ['prop', 'weapon', 'sword', 'fantasy', 'glb'],
  ),
  m(
    ['adventurer_ranger', 'fantasy', 'character', 'Adventurer Ranger', '모험가 레인저'],
    'Articulated human hero built on std/model/anatomy/human_body with sprint, dodge roll, combat, and lifecycle clips.',
    'std/model/anatomy/human_body 기반의 다관절 휴먼 영웅 모델과 질주·구르기·전투·생존 라이프사이클 모션입니다.',
    ['character', 'human', 'rig', 'combat', 'glb', 'fantasy'],
  ),
  m(
    ['timber_wolf', 'nature', 'creature', 'Timber Wolf', '회색 늑대'],
    'Articulated canine predator built on CanineBody with full quadruped gait and bite motions.',
    'CanineBody 기반으로 제작된 다관절 늑대 크리처와 사족 보행·질주·물기 동작입니다.',
    ['creature', 'quadruped', 'wolf', 'canine', 'glb', 'nature'],
  ),
  m(
    ['war_horse', 'fantasy', 'creature', 'War Horse', '군마'],
    'Tall equine mount built on EquineBody with SaddleMount leather-brass tack and gallop.',
    'EquineBody와 SaddleMount 안장을 결합한 군마 크리처와 질주·보행 동작입니다.',
    ['creature', 'quadruped', 'horse', 'equine', 'mount', 'glb', 'fantasy'],
  ),
  m(
    ['brown_bear', 'nature', 'creature', 'Brown Bear', '불곰'],
    'Heavy shouldered quadruped built on HeavyQuadBody with stout limbs and sit/rest/bite.',
    'HeavyQuadBody 기반의 묵직한 어깨와 단단한 사지를 갖춘 불곰 크리처입니다.',
    ['creature', 'quadruped', 'bear', 'glb', 'nature'],
  ),
  m(
    ['tabby_cat', 'nature', 'creature', 'Tabby Cat', '얼룩 고양이'],
    'Agile striped feline built on FelineBody with supple spine, whip tail, and pounce.',
    'FelineBody 기반의 유연한 척추와 긴 꼬리·도약 동작을 갖춘 얼룩 고양이 크리처입니다.',
    ['creature', 'quadruped', 'cat', 'feline', 'glb', 'nature'],
  ),
  m(
    ['ranger_sword', 'fantasy', 'prop', 'Ranger Shortsword', '레인저 단검'],
    'Standalone tempered shortsword with grip, offhand guard, and blade tip sockets.',
    '그립과 오프핸드 보조, 검끝 훅 소켓을 갖춘 단독 단검 무기 에셋입니다.',
    ['prop', 'weapon', 'sword', 'fantasy', 'glb'],
  ),
  m(
    ['short_bow', 'fantasy', 'prop', 'Yew Short Bow', '주목 단궁'],
    'Standalone recurve short bow with animated string flex draw/release and offhand grip metadata.',
    '활시위 당김·발사 모션과 양손 그립 메타데이터를 갖춘 단독 단궁 에셋입니다.',
    ['prop', 'weapon', 'bow', 'archery', 'fantasy', 'glb'],
  ),
  m(
    ['arcane_staff', 'fantasy', 'prop', 'Arcane Astrolabe Staff', '비전 아스트롤라베 지팡이'],
    'Flagship ebony and gilded astrolabe wizard staff on the canonical -Z HandGrip axis with amethyst crystal orb.',
    '표준 -Z HandGrip 축과 황금 아스트롤라베·자수정 오브를 갖춘 플래그십 마법 지팡이입니다.',
    ['prop', 'weapon', 'staff', 'magic', 'hero', 'fantasy', 'glb'],
  ),
  m(
    ['crystal_staff', 'fantasy', 'prop', 'Crystal Arcane Staff', '수정 마법 지팡이'],
    'Two-handed arcane focus staff topped with a faceted glowing crystal and spell tip anchor.',
    '다면체 발광 수정과 주문 방출 팁 앵커가 달린 양손 마법 지팡이 에셋입니다.',
    ['prop', 'weapon', 'staff', 'magic', 'fantasy', 'glb'],
  ),
  m(
    ['paladin_shield', 'fantasy', 'prop', 'Paladin Heater Shield', '성기사 방패'],
    'Gilded heraldic heater shield designed for offhand socket mounting across biped rigs.',
    '이족 보행 리그의 오프핸드 소켓 장착용 도금 문장 방패 에셋입니다.',
    ['prop', 'weapon', 'shield', 'armor', 'fantasy', 'glb'],
  ),
  m(
    ['iron_maul', 'fantasy', 'prop', 'Iron Siege Maul', '철제 공성 망치'],
    'Heavy two-handed forged iron siege maul with reinforced haft and offhand IK grip.',
    '보강 자루와 양손 IK 그립 앵커를 갖춘 묵직한 철제 공성 망치 에셋입니다.',
    ['prop', 'weapon', 'maul', 'hammer', 'fantasy', 'glb'],
  ),
  m(
    ['raider_cleaver', 'fantasy', 'prop', 'Goblin Raider Cleaver', '고블린 도적 식칼'],
    'Notched single-handed iron raider cleaver with leather-wrapped grip and blade tip hook.',
    '가죽 감싸개 손잡이와 검끝 훅을 갖춘 고블린 도적용 톱니 철제 식칼 에셋입니다.',
    ['prop', 'weapon', 'cleaver', 'goblin', 'fantasy', 'glb'],
  ),
  m(
    ['raider_shield', 'fantasy', 'prop', 'Raider Buckler Shield', '도적 둥근 방패'],
    'Riveted timber-and-iron goblin buckler shield with heraldic boss and offhand grip socket.',
    '리벳 보강 목재·철제 보스와 오프핸드 소켓을 갖춘 고블린 방패 에셋입니다.',
    ['prop', 'weapon', 'shield', 'goblin', 'fantasy', 'glb'],
  ),
  m(
    ['pyro_staff', 'fantasy', 'prop', 'Pyromancer Flame Staff', '화염술사 지팡이'],
    'Two-handed brass-bound pyromancer brazier staff with glowing ember head and cast tip hook.',
    '황동 결속과 불씨 화로 머리, 시전 팁 훅을 갖춘 양손 화염술사 지팡이 에셋입니다.',
    ['prop', 'weapon', 'staff', 'fire', 'fantasy', 'glb'],
  ),
  m(
    ['satchel_bomb', 'fantasy', 'prop', 'Alchemist Satchel Bomb', '연금술 가방 폭탄'],
    'Fuse-lit throwable alchemist powder satchel bomb with iron strap and explosion tip hook.',
    '도화선과 철제 띠, 폭발 팁 훅을 갖춘 투척용 연금술 폭탄 에셋입니다.',
    ['prop', 'weapon', 'throwable', 'bomb', 'fantasy', 'glb'],
  ),
  m(
    ['farm_crate', 'fantasy', 'prop', 'Farm Crate', '농장 나무 상자'],
    'Iron-banded wooden yard and farm crate authored from the shared std/model/prop/yard_farm library.',
    '공유 std/model/prop/yard_farm 라이브러리로 제작한 철제 띠 목재 농장 상자 프롭입니다.',
    ['prop', 'crate', 'farm', 'yard', 'fantasy', 'glb'],
  ),
  m(
    ['market_signboard', 'fantasy', 'prop', 'Market Signboard', '시장 간판'],
    'Timber market stall hanging signboard with striped canvas panel from std/model/prop/market_craft.',
    'std/model/prop/market_craft 기반의 줄무늬 천 패널이 달린 시장 걸이 간판 프롭입니다.',
    ['prop', 'signboard', 'market', 'craft', 'fantasy', 'glb'],
  ),
  m(
    ['street_bollard', 'modern', 'prop', 'Street Bollard', '거리 볼라드'],
    'Steel-and-enamel urban street bollard with rubber base authored from std/model/prop/modern_urban.',
    'std/model/prop/modern_urban 기반으로 제작한 강철·에나멜 현대 도시 거리 볼라드 프롭입니다.',
    ['prop', 'bollard', 'street', 'modern', 'urban', 'glb'],
  ),
  m(
    ['village_bench', 'fantasy', 'prop', 'Village Bench', '마을 벤치'],
    'Oak and cast-iron village bench authored from the shared std/model/prop/village library.',
    '공유 std/model/prop/village 라이브러리로 제작한 참나무·주철 마을 벤치 프롭입니다.',
    ['prop', 'bench', 'village', 'fantasy', 'glb'],
  ),
];

module.exports = { PROP_MODEL_ENTRIES };
