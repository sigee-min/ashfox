# 문제 해결

프로젝트·확인 명령(`init --json`, `doctor --json`, `check`, `build`, `library`, `docs`)은 JSON 응답의 `diagnostics[].code`, `message`, 그리고 해결 힌트(`ashfox docs <topic>`, `ashfox library std list`)를 반환합니다. 단일 에셋 미디어 명령(`render`)은 stderr로 JSON 오류를 반환합니다. 종료 코드가 0이 아니면 새 빌드를 성공한 결과로 사용하면 안 됩니다. 발행 실패 시 이전 선택 빌드는 보존합니다.

| 증상·코드                              | 조치                                                                                                                                                                              |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.arguments`                        | `init`, `doctor`, `build`는 `--json`을 지원(`build`는 `--sdk` 포함). `check`, `render`, `dev`, `library`, `docs` 옵션은 [CLI 레퍼런스](cli.md)와 [렌더링과 확인](observe.md) 참고 |
| `workspace.config`                     | 표시된 필드 수정. 루트는 필수 package·build·export와 선택 `packs`를 갖는 정확한 버전 1 설정이며 알 수 없는 필드는 실패                                                            |
| 예상하지 않은 에셋 빌드                | check·build는 상위 `.ashfoxworkspace`의 전체 프로젝트 선택. 독립 관찰·export는 명시 입력만 선택. 파일을 명시하거나 독립 진입점을 설정 범위 밖에 배치                              |
| 누락·미등록 원본이나 모듈              | 선택된 원본과 도달 가능한 모듈 등록, include·ignore·상대 import 수정                                                                                                              |
| `source.import` / `source.cycle`       | 모듈 경로와 순환 수정. 독립 import는 진입점 디렉터리를 벗어날 수 없음                                                                                                             |
| `source.symlink` / `source.path`       | 일반 파일과 정규화된 상대 경로 사용. 심볼릭 링크·상위 이동 거부                                                                                                                   |
| `source.changed`                       | 컴파일 중 소스 변경. 편집을 마치고 새 빌드 시작                                                                                                                                   |
| `pack.source` / 알 수 없는 사운드 변형 | 호환되는 기존 export와 실제 변형 ID 참조. 원본의 `variants` 확인                                                                                                                  |
| `pack.collision`                       | 같은 파일을 내는 연결 또는 파일·폴더 충돌. ID·경로를 구분하거나 중복 제거                                                                                                         |
| `audio.encoder`                        | 내장 WebAssembly Vorbis 인코딩·디코딩 실패. 입력 WAV 확인 또는 패키지 설치 재빌드                                                                                                 |
| `audio.clipping`                       | 원본 피크 상한을 낮추고 재빌드. OGG는 WAV 피크를 넘을 수 있음                                                                                                                     |
| `audio.timeout` / `build.timeout`      | 작업 축소 또는 멈춘 인코더 조사. 생성 영수증을 편집해 제한을 늘리지 말 것                                                                                                         |
| 쓰기 충돌 / 종료 4                     | 다른 작업 대기. 독립 작업은 겹치지 않는 대상 사용                                                                                                                                 |
| 소유하지 않은 대상                     | 새 빈 출력 폴더 선택. 관련 없는 기존 내용은 덮어쓰지 않음                                                                                                                         |
| `output.integrity`                     | 생성 파일 누락·변경·추가. 새 소유 대상에 재빌드하고 손상을 숨기려고 해시를 고치지 말 것                                                                                           |
| 출력이 오래되어 보임                   | 시각상 최신 폴더가 아닌 반환된 불변 디렉터리 또는 `current.json` 사용                                                                                                             |

## 소스 진단 읽기

`ashfox check --json`과 `ashfox build --json`은 서로 독립적인 오류를 파일당 최대 20개까지 한 번에 보고합니다. `location.file`, `line`, `column`으로 오류가 발생한 토큰을 찾으세요. 줄과 열은 1부터 셉니다. 범위의 오프셋은 0부터 시작하며 UTF-16 코드 단위로 셉니다. 끝 위치는 범위에 포함하지 않습니다.

필드 이름에 오타가 있으면 `actual`에 입력한 이름이, `expected.fields`에 허용된 이름이, `suggestions`에 가장 비슷한 이름이 표시됩니다. `docs` 명령이 있으면 해당 문서를 열 수 있습니다. 제안만 있으면 직접 검토하세요. `fix`가 있으면 `fix.span` 범위만 `fix.replacement`로 바꾸세요. 각 원본 파일에서 오프셋이 큰 순서대로 수정한 후 `check`를 다시 실행하세요. 삭제된 문법은 여전히 오류로 처리됩니다.

## 모델 대상이 에셋을 거부하는 경우

`check`는 원본을, `build`는 대상 포맷도 검증합니다. Java block은 애니메이션을 거부하고 액터 대상에는 제작용 idle 클립이 필요합니다. 일반 GLB 장면은 정적일 수 있습니다. 대상 오류를 읽고 미지원 기능이 자동 제거될 것이라 가정하지 마세요. [출력 선택](choose-a-format.md)을 참고하세요.

## 임포트 결과가 이상한 경우

- **GLB 로드 실패:** Godot의 기본 에디터 임포터는 `KHR_mesh_quantization`과 `EXT_meshopt_compression`을 요구하는 표준 월드 청크를 거부합니다. 청크 GLB를 에디터 `.glb` 씬으로 임포트하지 말고, 변경되지 않은 원본 청크 GLB를 생성된 Godot SDK 임포터를 통해 런타임에 로드하세요(스크립트와 셰이더는 계속 임포트되도록 원본 청크 GLB는 `.gdignore` 파일이 있는 디렉터리 아래에 배치합니다). [Godot 4에서 양자화된 Meshopt 월드 청크 로드하기](#load-quantized-meshopt-world-chunks-in-godot-4)를 참고하세요.
- **모델 크기 오류:** 원본 치수와 임포터 단위 변환을 확인하세요. `unitsPerMeter`는 추가 크기가 이미 적용된 결과가 아닌 힌트이며 한 번 적용합니다.
- **흐린 스프라이트:** 엔진에서 필터와 단위당 픽셀 설정을 적용하세요.
- **Minecraft 이미지 누락:** namespace·아이템 ID·아이템 정의 형태·팩 포맷 메타데이터를 확인하세요. 메타데이터만으로 새 아이템을 등록하지 않습니다.
- **소리 누락:** 실제 OGG·WAV 경로와 변형·이벤트 매핑을 확인하세요. 생성 정의가 게임 동작에 자동 연결되지는 않습니다.

## Godot 4에서 양자화된 Meshopt 월드 청크 로드하기

Ashfox는 `KHR_mesh_quantization`, `EXT_meshopt_compression`(`filter: "NONE"`인 `ATTRIBUTES` v0 및 `TRIANGLES` v1), `KHR_texture_transform`을 사용하는 표준 월드 청크를 출력합니다. 청크 `.glb` 파일을 스캔되는 리소스 디렉터리에 두면 Godot 4의 기본 에디터 임포터가 이러한 필수 확장을 거부합니다.

1. **원본 청크 GLB를 Godot 에디터 임포터에서 제외:** 스트리밍되는 청크 `.glb` 파일은 빈 `.gdignore` 파일이 있는 디렉터리에 저장하세요(생성된 `.gd` 및 `.gdshader` 파일은 계속 정상적으로 임포트합니다).
2. **생성된 SDK를 통해 런타임에 임포트:** `AshfoxRuntime.AshfoxWorldChunkImport.import_glb(bytes, base_dir)` 또는 `AshfoxRuntime.AshfoxWorldChunkImport.import_glb_file(path, base_dir)`를 호출하고 `result["ok"]`를 확인한 뒤, `result["node"]`와 변경되지 않은 `bytes`를 `world.register_chunk(cx, cz, node, nav_bin, height_bin, sub_bin, bytes, gi_bin)`에 전달하세요.
3. **지원 모드와 바인딩:** 부호 있는/부호 없는 양자화 속성 `5120`/`5121`/`5122`/`5123` 및 부동소수점 `5126` 속성, `EXT_meshopt_compression` v0 `ATTRIBUTES` 및 v1 `TRIANGLES` 스트림(`filter: "NONE"`), `SCALAR` `5121`/`5123`/`5125` 인덱스를 사용하는 `TRIANGLES` 프리미티브, 정규화된 법선·접선, `TEXCOORD_0` 및 `TEXCOORD_1`(wet/wind UV2 포함), 정점 색상, 노드 TRS/행렬 변환, `extras` 메타데이터, 내장 또는 안전한 상대 경로 텍스처를 가진 PBR 머티리얼 이름을 디코딩합니다. 기존 `AshfoxWorldBatch` 사이드카 리더는 원본 바이트를 변경 없이 계속 읽습니다. 지형 머티리얼은 SDK의 `uv_scale` 셰이더 유니폼을 위해 원본 `TEXCOORD_0` 값을 유지합니다.
4. **실패 동작:** 손상된 컨테이너, 잘리거나 손상된 Meshopt 스트림, 유효하지 않거나 범위를 벗어나거나 삼각형이 아닌 인덱스, 순환 노드 그래프, 누락된 `POSITION`, 유한하지 않은 변환·속성, 지원되지 않는 `extensionsRequired`·Meshopt 모드·필터가 발견되면 씬을 게시하기 전에 부분적으로 생성된 노드를 해제하고 `{"ok": false, "node": null, "error": "<reason>"}`을 반환하여 fail-closed 방식으로 실패합니다.

## 중단된 쓰기 작업 복구

각 출력의 `.writer/owner.json`을 확인하세요. 기록된 프로세스가 종료된 것을 확인한 뒤 버려진 `.writer` 디렉터리를 제거합니다. 실행 중인 작업의 잠금은 제거하지 마세요. 다시 `build`하면 기존 불변 결과를 검증한 뒤 사용합니다. 확실하지 않다면 새 출력 디렉터리를 선택하세요.

## 재현 가능한 문제 보고

CLI 명령, 진단 JSON, 컴파일러·Node 버전, 관련 원본·설정을 포함합니다. 대상 엔진·임포터와 정확히 실패한 에셋 ID를 알려주세요. 자격 증명과 관련 없는 프로젝트 파일은 제외합니다.

렌더링 실패는 `ASHFOX_CHROME_PATH`, 알 수 없는 클립·노드·변형 ID, [렌더링과 확인](observe.md)의 미디어 제한을 확인합니다. `render` 오류는 stderr로 보내 stdout에 오류 텍스트가 섞이지 않습니다.
