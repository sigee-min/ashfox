'use strict';

const { modelEntry: m } = require('./shared');

// Sellswords entries consolidated in showcase/assets/models.
const SELLSWORDS_MODEL_ENTRIES = [
  m(
    ['sellsword_footman', 'fantasy', 'character', 'Sellsword Footman', '용병 보병'],
    'Kettle-helmed mercenary swordsman with a heater shield, arming sword combos, shield bash, and guard break.',
    '케틀 투구와 방패를 갖춘 용병 검사로, 연속 베기와 방패 강타, 방어 붕괴 동작을 갖췄습니다.',
    ['character', 'mercenary', 'sword', 'shield', 'fantasy', 'glb'],
  ),
  m(
    ['halberdier', 'fantasy', 'character', 'Landsknecht Halberdier', '란츠크네히트 미늘창병'],
    'Plumed-sallet polearm mercenary in a brigandine with halberd thrust, sweep, chop, and a braced stance.',
    '깃털 장식 샐릿과 브리건딘을 갖춘 용병 미늘창병으로, 찌르기·휩쓸기·내려찍기와 버티기 자세를 갖췄습니다.',
    ['character', 'mercenary', 'polearm', 'halberd', 'fantasy', 'glb'],
  ),
  m(
    ['crossbow_mercenary', 'fantasy', 'character', 'Crossbow Mercenary', '석궁 용병'],
    'Gambeson-clad crossbowman with a kettle hat, pavise, and heavy crossbow, plus aim, fire, and crank reload.',
    '케틀 모자와 방패막이, 대형 석궁을 갖춘 누비 갑옷 석궁병으로, 조준·발사·크랭크 재장전 동작을 갖췄습니다.',
    ['character', 'mercenary', 'ranged', 'crossbow', 'fantasy', 'glb'],
  ),
  m(
    ['hedge_wizard', 'fantasy', 'character', 'Hedge Wizard', '떠돌이 마법사'],
    'Robed hired spellcaster with a wide hat and gnarled glowing staff, casting bolts, channels, and area bursts.',
    '넓은 모자와 빛나는 옹이 지팡이를 든 고용 마법사로, 마법 화살·집중 시전·광역 폭발 동작을 갖췄습니다.',
    ['character', 'mercenary', 'caster', 'wizard', 'fantasy', 'glb'],
  ),
  m(
    ['dwarf_bombardier', 'fantasy', 'character', 'Dwarf Bombardier', '드워프 폭격병'],
    'Stout helmeted dwarf with a bomb harness and hand mortar, lobbing shells and reloading between volleys.',
    '폭탄 장구와 휴대용 박격포를 갖춘 투구 쓴 드워프로, 포탄 투사와 재장전 동작을 갖췄습니다.',
    ['character', 'mercenary', 'dwarf', 'artillery', 'fantasy', 'glb'],
  ),
  m(
    ['sellsword_board', 'fantasy', 'prop', 'Sellsword Contract Board', '용병 계약 게시판'],
    'Guild hiring board pinned with bounty scrolls, a wax seal, and an inkpot, with fluttering paper and a hire-desk hook.',
    '현상금 두루마리와 밀랍 봉인, 잉크병이 붙은 길드 고용 게시판으로, 펄럭이는 종이와 고용 창구 훅을 갖췄습니다.',
    ['prop', 'mercenary', 'board', 'interactive', 'fantasy', 'glb'],
  ),
  m(
    ['goblin_archer', 'fantasy', 'character', 'Goblin Archer', '고블린 궁수'],
    'Lean goblin skirmisher with a sinew bow and quiver kit, drawing, holding aim, releasing, and firing volleys.',
    '힘줄 활과 화살통을 갖춘 날렵한 고블린 척후병으로, 시위 당기기·조준 유지·발사·일제 사격 동작을 갖췄습니다.',
    ['character', 'goblin', 'ranged', 'bow', 'fantasy', 'glb'],
  ),
  m(
    ['goblin_war_drummer', 'fantasy', 'character', 'Goblin War Drummer', '고블린 전투 고수'],
    'Broad goblin with a hide war drum harness and bone mallets, beating marches and rallying war cries.',
    '가죽 전투 북과 뼈 북채를 멘 다부진 고블린으로, 행군 북소리와 사기를 북돋는 함성 동작을 갖췄습니다.',
    ['character', 'goblin', 'support', 'drum', 'fantasy', 'glb'],
  ),
  m(
    ['goblin_shaman', 'fantasy', 'character', 'Goblin Shaman', '고블린 주술사'],
    'Bone-totem goblin shaman in tribal regalia with heal, frenzy, channel, and staff-cast support motions.',
    '부족 장신구와 뼈 토템을 든 고블린 주술사로, 치유·광란·집중·지팡이 시전 지원 동작을 갖췄습니다.',
    ['character', 'goblin', 'support', 'caster', 'fantasy', 'glb'],
  ),
  m(
    ['war_troll', 'fantasy', 'creature', 'War Troll', '전투 트롤'],
    'Hulking mossy troll brute with a tree-trunk club, roaring, sweeping, and ground-shaking slams.',
    '나무 둥치 곤봉을 든 이끼 낀 거대 트롤로, 포효와 휩쓸기, 땅을 울리는 내려치기 동작을 갖췄습니다.',
    ['creature', 'troll', 'brute', 'boss', 'fantasy', 'glb'],
  ),
  m(
    ['goblin_warlord', 'fantasy', 'character', 'Goblin Warlord', '고블린 대족장'],
    'Armored goblin warlord with a war cleaver, banner pack, and cloth mantle, commanding, cleaving, and ground-slamming.',
    '대형 식칼과 깃발 등짐, 천 망토를 갖춘 중무장 고블린 대족장으로, 지휘·베기·지면 강타 동작을 갖췄습니다.',
    ['character', 'goblin', 'boss', 'warlord', 'fantasy', 'glb'],
  ),
  m(
    ['goblin_wolf_rider', 'fantasy', 'creature', 'Goblin Wolf Rider', '고블린 늑대 기수'],
    'Goblin raider mounted on a dire wolf with a shared mounted rig, gallop, charge, pounce, bite, and spear throw.',
    '공용 기승 리그로 다이어울프에 올라탄 고블린 습격병으로, 질주·돌격·도약·물기·창 투척 동작을 갖췄습니다.',
    ['creature', 'goblin', 'mounted', 'wolf', 'cavalry', 'fantasy', 'glb'],
  ),
  m(
    ['arming_sword', 'fantasy', 'prop', 'Mercenary Arming Sword', '용병 한손검'],
    'Sellswords arming sword with steel crossguard, pommel, and main-hand grip socket.',
    '강철 코등이와 폼멜, 메인 핸드 그립 소켓을 갖춘 용병용 한손검 에셋입니다.',
    ['prop', 'weapon', 'sword', 'mercenary', 'fantasy', 'glb'],
  ),
  m(
    ['round_shield', 'fantasy', 'prop', 'Iron-Rimmed Round Shield', '철테 원형 방패'],
    'Oak-planked mercenary round shield with steel rim and offhand grip mount.',
    '강철 테두리와 오프핸드 그립 마운트를 갖춘 참나무 원형 방패 에셋입니다.',
    ['prop', 'weapon', 'shield', 'mercenary', 'fantasy', 'glb'],
  ),
  m(
    ['steel_halberd', 'fantasy', 'prop', 'Landsknecht Steel Halberd', '강철 미늘창'],
    'Two-handed polearm halberd with crescent axe head, spike tip, and dual IK grip hooks.',
    '초승달 도끼날과 창끝, 양손 IK 그립 훅을 갖춘 양손 미늘창 에셋입니다.',
    ['prop', 'weapon', 'halberd', 'polearm', 'fantasy', 'glb'],
  ),
  m(
    ['heavy_crossbow', 'fantasy', 'prop', 'Siege Heavy Crossbow', '중형 공성 석궁'],
    'Steel-prod mercenary heavy crossbow with crank stock, offhand foregrip, and bolt muzzle.',
    '강철 활대와 크랭크 개머리판, 오프핸드 포어그립, 볼트 총구를 갖춘 대형 석궁 에셋입니다.',
    ['prop', 'weapon', 'crossbow', 'ranged', 'fantasy', 'glb'],
  ),
  m(
    ['gnarled_staff', 'fantasy', 'prop', 'Gnarled Hedge Staff', '옹이 지팡이'],
    'Twisted timber wizard staff bound with runic brass and a glowing arcane focus tip.',
    '황동 룬 장식과 발광 마법 팁이 결속된 옹이 나무 지팡이 에셋입니다.',
    ['prop', 'weapon', 'staff', 'magic', 'fantasy', 'glb'],
  ),
  m(
    ['hand_mortar', 'fantasy', 'prop', 'Dwarf Hand Mortar', '드워프 휴대 박격포'],
    'Brass-banded dwarf shoulder hand mortar with wide flared barrel and two-hand IK grip.',
    '황동 띠와 나팔형 포신, 양손 IK 그립을 갖춘 드워프 휴대용 박격포 에셋입니다.',
    ['prop', 'weapon', 'mortar', 'dwarf', 'fantasy', 'glb'],
  ),
  m(
    ['hand_bomb', 'fantasy', 'prop', 'Goblin Hand Bomb', '고블린 손폭탄'],
    'Cast-iron spherical sapper bomb with sputtering fuse and throwable offhand grip anchor.',
    '도화선과 오프핸드 투척 그립 앵커를 갖춘 주철 구형 폭탄 에셋입니다.',
    ['prop', 'weapon', 'bomb', 'throwable', 'goblin', 'glb'],
  ),
  m(
    ['goblin_bow', 'fantasy', 'prop', 'Goblin Sinew Bow', '고블린 사냥활'],
    'Crude horn-tipped goblin recurve bow with offhand draw grip and arrow muzzle hook.',
    '뿔 끝 장식과 오프핸드 당김 그립, 화살 머즐 훅을 갖춘 고블린 단궁 에셋입니다.',
    ['prop', 'weapon', 'bow', 'goblin', 'fantasy', 'glb'],
  ),
  m(
    ['bone_totem', 'fantasy', 'prop', 'Shaman Bone Totem Staff', '주술사 뼈 토템 지팡이'],
    'Skull-and-feather goblin shaman totem staff with two-hand grip and hex tip anchor.',
    '해골과 깃털 장식, 양손 그립 및 주술 팁 앵커를 갖춘 주술사 지팡이 에셋입니다.',
    ['prop', 'weapon', 'staff', 'goblin', 'fantasy', 'glb'],
  ),
  m(
    ['drum_mallet', 'fantasy', 'prop', 'War Drummer Mallet', '전쟁 북채'],
    'Rawhide-headed goblin war drum mallet with wrapped grip and percussion tip socket.',
    '가죽 감싸개 손잡이와 타격 팁 소켓을 갖춘 고블린 전쟁 북채 에셋입니다.',
    ['prop', 'weapon', 'mallet', 'goblin', 'fantasy', 'glb'],
  ),
  m(
    ['war_cleaver', 'fantasy', 'prop', 'Warlord Great Cleaver', '대족장 대식칼'],
    'Oversized two-handed goblin warlord great cleaver with iron spine and dual grip anchors.',
    '철제 등날과 양손 그립 앵커를 갖춘 거대한 고블린 대족장 대식칼 에셋입니다.',
    ['prop', 'weapon', 'cleaver', 'goblin', 'fantasy', 'glb'],
  ),
  m(
    ['trunk_club', 'fantasy', 'prop', 'Troll Trunk Club', '트롤 통나무 곤봉'],
    'Knotted iron-banded oak tree trunk greatclub sized for brute two-handed IK swings.',
    '철제 테를 두른 옹이 참나무 통나무 곤봉으로 브루트 체형 양손 IK에 맞춘 에셋입니다.',
    ['prop', 'weapon', 'club', 'troll', 'fantasy', 'glb'],
  ),
];

module.exports = { SELLSWORDS_MODEL_ENTRIES };
