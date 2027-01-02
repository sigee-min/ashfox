# 월드 문법

월드에서는 직접 위치를 지정한 에셋과 플래너가 배치한 도로, 건물, 사물을 함께 사용할 수 있습니다.

지형, zone, path, plaza, 구조물, 사물을 적고 시드를 줍니다.
소스와 시드가 같으면 언제나 같은 월드가 나옵니다.

## 첫 월드

이 월드는 std 팩만 쓰므로 파일 하나면 됩니다. `assets/worlds/hamlet.ashfox`로 저장하세요.

{{source-code:0}}

지도를 그립니다.

{{source-code:1}}

초록 평야에 등이 늘어선 길, 연못가의 돌 광장, 참나무가 보입니다.
이제 `count`, `spacing`, `seed`를 바꾸고 다시 그려 보세요.

## 단위

- `b`는 블록이고 `m`은 미터입니다. `block = 1m;`은 블록 크기를 정합니다.
- `x`는 동쪽, `z`는 남쪽입니다. `(0, 0)`은 지형 한가운데입니다.
- `at`과 `frame`은 함께 적습니다. `frame = terrain`은 지형 한가운데부터 잽니다.

## 월드의 블록

월드에는 `seed`와 `block`이 필요합니다. 64 m 타일의 한 변에는 16블록짜리 브릭이 정수 개 들어가야 합니다. 예를 들어 블록 크기가 4 m이면 한 변에 브릭이 하나, 2 m이면 두 개 들어갑니다.
`look`과 `audio`는 각각 팩의 내보내기 하나를 받습니다. 블록 이름은 모두 달라야 합니다.

`water`는 가져온 물 프리셋 모듈의 별칭을 받습니다. `import "./bay.ashfox" as bay;`와
`water = bay;`를 적습니다. 그러면 월드는 프리셋과 `derive` 규칙까지 그 모듈 전체를 쓰고, 기본
모듈에서는 아무것도 가져오지 않습니다. 프리셋 이름은 모듈 안의 것이며, 프리셋을 지정하지 않은 모든
물에 대해 모듈이 프리셋을 정해야 합니다. 다른 월드는 워크스페이스 기본값을 그대로 씁니다.

빌드하거나 렌더하는 월드는 어떤 시점까지 보여 줄지도 적습니다. 그 시점에서는 땅이 끊긴 곳이 보이지
않도록 땅이 충분히 멀리 이어집니다.

- `eye_above`는 카메라가 바로 아래의 땅이나 물에서 올라갈 수 있는 가장 큰 높이입니다. 지붕 위를
  걷는 사람도 포함합니다.
- `travel`은 카메라가 움직이는 너비와 깊이이며 지형 한가운데를 중심으로 합니다. 지형을 모두 덮어야
  합니다.
- `projection_scale`은 화면 세로 픽셀 수 / (2 × tan(세로 화각 / 2))의 가장 큰 값입니다. 46도에서
  1080줄이면 1272.2이므로 1273을 적습니다.

### terrain

모든 지형에 이름과 `preset`, `size`를 지정합니다. `priority`가 없는 지형 하나가 월드의 범위와 해수면, 기준 좌표계를 정합니다.

지형 안에 이름을 붙인 `volume` 블록을 추가하면 아치, 돌출된 바위, 공중에 떠 있는 섬을 만들 수 있습니다.
상자는 `low`를 포함하고 `high`를 제외합니다. X와 Z는 지형 중심에서 잰 정수 블록으로,
Y는 기준 높이와 수직 오프셋을 더한 지점에서 반 블록 단위로 적습니다. 상자는 지형의 가로와 세로 범위 안에 있어야 합니다.
최종 Y 양 끝점은 반 블록 단위로 부호 있는 16비트 정수 범위 안에 있어야 합니다.

{{source-code:2}}

프리셋이 기본 지형을 만듭니다. 적은 순서대로 `union`은 상자를 더하고 `subtract`는 상자를 도려내며
`intersection`은 상자 안쪽만 남깁니다. 상자는 지형의 재질을 물려받습니다. 위를 향한 면마다 흙층이 새로 시작하고
노출된 아랫면에는 암석을 씁니다. 길은 바닥과 이어진 지면을 따라가므로 아치 아래로 지나갑니다.

상자 범위 안에서 표면을 울퉁불퉁하게 만들려면 `noise`와 `period`를 함께 씁니다.
진폭은 0~16384블록 사이에서 반 블록 단위로, 주기는 1~1024블록 사이에서 정수로 지정합니다.
월드 시드와 상자 이름이 노이즈를 결정합니다. 이름을 바꿔도 적용 순서는 그대로입니다.

#### 물 채우기와 폭포 만들기

지형의 `volume`에 `op = fill`을 쓰면 고체 연산 뒤에 `low`와 `high` 사이의
연결된 빈 공간을 채웁니다. 위쪽 경계가 수면입니다. 같은 자리에 호수를
쌓아도 바닥을 사이에 두면 물이 섞이지 않습니다. 폭포는 공중을 지나갈 수
있습니다. `traverse` 예제처럼 아래쪽에 물을 받는 `outlet`을 지정합니다.

```text
volume pool { op = fill; body = lake; low = (-92b, 3b, 24b); high = (-80b, 6b, 39b); }
volume falls { op = fill; body = waterfall; outlet = pool; low = (-88b, 6b, 30b); high = (-84b, 32b, 32b); }
```

출구를 생략하면 물이 갇힙니다. 영역 가장자리에서는 `open`을 쓰거나 수면이
같거나 더 낮고 서로 맞닿은 물의 이름을 씁니다. 출구는 순환할 수 없습니다.
겹치면 수면이 낮은 쪽이 먼저이고, 높이가 같으면 이름순입니다. 직접 지정한
물이 자동으로 생긴 물보다 우선합니다.

`body`의 기본 프리셋을 바꾸려면 `preset`을 지정합니다. 용암은
`preset = magma`와 `material = campfire`를 쓰고 필요하면 `effect = heat`를
붙입니다. 빛은 발광 블록에서만 얻습니다. 효과 이름은 호스트에 전달할
접촉 정보입니다. 가중치가 있는 지형에 같은 이름과 종류의 물을 적고 다른
프리셋을 지정할 수 있습니다. 연결 영역 전체에서 가중치 합이 가장 큰
프로필을 고르며, 합이 같으면 이름순입니다.

미터 단위의 수직 구간은 Three에서 `spatial.mediumAt(origin, height, previous)`,
Bevy에서 `SpatialWorld::medium_at`으로 검사합니다. 이전 매질을 넘기면 타일
경계에서도 접촉이 이어집니다. 결과에는 `dry`, `surface`, `submerged` 상태와
가장 많이 겹치는 매질에 잠긴 비율, 진입·유지·이탈 이벤트가 들어 있습니다.
매질을 옮기면 이탈이 먼저입니다. 복원 뒤에는 이전 매질을 지웁니다.
타일을 읽기 전에는 결과가 없습니다. 물에 닿은 벽을 열 때 새 범위를 확정할
수 없다면 `unavailable`을 반환하고 이전 리비전을 유지합니다.

#### 통로 파기

기준 지형 안에 이름이 있는 `volume`을 두고 `op = subtract`와 `shape = sweep`을 지정합니다.
바깥에서 산비탈 안쪽으로 들어가려면 첫 제어점의 `headroom`을 산보다 높게 잡고 마지막에는
터널 높이로 낮춥니다. `traverse` 예제에서
`sound`는 바다와 만나고 `passage`는 평원 아래를 지나며 `fork`는 `gorge`와 합쳐집니다.

- `axis_x`, `axis_z`, `width`, `floor`, `headroom`에 각각 같은 수의 제어점(2~16개)을
  정수 블록 단위로 적습니다. 좌표계는 `low`, `high`와 같습니다. 너비는 반경이며 바닥 높이가
  경사를 정합니다. 바닥에서 머리 위 공간만큼 파냅니다. 굽이와 양 끝, 내벽까지 범위 안에 둡니다.
- 경사진 둑을 만들려면 가장자리와 바닥의 높이 차를 `depth`에, 반경에서 경사가 차지하는
  비율(0~1)을 `bank`에 적습니다. 비율이 0이면 수직 벽입니다. `falloff`는 경사의 모양을
  정하는 16 이하의 양수 지수로 기본값은 1입니다. 제어점마다 값을 하나씩 적습니다.
  깊이는 `headroom`을 넘을 수 없습니다.
- `fade`는 양 끝의 바닥을 깊이만큼 올리고 축을 따라 지정한 거리 동안 서서히 낮춥니다.
  양쪽 구간은 겹칠 수 없습니다. 수직 벽이면 `depth`와 `fade`만 써도 됩니다. `lining`은
  파기 전에 반 블록 단위 두께의 외피를 더합니다. 나중에 갈림길을 팔 수 있습니다.
- 모서리 좌표와 함께 `shape`에 `chamber`를 쓰면 타원체, `shaft`는 수직 원기둥,
  `dome`은 바닥이 평평한 돔이 됩니다. `landing`은 노이즈 없이 아래로 좁아지는 평평한
  발판을 `union`으로 더합니다. `op = protect`로 지정한 바위는 모든 절삭과 교집합 연산
  후에도 남습니다. 기본 모양은 `box`입니다.

#### 통로와 문 연결하기

스윕에 `start`와 `end`를 함께 지정하면 양방향 보행을 검사합니다. 끝점은
`outward`를 지정한 직육면체 절삭의 면, 다른 스윕의 `.start` 또는 `.end`,
배치한 구조물 한 채의 `std.entry` 앵커를 가리킵니다. Traverse 예제의
`start = sill; end = dungeon.gate;`는 문턱과 아래층 문을 잇습니다. 축의 끝 칸은
개구부 중앙에서 바깥으로 한 칸 떨어지고 바닥 높이가 같아야 합니다. 스윕은
개구부를 향해 진입로와 아치를 만들고 구조물이 문을 제공합니다. 통로의 폭은
`lanes`, 머리 위 공간은 `clearance`로 지정합니다. 기본값은 한 칸과 두 블록입니다.
단차가 있으면 양쪽 모두 높은 바닥을 기준으로 공간을 확보해야 합니다.

#### 지지면 선택

월드 본문에 `at marker { use = k.post; position = (-16.25m, 7m, 2m); facing = east; }`처럼 선언합니다.
소품, 액터 또는 구조물을 내보내는 팩을 가져오세요. 지형 중심을 기준으로 Y축은 위를 향합니다.
음수를 쓸 수 있으며 세 좌표 모두에 같은 단위(`m` 또는 `b`)를 붙입니다. 방향은 north, east, south, west 중 하나입니다.
자유 배치 에셋의 X와 Z는 바닥 면적의 중심이고 높이는 반 블록 단위입니다. 구조물의 X와 Z는 첫 칸, Y는 지면 기준 높이입니다.
구조물과 격자 설비는 세 좌표 모두 정수 블록이어야 합니다.

플래너는 구역을 채우기 전에 이름 순서로 바닥 면적을 확보합니다. 지정한 높이에 바닥이 있어야 합니다.
자유 배치 에셋이나 구조물을 공중에 두려면 `mount = floating`을 씁니다.
겹치거나 지지면이 없거나 영역을 벗어나면 선언 위치에 오류가 표시되며 지정한 점은 바뀌지 않습니다.
격자 설비는 일반 편집 칸을 사용하며 한 칸을 지워도 이웃 칸은 그대로 남습니다.

구조물 하나에 `count = 1`과 블록 단위의 월드 원점 `at = (x, y, z)`를 적습니다.
X와 Z는 로컬 (0, 0) 칸의 위치이고 Y는 구조물의 기준 높이입니다. `turn`은 남쪽에서
동쪽으로 90도씩 돌리는 횟수입니다. 전체가 구역 안에 들어가야 합니다. `front`와
`side`는 생략합니다.

기본값 `mount = floor`는 바닥에 놓습니다. 지형에서 `support = water`는 수면과 Y를
맞추고, `support = shore`는 마른 땅과 Y보다 최대 한 블록 낮은 물에 걸쳐 놓습니다.
천장에서 아래로 자라게 하려면 `ceiling`,
벽에 붙이려면 벽 바깥을 향하는 방향인 `north`, `east`, `south`, `west`를 씁니다.
지하실을 놓기 전에 공간을 파 둡니다. `clearance`는 구조물 위에, 천장에 붙이면
아래에, 공중에 띄우면 위아래에 비워 둘 높이입니다. `search = (-2b, 3b)`는 Y에서 아래로 두 블록, 위로 세
블록까지 가까운 면부터 찾습니다. 거리가 같으면 낮은 면이 먼저입니다. 생략하면
높이가 정확히 맞아야 합니다. 지붕이나 벽에 붙일 때는 `owner`에 받칠 구조물 하나를
지정합니다. 여러 개가 일치하거나 순환 참조가 있으면 빌드가 실패합니다.

```text
place orchard {
  in = keep; use = p.garden; count = 1;
  at = (-45b, 43b, -2b); owner = citadel;
}
place skywalk {
  in = keep; use = p.deck; count = 1; join = bridge;
  start = outpost.gate; end = citadel.gate; clearance = 2b;
}
```

공중에 띄우려면 `at`과 `mount = floating`을 적고 `owner`, `support`, `search`는
생략합니다. 범위와 빈 공간도 검사합니다. 지지면을 찾지 못하면 빌드가 멈춥니다.

연결할 때는 `at`과 `turn` 대신 `join`을 쓰고 `start`와 `end`에 바깥 출입구를
`place.socket` 형식으로 적습니다. 부품의 +Z 방향을 맞춘 뒤 틈을 정확히 채우도록
반복합니다. 같은 높이에서 마주 보는 출입구에는 `bridge`나 `hanging`, 한 단에 한 블록
이하로 오르내릴 때는 `stairs`, 위아래로 정렬한 두 지점에는 `column`을 씁니다.
양쪽 연결부를 비워 두세요.

지지 칸은 블록 단위로 1~100,000개입니다. 중복 없이 소유자 ID, X, Y, Z 순으로
정렬합니다. 지형은 음수를 포함한 월드 좌표를 쓰고 구조물은 회전 전 격자의 가장
낮은 모서리를 원점으로 씁니다. 마지막 지지 칸을 없애면 배치가 분리되고 한 칸이라도
복원하면 다시 지지됩니다. 불러오지 않은 칸은 사라진 것으로 보지 않습니다.

#### 여러 지형 섞기

기준 지형 안에 지형 소스를 1023개까지 더 놓을 수 있습니다(총 1024개). 각 X/Z 표본 열에서는
기준 지형을 포함해 최대 16개까지 겹칠 수 있습니다. 고도와 깊이 구간을 적용하기 전에
수평 영향력이 0보다 큰 소스를 하나씩 셉니다. 같은 타일 안에 있거나 경계 상자가
겹쳐도 같은 열에 영향을 주지 않을 수 있습니다.

추가 소스의 중심을 `at`과
`frame = world`로 월드 좌표에 지정합니다. 기본 범위는 직사각형입니다.
구역은 `on`으로 지정한 지형의 범위를 씁니다. `volume`은 기준 지형에만 적습니다.
지형을 섞은 뒤 적힌 순서대로 적용됩니다.

{{source-code:3}}

기준 지형의 가중치는 1입니다. 추가 지형은 `weight`(0~16, 기본값 1)에 2의
`priority`제곱(정수 0~16)을 곱합니다. 가중치가 0이면 해당 지형은 작용하지 않습니다.
가중치를 먼저 정규화한 뒤 각 지형의 비율을 조절합니다. `transition`이 20블록이면 우선순위가
높아도 20블록에 걸쳐 영향력이 커집니다. 시드 기반 노이즈가 이 범위 안에서 경계를 흔들고
경계까지의 최단 거리로 전이를 계산합니다. 기후 경계는 96블록당 100단위로 환산해
안쪽으로 전이합니다. 너비가 0이면 경계에서 바로 바뀝니다.
전이가 겹치면 각 지형이 표본에서 0부터 전이 비율까지 차지합니다. 각 구간에 속한 지형은
원래 가중치에 비례해 섞이고 빈 구간은 기준 지형이 채웁니다. 지표와 식물, 토양과 암석은
지표에서 시드 기반 3차원 무늬에 따라 고릅니다. 고도나 깊이 구간에 따라 혼합 비율이 달라지지
않으면 토양과 암석도 지표와 같은 계열을 씁니다. 같은 계열의 가중치를 합친 뒤
일정 범위 안에서 조정하고 가장 큰 값을 가진 계열을 고릅니다. 이 때문에 비중이 작은
계열의 블록이 주된 지표에 하나씩 흩어지지 않습니다.
경계값이 정확히 같으면 기준 지형을 먼저 보고 이후 이름순으로 선택합니다.

기준 지형의 `cover_patch_period`는 이 무늬를 만드는 노이즈 격자의 간격입니다. 1b부터
1024b까지 블록 정수로 적으며 생략하면 9b입니다. 모든 계열과 모든 높이에 같은 값을 쓰고,
패치의 지름이 아니라 격자 간격입니다. 블록 수를 세는 값이므로 1m 블록 월드의 36b는 4m 블록
월드의 9b와 같은 명목 간격을 유지합니다. 기준 지형으로 쓰는 `terrain_source`에도 적을 수
있습니다.

- 직선은 `boundary = polygon`, 닫힌 Catmull–Rom 곡선은 `boundary = spline`으로 지정합니다.
  북쪽이 위이고 Z가 남쪽으로 증가할 때 시계 방향으로 지역 X, Z 좌표 3~256쌍을 블록 단위로
  적습니다. 시작점을 반복하지 마세요. 곡선 전체가 `size` 안에 있어야 하며 서로 닿거나
  교차하면 안 됩니다. 중심이 경계 안에 있는 칸에 적용합니다. 지표 소스에서
  `runoff = dry`로 지정하면 보호할 분지에 하천이 들어오지 않습니다.
- 기준 지형의 `river_widths`는 상류, 본류, 하구의 폭입니다. 기본값은 `[1m, 8m, 40m]`입니다.
  0.25~128m 범위에서 앞 값 이상인 값 세 개를 씁니다. 상류 집수 면적의 제곱근이 64, 512,
  1024m일 때의 폭을 선형 보간하고 그 뒤에는 하구 폭을 유지합니다. 칸 단위로 표시하며
  굽이와 합류점에서는 단면이 더 넓어질 수 있습니다. 물길은 다른 물길과의 여유 공간 안에서
  휘어집니다. 강폭은 굽이를 따라 달라지고 바다로 나가는 곳에서 넓어집니다. 이 폭은 자동으로 생성한 하천에만 적용됩니다.
- 기준 지형에 `water_policy = declared`를 적으면 소스에서 요청한 물만 남습니다. 이어진 바다,
  물 볼륨, 물을 가두는 분지의 물, 직접 선언한 하천, `outlet = lake` 하천이 흘러드는 호수가
  여기에 해당합니다. 높이가 같은 다른 웅덩이를 포함해 그 밖의 하천이나 호수는 만들지 않습니다.
  이 항목을 생략하면 자동 배수가 유지됩니다.
- `profile = spine`은 뾰족한 능선에서 양쪽으로 이차 곡선을 따라 낮아집니다. 소스를 겹쳐 축을
  이어 지맥을 만들고 음수 높이로 골짜기를 팝니다. `profile = scarp`에서 `width`는 절벽의
  아래끝부터 위끝까지의 폭입니다. 동쪽으로 향하는 축에서 높이 변화량이 양수이면 남쪽이
  높습니다. 순서를 뒤집으면 반대쪽이 높아집니다. 둘 다 `falloff`를 생략합니다.
  두 단면에서 `gullies = [18m, 6m];`를 쓰면 약 18m 간격으로 깊이 6m 이하의 골이 생깁니다.
  간격과 깊이는 미터 단위의 유한한 양수 두 개로 지정합니다. 생략하면 골이 생기지 않습니다.
  시드로 정해지는 작은 골은 아래로 내려가며 합쳐집니다. 능선과 비탈 아래끝, 해안선에서
  골의 깊이는 0으로 줄어듭니다.
- `climate`는 시드로 만든 0~100 노이즈의 범위입니다. `altitude`는 절대 높이,
  `depth`는 해당 지표에서 아래로 잰 깊이이며 둘 다 정수 블록 단위입니다.
  세 범위 모두 하한은 포함하고 상한은 제외하며, 지정한 조건이 모두 맞아야 합니다.
- 지형 소스의 지역 좌표 `axis_x`, `axis_z`에 제어점을 2~16개 지정합니다. 각 점에 양의 반경
  `width`와 높이 변화량 `relief`를 적습니다. 모두 블록 단위입니다. 축은 제어점을 잇습니다.
  기본값인 `profile = slope`는 각 점에 0보다 크고 16 이하인 감쇠 지수 `falloff`를 받습니다.
  음수 높이는 골짜기를 파고 양수는 능선을 올립니다.
- 가파른 절벽은 `profile = canyon;`을 쓰고 모든 점의 높이 변화량을 음수로 적습니다.
  `falloff`는 생략합니다. 예를 들어 `axis_x = [0b, 0b]; axis_z = [-32b, 32b]; width = [12b, 12b]; relief = [-20b, -20b];`는
  혼합 전 소스의 지표에서 깊이 20블록을 팝니다. 기준 반경은 12블록입니다. 돌출부와
  갈라진 틈에 따라 양쪽 가장자리가 각각 반경의 45%와 8m 중 작은 값까지 이동합니다.
  능선은 고원보다 낮아질 수 있습니다. 깊이가 충분하면 두께 6~12m의 덮개암 아래가
  한두 칸씩 파입니다. 절벽 곳곳에 바위턱이 남고 아래쪽에 돌이 쌓입니다. 프리셋의
  `rock` 표면에 여러 천연 암석 층을 지정하면 기울어진 지층이 드러납니다. 지층은
  바위턱 높이에 영향을 주지 않습니다. 풀과 바위는 표면 장식이나 지지면이 있는 배치로
  추가합니다.
- `erosion`(0~1, 기본값 0)은 느슨한 퇴적물을 소스 안의 동서남북 이웃 중 낮은 쪽으로 옮깁니다.
  기반암은 그대로 남고 절벽 아래에는 돌무더기가 쌓입니다. 모든 프로필에서 침식 후 혼합 전에
  단차를 적용합니다.
  양의 단차 `terrace`와 0 이상 단차 미만인 시작 높이 `phase`로 계단을 만듭니다.
  둘 다 반 블록 단위입니다. 밀도를 먼저 섞은 뒤 반 블록마다 채울지 정합니다.
  드러난 각 층의 윗면에서 지표와 흙층이 새로 시작합니다.

#### 강의 물길 지정하기

지형이나 모듈에서 내보내는 `terrain_source`에 월드 안에서 고유한 이름으로 강을 선언합니다.
하류 방향으로 소스 기준 X와 Z 좌표를 2~16쌍 씁니다. `levels`에는 각 지점의 절대 수면
높이를 미터로 씁니다. 소스의 기준 높이와 배치 위치는 수면 높이에 더하지 않습니다.
높이는 같거나 낮아져야 합니다. 두 지점 사이의 직선 거리에 비례해 높이를 구한 뒤
반 블록 단위로 반올림합니다. 대각선 구간에서도 물이 든 칸이 면으로 이어집니다.

전체 폭 `width`와 최소 수심 `depth`는 미터 단위의 양수입니다. 폭은 한 칸 이상으로
반올림하고 수심은 각 칸의 수면에서 아래로 반 블록 단위로 올림합니다.
`water_depth` 지표 규칙은 이 수심을 읽습니다. 강둑은 주변 지형으로 점차 이어집니다.

`outlet = sea` 또는 `outlet = lake`를 쓰면 끝 칸에 이미 마지막 수면 높이와 같은 바다나
호수가 있어야 합니다. `outlet = river`를 쓰면 `receiver`에 합류할 강의 이름을 쓰고 그 강에
물이 있는 칸에서 같은 높이로 끝냅니다. 아래 예에서는 서쪽 지류가 높이 4m에서 본류와
만납니다. 물길은 월드 안에 두고 배수 제외 구역과 교차, 순환을 피합니다.

```ashfox
ashfox 1
world valley {
  import "std/world/terrain/landscapes" as land;
  seed = 7; block = 1m;
  eye_above = 180m; travel = (256m, 256m); projection_scale = 1200;
  terrain plain {
    preset = land.open_plain; size = (256m, 256m);
    river main {
      axis_x = [-17b, 9b, -13b, 22b, 11b];
      axis_z = [-83b, -37b, 5b, 51b, 97b];
      levels = [8m, 6m, 4m, 2m, 0m];
      width = 4m; depth = 1m; outlet = sea;
    }
    river west {
      axis_x = [-60b, -13b]; axis_z = [-12b, 5b];
      levels = [6m, 4m]; width = 3m; depth = 1m;
      outlet = river; receiver = main;
    }
  }
  terrain slope {
    preset = land.open_plain; size = (256m, 256m);
    at = (0m, 2m, 0m); frame = world; priority = 12;
    axis_x = [-17b, 9b, -13b, 22b, 11b];
    axis_z = [-83b, -37b, 5b, 51b, 97b];
    width = [32b, 35b, 41b, 48b, 54b];
    relief = [-3b, -5b, -7b, -9b, -12b];
    falloff = [1, 1, 1, 1, 1];
  }
  terrain coast {
    preset = land.open_plain; size = (256m, 30m);
    at = (0m, -12m, 113m); frame = world; priority = 16;
  }
  preview map { at = (0m, 156m, 100m); target = (0m, 4m, 0m); }
}
```

#### 드러난 지표 바꾸기

지형 안에 `cover`를 쓰면 땅과 물의 높이가 정해진 뒤 지표의 재질만 바뀝니다.
다음 예에서는 다각형 안의 고지대에 평원의 지표를 입히고, 얕은 물 아래에는 같은
프리셋의 바닥 재질을 씁니다.

```text
ashfox 1
world shelf {
  import "std/world/terrain/landscapes" as land;
  seed = 17; block = 1m; eye_above = 64m;
  travel = (256m, 256m); projection_scale = 1273;
  terrain ground {
    preset = land.green_coast; size = (256m, 256m);
    cover upland {
      preset = land.open_plain; elevation = (6.5m, 32m);
      boundary = polygon;
      boundary_x = [-96m, 64m, 48m, -80m];
      boundary_z = [-120m, -120m, -24m, 0m];
      fade = 2m; patch = 3b;
    }
    cover shallows { preset = land.open_plain; water_depth = (0m, 3m); }
  }
  preview ridge { at = (0m, 40m, 60m); target = (0m, 8m, 0m); }
}
```

- 마른 땅에는 `elevation`과 경계 중 하나 이상을 지정합니다. 높이는 기준 지형의 해수면에서
  최종 윗면까지 미터로 잽니다. 해수면 아래의 마른 땅은 높이가 음수입니다.
- 물속 바닥에는 높이 대신 `water_depth`를 씁니다. 호수나 경사진 강에서도 해당 위치의
  수면에서 바닥까지 깊이를 잽니다. 깊이가 0이면 적용하지 않습니다. 두 범위 모두 첫 값은
  포함하고 끝 값은 제외합니다. 미터 단위 소수로 밀리미터까지 지정할 수 있습니다.
- `polygon`이나 `spline`의 X/Z 제어점을 월드 좌표에서 미터 단위로 시계 방향으로 나열합니다.
  셀 중심이 경계 안에 있고 다른 조건도 모두 맞아야 합니다. 같은 형태의 구멍은 `exclude_x`와
  `exclude_z`로 냅니다. 떨어진 곳은 이름과 경계를 바꿔 규칙을 하나 더 씁니다.
- `fade`는 범위 양 끝과 경계에서 안쪽으로 재질을 섞을 폭입니다. 미터 단위로 쓰며 생략하면
  경계가 선명합니다. 월드 시드가 패치 단위로 재질을 고릅니다. `patch`의 기본값은 4블록입니다.
- 월드에 쓴 순서대로 처음 선택된 규칙을 적용합니다. `terrain_source`의 규칙은 그 소스를
  불러온 자리에 본문 순서대로 들어갑니다. 패치가 선택되지 않으면 다음 규칙을 살펴보고
  끝까지 맞지 않으면 원래 재질을 씁니다. 규칙은 소스의 높이 적용 영역과 독립적으로 월드
  좌표를 씁니다. 규칙은 최대 256개로 지형 작업 예산을 공유하며 소스 1024개와 기여자 16개
  한도에 포함되지 않습니다.
- 물속 바닥과 원래 너비의 마른 물가에는 선택된 프리셋의 해당 재질을 씁니다. 나머지 땅에서는
  드러난 암반을 유지하며 선택된 프리셋의 `rock_slope`로 바위와 윗면을 구분합니다.
  흙과 지층, 식물, 물, 이동 방식은 그대로입니다.

#### 모듈의 지형 소스

파일 하나는 UTF-16 코드 단위 20,000개까지 담습니다. 모듈은 `export terrain_source`로 월드의
지형을 담을 수 있습니다. 본문은 `river`, `cover`, `volume`과 `district` 블록을 포함한 `terrain` 블록과 같지만
`priority`는 쓰지 않습니다. 월드의 행은 `source`로 하나를 가져옵니다.

`assets/module/shapes.ashfox`는 지형 두 개를 이름 붙여 담습니다.

```text
ashfox 1
module shapes {
  import "std/world/terrain/landscapes" as land;

  export terrain_source base {
    preset = land.open_plain;
    size = (256m, 128m);
    at = (0m, 0m, 0m); frame = world;
    volume ledge { op = union; low = (10b, 17.5b, -4b); high = (19b, 20b, 4b); }
  }
  export terrain_source ridge {
    preset = land.open_plain;
    size = (128m, 128m);
    at = (32m, 0m, 0m); frame = world;
    profile = scarp;
    axis_x = [-56b, 0b, 48b]; axis_z = [-24b, 8b, 20b];
    width = [8b, 14b, 20b]; relief = [4b, 20b, 12b];
  }
}
```

월드는 이름으로 가져옵니다.

```text
ashfox 1
world pass {
  import "../module/shapes.ashfox" as shapes;
  seed = 7;
  block = 1m;
  eye_above = 64m;
  travel = (256m, 128m);
  projection_scale = 1273;
  terrain ground { source = shapes.base; }
  terrain spine { source = shapes.ridge; priority = 1; }
  preview pass_view {
    camera = perspective; at = (0m, 34m, 45m); target = (0m, 12m, 0m);
    size = (1280, 720);
  }
}
```

이름, 순서, `priority`는 월드의 행이 정합니다. 도메인만 `priority`를 생략합니다. `source` 옆에는
다른 필드나 블록을 쓰지 않습니다. 소스는 다른 소스를 가리킬 수 없고, 한 소스를 여러 행이 쓸 수
있습니다. 모듈에 적은 프리셋과 district는 그 모듈의 import로 찾습니다. 좌표와 길이는 월드에
직접 쓴 블록처럼 월드의 블록 크기로 읽습니다. 지형 1024개 제한은 모든 행을 셉니다.
행은 월드 파일의 20,000 UTF-16 코드 단위도 함께 쓰므로, 행이 많으면 파일 한도에 먼저 닿습니다.

### district

[물가 예제](https://github.com/sigee-min/ashfox/tree/main/docs/examples/districts)는 부두와 능선을 배치합니다.
부두는 숲 모듈 하나를 가져와 두 곳에 심습니다. 파일마다 UTF-16 코드 단위 20,000개까지 쓸 수 있습니다.

모듈에서 `export district copse { … }`로 구역을 내보냅니다. 가져오기는 사용하는 모듈에 씁니다.
구역 안에는 `zone`, `path`, `plaza`, `place`, `at`, `populate`, `volume`과 다른 구역의 인스턴스를
둘 수 있습니다. 각 zone에 `on = terrain;`을 써서 도메인 지형에 연결합니다.
시드, 블록 크기, 지형 소스, 시야 한도, 조명, 오디오와 미리보기는 월드에 둡니다.

`import "./woodland.ashfox" as wood;`로 모듈을 가져옵니다. 각 인스턴스는 도메인 지형이나
다른 구역 안에 배치합니다.

```text
district west { use = wood.copse; origin = (-38b, 0b, -10b); turn = 2; }
district east { use = wood.copse; origin = (38b, 0b, -10b); turn = 3; }
```

인스턴스마다 고유한 이름을 붙입니다. 원점의 X와 Z는 한 블록, Y는 반 블록 단위이며 미터로도 쓸 수 있습니다.
회전값 0, 1, 2, 3은 남쪽을 각각 남쪽, 동쪽, 북쪽, 서쪽으로 돌립니다. 중첩한 원점은 부모를 기준으로 합니다.
`frame = zone`인 광장은 구역 중심을 기준으로 회전합니다. 격자 칸은 끝 경계를 제외한 범위와 함께 회전합니다.
회전값이 1이면 (0, 0) 칸은 원점 기준 (0, −1) 칸으로 옮겨집니다. 바닥을 파낸 자리에 맞춘 데크는
앵커를 따로 옮기지 않아도 그 자리에 맞습니다. 연속 좌표로 배치한 소품은 점으로 회전합니다.

구역 안에서는 지역 이름을 씁니다. 바깥에서는 `west.hut`처럼 인스턴스 이름을 따라가고 소켓은
`west.hut.entry`처럼 지정합니다. 한 파일에 같은 배치를 쓰면 이름은 `west__hut`입니다.
이 이름을 다른 곳에 쓰지 마세요. 중첩된 볼륨까지 선언한 자리에서 순서대로 적용한 후 부모의
다음 연산을 실행합니다. 가져오기 순서는 결과에 영향을 주지 않습니다.
모든 인스턴스가 월드의 작업 예산을 공유하며 순환 참조와 과도한 확장은 배치 전에 거부됩니다.

### zone

지형에서 건물을 짓는 부분입니다.

- `on`: 지형입니다.
- `scale`: `small`, `medium`, `large` 가운데 하나입니다.
- `density`: 팩의 `curve`입니다. 중심에서의 거리에 따라 길가를 건물로 채우는 비율을 정합니다.
- `civic`: 거리를 재는 기준이 되는 zone의 plaza입니다. `plaza` 블록이 있는 zone에는 필요합니다.
  plaza가 없는 zone은 큰길의 가운데에서 잽니다.
- `loops`: 막다른 길 가운데 다른 길로 이어지는 비율입니다. 0부터 1까지입니다.
- `walk_width`, `walk_surface`: 각 문까지 가는 보행로입니다. `place` 블록이 있는 zone에는 둘 다 필요합니다.
- `size`, `at`, `frame`: 생략하면 지형 전체를 씁니다.

### path

path는 길입니다.

- `in`: zone입니다.
- `rank`: `access`, `local`, `central` 가운데 하나입니다. `small` zone에는 `central` path가 없습니다.
- `from`, `to`: 같은 zone의 path나 plaza입니다. 없으면 플래너가 양 끝을 정합니다.
- `links`: 반드시 이어져야 하는 path나 plaza입니다. 링크로 생긴 길은 이 `surface`를 씁니다.
- `street`: 팩의 `street` 등급입니다. 너비, 굽이, 오르막, 계단, 길 끝을 정합니다.
- `surface`: 팩의 surface입니다. 차도에 씁니다.
- `pier`: 팩의 surface입니다. 이것이 있는 path는 이 surface를 상판으로 삼아, 바닥까지 닿는 잔교로
  물을 건널 수 있습니다. 없는 path는 육지에 머뭅니다.

### plaza

광장입니다. 평평한 마른 땅이 필요합니다.

- `in`: zone입니다.
- `size`: 너비와 깊이입니다.
- `at`, `frame`: 원하는 위치입니다.
- `tolerance`: 땅에 맞추려고 `at`에서 옮길 수 있는 거리입니다. [tolerance](#tolerance)를 보세요.
- `links`: path와 같습니다.
- `style`: 팩의 `square`입니다. 바닥, 테두리, 가운데 사물을 정합니다.

### place

구조물입니다.

- `in`: zone입니다.
- `use`: structure 하나, 또는 번갈아 쓸 목록입니다.
- `count`: 정확한 개수입니다. 다 들어가지 않으면 계획이 실패합니다.
- `front`: 문이 향할 path나 plaza입니다. 이 구조물들은 planner가 path를 늘리기 전에, 작성한 그대로의
  구간에 먼저 자리를 잡습니다. 그 구간이 다 찼을 때만 늘어난 구간에 서고, 빌드가 몇 채인지
  경고합니다.
- `side`: `front` = path와 함께 쓰는 `water` 또는 `land`입니다. 구조물이 path의 어느 쪽에 설지
  정합니다. 물 쪽은 물에 더 가까운 쪽이고, 어느 쪽도 더 가깝지 않으면 둘 다 land 쪽으로 봅니다.
- `support`: `land`, `shore`, `water` 가운데 하나입니다. `shore` 구조물은 일부가 물 위에 섭니다.

길가에 배치한 구조물의 모든 바깥문에는 길까지 가는 보행로가 생깁니다. 바깥문이 없는 구조물은 놓기만 합니다.
문 앞에는 땅이 있어야 합니다. 문 바깥에 바닥이나 계단 한 칸을 두세요.
물 위의 구조물에는 보행로가 없습니다.

### populate

- `use`에는 교차 블록, prop 또는 actor를 지정합니다.
- `along`은 path나 plaza를 따라 놓습니다. `spacing`이나 `count`를 씁니다. `count`는 고르게 나눕니다.
- `in`은 zone 안에 놓습니다. `count`나 `density`를 씁니다.
- `support`: `land`, `shore`, `water` 가운데 하나입니다. 나는 actor에는 적지 않습니다.
  [배](#boats)와 [잔교](#piers)를 보세요.

### preview

그림을 찍을 시점에 이름을 붙입니다. 월드는 바뀌지 않습니다.

{{source-code:4}}

- `camera`: `perspective`, `top`, `front`, `back`, `left`, `right` 가운데 하나입니다.
- `at`, `target`: 카메라가 선 곳과 바라보는 곳입니다.
- `stage`에는 선택한 룩의 시간 키 ID를 적습니다.
- `weather`: `clear`, `rain`, `snowstorm`, `ashfall` 가운데 하나입니다. `rain`과 `wetness`는 0에서 1까지입니다.
- `size`, `look`, `quality`, `background`: 그림 설정입니다.
- `camera { fov = 56; }` 블록은 렌즈를 정합니다.

월드에는 `at`과 `target`을 적은 perspective preview나 길이 닿는 plaza가 있어야 합니다. 둘 다 없으면 빌드가
`world.no-start-view`로 거절합니다.

## 팩

팩은 정의마다 이름을 붙여 내보내는 모듈입니다.
월드는 참조를 `별칭.이름`으로 적습니다.
팩 안에서 `별칭.이름`은 가져온 것이고, 이름만 적으면 같은 팩의 것입니다: `top = lawn;`.

| 내보내기         | 내용                             | 쓰는 곳               |
| ---------------- | -------------------------------- | --------------------- |
| `terrain`        | 땅 높이, 바다, landform, 지표    | `terrain.preset`      |
| `terrain_source` | priority 없는 월드의 지형 하나   | `terrain.source`      |
| `surface`        | 포장과 땅에 쓰는 블록 배합       | path, 길, 지형        |
| `curve`          | 거리별로 채우는 길가의 비율      | `zone.density`        |
| `street`         | 길 등급: 단면, 오르막, 계단, 끝  | `path.street`         |
| `edge`           | 길이나 광장 가장자리에 서는 것   | 길, 광장              |
| `light`          | 도로 조명과 그 배치 방침         | `street.lights`, `at` |
| `square`         | 광장의 바닥, 테두리, 가운데      | `plaza.style`, 길     |
| `structure`      | 복셀 건물                        | `place.use`           |
| `prop`           | 움직이지 않는 사물: 등, 배, 나무 | `populate.use`        |
| `actor`          | 움직이는 것: 사람, 동물, 탈것    | `populate.use`        |
| `look`           | 하늘, 해, 안개, 구름, 날씨       | `world.look`          |
| `audio`          | 환경음 규칙                      | `world.audio`         |

팩은 다른 팩의 내보내기를 그대로 다시 내보낼 수 있습니다: `export <kind> <name> = alias.name;`.

std 팩은 `std/world/` 아래에 있습니다.

| 팩                   | 내보내기                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `terrain/landscapes` | `green_coast`, `open_plain`, `meadow`, `earth`, `rock`, `beach`, `pebble_bed`                                                              |
| `surface/paths`      | `country_lane`, `paved_street`, `stone_quay`                                                                                               |
| `surface/terrain`    | `GrassTopSurface`, `DirtSurface`, `BeachSandSurface` 같은 지표 텍스처                                                                      |
| `prop/countryside`   | `bench`, `crate`, `barrel`, `sacks`, `boulder`, `oak`, `birch`, `fruit_tree`, `pine`, `spruce`                                             |
| `block/vegetation`   | `short_grass`, `medium_grass`, `tall_grass`, `wildflowers`, `flower_border`, `silver_grass`, `ferns`, `reeds`, `dry_grass`, `alpine_grass` |
| `actor/folk`         | `villager`, `sheep`, `seabirds`                                                                                                            |
| `audio/beds`         | `sea_coast`                                                                                                                                |

## 월드 소품과 키트

`structure` 내보내기는 `place`로 짓는 건물입니다. 문이 출입구가 됩니다.
가장 깊은 `plinth`, `0b`보다 깊은 plinth의 `foundation` surface, `vines`를 함께 적습니다.
Foundation은 집 아래 column의 옆면과, 깎인 자리를 받치는 더 높은 column의 옆면에 보입니다.
`prop`은 구조물 파일의 이름 있는 design일 수도 있습니다: `export prop maple = trees.maple_autumn;`.
`prop` 내보내기는 `model` 파일이나 `structure` 파일을 지정하고, `populate`가 놓습니다.

{{source-code:5}}

파일은 통째로 배치됩니다. 키트의 조각마다 파일을 따로 두세요.
structure 파일은 `y = 0` 아래까지 내려갈 수 있습니다. [배](#boats)와 [잔교](#piers)를 보세요.

## 내 팩 쓰기

이 팩에는 지형 하나, surface 둘, 동물 하나, 하늘 하나, 소리 하나가 있습니다.
표준 랜턴과 들꽃을 함께 씁니다. `assets/module/shore.ashfox`로 저장하세요.

{{source-code:6}}

월드는 파일 경로로 팩을 가져옵니다: `import "../module/shore.ashfox" as shore;`.
그러면 `terrain ground { preset = shore.cove; size = (256m, 256m); }`가 이 팩의 지형을 씁니다.

### terrain

- `base`는 땅 높이이고 `relief`는 굴곡을 더합니다.
  `sea`보다 낮은 칸들이 변을 맞대고 바다까지 이어지면 그곳에 바닷물이 들어옵니다.
- `basin` landform은 땅을 낮추고 `ridge`는 높입니다.
  `retain_water = false`는 분지의 물을 빼 냅니다.
- `top`은 지표입니다. 그 아래 `soil_depth`까지가 `soil`이고, 더 아래는 `rock`입니다.
  `rock`을 생략하면 깊은 곳의 블록과 드러난 아랫면에 `soil`을 씁니다. `soil`을 생략하면 `top`을 씁니다.
- `shore`는 물에서 `shore_width` 안의 땅이고, `bed`는 물 밑의 땅입니다.
- `rock_slope`만큼 가파른 마른 땅은 `rock`입니다. `1`은 45도입니다.

### surface

surface는 `patch` 블록 크기의 얼룩으로 layer를 섞습니다.
`weight`는 그 층의 비율이고 `edge`는 길의 갓길(shoulder)에서의 비율입니다.

### street

`street`은 통행로를 `width`로 정하거나 `profile` 블록으로 정합니다. `profile`은 길을 따라 커지는
`distance`마다 `width`를 하나씩 줍니다. 둘 중 하나만 씁니다. 두 거리 사이에서는 폭이 부드럽게
변하고, 바깥에서는 처음 폭과 마지막 폭을 유지합니다. 각 칸은 정수 블록 폭을 차지합니다. 거리는 `x`가
작은 쪽, 같으면 `z`가 작은 쪽 끝에서 잽니다.

`band` 블록은 통행로의 한 줄을 같은 높이로 포장합니다. `offset`은 중심선에서 띠 가운데까지의 부호
있는 거리이고, 길이 `+x`로 갈 때 `+z` 쪽이 양수입니다. `width`는 띠의 폭입니다. 띠는 가장 좁은 폭
안에서 중심선의 양쪽 모두에 들어가야 합니다. 짝수 폭은 한쪽이 한 블록 좁습니다. 교차로, 횡단보도,
다리, 계단은 각자의 바닥재를 유지합니다. 필지는 가장 넓은 구간의 여유 공간을 지킵니다.

```text
export street market_lane {
  profile { distance = [0b, 24b, 48b]; width = [4b, 5b, 4b]; }
  band left { offset = -1b; width = 1b; surface = wear; }
  band right { offset = 1b; width = 1b; surface = wear; }
  ...
}
```

### light

길의 `lights`는 `light` 하나를 가리킵니다. 플래너는 모든 zone의 등을 한 번에 세웁니다. 이미 서 있는
조명을 먼저 두고, 교차로(네 사분면에 하나씩, T자도 같습니다)와 진입부(막다른 끝, 광장과 다리의 어귀,
`spacing`이 있는 길이 `spacing` 없는 길이나 다른 `light`의 길로 이어지는 곳)를 세운 뒤, 그 사이 구간을
채웁니다. `spacing`보다 긴 구간은 고르게 나누고 좌우를 번갈아 세웁니다. `spacing`이 없으면 교차로와
진입부에만 등이 섭니다.

등은 길 가장자리에 가장 가까운 허용 칸에 서며, 길에서 두 칸을 넘지 않습니다. 같은 거리에서는 평지가
받침보다 먼저입니다.

```text
export light town = "std/asset/street/modern_streetlight" {
  spacing = 26b; separation = 8b; clear = 1b; rise = 1b; plinth = paving.kerb;
}
```

- `separation`: 다른 도로 조명까지의 최소 거리입니다.
- `clear`: 밑동과 보행로, 다른 사물 사이의 빈 칸입니다. 밑동은 문 앞이나 교차로의 시야에 놓이지
  않습니다.
- `rise`: 밑동 주변 지면의 허용 높이차입니다. 높이차가 조금이라도 있으면 등은 `plinth`로 포장한 한
  블록 받침 위에 섭니다. 더 가파른 땅, 계단, 물에는 세우지 않습니다.

그 거리 안에 세울 수 있는 곳이 없으면 등을 빼고, 빌드는 `light.omitted`로 알립니다. `edge`는 `light`를 받지
않습니다. `square.center`와 `at`은 가리킬 수 있고, 그 등은 계획된 등과 거리를 둡니다.

### actor

`resident`와 `animal`은 초당 `speed`미터를 걷습니다. 지상 동물은 먹이를 먹는 시간인
`dwell`을 초 단위로 지정해야 합니다. 밤에 숨기려면 `daylight = true`를 설정합니다.
위치와 수는 `populate`에서 정합니다.

장애물 위로 날게 하려면 `flight_clearance`에 블록이나 미터 단위의 양수 높이를 지정합니다.
`vehicle`에는 이 높이가 필수입니다. 비행할 때는 `dwell`과 `daylight`를 생략합니다.

### look과 audio

look은 `preset`에서 시작해 해, 안개, 구름, 날씨를 바꿉니다.
`look_preset`에서 `timeline = Cycle;`로 같은 모듈의 `world_timeline`을 선택합니다. `keys`에는 선언 순서로 반복되는 시간 키 1~256개를 적습니다. 각 키에는 고유한 `id`, 초 단위 `duration`, `interpolation`, 해와 하늘, 안개, 색조, 조도(lux), 휘도(cd/m²), 노출(EV100)을 적습니다. `anchor_stage`는 시작할 키입니다. `linear`는 다음 키까지 값을 이어 주고 `hold`는 값을 유지합니다. `emission`은 창과 등의 밝기를, `daylight`는 낮에만 움직이는 대상을 제어합니다.

환경음과 효과의 `stages`에는 키 ID를 적습니다. 각 구간은 시작을 포함하고 끝을 제외하며, 생략하면 모든 구간에서 활성화됩니다. `near_water`, `above`, `below`, `space` 조건도 모두 맞아야 소리가 납니다. 음수 시간은 이전 주기로 돌아갑니다. 건너뛴 소리는 재생하지 않습니다. 시간을 뒤로 옮기거나 0.25초를 초과해 이동하면 재생 중이거나 대기 중인 환경음을 취소합니다. 재시작하면 기록도 비웁니다. 한 번씩 재생하는 레이어는 간격의 최솟값과 최댓값의 평균을 월드 시간 기준 주기로 사용합니다. 각 주기에서 처음으로 조건을 만족할 때 소리가 납니다.

## 내 건물 쓰기

structure는 파일 하나입니다. 이 집을 `assets/structures/house.ashfox`로 저장하세요.

{{source-code:7}}

팩이 이 집을 내보냅니다. `assets/module/kit.ashfox`입니다.

{{source-code:8}}

`hamlet`에 집 여섯 채를 지으려면 팩을 가져오고, zone에 보행로를 주고, `place` 블록을 더합니다.

{{source-code:9}}

## 배가 있는 물가

이 월드에는 부두 길, 잔교, 뗏목, 꽃이 있습니다. 파일 네 개가 필요합니다.

`assets/worlds/landing.ashfox`는 월드입니다.

{{source-code:10}}

`assets/module/boats.ashfox`는 자체 지형을 가진 팩입니다.

{{source-code:11}}

`assets/structures/raft.ashfox`는 물에 뜹니다. `assets/structures/pier.ashfox`는 물가에서 뻗어 나갑니다.

{{source-code:12}}

{{source-code:13}}

돌 부두 옆에 잔교 하나와 뗏목 세 척이 보이고, 풀밭에 꽃이 핍니다.

### tolerance

plaza에는 평평한 마른 땅이 필요합니다. `at`은 원하는 가운데 위치입니다.
`tolerance`는 플래너가 옮겨도 되는 거리이며, 맞는 자리 가운데 가장 가까운 곳을 고릅니다.

- `tolerance`가 없으면 plaza는 정확히 `at`에 서고, 맞지 않으면 `plaza_unfit`으로 실패합니다.
- `tolerance`가 모자라면 메시지가 필요한 거리를 알려 줍니다.

`plaza east`를 `at = (26b, 30b); tolerance = 3b;`로 바꿔 물속에 두면 이렇게 실패합니다.

{{source-code:14}}

### 배

{{source-code:15}}

- 소스의 y = 0이 수면입니다. 그 아래가 흘수이며, 선체 밑의 물은 그만큼 깊어야 합니다.
- 돌출부를 포함한 선체 전체가 높이가 같은 물 위에 놓이고, 둘레에 빈 칸이 하나 있습니다.
- 소스의 모든 부분은 서로 닿아 있어야 합니다.
- `along`은 `spacing` 간격마다 가까운 물가 옆에 한 칸 띄워 배를 댑니다. 자리가 없는 간격은 건너뜁니다.
- `count`는 반드시 채워야 하며, 못 채우면 실패합니다: `Only 4 of 9 "rafts" fit.`
- `in`으로 zone에 놓으면 그 안의 맞는 곳에 띄웁니다. 정박한 배에 씁니다.

배가 놓이지 않으면 물이 얕은 것입니다. `berth` 분지처럼 지형에서 깊게 만듭니다.

### 잔교

{{source-code:16}}

물가에 놓는 prop이 y = 0보다 한 블록 이상 아래까지 내려가면 물 위로 뻗어 나갑니다.

- y = 0이 수면입니다. 거기에 상판을 두면 수면보다 한 블록 높은 물가와 높이가 같습니다.
- 소스의 뒤쪽이 뭍 쪽 끝입니다. structure 파일에서 뒤쪽은 z가 작은 쪽입니다.
- 길이의 절반까지만 뭍 위에 놓입니다.
- 배는 잔교에서 한 칸을 띄웁니다.

`support = shore`인 `place` 블록은 다릅니다. 건물을 일부가 물 위에 오게 세우며,
그 structure의 y = 0은 대지의 땅입니다.

### decoration

{{source-code:17}}

surface에는 교차 블록이나 작은 prop 하나를 둘 수 있습니다. 그 surface의 마른 빈 땅에 자라며,
포장, 집 밑, 다른 것이 선 자리에는 놓이지 않습니다. `density`는 그런 칸 가운데의 비율입니다.
prop은 모델 파일이어야 하고, 수관 없이 한 칸에 들어가야 합니다.

`std/world/block/vegetation`을 `plants`로 가져오면 `at`, `populate`, 지면 가장자리와
장식에서 같은 블록을 쓸 수 있습니다. 식물은 온전한 지면 위 한 칸을 차지합니다.
빛과 사람이 통과하며, 선택해 지워도 받치는 지면인 `GrassTopSurface`는 그대로입니다.

프로젝트에서 `std/world/block/plant`를 `plant`로 가져오고 `export design sage : crossed_block { base = plant.vegetation; ramp = [#335141, #567a56, #95ae68, #c6d18b]; }`처럼 색을 바꿀 수 있습니다.
같은 모듈의 `turf`는 더 낮은 윤곽, `tall`은 더 높은 윤곽입니다. 이 세 base는 풀포기 모양으로, 카드 네 장이
서로 벌어지며 블록을 채웁니다. `upright`를 base로 쓰면 교차한 카드 두 장이 그대로 섭니다.
자세는 월드 칸이 정하므로 편집하거나 다시 불러와도, 타일 경계에서도 바뀌지 않습니다.
기본 텍스처는 128 × 128픽셀입니다. 윤곽은 `strokes`로 바꿉니다. 각 획은 왼쪽 위에서
잰 시작점과 끝점, 시작 너비 `width`, 끝 지름 `tip`, 0부터 세는 색 번호 `ink`를 씁니다.
`via` 점을 더하면 획이 그쪽으로 휩니다.

## 두 가지 월드

### 시장 마을

`fantasy_harbor`는 지형, path, 작은 prop, 마을 사람을 std에서 가져오고,
건물, 배, 잔교는 자기 팩에서 가져옵니다.

{{source-code:18}}

### 자체 팩을 가진 염전

`beacon_cove`는 만에서 소금물을 퍼 올려 길가의 염전에서 말립니다.
이 월드는 자기 팩 하나만 가져옵니다. std는 언어의 일부가 아니라 팩 모음입니다.

{{source-code:19}}

## 계획이 실패할 때

구조물은 몰래 빠지지 않습니다. 어느 블록이 들어가지 않는지 메시지가 알려 줍니다.

| 메시지                       | 해 볼 것                                                             |
| ---------------------------- | -------------------------------------------------------------------- |
| `plaza_unfit`                | plaza를 평평한 마른 땅으로 옮기거나 `tolerance`를 줍니다.            |
| `plaza_no_room`              | 메시지에 나온 값까지 `tolerance`를 늘리거나 `at`을 옮깁니다.         |
| `no_non_overlapping_lot`     | `count`를 줄이거나 `front`를 빼거나 zone을 넓힙니다.                 |
| `no_legal_route`             | 길의 양 끝을 옮깁니다. 가는 길이 너무 가파르거나 물에 잠겨 있습니다. |
| `world.no-room`              | `count`를 줄이거나 자리를 만듭니다. 배라면 물을 깊게 합니다.         |
| `world.unfit-hull`           | 배의 부분들을 잇고, 수면에 닿게 합니다.                              |
| `world.decoration-too-large` | 한 칸에 들어가는 prop을 씁니다.                                      |
| `world.no-front-port`        | 구조물에 문을 두고 그 앞에 땅을 만듭니다.                            |
| `world.unreachable-door`     | 문에서 나가는 보행로를 비우거나 문밖에 계단 한 칸을 둡니다.          |
| `world.missing-coverage`     | `eye_above`, `travel`, `projection_scale`을 적습니다.                |
| `world.coverage-too-small`   | 메시지가 가리키는 값을 늘립니다.                                     |
