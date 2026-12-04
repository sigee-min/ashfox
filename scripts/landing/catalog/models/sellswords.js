'use strict';

const { modelEntry: m, sellswordsPackSource } = require('./shared');

// Sellswords pack: sources live in the per-game pack workspace showcase/packs/sellswords.
const SELLSWORDS_MODEL_ENTRIES = [
  m(
    ['sellsword_footman', 'fantasy', 'character', 'Sellsword Footman', '용병 보병'],
    'Kettle-helmed mercenary swordsman with a heater shield, arming sword combos, shield bash, and guard break.',
    '케틀 투구와 방패를 갖춘 용병 검사로, 연속 베기와 방패 강타, 방어 붕괴 동작을 갖췄습니다.',
    ['idle', 'slash', 'combo_slash_2', 'shield_bash', 'shield_block_hold', 'armed_run'],
    ['character', 'mercenary', 'sword', 'shield', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('sellsword_footman') },
  ),
  m(
    ['halberdier', 'fantasy', 'character', 'Landsknecht Halberdier', '란츠크네히트 미늘창병'],
    'Plumed-sallet polearm mercenary in a brigandine with halberd thrust, sweep, chop, and a braced stance.',
    '깃털 장식 샐릿과 브리건딘을 갖춘 용병 미늘창병으로, 찌르기·휩쓸기·내려찍기와 버티기 자세를 갖췄습니다.',
    ['idle', 'polearm_march', 'polearm_brace', 'halberd_thrust', 'halberd_sweep', 'halberd_chop'],
    ['character', 'mercenary', 'polearm', 'halberd', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('halberdier') },
  ),
  m(
    ['crossbow_mercenary', 'fantasy', 'character', 'Crossbow Mercenary', '석궁 용병'],
    'Gambeson-clad crossbowman with a kettle hat, pavise, and heavy crossbow, plus aim, fire, and crank reload.',
    '케틀 모자와 방패막이, 대형 석궁을 갖춘 누비 갑옷 석궁병으로, 조준·발사·크랭크 재장전 동작을 갖췄습니다.',
    ['crossbow_idle', 'crossbow_aim', 'crossbow_fire', 'crank_reload', 'stock_bash'],
    ['character', 'mercenary', 'ranged', 'crossbow', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('crossbow_mercenary') },
  ),
  m(
    ['hedge_wizard', 'fantasy', 'character', 'Hedge Wizard', '떠돌이 마법사'],
    'Robed hired spellcaster with a wide hat and gnarled glowing staff, casting bolts, channels, and area bursts.',
    '넓은 모자와 빛나는 옹이 지팡이를 든 고용 마법사로, 마법 화살·집중 시전·광역 폭발 동작을 갖췄습니다.',
    ['biped_idle', 'cast_bolt', 'channel_loop', 'area_burst', 'wizard_death'],
    ['character', 'mercenary', 'caster', 'wizard', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('hedge_wizard') },
  ),
  m(
    ['dwarf_bombardier', 'fantasy', 'character', 'Dwarf Bombardier', '드워프 폭격병'],
    'Stout helmeted dwarf with a bomb harness and hand mortar, lobbing shells and reloading between volleys.',
    '폭탄 장구와 휴대용 박격포를 갖춘 투구 쓴 드워프로, 포탄 투사와 재장전 동작을 갖췄습니다.',
    ['biped_idle', 'mortar_walk', 'mortar_lob', 'mortar_reload', 'mortar_death'],
    ['character', 'mercenary', 'dwarf', 'artillery', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('dwarf_bombardier') },
  ),
  m(
    ['sellsword_board', 'fantasy', 'prop', 'Sellsword Contract Board', '용병 계약 게시판'],
    'Guild hiring board pinned with bounty scrolls, a wax seal, and an inkpot, with fluttering paper and a hire-desk hook.',
    '현상금 두루마리와 밀랍 봉인, 잉크병이 붙은 길드 고용 게시판으로, 펄럭이는 종이와 고용 창구 훅을 갖췄습니다.',
    ['board_idle'],
    ['prop', 'mercenary', 'board', 'interactive', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('sellsword_board') },
  ),
  m(
    ['goblin_archer', 'fantasy', 'character', 'Goblin Archer', '고블린 궁수'],
    'Lean goblin skirmisher with a sinew bow and quiver kit, drawing, holding aim, releasing, and firing volleys.',
    '힘줄 활과 화살통을 갖춘 날렵한 고블린 척후병으로, 시위 당기기·조준 유지·발사·일제 사격 동작을 갖췄습니다.',
    ['idle', 'biped_bow_draw', 'biped_bow_aim_hold', 'biped_bow_release', 'volley', 'bow_bash'],
    ['character', 'goblin', 'ranged', 'bow', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('goblin_archer') },
  ),
  m(
    ['goblin_war_drummer', 'fantasy', 'character', 'Goblin War Drummer', '고블린 전투 고수'],
    'Broad goblin with a hide war drum harness and bone mallets, beating marches and rallying war cries.',
    '가죽 전투 북과 뼈 북채를 멘 다부진 고블린으로, 행군 북소리와 사기를 북돋는 함성 동작을 갖췄습니다.',
    ['idle', 'drum_beat', 'drum_march', 'biped_war_cry', 'mallet_bash'],
    ['character', 'goblin', 'support', 'drum', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('goblin_war_drummer') },
  ),
  m(
    ['goblin_shaman', 'fantasy', 'character', 'Goblin Shaman', '고블린 주술사'],
    'Bone-totem goblin shaman in tribal regalia with heal, frenzy, channel, and staff-cast support motions.',
    '부족 장신구와 뼈 토템을 든 고블린 주술사로, 치유·광란·집중·지팡이 시전 지원 동작을 갖췄습니다.',
    ['idle', 'heal', 'frenzy', 'channel_loop', 'staff_cast', 'staff_smack'],
    ['character', 'goblin', 'support', 'caster', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('goblin_shaman') },
  ),
  m(
    ['war_troll', 'fantasy', 'creature', 'War Troll', '전투 트롤'],
    'Hulking mossy troll brute with a tree-trunk club, roaring, sweeping, and ground-shaking slams.',
    '나무 둥치 곤봉을 든 이끼 낀 거대 트롤로, 포효와 휩쓸기, 땅을 울리는 내려치기 동작을 갖췄습니다.',
    ['troll_idle', 'troll_walk', 'roar', 'club_sweep', 'club_slam', 'troll_death'],
    ['creature', 'troll', 'brute', 'boss', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('war_troll') },
  ),
  m(
    ['goblin_warlord', 'fantasy', 'character', 'Goblin Warlord', '고블린 대족장'],
    'Armored goblin warlord with a war cleaver, banner pack, and cloth mantle, commanding, cleaving, and ground-slamming.',
    '대형 식칼과 깃발 등짐, 천 망토를 갖춘 중무장 고블린 대족장으로, 지휘·베기·지면 강타 동작을 갖췄습니다.',
    ['idle', 'war_cry', 'command', 'cleave', 'ground_slam', 'enrage'],
    ['character', 'goblin', 'boss', 'warlord', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('goblin_warlord') },
  ),
  m(
    ['goblin_wolf_rider', 'fantasy', 'creature', 'Goblin Wolf Rider', '고블린 늑대 기수'],
    'Goblin raider mounted on a dire wolf with a shared mounted rig, gallop, charge, pounce, bite, and spear throw.',
    '공용 기승 리그로 다이어울프에 올라탄 고블린 습격병으로, 질주·돌격·도약·물기·창 투척 동작을 갖췄습니다.',
    [
      'mounted_idle',
      'mounted_gallop',
      'mounted_charge',
      'mounted_pounce',
      'mounted_bite',
      'mounted_throw',
    ],
    ['creature', 'goblin', 'mounted', 'wolf', 'cavalry', 'fantasy', 'glb'],
    { sourcePath: sellswordsPackSource('goblin_wolf_rider') },
  ),
];

module.exports = { SELLSWORDS_MODEL_ENTRIES };
