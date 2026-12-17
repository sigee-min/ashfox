# 런타임 SDK (`--sdk three|unity|godot`)

Ashfox는 컴파일된 빌드 산출물과 함께 외부 의존성이 없는 엔진별 런타임 래퍼 코드를 생성할 수 있습니다. 단 한 줄의 임포트로 모델, LOD, `.hooks.json` 앵커, 물리 콜라이더, 가산(Additive) VFX, 끊김 없는 루프 오디오, 애니메이션 큐를 게임에 연결할 수 있습니다.

## SDK 파일 생성

`ashfox build`에 `--sdk` 플래그를 전달합니다(쉼표 구분 또는 반복 지정 가능):

```sh
npx --no-install ashfox build .ashfoxworkspace --sdk three --json
npx --no-install ashfox build .ashfoxworkspace --sdk three,unity,godot --json
```

또는 `.ashfoxworkspace`에 `sdk` 배열을 선언할 수 있습니다(기본값 `[]`):

```json
{
  "sdk": ["three", "godot"]
}
```

생성된 파일은 `<build.directory>/sdk/` 아래에 결정론적으로 출력됩니다:

| 타겟    | 생성 파일                                                                                                            | 런타임 기능                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `three` | `ashfox-three.ts`                                                                                                    | `GLTFLoader` + `MeshoptDecoder`, `ashfoxTier`/`ashfoxLod` -> `THREE.LOD`, `KHR_materials_unlit` 및 `ashfoxBlendMode` -> 공유 스트레이트 알파 블렌드 표(`additive` -> `THREE.AdditiveBlending`, `blend`/`premul` -> `THREE.NormalBlending`), `.hooks.json` 앵커/콜라이더, 프레임 정확도 `ashfoxCues` (`vfx` 풀링, `loopStartSample`/`loopEndSample` 기반 풀링 WebAudio 3D `PositionalAudio`와 `stream` 변형의 미디어 요소 스트리밍, `onCue` 월드 좌표 전달), 지오메트리/머티리얼/텍스처를 공유하는 스켈레톤 안전 복제 기반 URL별 glTF 템플릿 캐시, `spawnInstanced()` 및 GPU-BAT `createCrowd()` 군중 렌더링, 야외 하늘·구름·Rayleigh-Mie 산란·CSM 대기 효과 및 FBO에 직접 렌더링하는 ACES/블룸/비네트 후처리 파이프라인(`createAshfoxWorldAtmosphere`, `createAshfoxWorldPost`), `getStats()` |
| `unity` | `AshfoxRuntime.cs`, `AshfoxAssetActor.cs`, `AshfoxWorldWater.shader`, `AshfoxWorldSky.shader`, `AshfoxCamera.shader` | `MonoBehaviour` 매니페스트/훅/VFX 로더, `RegisterVfxPrefab` 호출 시 `.vfx.json` 블렌드 모드를 VFX 프리팹 머티리얼에 적용(`_SrcBlend`/`_DstBlend`), Unity 좌표계(`AshfoxGltfSpace`) 기준 `CapsuleCollider`/`BoxCollider` 자동 부착, 스펙 기반 수명의 VFX 풀링(`RegisterVfxPrefab`, `StopVfx`), `AudioSource` 3D 재생, GLB 클립 extras 기반 큐·루프 재생(`RegisterModelGlb`), `CreateCrowd()` (`AshfoxCrowdBatch` RGBAHalf BAT 인스턴싱 + `CrowdSkinShaderSource`), `ConfigureWorldAtmosphere` / `ConfigureWorldPostVolume` (하늘 돔, 적운, CSM, Trilight GI, URP ACES/블룸/비네트)                                                                                                                                                                                                             |
| `godot` | `ashfox_runtime.gd`, `ashfox_actor.gd`, `ashfox_world_water.gdshader`, `ashfox_world_sky.gdshader`                   | Godot 4 `Node3D` 래퍼, GLB 클립 extras로 구동하는 `AnimationPlayer`(`register_model_glb`), 풀링된 VFX 머티리얼에 `.vfx.json` 블렌드 모드 적용(`BLEND_MODE_ADD`/`MIX`, unshaded), GLB `anchor_` 노드, 본을 따라가는 히트존 `Area3D`, `CollisionShape3D`, 스펙 기반 수명의 VFX 풀링(`register_vfx_scene`, `stop_vfx`), `AudioStreamPlayer3D` (`LOOPSTART`/`LOOPLENGTH`), `cue_triggered` 시그널, `create_crowd()` (`MultiMeshInstance3D` + RGBA16F BAT 셰이더), `configure_world_atmosphere` (하늘/적운, 단계별 CSM, 높이 안개, SSAO/SSIL, 글로우, ACES `WorldEnvironment`)                                                                                                                                                                                                                     |

## Three.js 빠른 시작

```ts
import * as THREE from 'three';
import { createAshfoxRuntime } from './dist/build/sdk/ashfox-three';

const runtime = createAshfoxRuntime({
  scene,
  audioListener,
  manifestUrl: './dist/game/game-assets/manifest.json',
});

const world = await runtime.loadWorld('world.valley');
const heron = await runtime.spawn('models.tideline_heron', { world, position: [4, 0, -2] });
heron.onCue('splash', (cue) => {
  applyDamageCone(cue.worldPosition, cue.data);
});
heron.play('fish');

// 프레임 루프에서 호출:
runtime.update(dt);
```

- `actor.anchors`와 `actor.getAnchor(id)`는 GLB의 `anchor_<id>` 노드를 반환합니다([엔진 계약](#engine-contract) 참고).
- `actor.colliders`는 `.hooks.json` 또는 `manifest.json`의 `capsule` / `box` 콜라이더 세트를 노출합니다.
- `actor.getHitZone(collider)`는 본에 바인딩된 치명타·헤드샷 판정용 `hitzone` 메타데이터(`id`, `bone`, `multiplier`, `tag`)를 반환합니다.
- `actor.setDamageState(state)`(`"intact" | "damaged" | "destroyed"`)는 손상 상태 노드·변형을 전환하고 `"damage_state"` 이벤트 큐를 발생시킵니다. 요청한 변형이 생성 당시의 모델이면 액터에 그 모델을 다시 연결합니다.
- `runtime.update(dt, cameraOrPos?)`는 거리 기반 LOD 스로틀링(LOD0 매 프레임, LOD1 2프레임마다, LOD2 4프레임마다, 컬링 거리 이상은 스키닝 생략)으로 믹서를 갱신하면서 큐 타이머는 항상 실제 `dt`로 진행합니다.
- `actor.equip(socket, assetId)`(`null` 지정 시 해제)는 선언된 모델 소켓 앵커에 Three.js, Unity(`Equip`), Godot(`equip`) 런타임에서 장비를 착탈합니다.
- `actor.lod`는 표준 `ashfoxTier` 티어(`0`, `1`, `2`)가 존재할 때 `THREE.LOD` 그룹을 노출합니다.
- 군중 에셋과 SDK를 함께 다시 빌드하세요. BAT 스키마 버전 2는 패널 전환 정보를 256진법으로 인코딩한 디렉터리에 저장합니다. 버전 1 에셋은 불러오기 전에 다시 내보내야 합니다.
- `runtime.createCrowd(id, maxCount, { world })`(Three.js), `runtime.CreateCrowd(...)`(Unity), `runtime.create_crowd(...)`(Godot)는 `settings { crowd = true; }`로 베이크된 `<name>.bat.bin`·`<name>.bat.json` 본 애니메이션 텍스처를 사용해 메시당 단일 GPU 인스턴스 배치로 군중을 렌더링하고 인스턴스별 클립·위상·루프·속도(`play(index, clip, ...)`)를 제어합니다. Three.js 인스턴스 메시는 BAT 애니메이션 그림자(스키닝된 `customDepthMaterial`/`customDistanceMaterial`)를 드리우고, 기존 `onBeforeCompile` 훅과 월드 대기 원근(aerial) 셰이더를 고유한 프로그램 캐시 키로 체인하며, `setInstanceColor(index, r, g, b)`로 은은한 인스턴스별 색조(채널별 `0.72..1`로 제한, 컷아웃 얼굴 데칼은 머티리얼 그룹 단위로 제외되며, 다중 머티리얼 메시는 서로 다른 컷아웃 입력마다 별도 인스턴스 메시로 분리되어 각자의 그림자 알파와 색조를 유지)를 적용하고, `dispose()` 시 모든 GPU 리소스를 해제합니다.
- `runtime.spawnVfx(id, anchor)`(Three.js)는 게임 팩에서 `kind: "vfx"`인 항목(`id` 또는 `vfx.<id>`)을 찾아 `stop()` 메서드를 제공하는 핸들을 반환합니다. `once` 효과는 `durationSeconds`에 도달하면 종료하고, `loop` 효과는 중지하거나 소유 액터를 해제할 때까지 유지합니다. 모션의 `vfx` 큐와 손상 상태의 `breakVfx`도 같은 경로를 사용합니다. `kind: "vfx"` 항목이 없는 ID는 `onDiagnostic`으로 보고하고(핸들러가 없으면 처리되지 않은 오류가 발생합니다) 아무것도 렌더링하지 않습니다.
- `runtime.loadWorld(idOrUrl)`(Three.js), `runtime.LoadWorldFromJson(...)` / `LoadWorldFromStreamingAssets(...)`(Unity), `runtime.load_world(...)`(Godot)는 컴파일된 `world_horizon.glb`와 선택적 `world_canopy.glb`를 마운트하고, `streamAround` / `ChunksInRadius` / `chunks_in_radius`로 카메라 주변 `chunks/c_x_z.glb`와 `.nav.bin` / `.height.bin`을 스트리밍하며, 시간대·날씨 상태(`setTimeStage`, `setWeather`, `getActiveNightLights`), 길찾기(`findPath`, `isWalkableAt`), 인카운터 존(`zonesAt`, `rollEncounter`)을 제어하고 `dispose()` 시 청크를 깔끔하게 해제합니다.

- 강우로 인한 젖음은 액터 또는 장비를 소유한 월드에 속합니다. 네이티브 glTF PBR 머티리얼 변형은 원본 텍스처, 발광, 알파 컷오프와 컬링을 유지합니다. Godot의 사용자 정의 액터 셰이더는 머티리얼 유니폼 `uAshfoxSurfaceWetness`와 머티리얼 또는 인스턴스 유니폼 `entity_sky_exposure`를 제공해야 젖음 효과가 적용됩니다. 지원되지 않는 셰이더는 변경하지 않고 진단 메시지를 출력합니다.
- 정적 산포 인스턴스는 내보낸 인스턴스 원점에서 월드 로컬 Y 축으로 0.5 m 위의 위치를 동적 엔티티와 동일한 콜라이더·지하 차폐 쿼리로 샘플링합니다. 인스턴스별 GLB 데이터는 추가하지 않으며 청크를 스트리밍할 때 어댑터가 노출 버퍼를 다시 구성합니다. Unity는 MainCamera 태그가 없는 카메라를 포함하여 렌더링 카메라마다 소유 월드의 젖음과 적절한 산포 LOD를 각각 제출합니다.

## 엔진 계약

세 SDK는 같은 규칙을 따르므로 하나의 에셋이 모든 엔진에서 같게 동작합니다.

- **앵커와 히트존**: 배치의 유일한 기준은 내보낸 GLB 노드입니다. 익스포터는 `anchor_<id>`와 `hitzone_<id>`를 본 아래에 본 로컬 포즈 `inverse(boneWorld) * 모델공간포즈`로 기록합니다. 히트존 노드는 기본 자세에서 모델 축을 유지하므로 `size`는 모델 축 기준입니다. `.hooks.json`의 `position`, `center`, `localCenter` 값은 모델 공간 메타데이터일 뿐 배치 대체값으로 쓰지 않습니다. `.hooks.json`에 선언됐지만 GLB 노드가 없는 앵커나 히트존은 오류(`has no GLB node`)로 보고하고 임의로 만들지 않습니다.
- **애니메이션 큐와 루프 모드**: 각 클립의 glTF `extras`(`ashfoxLoop`, `ashfoxDurationSeconds`, `ashfoxCues`)가 유일한 기준입니다. Three.js는 `GLTFLoader`로 읽고, Unity와 Godot의 glTF 임포터는 extras를 버리므로 같은 `.glb` 바이트를 `RegisterModelGlb(assetId, bytes)`(Unity, 예: `TextAsset` `.bytes` 사본 또는 `StreamingAssets`)나 `register_model_glb(asset_id, path)`(Godot, 내보내기의 비리소스 파일에 `.glb` 포함)로 등록합니다. 그러면 액터의 재생 헤드가 `vfx`, `sound`, `event` 큐를 발생시키고 `loop` 클립을 반복하며 포즈를 적용합니다. 메타데이터 없이 `Play`를 호출하면 오류를 기록합니다.
- **VFX 수명**: 각 VFX는 `.vfx.json` 스펙과 함께 등록합니다(`RegisterVfxPrefab(id, prefab, spec)` / `register_vfx_scene(id, scene, spec)`). 생성된 인스턴스는 클립을 처음부터 재생하고, `once`는 `durationSeconds` 뒤 풀로 돌아가며, `loop`는 `StopVfx` / `stop_vfx`를 호출할 때까지 유지됩니다.
- **Unity 좌표**: glTFast와 UnityGLTF는 X를 반전해 glTF를 가져옵니다. `AshfoxGltfSpace`는 `manifest.json`, `.hooks.json`, `.world.json`에서 읽는 모든 위치에 같은 규칙을 적용합니다. 월드 쿼리는 Unity 좌표를 받고 돌려주며, 야간 조명 `position` 같은 원본 매니페스트 배열은 glTF 좌표 그대로입니다.

**Three.js와 Godot 월드 점광원 그림자** 품질 단계는 프레임마다 다시 렌더링할 큐브 맵 면 수를 제한합니다
(mobile 0, balanced 2, high 3, ultra 6). 정적인 면은 재사용하고, 이동하거나 스트리밍 또는 LOD가
변경된 그림자 투사체는 광원 반경 안에서 이전 또는 새 경계와 교차하는 면만 무효화합니다.
새로 활성화된 큐브 맵을 우선 처리하고 여섯 면이 모두 렌더링된 뒤 그림자를 점차 표시합니다. 렌더링 전에
프레임당 한 번 월드를 업데이트합니다. Unity에는 이 기능을 단계적으로 도입하고 있습니다.

### 나무와 풀꽃

v1의 `limb`에 `mid`와 `end_radius`를 지정하면 휘면서 가늘어지는 줄기를 만들 수 있습니다.
가지는 부모 가지 위에서 시작합니다. 축을 직접 지정하지 않으면 나뭇결은 각 구간이 자라는
방향을 따릅니다. `std/structure/tree/anatomy` 모듈에는 뿌리와 갈라진 가지 프리팹이 있습니다.
다른 팔레트도 나무껍질과 잎 블록을 선택해 같은 연산으로 구성합니다. 중심이 서로 다른
`canopy`를 겹치고 `density`와 `hollow`를 조절해 빛이 통할 틈을 냅니다.
`bark` 텍스처 레이어는 시드에 따라 나무껍질의 홈과 옹이를 만듭니다.
길가에 심을 때는 지면과 첫 가지 사이에 보행 공간을 확보합니다.

월드 식생 PNG는 압축하지 않은 sRGB로 가져옵니다. 직선 알파(straight alpha)와 선형 알파
커버리지, 박스 필터 밉맵을 사용하고 알파가 0인 픽셀의 RGB도 보존합니다. 임포터의 가장자리
확장, 알파 사전 곱셈, 아틀라스 자동 재배치는 끕니다. 컴파일러는 각 슬롯 안에서 가장 가까운
불투명 또는 반투명 픽셀의 색으로 투명 영역을 채웁니다. SDK는 인접 슬롯의 색이 섞이지 않도록
0~4단계 밉의 텍셀 중심에서 커버리지를 보간합니다. 지면 식생 카드는 95~130m 구간에서
점차 축소됩니다. 카드와 잎 외피 모두 알파 기준값은 0.5이며 그림자를 받기만 합니다.
풀잎과 꽃잎의 가장자리는 외곽선을 추가하지 않고 원래의 음영을 사용합니다.

## Unity C# 연동

생성된 `AshfoxVolumeFeature`를 Unity 6 URP 렌더러에 추가하고 `AshfoxSsr.shader`를 빌드에 포함합니다. 카메라의 깊이 텍스처와 불투명 텍스처를 활성화합니다. SDK는 GLB의 각 수면을 매니페스트의 해당 물 레코드에 연결합니다. `SetQuality`로 반사 품질을 선택합니다. `Mobile` 품질 단계에서는 화면 공간 반사가 비활성화됩니다.

```csharp
using Ashfox.Runtime;
using UnityEngine;

public class EncounterSpawner : MonoBehaviour
{
    public AshfoxRuntime runtime;
    public GameObject heronPrefab;
    public TextAsset heronGlb; // heron.glb를 heron.bytes로 복사

    void Start()
    {
        runtime.LoadManifestFromStreamingAssets("manifest.json");
        runtime.RegisterModelGlb("models.tideline_heron", heronGlb.bytes);
        var world = runtime.LoadWorldFromStreamingAssets("world/valley.world.json");
        var actor = runtime.Spawn("models.tideline_heron", heronPrefab, world, new Vector3(4, 0, -2), Quaternion.identity);
        actor.OnCue += cue => Debug.Log($"Cue {cue.name} at {cue.worldPosition}");
        actor.Play("fish");
    }
}
```

## Godot 4 GDScript 연동

지오메트리를 등록하기 전에 `runtime.load_world(path, "high")`로 품질 단계를 지정합니다.
기본값은 `balanced`입니다. Forward+ 뷰포트에서 생성된 하늘 셰이더를
`world.configure_world_atmosphere(sun, environment, sky_shader)`에 전달합니다.
월드는 `atmosphere`를 사용합니다. GLB 미리보기에서는 먼저 `world.apply_glb_look(bytes)`로
`extras.ashfox.look`을 선택합니다. 잘못된 레코드는 현재 설정을 변경하지 않습니다.
프레임마다 `runtime.update(delta, camera)`를 한 번 호출합니다.

Forward+는 글로우와 색 보정 전에 선택한 품질 단계로 화면 공간 반사(SSR)를 적용합니다.
모바일에서는 이 단계를 건너뜁니다. Environment의 SSR은 꺼 두세요.
`configure_planar_reflection`과 `update_planar_reflection` 호출을 제거하고
젖음 효과를 갱신할 때는 `reflectionTier`를 생략합니다.
`world.update_water(delta)`로 애니메이션을 진행하고 카메라가 수면을 통과할 때
`world.update_underwater_optics(camera)`로 수중 효과를 갱신합니다.
런타임은 스트리밍으로 불러온 폭포를 포함해 해석된 `water[]` 항목마다 재질 하나를 연결합니다.
`set_water_material`에 ShaderMaterial을 전달하면 이 재질들의 템플릿으로 사용합니다.

`register_chunk` 또는 `register_structure`에 원본 GLB 바이트를 전달합니다.
임포터는 `_SKY_EDGE.y` 노출을 CUSTOM0에 저장하고 CUSTOM1/2는 물에 사용하며
물의 충돌 강도와 하늘 접근도를 CUSTOM3.xy에 저장합니다. 조명을 받는 고체 표면은 원본
`_LIGHT_ST`를 CUSTOM3에 복사합니다. 정점 셰이더는 보간 전에 x의 반사광 색을 풀고
y를 실내 등불 등 블록 조명에 사용합니다. `world.bind_terrain_atlases`에 지형 재질의
`ashfoxTerrainArray`와 기본색, ORMH, 노멀 텍스처를 전달하면 현재 지형과 새로 로드한
지형에 레이어별 깊이와 단계별 스텝 수가 적용됩니다. 모바일에서는 요철과 SSAO/SSIL이 꺼집니다.

```gdscript
extends Node3D

@onready var runtime := AshfoxRuntime.new()

func _ready() -> void:
	add_child(runtime)
	runtime.load_manifest("res://game-assets/manifest.json")
	runtime.register_model_glb("models.tideline_heron", "res://heron.glb")
	var world := runtime.load_world("res://game-assets/world/valley.world.json")
	var heron := runtime.spawn("models.tideline_heron", preload("res://heron.tscn"), world, Vector3(4, 0, -2))
	heron.cue_triggered.connect(func(cue_name, world_pos, payload): print(cue_name, world_pos, payload))
	heron.play("fish")
```
