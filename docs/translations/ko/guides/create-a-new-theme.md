# 새 테마 만들기

판타지 항구(Fantasy Harbor)는 돌 부두와 나무 선착장에서 계단식 지붕과 능선
스카이라인으로 이어지는 해안 항구 도시입니다. 먼저 항구 테마를 수정하고 부두,
돌길 골목, 방파제 등대를 살펴보겠습니다. 아래 경로는 모두 쇼케이스 폴더를
기준으로 합니다.

## 작업 사본 빌드하기

게시된 쇼케이스 카탈로그를 바꾸지 않도록 저장소의 `docs/showcase`를 복사해
독립된 사본에서 작업합니다. [CLI](install.md)와 Node.js 24 이상을 설치합니다.

숨김 파일인 `.ashfoxworkspace`가 포함되어 있는지 확인합니다. 이
[워크스페이스](workspace.md)는 모델, 구조물, 스프라이트, VFX, 사운드와 함께
`fantasy_harbor` 월드를 내보냅니다.

사본에서 다음 명령을 실행합니다. `harbor_panorama`는 만 전체와 계단식 지붕,
방파제 등대를 담고, `alley_night`는 비 오는 밤 돌길 골목과 등불을,
`dock_day`는 낮은 역광 태양 아래 벽돌 부두와 수면 반사를 보여 줍니다.

```sh
npx --no-install ashfox check .ashfoxworkspace --json
npx --no-install ashfox build .ashfoxworkspace --json
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view harbor_panorama --output harbor_panorama.png
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view alley_night --output alley_night.png
npx --no-install ashfox render assets/worlds/fantasy_harbor.ashfox --view dock_day --output dock_day.png
```

## 지형과 스카이라인 바꾸기

`assets/worlds/fantasy_harbor.ashfox`의 `region harbor_headland`,
`region north_ridge`, `region breakwater_isle` 블록을 조정하면 만의 형태와
계단식 언덕, 원경 산 능선 실루엣을 바꿀 수 있습니다. `coastal_woods` 산포는
가져온 수종(`english_oak`, `norway_spruce`, `scots_pine`, `harbor_orchard_tree`,
`harbor_blossom_maple`)에서 `wild_tree`로 나무를 고르며 정착지, 도로, 수면, 절벽을
자동으로 피합니다.

## 정착지와 부두 연결하기

`assets/worlds/fantasy_harbor.ashfox`의 `harbor_town` 정착지는
`assets/module/harbor/theme.ashfox`의 `harbor.HarborTheme`을 선택합니다.
`plan = hillside`, `center = market_square`, `dressing = high`와 해안 구역을
사용해 물가를 따라 돌 부두와 나무 선착장이 자동으로 배치됩니다.

`assets/module/harbor/theme.ashfox`에서 정착지 규모, 돌길 도로 단면, 창문 발광
비율, 주민 구성을 조정할 수 있습니다. `port_sailor` 주민은 항구 거리를 걸으며
해 질 녘에 등불을 들고 다니고, `harbor_gull`은 상공을 선회합니다. 모델 이름을
바꾸면 테마 설계와 `fantasy_harbor.ashfox`의 상대 가져오기 선언을 함께
수정합니다.

## 항구 건물 꾸미기

도시는 `assets/structures/harbor/` 아래 다섯 개의 해안 구조물
(`harbor_inn.ashfox`, `chandler_hall.ashfox`, `red_rowhouse.ashfox`,
`blue_rowhouse.ashfox`, `terra_house.ashfox`)을 조합합니다. 각 건물은 석재
기단, 벽돌 또는 회반죽 외벽, 돌출 처마, 창틀, 발코니, 난간, 매달린 등불과
붉은색·파란색·테라코타 지붕을 갖춥니다.

건물의 `palette`나 `roof` 블록을 편집해 스카이라인 색감을 바꾼 뒤
`ashfox check`를 실행하고 새 `harbor_panorama` 장면을 렌더링해 지붕 중첩과
출입 동선을 확인합니다.

## 대기와 조명 설정하기

월드의 `look` 블록은 체적 구름과 낮은 계곡 안개를 곁들인 `golden_hour`를
기본값으로 사용합니다. 각 `preview` 블록은 월드 지오메트리를 복제하지 않고
`stage`, `weather`, `rain`, `wetness`를 재정의할 수 있습니다. 예를 들어
`alley_night`는 젖은 돌길과 등불 위에 굵은 비를, `dock_day`는 만을 가로지르는
낮은 맑은 역광을 그립니다. 수정 후 다시 빌드하고 `dist/worlds/fantasy_harbor`
아래 내보낸 월드 매니페스트와 청크 부속 파일을 확인합니다.
