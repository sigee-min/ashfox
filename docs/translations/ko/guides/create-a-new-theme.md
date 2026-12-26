# 새 테마 만들기

판타지 항구(Fantasy Harbor)는 돌 부두와 나무 선착장에서 계단식 지붕과 능선
스카이라인으로 이어지는 해안 항구 도시입니다. 먼저 항구 테마를 수정하고 부두,
돌길 골목, 등대가 선 곶을 살펴보겠습니다. 아래 경로는 모두 쇼케이스 폴더를
기준으로 합니다.

## 작업 사본 빌드하기

게시된 쇼케이스 카탈로그를 바꾸지 않도록 저장소의 `docs/showcase`를 복사해
독립된 사본에서 작업합니다. [CLI](install.md)와 Node.js 24 이상을 설치합니다.

숨김 파일인 `.ashfoxworkspace`가 포함되어 있는지 확인합니다. 이
[워크스페이스](workspace.md)는 모델, 구조물, 스프라이트, VFX, 사운드와 함께
`fantasy_harbor` 월드를 내보냅니다.

사본에서 다음 명령을 실행합니다. `harbor_panorama`는 만 전체와 계단식 지붕,
등대가 선 곶을 담고, `alley_night`는 비 오는 밤 돌길 골목과 등불을,
`dock_day`는 낮은 역광 태양 아래 벽돌 부두와 수면 반사를 보여 줍니다.

```sh
npx --no-install ashfox check .ashfoxworkspace --json
npx --no-install ashfox build .ashfoxworkspace --json
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view harbor_panorama --output harbor_panorama.png
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view alley_night --output alley_night.png
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view dock_day --output dock_day.png
```

## 지형과 스카이라인 바꾸기

`assets/module/harbor/landscape.ashfox`는 `harbor_coast` 지형을 선언합니다.
`base`, `relief`, `sea` 높이와 표면이 해안의 바탕을 정하고, `landform` 블록은
각자의 위치, 반지름, 높이 변화에 따라 `basin`이나 `ridge`를 더합니다. 이 값을
조정하면 만의 형태, 도시 뒤의 언덕, 원경 능선을 바꿀 수 있습니다. 지형 요소는
`(256m, 256m)` 지형을 기준으로 배치되어 있습니다.

## 도시와 부두 배치하기

`assets/worlds/fantasy_harbor.ashfox`가 도시를 배치합니다. `town` 구역 안에
`plaza` 광장과 이를 잇는 `path` 거리를 두고, `place`로 거리나 광장에 건물을
세우며, `populate`로 길을 따라 또는 구역 안에 등불, 화물, 나무, 사람을
배치합니다. 배는 별도의 구역에서 `support = water`를 사용하고, 선착장과 부두
난간은 `support = shore`를 사용합니다.

`assets/module/harbor/theme.ashfox`는 월드가 배치하는 건물, 소품, 주민을
정의합니다. `port_sailor` 주민은 어두워지면 등불을 들고, `harbor_gull`은 상공을
선회합니다. 모델 이름을 바꾸면 `theme.ashfox`의 가져오기 선언과 설계를 함께
수정합니다.

## 항구 건물 꾸미기

`assets/structures/harbor/`의 건물은 `harbor_inn.ashfox`, `chandler_hall.ashfox`,
`harbor_warehouse.ashfox`, `port_watchhall.ashfox`, 세 채의 연립 주택
(`red_rowhouse.ashfox`, `blue_rowhouse.ashfox`, `terra_house.ashfox`),
`harbor_lighthouse.ashfox`입니다.

건물의 `palette`나 `roof` 블록을 편집해 스카이라인 색감을 바꾼 뒤
`ashfox check`를 실행하고 새 `harbor_panorama` 장면을 렌더링해 지붕 중첩과
출입 동선을 확인합니다.

## 대기와 조명 설정하기

월드의 `look`은 `theme.ashfox`의 `sky` 설계에서 가져오며, 태양과 구름, 낮은
계곡 안개를 정합니다. 각 `preview` 블록은 월드 지오메트리를 복제하지 않고
`stage`, `weather`, `rain`, `wetness`를 재정의할 수 있습니다. 예를 들어
`alley_night`는 젖은 돌길과 등불 위에 굵은 비를, `dock_day`는 만을 가로지르는
낮은 맑은 역광을 그립니다. 수정 후 다시 빌드합니다. 월드는
`dist/worlds/fantasy_harbor` 아래에 게시되며, `current.json`이 가리키는 세대에
`scene.json`, 타일 팩, 모델, 텍스처가 들어 있습니다.
