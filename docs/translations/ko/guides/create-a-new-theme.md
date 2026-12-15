# 새 테마 만들기

케플러 중계 기지는 적갈색 분화구에 자리한 연구 기지입니다. 먼저 흙 색을 바꾸고
도로에서 관제실까지 따라가며 테마를 구성하는 방법을 살펴봅니다. 아래 경로는
모두 기지 폴더를 기준으로 합니다.

## 작업 사본 빌드하기

[쇼케이스 다운로드](/downloads/showcase.zip)에서 `outpost` 폴더를 추출하거나
저장소의 `docs/showcase/outpost`를 복사합니다. 상위 쇼케이스의 항목 목록을
그대로 유지하도록 사본에서 작업합니다. [CLI](install.md)와 Node.js 24 이상을
설치합니다.

사본에 숨김 파일인 `.ashfoxworkspace`가 있는지 확인합니다.
이 [워크스페이스](workspace.md)는 모델, 구조물, 월드를 GLB로 내보냅니다.

사본에서 다음 명령을 실행합니다. 접근 장면에서는 두 건물 사이의 활주로가,
단면도에서는 옥상 중계기 아래의 방이 보입니다.

```sh
npx --no-install ashfox check .ashfoxworkspace --json
npx --no-install ashfox build .ashfoxworkspace --json
npx --no-install ashfox render assets/worlds/kepler_relay.ashfox --view approach --output approach.png
npx --no-install ashfox render assets/structures/relay.ashfox --view cutaway --output cutaway.png
```

## 지형 바꾸기

`assets/module/lab/crust.ashfox`의 `regolith_ink.ramp`에 있는 세 색을
`[#183342, #347773, #9ccda8]`로 바꿉니다. 출력 파일 이름을 바꿔 접근 장면을
다시 렌더링합니다. 분지 바닥은 녹색으로 바뀌고 가파른 분화구 벽은 원래 표면을
유지합니다. `basin.ashfox`의 `ochre_basin`을 보면 이유를 알 수 있습니다.
표면 규칙은 순서대로 적용되며 마지막 규칙이 남은 모든 셀을 처리합니다.

`crater_garden`에 식물 다섯 종과 각각의 가중치를 지정합니다. 형태는 달라도 모두
`assets/sprites/flora/catalog.ashfox`에 등록한 64 × 64 스프라이트를 씁니다.
나무 실루엣을 바꾸려면 `assets/structures/trees/ion_spindle.ashfox`에서
가지를 편집합니다. 크기는 `basin.ashfox`의 수종별 범위 안에 맞춥니다.

## 정착지 연결하기

`assets/worlds/kepler_relay.ashfox`의 정착지는 `colony.zenith_colony`를
선택합니다. `assets/module/lab/colony.ashfox`에서 `launch_strip`을 열면
중앙 차로와 양쪽 보도가 보입니다. 차로가 중앙에 오도록 두 보도를 함께 넓힙니다.
`radio_ring`과 `fuel_stop` 키트는 각각 광장과 마당에 놓을 시설물을 요청합니다.

두 통근자는 조종사와 의무병 모델을 씁니다. 썰매에는 도색한 차체와 별도의 발광
조명이 있습니다. 테마의 `flock` 필드에서 `survey_drone`을 선택합니다.
측량 드론의 이름을 바꾸면 이 필드와 월드의 가져오기 선언도 새 모델 ID에
맞게 수정합니다.

## 방에 가구 배치하기

`crust.ashfox`의 블록 세 개로 기밀 외벽, 지붕 패널, 출입문을 만듭니다.
glTF용이므로 마인크래프트 매핑은 생략합니다. `assets/structures/relay.ashfox`에서
각 방의 `program`을 따라 `assets/module/lab/orbitals.ashfox`를 엽니다.
관제실에는 콘솔과 보관함이 배치됩니다. `pilot_station`은 콘솔 옆에 의자를
추가합니다. 회복실에는 침상, 충전탑, 산소통을 놓습니다.

의자를 옮기려면 배치 규칙의 `at` 값을 `beside`에서 `around`로 바꿉니다.
기준 가구를 찾는 쿼리는 콘솔의 특성 태그와 일치해야 합니다. 프로젝트를 검사하고
새 단면도에서 각 출입문으로부터 이동할 통로가 확보되는지 확인합니다.

## 대기와 소리 설정하기

월드는 `haze.ashfox`의 `CoralLight`를 사용합니다. 태양 고도를 바꾸면 활주로의
그림자가 움직입니다. `basin.ashfox`의 `red_gale` 날씨 레코드는 건조 기후의
바람과 안개를 설정합니다. `receiver.ashfox`에서는 생물 군계 태그 `ionized`가
`library/std/sound/orbit/power.ashfox`의 음원을 재생할 레이어를 활성화합니다.
수정 후 다시 빌드하고 결과에 표시된 내보내기 폴더에서 새 GLB와 월드 부속 파일을
확인합니다.
