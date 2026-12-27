# 아이템 스프라이트와 타일 만들기

작은 캔버스와 어두운 외곽선부터 시작하세요. 하이라이트를 추가하기 전에 원래 크기에서 실루엣을 확인합니다. 컴파일러는 선택한 램프의 색만 사용합니다.

## 스프라이트 빌드하기

기존 워크스페이스 밖에 다음 내용을 `gem.ashfox`로 저장하세요.

{{source-code:0}}

{{source-code:1}}

빌드 결과에 나온 출력 폴더에서 `gem.png`를 확인합니다. 세 번째 색을 바꾸면 몸체가, 다섯 번째 색을 바꾸면 가장 밝은 면이 달라집니다. 밝기가 증가하는 순서를 유지하세요.

## 빛 표현하기

면마다 기본색 하나를 사용합니다. 기본 외곽선은 가장 어두운 색을 씁니다. 어두운 배경에서도 윤곽이 보이도록 왼쪽 위 가장자리를 밝게 하세요. 천은 두세 개의 색 띠로 나누고 칼날은 한 마스크 안에 밝은 면, 어두운 면, 좁은 홈을 그립니다. [문법 레퍼런스](../language/sprites.md)에서 도형을 조합하고 안쪽 여백을 주는 방법을 확인하세요.

`docs/showcase/assets/sprites/`의 `seed_pouch.ashfox`, `wayfinder_dial.ashfox`, `stitched_panel.ashfox`를 살펴보세요. 패널의 네 방향 여백은 각각 36픽셀입니다. 반복되는 2D 그림에는 `profile = tile;`을 사용하고 `reed_mat.ashfox`의 3×3 반복을 확인하세요. `std/sprite/palette`의 공용 색상과 `std/sprite/item`의 마스크도 참고하세요.

## 픽셀 검토하기

CPU 검사 시트에는 그림, 실루엣 또는 타일 반복, 밝기, 실제 색상표가 표시됩니다. 보고된 첫 좌표를 확대해서 확인하세요. 검사 결과에는 사유별 개수와 첫 셀 위치가 나옵니다. 고립된 색, 대각선의 겹친 계단, 돌출부, 낮은 대비, 구도, 축소 시 사라지는 윤곽을 검토하세요. 그림이 비어 있거나, 보이는 셀의 RGB와 알파 조합이 면에 사용한 재질에 없거나, 색상 수 제한을 넘으면 출력에 실패합니다. `audit.spriteColorLimit`으로 보이는 RGBA 값의 개수를 제한하세요. 같은 색도 알파 바이트가 다르면 두 가지로 셉니다.

[관찰 제어](observe.md), [Minecraft 팩](minecraft-packs.md), [게임 에셋](game-assets.md)도 참고하세요.

## 부두 화면 실행하기

Node 의존성을 설치한 Ashfox 저장소 루트에서 시작합니다. 예제는 표준 창, 컨트롤, HUD, 지도와 글자를 게임 팩 하나로 빌드합니다. 설치할 때마다 `dist/source`, `dist/game`, `dist/sdk`를 다시 만들므로 원본 파일을 수정하세요.

```sh
node apps/cli/build.js
cd packages/library/assets/sprites/ui/example
node install.mjs ../../../../../../apps/cli/dist/ashfox.cjs
npx --no-install esbuild web.js --bundle --format=esm --outfile=dist/web.js
cp index.html dist/
python3 -m http.server 8080 --directory dist
```

Three.js 예제를 실행하려면 브라우저에서 로컬 서버의 8080번 포트로 접속하세요. Bevy는 다른 터미널에서 예제 디렉터리로 이동해 `cargo run --locked`를 실행합니다. `/?replay` 또는 `cargo run --locked -- --replay`로 `trace.json`에 기록된 8초간의 입력을 재생합니다. 입력 시점은 초당 24틱 단위이며 플레이어는 경과 시간(초)만큼 클립을 진행합니다.

게임에 적용하려면 최근접 필터를 쓰는 `game_assets` 팩을 내보내고 `ashfox build .ashfoxworkspace --sdk three,bevy`와 `ashfox check dist/build`를 차례로 실행합니다. 해당 내보내기의 `game-assets` 디렉터리 전체와 생성된 SDK를 설치합니다. `web.js`에서는 매니페스트 URL을 지정한 런타임에서 `loadSpriteAtlas()`를 호출하고 화면 메시를 장면에 추가합니다. `main.rs`에서는 Bevy 에셋 루트를 이 디렉터리로 지정하고 `AshfoxAssetsPlugin`을 추가한 다음 `manifest.json`을 `SpriteAtlas`로 불러옵니다. 화면 간에 아틀라스를 공유하고 게임을 종료할 때 화면, 텍스처와 핸들을 해제합니다.

### 입력 연결하기

- 마우스와 터치 좌표를 화면 픽셀 단위로 변환합니다. 누른 위치에 있는 컨트롤이 입력을 캡처하면 놓기와 취소도 같은 컨트롤로 보냅니다. 터치는 호버를 생략합니다. 슬라이더와 스크롤 막대를 끌어 값을 바꿉니다.
- 방향키나 컨트롤러의 방향 패드로 포커스를 옮깁니다. 값 조절 항목에서는 좌우로 값을 바꿉니다. Enter 또는 아래쪽 버튼으로 실행하고 Esc 또는 오른쪽 버튼으로 돌아갑니다. 반환된 동작을 한 번만 적용합니다. 바깥에서 놓거나 누르는 중에 비활성화하면 취소됩니다.
- 컨트롤은 상태를 따르며 처음 나타날 때 이미 해당 상태의 최종 모습입니다. 피해 숫자, 타격, 창 열기, 반짝임처럼 직접 발생시키는 효과는 클립을 명시적으로 호출해 재생합니다. 두 화면 파일의 `effects.play`와 `SpritePlayer::play`를 참고하세요. 창의 콘텐츠 마커가 도착하면 자식 요소를 표시합니다.
- M으로 동작 줄이기를 전환합니다. 모든 컨트롤에 `reducedMotion` 또는 `reduced_motion`으로 설정을 전달합니다. 일시적인 효과를 지우고 현재 값을 즉시 표시합니다. 게임의 재사용 대기 시간은 계속 흐릅니다.

### 테마 만들기

복사한 `controls/plate_button.ashfox`에서 `part art` 선언을 아래 독립 실행 예제의 재질과 파트로 교체합니다. 호버 테두리의 두 선에 차가운 색상표를 적용합니다. 기존 호스트가 글자를 배치하고 상태를 재생할 수 있도록 파트 이름, 앵커, 늘림 가이드, 입력 영역, 프레임 이름과 바인딩은 유지합니다.

{{source-code:3}}

팩을 다시 빌드하고 설치한 다음 두 배경에서 최소 크기와 가로로 넓은 배치를 확인합니다. 호스트는 최종 크기를 계산한 뒤 버튼 글자를 `art:content`에, 아이템 아이콘을 `surface:item`에 놓습니다.

레이블은 `std/sprite/ui/type`으로 조합합니다. 글자마다 이름을 붙이고 다음 글자를 앞 글자의 `advance` 앵커에 맞춥니다. 예를 들어 모듈을 `font`로 가져왔다면 `part t { use = font.upper_t_before_upper_o; }` 다음에 `part o { use = font.upper_o; relative = t.advance; }`를 씁니다. 글자 쌍 전용 파트가 있으면 사용하고 없으면 기본 글자를 씁니다. 단어 사이에는 다음 글자에 `at = font.metrics.space;`를 추가합니다. 숫자는 모두 다섯 픽셀씩 이동합니다. 설치 스크립트는 `ashfox library std show sprite/ui/type --json`으로 글자 쌍을 찾습니다. 두 호스트 모두 아틀라스 프레임에서 여백을 자른 글자 영역을 기준으로 가운데에 맞춥니다.
