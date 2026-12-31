# Ashfox 스킬

UTF-8 `.ashfox` 파일을 `ashfox 1`로 시작하고 최상위 단위를 하나만 두세요. 삭제된 표기는 오류입니다. 소스는 `assets/{models,sprites,vfx,sounds,structures,worlds,module}/`에, 출력은 `build/`에 둡니다. 설치된 CLI를 기준으로 삼아 문법을 추측하거나 상용구를 복사하지 말고 `ashfox docs`와 `ashfox library`에서 확인하세요.

`ashfox skills show ashfox`로 이 가이드를 읽고 `ashfox skills`로 지원 클라이언트를 확인하세요. 요청받을 때만 설치하세요.

## CLI 명령

{{source-code:0}}

## 작업 규칙

1. 먼저 `ashfox doctor`를 실행하세요. CLI가 없다면 [설치 안내](../../guides/install.md)를 따르세요.
2. 문법은 `ashfox docs schema --card <kind>`와 같은 종류의 완전한 예제를 함께 보세요. `ashfox docs schema --json`으로 선언을 나열하고 `ashfox docs schema <name> --json`으로 필드와 컴파일되는 예제를 읽으세요. 이어서 `ashfox docs grammar`와 `ashfox docs <topic>`을 확인하세요.
3. 리그, 팔레트, 재질, 시각 효과, 인테리어나 훅 스키마는 `import "std/..."`로 재사용하세요.
4. `ashfox check <input> --json`을 실행하세요. 파일별로 겹치지 않는 `fix.replacement`를 `fix.span` 오프셋 내림차순으로 적용하세요. 필드명, 선택지와 단위는 `expected`를 확인하세요. 매번 다시 검사하고 두 번 수정해도 오류가 남으면 선언을 확인하세요. 완료를 알리기 전에 `ashfox render` 뷰나 `ashfox dev`, 빌드한 오디오와 `ashfox build` 출력을 검토하세요.
5. 오른손 좌표계에서 전방은 북쪽(-Z)입니다. +X 회전은 -Z 부분을 올리고 +Z 부분을 내립니다. 매달린 -Y 부품은 앞으로, +Y 몸통이나 머리는 뒤로 기웁니다. -X는 반대입니다. -Y 팔이나 다리에서 +Z 롤은 -X 손을 안쪽으로, -Z 롤은 바깥쪽으로 움직입니다. `mirror = x`면 +X 쪽 부호가 바뀝니다. 회전하는 막대의 양 끝을 최소 `0.25u`씩 겹쳐 코사인에 따른 길이 감소를 보완하세요. 대칭 `layer`에는 `mirror = antiphase;` 또는 `mirror = sync;`를 명시하세요. 생략하면 양쪽 트랙이 독립적입니다.
6. 효과음은 저음과 몸체(35–250 Hz, `material`, `brown` 노이즈, `eq`), 중음(250 Hz–1.5 kHz, 1–3 kHz의 과도한 공명 억제), 어택(2.5–6 kHz, `lowpass`나 `eq`로 날카로운 피크 억제), 공기감(6–12 kHz, 12 kHz 위 노이즈 억제)의 균형을 맞추세요. 강한 `drive`, `fm`, `granular`와 `whoosh`에는 저역 통과 필터나 EQ를 적용하세요. `thickness >= 0.12` 또는 저음 레이어로 `spectral_cleanliness`를 통과하세요.
7. 열리는 상자는 바닥을 낮추고 벽 네 개와 테두리로 빈 공간을 만드세요. 단일 `cube hull`로 내부를 막지 마세요.
8. 평면 디테일은 큐브 `patch`의 로컬 픽셀과 표면 팔레트로 그리세요. 같은 크기의 변형을 만들고 동작의 `expression` 블록에서 패치 이름을 연결하세요. 돌출된 부분에만 별도 상자를 쓰세요.
9. 손에 드는 도구와 무기는 원점이 손바닥 중심이자 손잡이 내부에 있어야 합니다. 날이나 총구는 -Z를 향하고 +Y는 위, +X는 오른쪽입니다. 몸체의 손바닥 상자마다 `grasp = true;`를 표시해 `main_hand`(`right_hand`의 `weapon` 자식)와 `off_hand`가 손바닥 중심에 놓이게 합니다. `relative = true`인 무기 관절 키를 넣고 모든 키프레임에서 전방을 향하며(`dir.z <= +0.20`) 손, 팔, 몸통과 머리를 침범하지 않는지 `handheld_grip_alignment`로 검사하세요.
10. `seat_*` 앵커, `SeatMount` 소켓 또는 `role = door`가 있는 차량은 바닥, 격벽, 기둥, 지붕으로 빈 실내를 만드세요. 좌석 위 다리와 머리 공간은 `seat_cavity_clearance`로 확인하세요. 문 경첩을 차체 앞쪽 모서리(`x = ±half_width, z = front_edge`)에 두어 문이 닫힐 때 면이 맞고 열릴 때 차체나 펜더와 겹치지 않게 하세요. `door_hinge_flush`로 검사하세요.
11. 리그 모델의 `settings`에 `crowd = true;`를 넣고 필요하면 `crowd_fps = 30;`(1–120)을 지정하세요. 강체 모델의 3×4 Bone Animation Texture가 `<name>.bat.bin`, `<name>.bat.json`과 `manifest.json`에 기록됩니다. SDK의 `createCrowd()`에서 사용하며 생략한 모델에는 데이터가 추가되지 않습니다.
12. 월드는 `assets/worlds/*.ashfox`에 작성하세요. `terrain` 프리셋과 크기, 마을의 `zone`, `plaza`, `path`, 건물의 `place`, 소품과 캐릭터의 `populate`, `look`, `audio`, `preview` 카메라를 지정하세요. 팩은 `std/world/` 또는 상대 모듈에서 가져옵니다. `ashfox build`는 Three.js와 Bevy 0.20.1 SDK의 `loadWorld()`가 읽을 월드를 `dist/worlds/<id>/`에 만듭니다.
