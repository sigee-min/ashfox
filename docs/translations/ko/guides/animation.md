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

키마다 보간(`linear`, `step`, `smooth`, `ease_in`, `ease_out`, `ease_in_out`, `cubic`, `snap`, `anticipate`, `overshoot`, `bounce`, `elastic`, `catmullrom`)과 선택적 매개변수(예: `overshoot(strength = 1.4)`)를 명시합니다. 보간 단어는 값 뒤, 세미콜론 앞에 놓이며 회전 트랙은 쿼터니언 네이티브 SLERP로 베이크됩니다.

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

`ik <limb>`는 리그의 `ik_limb` 하나를 IK 계산에 참여시킵니다. `foot_lock` 구간은 `0s..duration` 안의 클립 초 단위이며, 구간 밖에서는 작성한 다리 회전을 그대로 유지합니다. `layer`는 `mode = base | override | additive;`, `weight`(`0..1`), `mask = [관절, ...]`(리그 관절), `mirror = antiphase | sync;`를 받으며, `base`와 `override` 레이어는 자신이 애니메이션하는 관절 채널만 대체합니다. 레이어마다 보행 유형을 한 번만 선언하세요. 헤더(`layer walk : biped_walk { ... }`), 블록(`gait biped_walk { ... }`), 대입문(`gait = biped_walk;`) 중 하나를 사용하세요. `gait` 레이어는 `pelvis`, `torso`, `thigh_l`, `shin_l`, `thigh_r`, `shin_r`, `arm_l`, `arm_r`로 역할을 리그 관절에 연결하고(`= none`이면 끔), `foot_l` / `foot_r`로 발을 리그 `ik_limb`에 연결합니다. 큐 시간은 클립 안에 있어야 하고 `시작..끝` 범위는 순서대로여야 합니다. 이름 있는 `pose` / `at <t> pose <name>` 키, 표정 스왑 `expression <slot> { at 0.00s = neutral; at 1.45s..1.49s = shut via (lowered, half, slit) close 0.084s reopen 0.156s stagger 0.009s; }` (`expression_slot`과 결합해 추가 드로우 콜 없이 베이크), 전투 타이밍 연산(`squash`, `smear`, `hitstop`, `recoil`), 그리고 `gltf.animations[i].extras.ashfoxCues`로 출력되는 타임라인 `cue`(`sound`, `vfx`, `event`)를 활용할 수 있습니다. Bedrock과 GeckoLib 출력은 `sound`와 `vfx` 큐를 `sound_effects`와 `particle_effects`로 내보내며, `event` 큐와 담을 수 없는 큐 앵커는 출력 조정으로 보고합니다.

눈 깜박임을 만들려면 크기가 같은 차트 다섯 개를 모두 한 슬롯에 연결하세요. 각 차트에서 동공은 같은 텍셀에 고정합니다. 위 눈꺼풀이 한 줄, 두 줄을 차례로 덮도록 그린 다음 아래 눈꺼풀을 한 줄 올리세요. 마지막 차트에서는 홍채를 완전히 가리고 두 눈꺼풀이 맞닿는 선을 그리세요. 높이가 4픽셀인 홍채에는 `std/model/face/expressions`의 `lid_row`, `lid_half`, `lid_contact` 스탬프를 사용할 수 있습니다. 이 모듈을 `lids`로 가져오면 `lids.QuickLids.close`와 `lids.QuickLids.reopen`을 쓸 수 있습니다. 더 느리게 움직이려면 `SoftLids`를 사용하세요.

`via` 뒤에는 눈을 감는 순서대로 중간 표정을 나열하세요. 지정한 시간 구간은 눈을 완전히 감고 있는 동안입니다. 구간 시작보다 `close`초 먼저 눈을 감기 시작하고 구간이 끝나면 역순으로 눈을 떠서 `reopen`초 뒤에 완전히 엽니다. 이때 코사인 곡선으로 속도를 조절합니다. `close`와 `reopen`은 양수여야 합니다. 패널이 한 쌍이면 0 이상의 `stagger` 값으로 두 번째 패널의 동작을 늦출 수 있습니다. 정면 패널에는 `0s`를 사용하세요. 지연 시간을 포함한 전체 동작이 클립 안에 들어가고 다른 항목과 겹치지 않아야 합니다. 반복 재생의 끝과 시작이 이어지는 지점 앞뒤에는 눈을 뜨고 있는 시간을 두세요. 눈을 완전히 감는 구간 사이의 간격을 달리하면 불규칙하게 깜박입니다. `via`를 생략하면 표정이 즉시 바뀝니다. [도마뱀이 눈을 두 번 깜박이는 예시](../showcase/assets/models/climbing_gecko.ashfox)를 참고하세요.

한 모션에서 같은 슬롯의 모든 `at` 항목은 하나의 `expression` 블록에 작성하세요. 시간 범위가 겹치지 않아도 같은 슬롯의 블록을 두 번 선언하면 컴파일에 실패합니다.

작성한 `step` 전환은 다음 키가 일반 베이크 샘플 사이에 있더라도 정확한 다음 키 시점까지 이전 값을 유지합니다. `antiphase` 미러도 주기가 감기는 양쪽에서 같은 키 타이밍을 사용합니다. `hitstop`은 모든 관절에서 작성한 포즈를 고정하며, 고정과 흔들림 전환은 우연속 타이밍(경계 시점부터 새 상태가 시작됨)을 따릅니다. 대상 포맷은 자체 타임스탬프 및 보간 정밀도 한계를 가질 수 있습니다. glTF는 유지된 키 시간이 Float32에서 충돌하면 값 변화를 누락하거나 잘못된 시간 접근자를 출력하는 대신 STEP 샘플러의 내보내기를 거부합니다.

### 조준, 반응과 양손 장비

`std/model/rig/biped`의 `BipedSkeleton` 또는 `GoblinBipedSkeleton`을 사용하세요.
회전 가능한 척추, 가슴, 목, 머리 관절에 0보다 크고 1 이하인 `aim_weight`를 지정하면
0을 포함하는 피치와 요 범위가 필요합니다. 척추에 `aim_weight = 0.3;`과
`limits { pitch = -22deg..22deg; yaw = -30deg..30deg; }`를 지정할 수 있습니다.
뼈의 `extras.ashfox`에는 `aimWeight`와 각도 단위의 `limits`가 들어갑니다.
바인드 자세 기준 최단 회전 벡터의 로컬 X축 피치와 Y축 요에 정규화한 가중치를
적용하고 관절별 한계로 제한한 뒤, 남은 범위 안에서 목과 머리에 시선 회전을
나눠 적용합니다. 초과분은 버리고 롤은 유지합니다.

프레임마다 새 로컬 샘플에서 시작합니다. 상체 마스크에서 루트, 골반, 다리와 꼬리는
제외됩니다. 전신 동작은 상체 레이어를 대체하고 허용할 실시간 채널을 명시합니다.
종료 동작은 모든 채널을 차단하며 우선순위보다 앞섭니다. 우선순위가 높을수록,
동점이면 나중에 지정할수록 앞섭니다. 조준 후 피격, 반동 순으로 적용합니다.
상체 관절마다 고정된 로컬 기준 자세(보통 glTF 바인드 자세)와 0~1 가중치를 씁니다.
부모 좌표계의 샘플과 기준 위치 차이에 가중치를 곱해 더합니다. 기준 회전의 역에
샘플 회전을 곱한 최단 회전을 가중치만큼 현재 회전 오른쪽에 곱하고 정규화합니다.
크기는 유지하며 중단한 동작의 영향은 즉시 제거합니다.

장비는 `main_hand` 또는 `off_hand`에, 방어구는 `armor_shoulder_l`, `armor_shoulder_r`,
`armor_back`, `armor_waist`에 연결합니다. `muzzle`, `cast_point` 같은 효과 소켓과
보조 손 목표는 장비 슬롯에서 제외됩니다. `std/model/prop/weapon`의 `TwoHandRig`에는
`SpearSkeleton`, `GreatswordSkeleton`, `StaffSkeleton`, `BowStringSkeleton`,
`RifleSkeleton`을 쓸 수 있습니다. 활시위는 `support.position`으로 움직입니다.
`hands = 2;`인 무기에는 `offhand_grip` 보조 손 소켓이 필요합니다.

동작에 `cue 0.1s..0.8s event "hold" as grip_window;`를 작성하세요.
지정한 구간들의 합집합에서만 잡고, 구간이 없으면 동작 내내 잡습니다. 동작을
중단하면 다음 동작을 평가하기 전에 해당 그립을 해제합니다. 이미 사용 중인 손은
그대로 둡니다. 마지막에 그립 좌표계의 무기 자세를 따라 빈 팔을 풉니다. 손목 소켓
오프셋을 포함한 두 분절 길이의 차와 합 사이로 거리를 제한합니다. 관절 한계 때문에
풀 수 없으면 샘플 자세를 유지합니다. 소켓과 콜백에는 최종 월드 변환을 사용합니다.
호스트가 장비와 동작 시계를 관리합니다. 실시간 제어는 클립에 굽지 않습니다.

### 게임플레이 큐

모션 안에서 `cue 0.2s..0.4s event "blade" at weapon_tip as hit_window id strike { power = 3; }`처럼 작성합니다. 따옴표 안의 이름은 채널입니다. 선택 사항인 `id`는 클립 안에서 고유해야 하며 생략하면 선언 순서를 사용합니다. 페이로드에는 숫자, 문자열, 불리언을 쓸 수 있습니다.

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

리그 역할에 따라 트랙을 고르고 `mask`로 더 좁힐 수 있습니다. 조준에는 좌우각, 상하각,
시선 좌우각과 상하각을 도 단위로 넘깁니다. 반응 샘플에는 로컬 단위 쿼터니언과 선택 사항인
미터 단위 로컬 위치를 씁니다. 바인드 자세 대신 쓸 기준은 `sample`에 나란히 `reference`로 지정하세요.
`actor.setReactionWeight('hit', strength)`로 피격과 반동 강도를 각각 0에서 1 사이로 조절합니다.
`actor.stopLayer('upper')`는 동작을 취소하고 실시간 제어를 초기화합니다.

`actor.play('strike', { owner: { priority: 2, allow: ['hit', 'grip'] } })`처럼 전신 동작을 재생하면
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
| `prop/marsh_reeds`, `furniture/spruce_chest`                         | 각각 `sway`, `lid_open`을 재생하세요.                                                                 |

더 작은 세트가 필요하면 리그가 호환되는 모델에 필요한 모션 모듈만 가져온 뒤 `motions`에 사용할 동작을 지정하세요. 두 동작이 같은 모션을 쓰더라도 내보내는 트랙은 하나입니다.

## 왜가리의 두 클립

[쇼케이스 프로젝트](/downloads/showcase.zip)의 `assets/models/tideline_heron.ashfox`에서 `motions = [idle = moves.watch, fish = moves.fish]`를 찾으세요. `std/model/motion/wading`의 3초짜리 대기 동작과 2초짜리 사냥 동작은 같은 Winged 리그를 사용합니다. `neck`과 `head`의 회전이 합쳐져 부리 끝이 어떻게 움직이는지 살펴보세요. `portrait`는 0.5초 시점, `movement`는 한 주기 전체를 보여줍니다.

## 모든 동작 리뷰하기

원본 변경 후 할당된 모든 클립의 전체 주기를 확인하세요. 시작·끝 포즈, 가장 큰 움직임, 실제 게임 크기의 동작을 검사합니다. 양쪽에서 반사된 부착물을 보고 타임라인을 탐색해 갑자기 튀는 키를 찾으세요.

크기 트랙은 부품이 보이며 세 성분이 모두 양수인지, 회전은 최대 각도에서 피벗·부착을 확인합니다. 유효한 원본인데 잘못 보이면 시각적 문제를 설명하고 소유 트랙·관절 바인딩·정지 포즈를 수정하세요. 검증만으로 애니메이션 품질을 인증하지 않습니다.

## 완전한 원본

[언어 레퍼런스의 완전한 원본](../language/model.md)은 rig·skeleton·surface·component·motion·조립을 갖춘 작은 애니메이션 큐브입니다. 독립 시작 파일이 필요할 때 사용하세요. 이 페이지는 동작 조각이므로 주변 surface·component 선언을 의도적으로 생략합니다.
