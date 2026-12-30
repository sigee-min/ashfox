# 모델 애니메이션

“호기심 있게 둘러보기, 천천히 날개 펴기, 짧은 인사를 추가하고 발은 고정해라”처럼 동작이 전달할 의미를 에이전트에게 알려주세요. 각각 선택할 수 있도록 이름 있는 클립을 요청합니다.

`check`로 동작 이름을 찾고, 포즈(`clip = "NAME"; time = SECONDS;`)나 전체 주기(`kind = gif; clip = "NAME";`)를 `preview` 블록에 선언한 뒤 `render --view <name>`으로 확인합니다. 예를 들면 다음과 같습니다.

{{source-code:0}}

아래는 에이전트가 작성할 원본을 설명합니다. **조각 예제**는 기존 파일 안에 넣는 코드이며 완전한 시작 예제는 문서 끝에 연결되어 있습니다.

## 먼저 관절 배치하기

skeleton 바인딩은 **부모 관절 좌표계의 `parent_origin`**을 사용합니다. 루트는 모델 좌표입니다. 회전하지 않은 몸통이 `(0u, 13u, 0u)`, 어깨의 모델 위치가 `(6.5u, 19.5u, 0u)`라면 `parent_origin = (6.5u, 6.5u, 0u)`입니다. 부모는 자식과 함께 이 오프셋을 회전·반사합니다. 과거 속성 `origin`은 추측하지 않고 거부합니다. 무기는 리그에서 손 관절 아래에 두고 원점을 손잡이에 놓으세요. 전체 동작으로 회전 방향·손 접촉·발 고정을 확인합니다.

## motion 만들기

움직이는 관절의 rig contract를 대상으로 motion을 선언합니다. 사용하는 모든 채널(`position`, `rotation`, `scale`)을 rig가 허용해야 하며, 선택적으로 `limits`, `chain`, `ik_limb`, `anchor` 메타데이터를 선언할 수 있습니다.

**조각 예제 — motion 선언 하나:**

{{source-code:1}}

대기 자세가 필요한 모델은 반복 동작에 `purpose = rest;`를 선언하세요. 대기 자세에서 그립 정렬도 검사하려면 `aim_rest`를 사용하세요.

`duration`은 양수, `fps`는 정수 1–240입니다. 재사용 리그 동작은 기본적으로 정지 공간 기준 상대(`rest_relative = true`)입니다. 키 시간은 길이 안에 있고 엄격히 증가해야 합니다.

### 위치·회전·크기 트랙

대상은 `<관절>.position`, `<관절>.rotation` 또는 `<관절>.scale` 형식을 사용합니다.

**조각 예제 — 회전과 크기:**

{{source-code:2}}

회전은 도 단위 세 값(`vec3<degree>`), 위치는 모델 공간 오프셋(`vec3<unit>`), 크기는 양수 ratio 세 값(`vec3<ratio>`)이며 대상 관절의 `channels`에 해당 채널이 있어야 합니다.

키마다 보간(`linear`, `step`, `smooth`, `ease_in`, `ease_out`, `ease_in_out`, `cubic`, `snap`, `anticipate`, `overshoot`, `bounce`, `elastic`, `catmullrom`)을 명시합니다. 보간 단어는 값 뒤, 세미콜론 앞에 놓이며 회전 트랙은 쿼터니언 네이티브 SLERP로 베이크됩니다.

곡선 인수는 순서대로 지정하는 비율 값입니다. `anticipate(0.35)`와 `overshoot(1.4)`에는 강도를 하나씩 지정할 수 있습니다. 강도를 생략하면 `anticipate`는 `0.35`, `overshoot`은 `0.25`를 사용합니다. `cubic(0.25, 0.1, 0.25, 1)`의 인수는 두 제어점의 좌표이며 순서는 `x1, y1, x2, y2`입니다. 뒤쪽 인수를 생략하면 예시의 기본값을 사용합니다. 나머지 곡선은 인수를 받지 않습니다.

모든 내보내기 대상은 같은 키를 읽습니다. 트랙의 첫 키 이전에는 관절이 그 키의 값을 유지합니다. 시작과 끝 값이 같은 `smooth` 위치·스케일 반복 트랙은 첫 키 이전이나 마지막 키 이후에 유지 구간이 있으면 속도 0으로 그 구간에 진입하고 벗어나며, 키가 전체 길이를 채우는 닫힌 반복 트랙은 순환 접선을 유지합니다. 축별 변화가 `120deg` 이상인 회전 트랙이나 보간 방식이 섞인 트랙은 프레임 단위로 샘플링되어 glTF, Bedrock, GeckoLib, 미리보기가 모두 선언한 오일러 회전 방향을 따릅니다. 모든 키가 `step`인 트랙은 다시 샘플링하지 않습니다. Bedrock은 `step` 키를 `pre`/`post` 값으로 정확히 인코딩합니다. Minecraft 내보내기는 숫자 키와 Molang 키가 섞인 회전 트랙, 그리고 너무 짧아 `0.5deg` 이내로 따라갈 수 없는 선형 회전 구간을 거부합니다.

Bedrock과 GeckoLib로 내보낼 때 키가 많은 숫자형 선형 트랙에는 키가 더 많이 남을 수 있습니다. Ashfox는 트랙마다 단순화에 들이는 작업량을 제한하고, 보간 오차가 허용 범위 안에 있는지 끝까지 확인하지 못한 구간의 키는 그대로 유지합니다. 이 경우 남은 키의 시점이 바뀌지 않도록 트랙의 원래 키 시간을 사용합니다.

#### 회전 부호 규칙 (오른손 좌표계, `forward = north (-Z)`)

Ashfox는 **`+X` 오른쪽**, **`+Y` 위**, **`-Z` 북쪽(앞)**(`+Z` 뒤)의 오른손 좌표계를 사용합니다. 오른손 엄지를 양의 축 방향으로 향하게 하면 양의 회전 방향을 알 수 있습니다.

- **`+X` 회전 (엄지 오른쪽)**: `-Z` 전방 부위를 **위(`+Y`)**로, 아래로 늘어진 `-Y` 팔다리를 **앞(`-Z`)**으로, 위를 향한 `+Y` 몸통·목을 **뒤(`+Z`)**로 기울입니다.
- **`-X` 회전**: 위를 향한 `+Y` 몸통·목을 **앞(`-Z`, 숙임/돌진)**으로, `-Z` 전방 부위를 **아래(`-Y`)**로, 아래로 늘어진 `-Y` 팔다리를 **뒤(`+Z`)**로 기울입니다.
- **`+Y` / `-Y` 요 (엄지 위)**: `+Y`는 `-Z` 전방 부위를 왼쪽(위에서 보아 반시계 방향)으로, `-Y`는 오른쪽으로 돌립니다.
- **`+Z` / `-Z` 롤 (엄지 뒤)**: `+Z`는 `+X`를 `+Y` 쪽으로(왼쪽으로 기울어 `+X` 측이 들림), `-Z`는 `-X`를 `+Y` 쪽으로(오른쪽으로 기울어 `-X` 측이 들림) 회전합니다.

대칭 미러링은 `layer` 블록에 `mirror = antiphase;` 또는 `mirror = sync;` (`mirrorMode`)를 명시할 때만 적용되며, 생략하면 반대쪽 사지를 자동 미러링하지 않고 단일 사지 애니메이션을 독립적으로 유지합니다. `360deg` / `720deg` 같은 연속 다회전 스핀도 선언한 오일러 감김 방향을 따라 매끄럽게 보간됩니다.

## 절차적 파동, IK, 보조 물리, 전투 및 큐

`motion` 본문에서 고수준 애니메이션 블록을 함께 조합할 수 있습니다.

{{source-code:3}}

`wave`를 정의하려면 `breath(...)`, `flap(...)`, `simplex(...)` 중 하나를 호출해야 합니다. 호출 결과에 배율을 나타내는 식을 곱할 수 있습니다. 숫자나 산술식만으로는 파동을 정의할 수 없습니다.

`ik <limb>`는 리그의 `ik_limb` 하나를 IK 계산에 참여시킵니다. `foot_lock` 구간은 `0s..duration` 안의 클립 초 단위이며, 구간 밖에서는 작성한 다리 회전을 그대로 유지합니다. `layer`는 `mode = base | override | additive;`, `weight`(`0..1`), `mask = [관절, ...]`(리그 관절), `mirror = antiphase | sync;`를 받으며, `base`와 `override` 레이어는 자신이 애니메이션하는 관절 채널만 대체합니다. 레이어마다 보행 유형을 한 번만 선언하세요. 헤더(`layer walk : biped_walk { ... }`), 블록(`gait biped_walk { ... }`), 대입문(`gait = biped_walk;`) 중 하나를 사용하세요. `gait` 레이어는 `pelvis`, `torso`, `thigh_l`, `shin_l`, `thigh_r`, `shin_r`, `arm_l`, `arm_r`로 역할을 리그 관절에 연결하고(`= none`이면 끔), `foot_l` / `foot_r`로 발을 리그 `ik_limb`에 연결합니다. 큐 시간은 클립 안에 있어야 하고 `시작..끝` 범위는 순서대로여야 합니다. 이름 있는 `pose` / `at <t> pose <name>` 키, 표정 스왑 `expression <slot> { at 0.00s = neutral; at 1.45s..1.49s = shut via (lowered, half, slit) close 0.084s reopen 0.156s stagger 0.009s; }` (큐브 `patch`와 결합해 추가 드로우 콜 없이 베이크), 전투 타이밍 연산(`squash`, `smear`, `hitstop`, `recoil`), 그리고 `gltf.animations[i].extras.ashfoxCues`로 출력되는 타임라인 `cue`(`sound`, `vfx`, `event`)를 활용할 수 있습니다. Bedrock과 GeckoLib 출력은 `sound`와 `vfx` 큐를 `sound_effects`와 `particle_effects`로 내보내며, `event` 큐와 담을 수 없는 큐 앵커는 출력 조정으로 보고합니다.

모션을 `ambient`에 연결하면 각 인스턴스가 서로 다른 위상에서 패치 트랙을 자동 재생합니다. 명시적으로 재생한 클립이 슬롯을 사용하는 동안에는 해당 클립의 변형이 우선합니다. 그동안에도 기본 모션의 시간은 흐르며 이후 현재 위상부터 다시 표시합니다. 자동 전환을 끄려면 바인딩을 생략하세요. `std/model/face/expressions`에는 `biped_rest`, 더 잦게 깜박이는 `biped_rest_lively`, `quadruped_rest`처럼 표준 리그마다 쉬는 동안의 깜박임이 있습니다. 간격을 바꾸려면 직접 작성한 모션을 연결하세요.

눈 깜박임을 만들 때는 같은 크기의 변형마다 동공 위치를 고정하고 위 눈꺼풀을 한 줄씩 내려 마지막에 가는 선으로 닫습니다. `std/model/face/expressions`를 `lids`로 가져와 `lids.QuickLids.close`와 `lids.QuickLids.reopen`을 사용하거나 더 느린 `SoftLids`를 선택합니다. `std/model/face/portrait`는 사람의 얼굴을 머리 표면에 그리고, `std/model/face/creature`는 젤리, 새, 포유류, 사냥개, 말, 드레이크, 절지동물의 눈을 제공합니다. 두 모듈 모두 머리 크기와 그림 위치, 팔레트를 지정할 수 있습니다.

`via` 뒤에는 눈을 감는 순서대로 중간 표정을 나열하세요. 지정한 시간 구간은 눈을 완전히 감고 있는 동안입니다. 구간 시작보다 `close`초 먼저 눈을 감기 시작하고 구간이 끝나면 역순으로 눈을 떠서 `reopen`초 뒤에 완전히 엽니다. 이때 코사인 곡선으로 속도를 조절합니다. `close`와 `reopen`은 양수여야 합니다. 패치이 한 쌍이면 0 이상의 `stagger` 값으로 두 번째 패치의 동작을 늦출 수 있습니다. 정면 패치에는 `0s`를 사용하세요. 지연 시간을 포함한 전체 동작이 클립 안에 들어가고 다른 항목과 겹치지 않아야 합니다. 반복 재생의 끝과 시작이 이어지는 지점 앞뒤에는 눈을 뜨고 있는 시간을 두세요. 눈을 완전히 감는 구간 사이의 간격을 달리하면 불규칙하게 깜박입니다. `via`를 생략하면 표정이 즉시 바뀝니다. [도마뱀이 눈을 두 번 깜박이는 예시](../showcase/assets/models/climbing_gecko.ashfox)를 참고하세요.

한 모션에서 같은 슬롯의 모든 `at` 항목은 하나의 `expression` 블록에 작성하세요. 시간 범위가 겹치지 않아도 같은 슬롯의 블록을 두 번 선언하면 컴파일에 실패합니다.

작성한 `step` 전환은 다음 키가 일반 베이크 샘플 사이에 있더라도 정확한 다음 키 시점까지 이전 값을 유지합니다. `antiphase` 미러도 주기가 감기는 양쪽에서 같은 키 타이밍을 사용합니다. `hitstop`은 모든 관절에서 작성한 포즈를 고정하며, 고정과 흔들림 전환은 우연속 타이밍(경계 시점부터 새 상태가 시작됨)을 따릅니다. 대상 포맷은 자체 타임스탬프 및 보간 정밀도 한계를 가질 수 있습니다. glTF는 유지된 키 시간이 Float32에서 충돌하면 값 변화를 누락하거나 잘못된 시간 접근자를 출력하는 대신 STEP 샘플러의 내보내기를 거부합니다.

### 조준, 반응과 양손 장비

리그에 `mask sight { joints = (mount, barrel); priority = 2; weight = 0.5; mode = additive; }`를 정의하세요.
마스크는 우선순위가 낮은 순서로 적용하고 동점이면 ID 순으로 처리합니다. 기본 `override`는 현재 자세에서 샘플로 보간합니다. `additive`는 바인드 자세 기준 변화량을 더합니다.
`profile march : biped_walk { stride = 4u; }`를 리그에 선언하고 `layer steps : march {}`로 사용하세요. `reference_length`는 보폭과 들림의 기준 다리 길이입니다.
`skeleton Scout : Walker from Standard`는 같은 리그의 기준 골격과 관절 간격을 비교합니다.

회전 채널이 있는 관절에 0보다 크고 1 이하인 `aim_weight`와 `look_weight`를 각각 지정할 수 있습니다. 피치와 요 범위는 0을 포함해야 합니다. 각 가중치를 독립적으로 정규화하고 조준 후 남은 범위에 시선을 적용합니다. 롤은 유지합니다.

전신 동작은 허용할 실시간 채널을 지정하며 종료 동작은 모든 채널을 차단합니다. 조준 후 반응을 ID 순으로 적용합니다. 대상 관절마다 고정된 로컬 기준 자세와 0~1 가중치를 사용합니다.
부모 좌표계의 샘플과 기준 위치 차이에 가중치를 곱해 더합니다. 기준 회전의 역에
샘플 회전을 곱한 최단 회전을 가중치만큼 현재 회전 오른쪽에 곱하고 정규화합니다.
크기는 유지하며 중단한 동작의 영향은 즉시 제거합니다.

부츠나 소매처럼 스켈레톤에 바인딩한 착용물을 따로 내보낼 때는 `profile = prop;`을 지정하고 형상을 발, 아래팔, 가슴 등 움직임을 따를 관절에 바인딩합니다. 전체 스켈레톤을 유지하고 쓰지 않는 손잡이 소켓은 비워 둡니다. 손잡이 앵커나 이동 클립은 필요하지 않습니다. 주 손잡이 앵커는 손에 드는 아이템을 뜻하므로 방어구 부품 메타데이터와 함께 선언할 수 없습니다. 착용물과 무기를 함께 내보낼 때는 무기만 전방 검사에 쓰이도록 무기를 손에 든 물체의 관절에 바인딩하거나 손잡이 소켓에 연결합니다.

장비는 `main_hand` 또는 `off_hand`에, 방어구는 `armor_shoulder_l`, `armor_shoulder_r`,
`armor_back`, `armor_waist`에 연결합니다. `muzzle`, `cast_point` 같은 효과 소켓과
보조 손 목표는 장비 슬롯에서 제외됩니다. `std/model/prop/weapon`의 `TwoHandRig`에는
`SpearSkeleton`, `GreatswordSkeleton`, `StaffSkeleton`, `BowStringSkeleton`,
`RifleSkeleton`을 쓸 수 있습니다. 활시위는 `support.position`으로 움직입니다.
`hands = 2;`인 무기에는 `role = support;`인 소켓이 하나 필요합니다. 각 손잡이에는 세 관절의 `chain`과 보조 소켓을 가리키는 `assist`를 지정합니다.

동작에 `cue 0.1s..0.8s event "hold" as grip_window;`를 작성하세요.
지정한 구간들의 합집합에서만 잡고, 구간이 없으면 동작 내내 잡습니다. 동작을
중단하면 다음 동작을 평가하기 전에 해당 그립을 해제합니다. 이미 사용 중인 손은
그대로 둡니다. 마지막에 그립 좌표계의 무기 자세를 따라 빈 팔을 풉니다. 손목 소켓
오프셋을 포함한 두 분절 길이의 차와 합 사이로 거리를 제한합니다. 관절 한계 때문에
풀 수 없으면 샘플 자세를 유지합니다. 소켓과 콜백에는 최종 월드 변환을 사용합니다.
호스트가 장비와 동작 시계를 관리합니다. 실시간 제어는 클립에 굽지 않습니다.

### 게임플레이 큐

모션 안에서 `cue 0.2s..0.4s event "blade" at weapon_tip as hit_window id strike { power = 3; }`처럼 작성합니다. 따옴표 안의 이름은 채널입니다. 선택 사항인 `id`는 클립 안에서 고유해야 하며 생략하면 종류, 의미, 이름, 앵커가 같은 큐 안에서만 순서를 셉니다. 페이로드에는 숫자, 문자열, 불리언을 쓸 수 있습니다.

`grip_window`, `hit_window`, `cancel_window`, `i_frame`은 시작을 포함하고 끝을 제외하는 비어 있지 않은 구간입니다. 반복 경계에서 구간을 나누세요. `projectile_release`, `reload_insert`, `impact`, `hitstop`은 시점 하나를 받습니다. 일반 이벤트는 구간도 받습니다. 예를 들어 `cue 0.4s event "bolt" as reload_insert;`는 삽입 시점을 알리고, 인벤토리는 호스트가 갱신합니다. 보행 솔버는 착지마다 발 정보와 선택한 소리를 담은 `footstep`을 한 번 보냅니다. `sound`와 `vfx`는 리소스 이름을 지정하고 각각 `sound_cue`와 `vfx_trigger`를 보냅니다.

각 경계의 `phase`는 0부터 1까지이며 `ashfoxDurationSeconds`를 곱하면 초가 됩니다. 같은 시점에는 닫기, 열기, 단일 이벤트 순으로 각 그룹 안에서 선언 순서를 따릅니다. 시작 시 0을 한 번 처리하고 이전 위치를 제외한 현재 위치까지의 모든 경계를 처리합니다. 반복 시 1을 마친 뒤 다음 0에 진입합니다. 정지 상태에서는 반복하지 않습니다. Three.js의 `actor.seekLayer('base', seconds)`와 Bevy의 `seek_layer`는 과거 이벤트를 재생하지 않고 구간 상태를 맞춥니다. 중단 시 열린 구간을 `interrupt` 사유로 닫습니다. 페이드 중에는 새 클립만 큐를 보냅니다. 재생 속도는 양수여야 합니다.

Three.js에서는 `actor.play('strike')` 전에 `actor.onCue('*', callback)`을 등록하세요. Bevy에서는 `AshfoxAnimationCue`를 관찰하세요. `instance`, `generation`, `cue.clip`, `cue.cycle`, `eventId`, `cue.edge`로 각 전달을 식별합니다. 피해와 취소는 호스트가 결정합니다.

### Three.js 캐릭터의 레이어 조합

BipedRig 캐릭터에 `walk = locomotion.biped_walk`와 `draw = bow.biped_bow_draw`를 선택하고
BowStringSkeleton을 쓰는 `bow` 아이템을 빌드에 포함하세요. `move`는 로컬 변위를 한 번 적용하며
`dt`는 초 단위 경과 시간입니다.

```ts
await actor.equip('off_hand', 'bow');
actor.play('walk', { layer: 'base', travel: { mode: 'extract', consume: move } });
actor.play('draw', { layer: 'upper' });
actor.setAim(10, 3, -5, 0);
actor.setReaction('hit', [{
  joint: 'chest',
  sample: { rotation: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.2) },
}], 0.5);
runtime.update(dt, camera);
```

프레임마다 `runtime.update`를 한 번 호출하세요. 장착한 아이템을 먼저 갱신한 뒤 보조 팔이
움직인 소켓을 따라갑니다. 변위 버퍼는 재사용하므로 보관할 값은 `consume` 안에서 복사하세요.
`event.cue.phase`는 정규화한 통과 시점이고 `event.worldPosition`과 `event.worldQuaternion`은
전달 시점의 앵커 위치와 회전입니다. 콜백에서 동작을 교체하면 남은 전달을 취소하고 열린 구간을 닫습니다.

리그의 마스크에 따라 트랙을 고르고 `mask`로 더 좁힐 수 있습니다. 조준에는 좌우각, 상하각,
시선 좌우각과 상하각을 도 단위로 넘깁니다. 반응 샘플에는 로컬 단위 쿼터니언과 선택 사항인
미터 단위 로컬 위치를 씁니다. 바인드 자세 대신 쓸 기준은 `sample`에 나란히 `reference`로 지정하세요.
`actor.setReactionWeight('hit', strength)`로 피격과 반동 강도를 각각 0에서 1 사이로 조절합니다.
`actor.stopLayer('upper')`는 동작을 취소하고 실시간 제어를 초기화합니다.

`actor.play('strike', { owner: { priority: 2, allow: ['reaction:hit', 'grip'] } })`처럼 전신 동작을 재생하면
목록에 없는 제어를 중지합니다. 우선순위가 낮은 요청은 `null`을 반환하고 종료 동작은 모든 제어를 막습니다.
`actor.stopLayer('full')`로 전신 동작의 제어권을 해제하세요.

### 캐릭터 이동

발이 닿는 구간을 기준으로 제자리 자세와 애니메이션 부가 정보의 `ashfoxTravel` 곡선을 함께 굽습니다.
키는 0~1의 위상, 로컬 미터 좌표(Y축이 위), 부호 있는 라디안 회전각을 사용합니다.
곡선에는 관절별 접지 구간, 초기 진행 축, 초당 미터 단위의 평균 속도와 한 주기의 변환도 담깁니다.
골반의 상하 움직임은 자세에 남습니다.

재생할 때 이동 방식을 하나만 고릅니다. Three.js에서 게임이 직접 이동한다면
`actor.play('walk', { layer: 'full', travel: { mode: 'host', distanceMeters: () => distance } })`를
사용하세요. 매 틱 실제 이동 거리를 넘기고 막혔을 때는 0을 넘깁니다. 기준 속도는
`actor.getLayerState('full').travel?.speed`로 확인합니다. 시간에 맞춰 비행할 때는 거리 콜백을 생략하세요.

변위를 추출하려면 `actor.play('walk', { layer: 'full', travel: { mode: 'extract', consume: move } })`를
호출하세요. `move({ translation, radians })`에서 이전 방향에 맞춰 변위를 회전하고 충돌 처리 결과를 한 번만 적용합니다.
현재 이동을 담당하는 full 또는 base 레이어의 새 클립만 변위를 보냅니다. 상체 레이어나 이동 근거가 없는 클립은 추출할 수 없습니다.
탐색과 클립 교체는 추가 변위를 만들지 않습니다. 순간 이동은 실제 보행 거리에서 빼고 새 위치에서 이어 가세요.

Bevy에서는 `ashfoxTravel`을 `ashfox_bevy::animation::TravelCurve`로 읽고 이동 레이어의 시계에 맞춰
`curve.delta(previous_phase, crossed_cycles, current_phase)`를 호출합니다. 한 번만 재생하면 위상을 1에서 멈춥니다.
탐색, 순간 이동, 중단, 담당 레이어 전환 시 이전 위치를 초기화하세요. 충돌은 게임에서 처리합니다.

보행 이외의 동작에는 `travel` 식 하나를 지정합니다.

- `flight((0,0,0,0,0), (0.5,0,3u,-5u,0), (1,0,0,-10u,15deg))`는 (위상, X, Y, Z, 회전각) 절대 키입니다.
  원점에서 시작해 접지 중에는 일정하게 유지하세요. 추출한 이동을 관절 트랙에 다시 넣지 마세요.
- `patch(root,4u,2u,90deg,(0.25,0.75,4u,0))`는 관절 중심 직사각형의 너비, 깊이와 접선 축의 회전각을 지정합니다.
  각 구간은 시작, 끝과 회전된 두 축을 따른 부호 있는 총 미끄럼 거리입니다. 0이면 고정합니다.
  `residualMeters`는 한 베이크 단계에서 남은 수평 오차의 최댓값입니다.
- `chain_wave(tail_chain,1.5,35deg,1,false,(tail_base,0,1,1),(tail_mid,0,1,1))`는
  기본 체인 길이에 대한 파장, 굽힘 각도, 방향(1 또는 -1), 밑동 고정 여부를 지정합니다.
  각 하중은 관절, 시작, 끝, 가중치입니다. 움직이는 체인의 회전각을 구하려면 주기 내내 서로 다른 접점이 필요합니다.

## 반복과 길이 설정하기

허용되는 반복값 세 가지 중 선택합니다.

| 원본 값              | 재생 동작                       |
| -------------------- | ------------------------------- |
| `once`               | 길이 끝까지 재생 후 정지        |
| `loop`               | 처음으로 돌아가 반복            |
| `hold_on_last_frame` | 끝까지 재생 후 마지막 포즈 유지 |

첫·마지막 키를 의도적으로 정하세요. 반복 idle은 시작·끝 포즈를 맞추면 연결이 자연스럽습니다.

## 동작 할당과 선택

여러 에셋이 공유할 motion은 재사용 모듈에 선언하고 별칭으로 import합니다. 에셋 조립에서 각 동작을 명시적으로 할당하세요.

**조각 예제 — 여러 동작 가져오기와 할당:**

{{source-code:4}}

왼쪽의 액션 이름은 고유해야 합니다. `feed = animation.dip`을 추가하면 `feed`와 `dip`이 트랙 하나를 공유합니다. motion마다 목적을 선언하고 skeleton과 component의 rig를 그대로 사용하세요. `walk: stride = animation.step`처럼 목적을 지정하면 바인딩과 일치하는지 검사합니다.

액션 이름으로 `preview` 블록(`kind = gif; clip = "NAME";` 또는 `clip = "NAME"; time = SECONDS;`)을 선언해 `render --view <name>`으로 재생하세요.

## 표준 동작 세트 재생하기

표준 라이브러리의 모델을 내보낸 뒤 `motions` 목록의 동작 이름을 액터의 `play` 메서드에 전달하세요. 예를 들어 `std/asset/actor/duelist`는 `attack_light`를 `onehand_melee.slash`에 연결합니다. 미리보기에서도 같은 동작 이름을 사용합니다. 소리, 효과, 이벤트 이름은 모션에서 따로 정의합니다.

| `std/asset/` 아래의 표준 모델                                        | 재생할 동작                                                                                           |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `actor/trail_scout`                                                  | `walk`, `run`, `crouch_walk`, `jump`, `point_command`, `war_cry`                                      |
| `actor/vanguard`                                                     | `spawn`, `hit_light`, `death_front`, `death_back`, `getup`, `victory`                                 |
| `actor/duelist`, `actor/lancer`                                      | 결투사는 `attack_light`와 `shield_bash`를, 창병은 `spear_brace`와 `twohand_slash`를 재생하세요.       |
| `actor/longbow_archer`, `prop/shortbow`                              | 각 리그에서 `draw`와 `release`를 재생하세요.                                                          |
| `actor/arbalist`, `actor/arcanist`                                   | 석궁병은 `aim`, `fire`, `reload`를, 마법사는 `staff_cast`, `channel_loop`, `area_burst`를 재생하세요. |
| `actor/raider`                                                       | `sprint_frenzy`, `barricade_bash`                                                                     |
| `creature/timber_wolf`, `creature/ember_cap`, `creature/ridge_eagle` | 각각 `pounce`, `hop`, `glide`를 재생하세요.                                                           |
| `prop/marsh_reeds`                         | `sway`                                                                 |

더 작은 세트가 필요하면 리그가 호환되는 모델에 필요한 모션 모듈만 가져온 뒤 `motions`에 사용할 동작을 지정하세요. 두 동작이 같은 모션을 쓰더라도 내보내는 트랙은 하나입니다.

### 슬라임, 버섯, 네발동물의 지면 접촉 맞추기

`std/asset/` 아래의 `creature/timber_wolf`와 아래 예제에서 쓰는 `creature/classic/` 모델 네 개를 선택합니다. 파일 이름에서 확장자를 뺀 값을 게임 팩 ID로 사용합니다. 장비는 필요 없습니다. Three.js를 `THREE`로 가져오고 런타임과 월드를 준비한 후 평평하고 장애물이 없는 곳에서 예제를 실행합니다. 곰의 발바닥은 모델 원점보다 0.1단위 높으므로 호스트에서 처음에 한 번 높이를 맞춥니다. 실제 게임에서는 매 이동량에 충돌 판정을 적용하고 런타임에서 프레임당 한 번씩 갱신합니다.

```js
const inputs = [
  ['shard_slime', ['compress', 'jump', 'land', 'charge', 'split']],
  ['dusk_cap', ['shake', 'spores', 'burrow', 'emerge']],
  ['timber_wolf', ['gallop', 'pounce', 'bite']],
  ['frost_bear', ['gallop', 'pounce', 'bite', 'swipe']],
  ['bay_courser', ['gallop', 'pounce']],
];
const trace = [];
for (const [id, actions] of inputs) {
  const actor = await runtime.spawn(id, { world });
  if (id === 'frost_bear') actor.root.position.y = -0.1 / 16;
  actor.onCue('*', ({ name, time, cue, reason, worldPosition }) => {
    trace.push({ id, name, time, edge: cue.edge, reason, worldPosition });
    if (name === 'hide' || name === 'show') actor.root.visible = name === 'show';
  });
  for (const action of actions) {
    const timeScale = id === 'frost_bear' ? 0.8 : id === 'bay_courser' ? 1.1 : 1;
    const travel = ['jump', 'charge', 'gallop', 'pounce'].includes(action)
      ? {
          mode: 'extract',
          consume({ translation }) {
            const step = new THREE.Vector3(...translation);
            actor.root.position.add(step.applyQuaternion(actor.root.quaternion));
          },
        }
      : undefined;
    const playing = actor.play(action, { layer: 'full', transitionDuration: 0, timeScale, travel });
    const duration = (action === 'gallop' ? 0.5 : playing.getClip().duration) / timeScale;
    const frames = Math.ceil(duration * 60);
    for (let i = 0; i < frames; i++) actor.update(duration / frames);
  }
  actor.dispose();
}
```

시간은 클립 기준 초 단위입니다. 이동 전에 목표를 향해 몸을 돌립니다. `cancel_window`가 열려 입력을 받을 수 있는 경우 외에는 전신 동작이 끝날 때까지 기다립니다. 강제로 중단할 때는 중단 신호를 받아 진행 중인 공격이나 방출을 끝냅니다. 피해 판정과 접촉음, 개체 생성은 호스트가 담당합니다.

- **수정 슬라임** — `compress`의 마지막 자세를 유지합니다. 그 자세에서 `jump`를 재생한 후 `touchdown` 시점(0.60초, 앞으로 1미터)에 `land`를 시작합니다. 충돌 판정으로 확정한 위치를 유지합니다. `charge` 중에는 움직이는 몸 앞쪽에서 `ram`을 판정합니다. `split` 재생 0.70초에 `separate`가 오면 전달된 바닥 위치 양옆에 자식 두 마리를 생성하고 부모를 제거합니다.
- **황혼 버섯** — `vent_ready`까지 갓을 흔든 후 `spores` 구간(0.40~0.667초)에 움직이는 `cap_apex`에서 포자를 방출합니다. 땅을 팔 때 `dig`가 오고 갓 꼭대기가 땅속으로 들어가면 `hide`가 옵니다. 숨어 있는 동안에도 계속 갱신합니다. 솟아오를 때는 0.10초에 `show`, 0.633초에 `plant`가 옵니다.
- **늑대, 곰, 말** — 질주할 때 왼쪽 뒷발, 오른쪽 뒷발, 왼쪽 앞발, 오른쪽 앞발 순으로 착지합니다. 체형별로 추출된 보폭을 사용합니다. 공통 도약 동작(`pounce`)은 0.30초에 뛰어올라 1.5미터 이동한 후 0.90초에 네 발로 착지합니다. 늑대와 곰은 `fangs` 구간에 코가 지나간 범위를, 곰은 `rake` 구간에 오른쪽 앞발이 지나간 범위를 판정합니다. 말은 두 공격 모두 사용하지 않습니다. 질주에는 지면을 스치는 `pawstep` 소리가 있습니다. 공격이 빗나가도 뛰어오를 때 `pounce_leap`, 턱을 닫을 때 `bite_snap`이 재생됩니다.

### 비행과 브레스, 조수 우상의 공격 피하기

게임 팩에 `std/asset/creature/classic/`의 `ember_kite`, `reef_drake`, `tide_idol`을 선택하고 확장자를 뺀 파일 이름을 ID로 사용하세요. 두 비행 생물은 머리에 `mouth` 효과 소켓이 있습니다. 입과 소켓 위치가 맞는 머리에만 `breath`를 선택하세요. 우상은 무기 없이 싸웁니다.

Three.js를 `THREE`로 가져온 뒤 장애물이 없는 평지에서 다음 순서를 실행하세요. 한 번에 한 개체씩 진행하며 방출 중에는 매 프레임 시작점을 기록합니다. 실제 게임에서는 각 개체를 프레임당 한 번만 갱신하고 이동 요청에 월드 충돌을 적용하세요.

```js
const runs = [
  ['ember_kite', ['takeoff', 'hover', 'glide', 'breath', 'land']],
  ['reef_drake', ['takeoff', 'glide', 'hover', 'breath', 'land']],
  ['tide_idol', ['watch', 'sweep', 'slam']],
];
const trace = [];
for (const [id, actions] of runs) {
  const actor = await runtime.spawn(id, { world });
  let emitting = false;
  actor.onCue('*', ({ name, cue, time, reason, worldPosition }) => {
    trace.push({ id, name, edge: cue.edge, time, reason, worldPosition });
    if (name === 'exhale') emitting = cue.edge === 'open';
  });
  for (const action of actions) {
    const travel = ['takeoff', 'glide', 'land'].includes(action)
      ? {
          mode: 'extract',
          consume({ translation }) {
            const delta = new THREE.Vector3(...translation);
            actor.root.position.add(delta.applyQuaternion(actor.root.quaternion));
          },
        }
      : undefined;
    const playing = actor.play(action, { layer: 'full', transitionDuration: 0, travel });
    const seconds = playing.getClip().duration;
    const steps = Math.ceil(seconds * 60);
    for (let i = 0; i < steps; i++) {
      actor.update(seconds / steps);
      if (emitting) {
        const origin = actor.anchors.mouth.getWorldPosition(new THREE.Vector3());
        trace.push({ id, origin });
      }
    }
  }
  actor.dispose();
}
```

- **비행** — 날개를 접은 상태에서 시작합니다. `liftoff`(0.4초)에 발이 떨어지고 날개를 내리치며 1m 상승합니다. 주기가 끝날 때 `hover`, `glide`, `breath`를 전환하세요. 활공은 한 주기에 3m 전진합니다. 빈 착지 지점 1m 위에서 `land`를 시작하고 `touchdown`(0.6초)에 이동을 멈추세요. 발이 닿은 뒤에는 루트를 고정한 채 회복 동작에서 날개를 접습니다. `ready` 구간에 다음 입력을 받으세요.
- **브레스** — 준비 동작 전에 조준하세요. `exhale`이 열린 동안(0.6~1.5초)만 입의 로컬 −Z 방향으로 방출합니다. 머리가 돌아갈 때 소켓을 따라가세요. `break_off` 구간에는 자발적으로 중단할 수 있습니다. 강제 중단을 포함해 닫힘 이벤트를 받는 즉시 방출을 멈추세요.
- **우상** — 한 주기가 끝날 때 `watch`에서 빠져나옵니다. `lash`(0.633~0.867초) 동안 왼쪽 촉수 끝의 이동 경로를 검사하세요. `warning`(0.067초)에 내려찍을 네 지점을 표시합니다. 모델 단위로 앞쪽은 (±13, 0, −9), 뒤쪽은 (±12, 0, 9)입니다. −X가 왼쪽입니다. `crush_hand_l`, `crush_hand_r`, `crush_rear_r`, `crush_rear_l` 구간은 각각 1초, 1.1초, 1.2초, 1.3초에 열리고 0.1초간 유지됩니다. 각 촉수의 이벤트 앵커에서 구간별로 대상당 한 번씩 판정하세요. `ready` 구간에 다음 입력을 받습니다. 피해, 접촉음, 중단 시 정리는 호스트가 담당합니다.

### 베기를 잇고 받아치기

`std/asset/folk/melee/` 아래의 모델을 게임 팩 항목으로 고르세요. 예제의 애셋 ID는 각 파일 이름입니다. 일부 동작만 배포하려면 `motions`에 더 짧은 목록을 지정하세요. 서서 하는 동작은 상체 클립과 체중을 옮기는 기본 레이어 클립을 함께 재생합니다. 이동 중에는 기본 레이어에 걸음을 그대로 두고 사거리를 다시 확인하세요. 전신 동작은 단독으로 시작합니다.

게임 런타임과 월드를 준비한 뒤, 시간을 직접 진행하는 다음 Three.js 예제를 실행하세요. 실제 게임에서는 런타임이 프레임마다 캐릭터를 한 번 진행하게 하세요. 입력은 큐가 전달된 뒤에 처리합니다. 장비의 시간은 캐릭터가 관리합니다.

```js
const actor = await runtime.spawn('fencer', { world });
const open = new Set();
const plant = {
  attack_light: 'cut_pivot',
  combo_slash_2: 'return_pivot',
  attack_heavy: 'cleave_plant',
  thrust: 'lunge',
  parry_deflect: 'parry_brace',
};
actor.onCue('*', ({ name, cue }) => {
  if (cue.edge === 'open') open.add(name);
  if (cue.edge === 'close') open.delete(name);
});
function playCut(action) {
  actor.play(plant[action], { layer: 'base', transitionDuration: 0 });
  actor.play(action, { layer: 'upper', transitionDuration: 0 });
}
function press(action) {
  if (!open.has(action)) return false;
  playCut(action);
  return true;
}
function frames(count) {
  for (let i = 0; i < count; i++) actor.update(1 / 30);
}
playCut('attack_light');
frames(16);
press('combo_slash_2');
frames(16);
press('attack_heavy');
frames(31);
actor.play('walk', { layer: 'base' });
```

`cut`, `return_cut`, `cleave`가 각각 한 번씩 열립니다. 첫 입력을 18프레임까지 늦추면 연결되지 않습니다. `pierce`를 보려면 `thrust`만 따로 시작하세요. 각 `hit_window` 동안 무기가 휩쓴 영역과 대상을 비교하고, 세대와 이벤트 ID마다 같은 대상을 한 번만 기록하세요. 길이는 현재 장비의 값을 사용합니다. 펜서의 칼끝은 손잡이에서 14단위 떨어져 있습니다.

클립에는 휘두르는 소리, 외침, 발소리, 줍는 소리처럼 움직임 자체의 소리가 들어 있습니다. 들으려면 워크스페이스에 `std/sound`의 해당 소리를 선언하세요. 닿는 소리는 호스트가 자체 판정에서 명중이나 받아치기를 확인했을 때 재생합니다.

### 무거운 무기 쥐기

```js
const fighter = await runtime.spawn('polefighter', { world });
const sword = await fighter.equip('main_hand', 'greatblade');
sword.root.rotation.x = -Math.PI / 2;
fighter.play('turn_step', { layer: 'base' });
fighter.play('greatsword_spin', { layer: 'upper' });
```

이 도구들은 로컬 +Y 방향으로 뻗습니다. 90도 회전하면 무기 관절의 −Z축과 맞습니다. Bevy에서는 같은 회전을 `AshfoxSocketAttachment.local_transform`에 지정하고 `controls.grip`을 켠 뒤 `schema.layer("base")`와 `schema.layer("upper")`를 사용하세요. 보조 손은 비워 둡니다. 끝점은 장착한 아이템의 `muzzle`, 받침은 `support_rail`에서 읽습니다. 도끼와 망치는 머리 부분의 부피를 사용하세요. 회전 베기는 공중에서 돌 수 있도록 전용 기본 클립과 함께 재생합니다.

| 장비       | 상체 입력        | 기본 입력     | 열리는 이벤트 |
| ---------- | ---------------- | ------------- | ------------- |
| greatblade | twohand_slash    | driving_pivot | great_cut     |
| greatblade | greatsword_spin  | turn_step     | whirl         |
| greatblade | greatsword_guard | 정지          | block         |
| war_spear  | spear_thrust     | lunge         | spear_point   |
| war_spear  | spear_sweep      | driving_pivot | reap          |
| long_axe   | axe_chop         | driving_pivot | axe_edge      |
| maul       | hammer_slam      | hammer_plant  | hammer_face   |

서서 막을 때는 움직이는 기본 레이어를 멈추세요. 공격이 끝나면 `twohand_idle`이나 `spear_brace`로 돌아갑니다. 회수를 일찍 끝내려면 `dodge` 취소 구간을 사용하세요. 무적 구간은 구르기 동작에만 있습니다.

### 방패와 짧은 칼 사용하기

펜서에서 `playCut('parry_deflect')`를 호출하고 9프레임 진행한 뒤 `open.has('shield_bash')`를 확인하세요. 참이면 상체 레이어에서 `shield_bash`를 재생합니다. 연결 전에 `parry`가 닫히고, 앞으로 밀 때 `shield_impact`가 한 번 열립니다. `block`이 활성인 `shield_guard` 동안 막을 수 있습니다. 타격이 막기를 무너뜨리는지는 호스트가 정합니다. 그때 재생하는 `guard_break`는 `guard_broken`을 내보내고, 회복 전까지 캐릭터가 무방비가 됩니다. 이후 `shield_idle`로 돌아갑니다. 이 캐릭터는 자신의 방패와 칼을 이미 들고 있습니다.

| 모델        | 입력                                                                            | 열리는 구간                      |
| ----------- | ------------------------------------------------------------------------------- | -------------------------------- |
| twin_blades | 상체에서 alternating_flurry 재생                                                | right_cut, left_cut, right_point |
| twin_blades | 기본의 cut_pivot과 상체의 cross_cut을 함께 시작                                 | scissors, 두 칼에 대해 한 번     |
| infiltrator | 기본의 crouch와 상체의 dagger_stealth를 재생한 뒤 lunge와 backstab으로 이어가기 | 칼을 뽑은 뒤 stab                |

쌍검의 길이는 `weapon`에서 로컬 −Z로 10단위, `left_hand`에서 로컬 −Y로 12단위입니다. 단검은 무기의 −Z축으로 8단위까지 닿습니다. 은신, 거리, 방향은 게임에서 확인하세요. 회수는 `dodge` 구간에서 끊을 수 있습니다. 자세에서 전신 동작으로 넘어갈 때는 이전 기본 레이어를 멈추세요.

### 구르고, 맞고, 일어나기

`sentinel`은 `idle`, `walk`, `run`, `sprint`, `crouch`, `crouch_walk`, `strafe_left`, `strafe_right`, `retreat`, `roll`을 포함합니다. 체구가 작은 `outrider`는 걷기, 전력 질주, 왼쪽 이동, 머리와 팔 피격을 포함합니다. 둘은 같은 리그를 사용합니다. 상체 피격은 달리는 기본 레이어 위에서 재생할 수 있습니다.

```js
import * as THREE from 'three';

const guard = await runtime.spawn('sentinel', { world });
guard.play('walk', { layer: 'base' });
guard.play('hit_left', { layer: 'upper' });
```

공격이 온 방향에 따라 `hit_front`, `hit_back`, `hit_left`, `hit_right`를, 부위별 피해에는 `hit_head`, `hit_torso`, `hit_arm`을 고르세요. 맞은 관절에서 `flinch`가 한 번 발생합니다. 이 클립은 기본 자세를 기준으로 더하는 레이어입니다. 같은 관절의 상체 공격을 유지하려면 플레이어의 피격 반응 제어에 샘플링한 로컬 변환을 넘기고, 중단될 때 제거하세요. 강한 타격에는 전신 레이어의 `stagger`를 사용합니다.

`knockdown`은 전신 레이어에서 재생합니다. 땅에 닿을 때 `ground`가 발생합니다. 대응하는 구간이 열린 동안 `getup`을 받고, `plant` 이후 일어서면 걷기로 섞어 주세요. 계속 누워 있으면 마지막 자세가 유지됩니다. 치명적인 타격에는 `death_front`나 `death_back`을 사용하세요. 이 마지막 쓰러짐은 유지되며 회복 입력이 없습니다.

```js
guard.play('roll', {
  layer: 'full',
  travel: {
    mode: 'extract',
    consume(delta) {
      const move = new THREE.Vector3().fromArray(delta.translation);
      guard.root.position.add(move.applyQuaternion(guard.root.quaternion));
      guard.root.position.z = Math.max(0, guard.root.position.z);
    },
  },
});
```

이 예제는 북쪽을 보는 캐릭터 앞 Z = 0에 벽을 둡니다. 호스트는 이동을 거부하더라도 요청 전체를 소비합니다. 막히지 않으면 1.5 m를 이동합니다. `evade`는 0.2초에 열리고 0.7초에 닫힙니다. `recover`는 0.82초부터 0.96초까지 일찍 빠져나갈 수 있게 합니다. Bevy에서는 `extract_travel`을 켜고, 업데이트마다 이동량을 한 번 가져와 같은 충돌 규칙을 적용하세요.

### 도구나 빈손으로 일하기

```js
const worker = await runtime.spawn('worker', { world });
const pick = await worker.equip('main_hand', 'pickaxe');
pick.root.rotation.x = -Math.PI / 2;
worker.play('driving_pivot', { layer: 'base', transitionDuration: 0 });
worker.play('mining', { layer: 'upper', transitionDuration: 0 });
```

`chip`에서 곡괭이 머리와 블록의 접촉을 한 번 확인하세요. `long_axe`로는 같은 기본 클립 위에서 `woodcutting`을 재생하고 `chop`에서 나무를 확인합니다. 두 도구 모두 받치는 손이 비어 있어야 합니다. 한 번 더 치려면 두 클립을 함께 반복하고, 아니면 `walk`로 돌아가세요. `stop` 구간에서는 일찍 끝낼 수 있습니다.

낚시는 `fishing_rod`를 같은 회전으로 장착하고 가만히 선 채 시작합니다. 상체에서 `cast_line`을 재생하고 `release`에서 낚싯대 끝으로부터 찌를 던지세요. 플레이어가 줄을 감으면 `reel` 반복을 시작합니다. 한 바퀴마다 `take_up`이 한 번 발생합니다. 늘어진 줄, 찌, 잡은 물고기는 호스트가 관리합니다.

빈손이면 전신에서 `pickup`을 재생하고 `take`에서 아이템을 얻으세요. 스위치는 상체에서 `interact_use`를 재생하고 `activate`에서 누릅니다. `apothecary`는 병을 들고 있습니다. 상체에서 `consume_item`을 재생하고 `drink`에서 물약 효과를 적용하세요. 이벤트에 반응하기 전에 거리와 소지품을 호스트에서 확인하세요.

## 조준, 재장전과 응급 처치

`std/asset/folk/shooter/` 아래의 파일명에서 확장자를 뺀 값을 게임 팩 ID로 쓰세요. 한 행을 골라 두 항목을 모두 포함합니다. 캐릭터의 동작을 기준으로 같은 입력에서 장비의 기계 동작을 시작하세요. 탄약, 연사 간격, 발사체, 충돌, 치료는 호스트가 담당합니다.

| 캐릭터와 장비                                | 호스트 입력과 예상 결과                                                                                                                                                                                                                              |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ranger`와 권총 `kestrel` 또는 소총 `osprey` | `ads`에서 `fire`, `hip_ready`에서 `hip_fire`를 시작하고 장비에서 `cycle`을 시작하세요. 1프레임에 `muzzle`, 2프레임에 장비의 `port`에서 `eject`가 발생합니다. 탄약이 바닥나면 양쪽에서 `reload` 다음 `chamber`를 재생하세요.                          |
| `breacher`와 펌프식 산탄총 `breaker`         | 한 번 쏜 뒤 양쪽에서 `pump`를 재생하세요. 9프레임에 `eject`, 14프레임에 `chambered`가 발생합니다. 허용된 입력마다 `insert_shell`을 한 번 재생합니다. 12프레임에 `shell`이 한 번 발생합니다. 현재 한 발을 넣고 멈추거나 넣기 전에 취소하세요.         |
| `marksman`과 정밀 소총 `spire`               | 한 번 쏜 뒤 양쪽에서 `bolt_cycle`을 재생하세요. 13프레임에 `eject`, 20프레임에 `chambered`가 발생합니다. 탄창 교체에는 `reload`를 사용하세요.                                                                                                        |
| `responder`와 `signal_charge`                | 손에 장착한 장비의 루트 Y를 −1.5/16 m로 설정하세요. `pull_pin`에서 `pin`을 받고 손이 제자리에 오면 `hold`를 반복하세요. 버튼을 놓으면 `lunge` 위에 `throw`를 시작하세요. 11프레임의 `release`에서 장비를 분리하고 `main_hand`에 발사체를 생성합니다. |
| 빈손인 `responder` 또는 키가 작은 `sapper`   | `self_care`를 재생하거나 가까운 동료를 향해 `aid_ally`를 재생하세요. 각각 21 또는 24프레임의 `care`에서 대상을 다시 확인하고 이동으로 돌아갑니다.                                                                                                    |

다음 Three.js 예제는 이동 중 재장전을 시작합니다. 프레임마다 `runtime.update(dt, camera)`를 한 번 호출하세요. 보조 손은 비워 둡니다. 자동 배출 이벤트는 장비에서, 수동 배출 이벤트는 캐릭터에서 받으세요. 선택한 큐에 맞는 사운드 에셋도 팩에 넣으세요.

```ts
const ranger = await runtime.spawn('ranger', { world });
const rifle = await ranger.equip('main_hand', 'osprey');
if (!rifle) throw Error('Missing osprey');
const upper = { layer: 'upper', transitionDuration: 0 } as const;
const events: string[] = [];
ranger.onCue('*', e => events.push(e.name));
rifle.onCue('eject', e => events.push(e.name));
ranger.play('walk', { layer: 'base', transitionDuration: 0 });
ranger.play('reload', upper);
rifle.play('reload', { transitionDuration: 0 });

const kick = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.055);
function shoot() {
  ranger.play('fire', upper);
  rifle.play('cycle', { transitionDuration: 0 });
  ranger.setReaction('recoil', [{ joint: 'chest', sample: { rotation: kick } }], 0);
}
function pulse(secondsSinceShot: number) {
  const weight = Math.max(0, 1 - Math.abs(secondsSinceShot * 30 - 3) / 2);
  ranger.setReactionWeight('recoil', weight);
}
```

`low_ready`를 유지하다가 `shoulder`를 거쳐 `aligned` 이후 `ads`로 들어가세요. `draw`를 시작할 때는 `equip`에서 장착할 장비를 준비합니다. 낮춰 든 자세에서 `holster`의 `stow`에 맞춰 장비를 분리하거나 `swap`에서 교체하세요. `sprint` 위에는 `tactical`, `crouch` 위에는 `lean_left`나 `lean_right`를 재생합니다. `peek` 이후 자세를 유지하고 `ads`로 부드럽게 복귀하세요. 서서 밀 때는 `shove`를 `lunge`와 함께 재생하고 타격 구간에만 접촉을 검사하세요. 접촉음은 호스트가 담당합니다.

프레임 번호는 모두 30 fps 기준입니다. `reload`의 4프레임에 `release_grip`으로 손을 뗍니다. 10프레임에 `remove`, 30프레임에 `magazine`이 발생합니다. `cancel` 구간은 [11, 27)과 [31, 42)입니다. 두 동작을 함께 멈추고 마지막으로 승인한 삽입 상태에 맞춰 장비를 표시하세요. `reload_insert`에서만 탄약이나 탄창을 반영합니다. 피격 시 보행을 유지하고 피격 채널에 짧은 가슴 반동을 적용한 뒤 가중치를 0으로 줄이세요.

`osprey` 연사는 예를 들어 6프레임마다 사격이 승인될 때 `fire`와 `cycle`을 다시 시작합니다. 반동 가중치는 새 펄스로 교체하세요. 탄약이 없으면 `dry`만 재생합니다. 12프레임 이후 원래 자세로 돌아갑니다. Bevy에서는 `schema.layer("upper")`와 `schema.layer("base")`를 쓰고 상체 동작을 시작하거나 다시 시작한 직후와 장착물을 교체한 직후에 `controls.grip`을 켜세요. 장비의 `grip` 역변환(Y −4/16 m)으로 장착하고 `controls.reactions["recoil"]`에 같은 로컬 회전과 펄스를 넣습니다.

두 시점은 같은 HumanBody 자세를 씁니다. 갱신 후 (0, −4, 0)/16 m를 `head_mount`로 변환해 `GameplayView`의 1인칭 눈 위치로 전달하세요. 이 시점에서는 자신의 머리와 얼굴만 숨기고 몸통과 팔, 장비는 그대로 표시하세요. 16:9 화면에서 근평면은 0.05 m, 수직 시야각은 휴대 시 75°, 정조준 시 60°로 설정하세요. 머리를 바꾸면 눈 오프셋을 다시 계산하세요.

정조준 시 눈에서 `sight`를 지나는 광선은 `muzzle`을 통과합니다. 사격 시 장비의 현재 총구와 로컬 −Z를 읽으세요. `reload`, `chamber`, `insert_shell`, `pump`, `bolt_cycle` 중 아래를 보려면 눈에서 `main_hand`까지의 수직 낙차를 모델 단위(1 m당 16단위)로 구해 `drop`으로 둡니다. 시점의 피치에서 `clamp((drop - 3.5) / 4.5, 0, 0.6)` 라디안을 빼세요. 무기가 조준 위치로 돌아오면 보정량이 줄어듭니다. `swap`에서는 15프레임에 새 장비를 양손으로 잡고 21프레임까지 유지합니다.

## 왜가리의 두 클립

[쇼케이스 프로젝트](/downloads/showcase.zip)의 `assets/models/tideline_heron.ashfox`에서 `motions = [idle = moves.watch, fish = moves.fish]`를 찾으세요. `std/model/motion/wading`의 3초짜리 대기 동작과 2초짜리 사냥 동작은 같은 Winged 리그를 사용합니다. `neck`과 `head`의 회전이 합쳐져 부리 끝이 어떻게 움직이는지 살펴보세요. `portrait`는 0.5초 시점, `movement`는 한 주기 전체를 보여줍니다.

## 모든 동작 리뷰하기

원본 변경 후 할당된 모든 클립의 전체 주기를 확인하세요. 시작·끝 포즈, 가장 큰 움직임, 실제 게임 크기의 동작을 검사합니다. 양쪽에서 반사된 부착물을 보고 타임라인을 탐색해 갑자기 튀는 키를 찾으세요.

크기 트랙은 부품이 보이며 세 성분이 모두 양수인지, 회전은 최대 각도에서 피벗·부착을 확인합니다. 유효한 원본인데 잘못 보이면 시각적 문제를 설명하고 소유 트랙·관절 바인딩·정지 포즈를 수정하세요. 검증만으로 애니메이션 품질을 인증하지 않습니다.

## 완전한 원본

[언어 레퍼런스의 완전한 원본](../language/model.md)은 rig·skeleton·surface·component·motion·조립을 갖춘 작은 애니메이션 큐브입니다. 독립 시작 파일이 필요할 때 사용하세요. 이 페이지는 동작 조각이므로 주변 surface·component 선언을 의도적으로 생략합니다.

### 달팽이, 전갈, 뱀 조작하기

`std/asset/creature/` 아래에서 모델을 고르고 확장자를 뺀 파일 이름을 게임 팩 ID로 씁니다. 모델의 `motions` 목록에서 동작을 선택하고 각 계열의 리그에서 관절을 가져옵니다. 별도의 장비는 필요 없습니다.

| 모델                                     | 입력과 반응                                                                                                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gastropod/snail`, `gastropod/slug`      | base에서 `crawl`, upper에서 `explore`를 반복합니다. 더듬이를 접으려면 탐색을 `flinch`로 바꿉니다. 껍데기가 있는 달팽이만 `ram`, `withdraw`, `emerge`를 씁니다.                       |
| `arthropod/scorpion`, `arthropod/spider` | `guard`로 시작하고 `walk`, `turn`, 옆걸음인 `scuttle` 중 하나를 고릅니다. base에서 걸으면서 upper에서 `bite`를 재생합니다. `lunge`와 전갈의 꼬리 공격 `sting`은 full에서 재생합니다. |
| `serpentine/snake`, `serpentine/worm`    | `watch`와 `crawl`을 전환하고 멈춰서 `strike`를 씁니다. 뱀은 `coil`로 몸을 감고 `extend`로 폅니다. 지렁이는 몸통 마디 네 개, 뱀은 여섯 개를 연결합니다.                               |
| `serpentine/tentacle`                    | `watch`로 시작합니다. 밑동을 고정한 채 `sweep`을 재생합니다. `coil` 뒤에 `extend`를 씁니다. 촉수에는 이동용 `crawl`이나 무는 턱이 없습니다.                                          |

아래 Three.js 예제는 월드와 런타임이 준비된 상태에서 직접 시간을 진행합니다. 게임에서는 런타임이 프레임마다 액터를 한 번씩 갱신하도록 합니다. 예제에서는 평지에서 `strike`로 7u 앞으로 뛰는 변위를 추출합니다.

```js
const snail = await runtime.spawn('snail', { world });
const scorpion = await runtime.spawn('scorpion', { world });
const snake = await runtime.spawn('snake', { world });
const events = [];
for (const actor of [snail, scorpion, snake]) {
  actor.onCue('*', ({ name, cue, time, anchor }) => events.push([name, cue.edge, time, anchor]));
}
function play(actor, action, frames) {
  actor.stop();
  actor.play(action, { layer: 'full', transitionDuration: 0 });
  for (let i = 0; i < frames; i++) actor.update(1 / 120);
}
play(snail, 'withdraw', 72);
play(snail, 'emerge', 120);
scorpion.play('walk', { layer: 'base', transitionDuration: 0 });
scorpion.play('bite', { layer: 'upper', transitionDuration: 0 });
for (let i = 0; i < 96; i++) scorpion.update(1 / 120);
play(scorpion, 'sting', 120);
play(snake, 'coil', 120);
play(snake, 'extend', 120);
snake.play('strike', {
  layer: 'full',
  transitionDuration: 0,
  travel: {
    mode: 'extract',
    consume({ translation: [, up, forward] }) {
      snake.root.translateY(up).translateZ(forward);
    },
  },
});
for (let i = 0; i < 120; i++) snake.update(1 / 120);
```

0.60초에 `sheltered`가 발생합니다. 껍데기 안에 들어간 자세를 유지하다가 나오기 시작하면 0.60초 뒤에 `exposed`가 발생합니다. 몸을 감을 때도 `coiled`를 기다렸다가 펼치고 `extended`를 받은 뒤 공격합니다. 두 상태 전환은 각각 1초 걸립니다. 아래 시간은 각 동작이 시작한 시점부터 잰 초 단위입니다. 타격 이벤트에서 현재 자세의 앵커 위치를 읽습니다. `recover` 구간에 공격을 멈추거나 바꿀 수 있습니다. 그대로 두면 기본 자세로 돌아갑니다. 강제로 멈춘 경우에도 닫힘 이벤트에서 접촉을 해제합니다.

| 공격     | 타격 구간 | 타격 시점    | 취소 구간 |
| -------- | --------- | ------------ | --------- |
| `ram`    | 0.55–0.68 | `mouth` 0.60 | 0.80–1.00 |
| `bite`   | 0.34–0.48 | `bite` 0.36  | 0.60–0.80 |
| `lunge`  | 0.36–0.49 | `bite` 0.40  | 0.65–1.00 |
| `sting`  | 0.56–0.65 | `venom` 0.60 | 0.82–1.00 |
| `strike` | 0.54–0.66 | `fang` 0.60  | 0.76–1.00 |
| `sweep`  | 0.47–0.59 | `fang` 0.52  | 0.78–1.00 |

이동하려면 이동 동작을 재생하는 base 또는 full에서 변위를 추출합니다. 각 로컬 변위를 현재 방향으로 회전해 한 번 적용한 뒤 회전량을 더합니다. Bevy에서는 `EntityStep::Movement`에서 `EntityPose.travel`을 소비합니다. 몸통의 파동과 꼬리 찌르기는 full에서 재생합니다. 충돌, 피해, 중단 여부는 호스트가 결정합니다. 이동음은 클립에 맞춰 재생됩니다.

Three.js와 Bevy의 고정 틱 플레이어는 `hold_on_last_frame` 동작의 마지막 자세를 교체, 취소 또는 제거할 때까지 유지합니다. `withdraw`는 `emerge`로, `coil`은 `extend`로 풉니다. `once` 동작은 마지막 샘플 다음 틱에 해제됩니다. 중단 시 앵커가 이미 기본 위치로 돌아갔을 수 있으므로 닫힘 이벤트는 접촉 해제에만 씁니다.
