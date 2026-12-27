# CLI 레퍼런스

[설치](install.md) 후 사용하는 프로젝트에서 `ashfox`를 실행합니다. 예제는 모두 `npx --no-install`로 설치된 로컬 실행 파일을 사용합니다.

| 명령                                                                                                                                                                                     | 입력                                                                                                                                                            | 결과                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--help` / `help`                                                                                                                                                                        | 없음                                                                                                                                                            | 사람이 읽는 명령 안내                                                                                                                                                                                              |
| `<command> --help` / `help <command>`                                                                                                                                                    | 명령 이름                                                                                                                                                       | 해당 명령의 사용법과 옵션 (종료 코드 0)                                                                                                                                                                            |
| `--version`                                                                                                                                                                              | 없음                                                                                                                                                            | 제품 버전                                                                                                                                                                                                          |
| `init <new-folder> [--json]`                                                                                                                                                             | 새 폴더                                                                                                                                                         | 오프라인 표준 스타터 (`assets/{models,sprites,sounds,structures,module}/`)                                                                                                                                         |
| `doctor [--json]`                                                                                                                                                                        | 없음                                                                                                                                                            | 실행 환경 준비 상태·기계 판독 계약                                                                                                                                                                                 |
| `check <input> [--json] [--no-cache] [--stdin] [--input-json] [--name <name>]`                                                                                                           | `.ashfox` 진입점, `.ashfoxworkspace`, `.ashfoxworkspace.mjs` 또는 빌드 디렉터리                                                                                 | 원본 검증·선언 검사·품질 감사 또는 빌드 무결성 검사                                                                                                                                                                |
| `render <input> [--view <name> ...] [--camera <preset>] [--camera-set key=value] [--look <preset>] [--quality <tier>] [--output <file-or-dir>] [--stdin] [--input-json] [--name <name>]` | `.ashfox` 원본 (`--stdin` / `--input-json` 지원)                                                                                                                | 선언된 `preview [name]` 블록에서 렌더링한 PNG·GIF 또는 `<view>.png` 디렉터리                                                                                                                                       |
| `world host <file> [--generation <digest>] [--epoch <n>] [--bytes <n>]` | 월드 원본 파일 | 표준 입력과 출력으로 블록 편집 준비 |
| `build <input> [--json] [--no-cache] [--strict] [--sdk three\|bevy] [--set <key=value>]`                                                                                                | `.ashfox` 진입점, `.ashfoxworkspace` 또는 `.ashfoxworkspace.mjs`                                                                                                | `outputs { ... }` 선언 또는 워크스페이스 출력, `<target>.hooks.json` 및 선택적 런타임 SDK·훅 스키마 빌드                                                                                                           |
| `dev <input> [--port 4173] [--no-open]`                                                                                                                                                  | `.ashfox` 진입점, `.ashfoxworkspace` 또는 `.ashfoxworkspace.mjs`                                                                                                | 감시 서버와 Three.js 뷰어 실행: 워크스페이스의 모든 진입점 선택(`?entry=package/entry`), 모델 클립·VFX·사운드 변형 재생, SSE 자동 새로고침과 클릭 검사. 저장할 때마다 바뀐 진입점만 서버 스레드 밖에서 다시 컴파일 |
| `library <command> [args] [--json]`                                                                                                                                                      | `list`, `[ns] search <query> [--domain <d>] [--kind <k>] [--limit <n>]`, `<ns> list [prefix]`, `<ns> show <module>`, `<ns> eject <module> [--to dir] [--force]` | 내장 표준 라이브러리(`std/*`) 검색·목록 조회·원문 확인·`assets/module/`로 꺼내기(eject)                                                                                                                            |
| `docs [topic] [--json]`                                                                                                                                                                  | 선택적 토픽(`agent`, `grammar`, `model`, `rig`, `surface`, `animation`, `vfx`, `sprite`, `sound`, `structure`, `world`, `hooks`, `sdk`)                         | 오프라인 문서 토픽 목록 또는 단일 원본 Markdown 출력                                                                                                                                                               |

`init`, `doctor`, `check`, `build`, `library`, `docs`는 `--json`으로 `ashfox-cli-result` JSON을 반환합니다(`check`·`build`는 항상 JSON, `library`·`docs`는 기본 텍스트 출력). 사람은 `help`, 에이전트는 `doctor --json`을 사용합니다. 출력·시점 정책은 `.ashfox` 선언(`outputs`, `preview`)이나 `.ashfoxworkspace`에 둡니다. `export`, `clean`, 자동 게임 설치 명령은 없습니다.

`ashfox library std show`와 `ashfox library std eject`에는 짧은 모듈 이름(`model/rig/biped`)이나
`list`, `search`, `catalog` 결과에 표시된 import 경로(`std/model/rig/biped`)를 그대로 사용할 수 있습니다.

## 첫 실행 명령

전체 도움말은 `ashfox -h`, 명령별 도움말은 `ashfox <command> -h`로 확인합니다. `ashfox init -h`는 파일을 만들지 않습니다. 이름이 `-h`인 프로젝트를 만들려면 `ashfox init ./-h`를 사용하세요.

안정 CLI에는 도움말·버전·환경 확인·오프라인 스타터 생성이 포함됩니다.

{{source-code:0}}

CLI를 설치한 저장소에서 실행합니다. `init`은 새 폴더에 표준 `assets/{models,sprites,sounds,structures,module}/` 원본, `.ashfoxworkspace.mjs`, 게임 어댑터 `assets.mjs`, 루트 `build/`를 제외하는 `.gitignore`, 원본을 LF로 유지하는 `.gitattributes`를 만듭니다. 컴파일러는 해시와 파싱 전에 CRLF·CR 줄 끝을 LF로 읽으므로 Windows와 Unix 체크아웃이 같은 해시를 만듭니다. 상대 import는 모든 OS에서 디스크 파일 이름의 대소문자와 정확히 같아야 합니다. 부모 폴더는 있어야 합니다. 빈 폴더를 포함한 기존 폴더·파일·심볼릭 링크를 거부하며 기존 프로젝트를 병합·수정하지 않습니다. npm 패키지를 설치하거나 네트워크에 접속하지 않습니다. 쓰기 실패 시 새 불완전 폴더를 제거합니다. `init --json`은 디렉터리와 파일 목록을 보고합니다. `My Game`처럼 폴더 이름에 공백이 있으면 출력된 Build·Integration 명령의 경로를 따옴표와 함께 복사하세요. 기본 오류는 stderr의 읽기 쉬운 문장이고 `doctor`·`init --json`의 성공·실패는 stdout의 프로젝트 응답 형식입니다.

`doctor`는 CLI·Node 버전, 내장 OGG 지원 상태, Chrome 실행 가능 여부를 보고합니다. 선택 도구 누락은 실패 종료가 아닙니다. `doctor --json`도 프로젝트 파일을 만들지 않습니다. 환경 검사이므로 실제 파이프라인은 캡처·OGG 빌드로 검증하세요. 명시한 실행 경로가 자동 탐색보다 우선합니다.

## 원본 하나 빌드하기

{{source-code:1}}

상위 `.ashfoxworkspace` 또는 `.ashfoxworkspace.mjs`가 있으면 전체 프로젝트를 빌드합니다. 진입점 하나를 선택해도 프로젝트 검사를 우회하지 않습니다. 탐색은 가장 가까운 Git 루트나 파일시스템 루트에서 멈추며 잘못된 설정은 무시하지 않고 실패합니다. 상위 워크스페이스가 없는 독립 원본은 진입점·상대 import·`"std/..."` 표준 라이브러리 의존성을 읽고, `outputs { ... }` 선언(기본값: 모델 GLB, 스프라이트 PNG, 사운드 WAV, 구조물 `.nbt`+`.glb`)을 빌드하여 진입점 기준 `dist/<entry-id>/build`·`dist/<entry-id>/exports`에 씁니다. 모듈은 빌드 진입점이 아닙니다.

## 프로젝트 빌드하기

{{source-code:2}}

`check <build-dir>`에는 export 디렉터리가 아닌 실제 `build.directory`를 사용합니다. 워크스페이스 `check`는 선언된 소스와 표준 디렉터리 배치(`assets/{models,sprites,sounds,structures,vfx,worlds,module}/`)를 함께 검증합니다. `check`는 OGG 인코딩을 실행하거나 대상 전달을 인증하지 않습니다. 출력 제약·파일 충돌·인코딩은 `build`로 확인하세요.

`check`와 `render`에서 `--stdin`이나 `libraries`가 없는 JSON 소스는 외부 라이브러리를 사용하지 않습니다. std를 가져오려면 `--input-json`으로 `{"source":"...","libraries":[{"name":"std"}]}`를 전달하세요. 별칭은 워크스페이스와 같은 `as` 필드로 지정합니다. 메모리 소스는 주변 워크스페이스를 탐색하지 않습니다. JSON의 `file`은 해당 파일의 워크스페이스를 사용하며 `libraries`와 함께 지정할 수 없습니다.

## 응답 읽기

프로젝트 응답에는 `format: ashfox-cli-result`, `version: 1`, `command`, `ok`, `diagnostics`, `result`가 있습니다. 실패 시 `result`는 `null`이며 진단의 `code`와 `message`를 읽습니다. 일부만 쓰였거나 비어 있는 stdout 파일을 성공으로 취급하지 마세요.

성공한 빌드는 `requestKey`, `bundleHash`, `bundlePath`, `catalogPath`, `exports: [{id, directory}]`를 제공합니다. 경로는 현재 머신의 실제 절대 경로이며 카탈로그 파일 경로는 `bundlePath` 기준 상대 경로입니다.

성공한 빌드에도 `severity: "warning"` 진단이 있을 수 있습니다. 예를 들어 export 대상이 표시된 출력 검증 결과(`cube.fully_occluded`, `format.texture_missing`)나 큐 연결 경고입니다. `--json` 없이 실행하면 stderr에도 출력됩니다. 다른 큐브를 둘러싼 큐브는 모든 면이 완전히 불투명한 텍셀을 샘플링할 때만 내부 큐브에 `cube.fully_occluded` 경고를 발생시킬 수 있습니다. `--strict`를 주면 경고를 품질 게이트 실패로 취급해 출력을 게시하기 전에 종료 코드 3(`cli.strict`)으로 끝나며, 각 경고는 오류로 보고됩니다.

| 종료 코드 | 의미                                  |
| --------- | ------------------------------------- |
| 0         | 성공                                  |
| 1         | 원본·컴파일러·선언된 빌드 검증 실패   |
| 2         | 잘못된 인자·설정                      |
| 3         | I/O·인코더·내부·대상 출력·무결성 실패 |
| 4         | 다른 작업이 출력 잠금 소유            |
| 130       | 취소                                  |

0이 아니면 실패로 처리하고 진단에서 해결 방법을 찾으세요. 무작정 재시도하기보다 [문제 해결](troubleshooting.md)을 확인합니다.

## 실행 제한

export와 팩 연결에는 고정 개수 상한이 없습니다.

컴파일 워커의 제한은 120초와 V8 힙 256 MiB이며 전체 프로세스 메모리 제한은 아닙니다. 소스는 512개 파일·8 MiB, 탐색은 20,000개 항목, 설정은 256 KiB입니다. 팩마다 압축 전 최대 8,192개 파일·256 MiB를 허용합니다. 애니메이션 GIF 렌더링은 최대 300프레임·1억 렌더 픽셀로 제한됩니다.

SIGINT·SIGTERM은 진행 작업을 취소하고 이전 선택 빌드를 보존합니다. 취소 도착 시 마지막 동기 발행이 이미 끝났을 수 있습니다. 완료된 성공 발행은 롤백하지 않습니다.

## 미디어 뷰 렌더링

3D 월드에서는 `--camera portrait_subject`로 카메라를 선택하세요. `fov`, `focus`, `ev`를 설정하려면 필드마다 `--camera-set key=value`를 지정합니다. 카메라 사용 예시는 [렌더링과 확인](observe.md)을 참고하세요.

3D 뷰에서는 `--look <preset>`으로 조명 프리셋을, `--quality <tier>`로 렌더링 품질(`ultra`, `high`, `balanced`, `mobile`)을 지정합니다. 각 옵션은 이번 렌더링에서만 해당 `preview` 필드의 값을 덮어씁니다. 옵션과 `preview` 모두에서 품질을 지정하지 않으면 `high`가 적용됩니다. 예를 들어 `ashfox render fox.ashfox --look golden_hour --quality balanced --output fox.png` 명령을 실행하세요.

Three.js 월드 지형에서 `balanced`, `high`, `ultra` 등급은 모서리 하이라이트, 연결된 테두리, 접촉면의 풍화 효과를 표시합니다. `mobile` 등급에서는 이 효과를 생략합니다.

`render`는 단일 `.ashfox` 소스(파일, `--stdin`, `--input-json`)를 받아 소스에 선언된 `preview <name> { ... }` 뷰를 `--view <name>`으로 선택합니다. 생략하면 `preview default`를 사용하고, 해당 선언이 없으면 내장 기본값을 사용합니다. 렌더링 결과는 원시 바이트로 stdout이나 새 `--output <file>`에 쓰고, 오류는 JSON으로 stderr에 씁니다. 월드 소스에서는 중복되지 않은 `--view <name>`을 여러 번 지정해 한 번에 여러 뷰를 렌더링할 수 있으며, 이 경우 `--output <dir>`가 필수이고 디렉터리에 뷰별 `<view>.png` 파일을 씁니다(기존 파일은 덮어쓰지 않음). 선택한 PNG 파일이 이미 있으면 첫 번째 뷰를 렌더링하기 전에 해당 경로를 오류로 표시합니다.
알 수 없는 `--view` 이름을 지정하면 선언된 뷰 목록을 표시하고 비슷한 이름을 제안합니다.
선언 필드와 메모리 입력 예제, 헤드리스 Chrome 옵션은 [렌더링과 확인](observe.md)을 참고하세요.

| 명령     | 출력                               | 오류 채널             |
| -------- | ---------------------------------- | --------------------- |
| `check`  | JSON (`ashfox-cli-result`)         | JSON 진단 또는 stderr |
| `render` | PNG 또는 GIF(`kind = gif;`) 바이트 | stderr JSON           |
| `build`  | 불변 번들 + 선언된 출력            | stdout JSON           |

`render`는 `--json`과 `--gif`, `--cutaway` 같은 에셋별 플래그를 거부합니다. 파이프로 전달하거나 코드에서 stdout 바이트를 캡처할 때는 `--output`을 생략하세요. 바이너리 데이터를 stdout으로 TTY에 직접 출력할 수는 없습니다. [렌더링과 확인](observe.md)을 참고하세요.

번들 영수증과 해시를 검증하려면 내보내기 디렉터리가 아닌 `build.directory`를 `check`에 전달합니다. 번들 JSON 메타데이터는 BOM 없는 정규 UTF-8이어야 합니다. 잘못된 UTF-8은 `output.integrity`로 실패하며, 직접 작성한 U+FFFD 대체 문자를 포함한 정상 유니코드는 보존됩니다.

## 코드형 프로젝트 설정

`check`·`build`는 `.ashfoxworkspace.mjs`와 소스 빌드의 상위 탐색을 지원합니다. 신뢰된 Node ESM을 기존 버전 1 계약으로 평가합니다. 새 `init <new-folder>`는 표준 `assets/{models,sprites,sounds,structures,module}/`, 이 설정, 게임 어댑터, 루트 `build/`용 `.gitignore`, `.gitattributes`를 만듭니다. 평가 제한, 출력 식별자, JSON 설정 이전을 포함한 [전체 컨벤션](repository-layout.md)을 참고하세요.

## 설정 재정의 (`--set` 및 `ASHFOX_*`)

`build`는 반복 가능한 `--set <path=value>` 재정의와 아래에 등록된 `ASHFOX_*` 설정 환경 변수를 지원합니다(잘못된 값은 종료 코드 `2`로 즉시 실패). 각 경로는 값을 받는 최하위 설정 키를 지정해야 하며 `world.floraDensity`처럼 중첩된 경로도 가능합니다. 같은 키를 여러 번 지정하면 마지막 값이 적용됩니다. 우선순위는 `기본값 < .ashfoxworkspace settings < ASHFOX_* 환경 변수 < --set`이며 개별 에셋 원본의 명시적 선언이 주입된 설정보다 우선합니다.

<!-- prettier-ignore -->
| 환경 변수 | `--set` 경로 | 허용 값 |
| --- | --- | --- |
| `ASHFOX_BLOCKS_MAX_COLORS` | `blocks.maxColors` | `integer in [2, 32]` |
| `ASHFOX_BLOCKS_NOISE_STRENGTH` | `blocks.noiseStrength` | `number in [0, 1]` |
| `ASHFOX_BLOCKS_GROUND_CONTRAST_MAX` | `blocks.groundContrastMax` | `number in [0.02, 0.5]` |
| `ASHFOX_BLOCKS_NORMAL_STRENGTH` | `blocks.normalStrength` | `number in [0, 4]` |
| `ASHFOX_WATER_FLOW_SPEED` | `water.flowSpeed` | `number in [0, 10]` |
| `ASHFOX_WATER_CLARITY` | `water.clarity` | `number in [0, 1]` |
| `ASHFOX_WATER_WAVE_AMPLITUDE` | `water.waveAmplitude` | `number in [0, 3]` |
| `ASHFOX_WATER_REFRACTION` | `water.refraction` | `number in [0, 2]` |
| `ASHFOX_WATER_FOAM_STRENGTH` | `water.foamStrength` | `number in [0, 2]` |
| `ASHFOX_WATER_CAUSTICS_STRENGTH` | `water.causticsStrength` | `number in [0, 2]` |
| `ASHFOX_WATER_GOD_RAY_STRENGTH` | `water.godRayStrength` | `number in [0, 2]` |
| `ASHFOX_WATER_UNDERWATER_CLARITY` | `water.underwaterClarity` | `number in [0, 1]` |
| `ASHFOX_AUDIT_SPRITE_COLOR_LIMIT` | `audit.spriteColorLimit` | `integer in [1, 512]` |
| `ASHFOX_WORLD_FLORA_DENSITY` | `world.floraDensity` | `number in [0, 2]` |

`integer`는 정수, `number`는 수를 뜻하며 각 수치 범위는 양 끝값을 포함합니다.

`water.*` 값을 명시하면 모든 수역의 해당 필드를 덮어쓰며, `water.flowSpeed`는 프리셋 유속에 곱하는 계수입니다. 명시하지 않은 값은 프리셋을 그대로 둡니다. `world.floraDensity`는 팩의 지면 식물 배치 확률에 곱하며 최대 1입니다. 개수, 간격, 나무는 바꾸지 않습니다.

{{source-code:3}}

## 로컬 블록 편집

작성한 월드 하나에 호스트 하나를 열고 여러 명령에 같은 프로세스를 사용합니다.
컴파일러는 워크스페이스를 읽고 격자, 배치 원본, 타일 축약 정보와 확정한 변경 사항을
메모리에 보관합니다. 프로젝트 파일을 바꾸거나 게임 팩에 원본을 넣지 않습니다.
프로세스 연결과 플레이어 권한 검사는 애플리케이션이 담당합니다.

```sh
npx --no-install ashfox world host assets/worlds/village.ashfox --epoch 1
```

Node에서는 같은 작업을 직접 호출할 수 있습니다. 다음 예시는 로드한 Three.js 월드와
권한 검사, 절대 블록 좌표를 사용합니다.

```js
const { openBlockHost } = require('@ashfox/cli');
const host = await openBlockHost(file, {
  expectedGeneration: world.revision.baseDigest,
  epoch: world.revision.generation,
});
try {
  const command = { expected: world.revision, commandId: 'cut-1',
    changes: [{ action: 'break', cell: [x, y, z], material: 'bricks' }] };
  const product = await host.prepare(command);
  const publish = await world.prepareBlocks(command, product, authority);
  const result = publish(); // 시뮬레이션 경계에서 한 번만 호출합니다.
  if ('failure' in result) host.discard(command, 'rejected');
  else host.confirm(result);
} finally {
  host.close();
}
```

길 찾기 예제에서는 블록 변경을 반영한 직후 같은 고정 스텝에서 경로를 조회하거나 이동하기 전에 `navigation.advance(world.spatial, 0)`을 호출하세요. 변경된 공간의 이전 경로가 무효화됩니다.

편집 전에 초기 월드와 인덱스 해시가 플레이어와 일치하는지 확인하세요.
`--generation`(`expectedGeneration`)으로 계산한 인덱스 해시를 검증합니다.
`--epoch`(`epoch`, 기본값 1)은 플레이어 세션의 세대 번호입니다.
`--bytes`(`bytes`, 기본값 67108864)는 바이너리 결과와 지역 오버레이의 용량 상한입니다.
명령마다 고유 ID와 현재 리비전 전체, 서로 다른 정수 좌표의 비어 있지 않은 변경 목록이 필요합니다.
제거할 때는 현재 재료를 지정하고 배치할 때는 빈 셀을 사용합니다.

시작 응답 하나를 읽은 뒤 요청마다 순서대로 응답 하나를 읽습니다. 요청은 LF 전까지
최대 1 MiB인 UTF-8 JSON 객체 한 줄입니다. 응답은 LF 포함 최대 16 MiB의 JSON 헤더와
바로 뒤따르는 정확히 `bytes`바이트의 원시 데이터입니다. 헤더에는 `ok`, `state`, `bytes`가
있고 실패 시 `error`, 준비 성공 시 `product`가 있습니다. 각 `completed[].bytes`와
`placements[].files[]`의 `{offset,length}`는 데이터 블록 안의 위치와 길이입니다.
모든 값이 음수가 아닌 안전한 정수이고 총량이 예산 이내이며 각 범위가 총량 이내인지
확인하세요. 길이가 양수인 범위를 정렬하면 빈틈이나 중복 없이 블록 전체를 덮어야 합니다.
각 범위를 Uint8Array 또는 `Vec<u8>`로 읽습니다. 브리지는 이 바이트를 변경 없이 SDK에 전달합니다.
빈 범위는 SDK의 재사용 표시입니다.
Bevy에서는 camelCase 필드를 `BlockProduct`에 매핑하고 `BlockTransaction`을 준비한 뒤 결과를 확인합니다.

| 요청 | 동작 |
| --- | --- |
| `{"op":"state"}` | `status`, 확정된 `revision`과 대기 중인 `pending` 명령을 읽습니다. Node에서는 `host.state`를 사용합니다. |
| `{"op":"prepare","command":…}` | 후보 하나를 준비합니다. 전송만으로 리비전이 바뀌지 않습니다. |
| `{"op":"confirm","receipt":{"command":…,"revision":…}}` | 일치하는 플레이어 성공 결과를 한 번만 확정합니다. |
| `{"op":"discard","command":…,"reason":"rejected"}` | 거부가 확실하면 버립니다. 적용을 중단한 뒤에만 `cancelled`를 사용합니다. |
| `{"op":"discard","command":…,"reason":"uncertain"}` | 적용 여부가 불분명하면 편집을 차단합니다. |
| `{"op":"resynchronise","receipt":{"command":…,"revision":…}}` | 검증한 플레이어 명령과 확정 리비전으로 상태를 맞춥니다. |
| `{"op":"close"}` | 마지막 상태를 반환하고 자원을 해제합니다. |

잘못된 ID, 오래된 리비전, 중복 확인은 상태를 바꾸지 않습니다. 답을 잃으면 먼저 상태를 읽으세요.
진행 중인 적용을 막고 플레이어가 확정한 명령과 티켓을 검증한 뒤 동기화합니다. 이전 리비전은
적용하지 않았음이 확실할 때만 유효합니다. 불확실한 명령을 반복하지 마세요. 결과를 확인할 수
없거나 준비 중 EOF, 중단, 파이프 단절이 발생하면 불확실한 상태로 취급합니다. 같은 불변 원본과
플레이어가 검증한 저장본에서 새 호스트와 격리된 플레이어를 엽니다. [SDK 저장 콜백](sdk.md)에서
논리적 제거와 배치 묶음을 차례로 준비하고 확정한 다음 복원한 세션으로 교체합니다. 과거 효과를
재생하거나 저장 시점 번호를 런타임 세대로 사용하지 마세요.

잘못된 요청에는 오류와 현재 상태를 반환합니다. 프레임 형식 또는 시작 오류는 stderr에 기록하고
종료합니다. 컴파일을 취소하려면 `prepare`의 두 번째 인수에 AbortSignal을 전달하거나 프로세스를
종료합니다. stdout은 바이너리로 읽으세요.
