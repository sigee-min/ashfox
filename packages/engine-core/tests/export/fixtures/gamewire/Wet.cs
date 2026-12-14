using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using Ashfox.Runtime;
using UnityEngine;
using UnityEngine.Rendering;

static void Check(bool result, string message)
{
    if (!result) throw new Exception(message);
}
float[] Vec(JsonElement element) => element.EnumerateArray().Select(x => x.GetSingle()).ToArray();
using var input = JsonDocument.Parse(File.ReadAllText("wet.json"));
var root = input.RootElement;
var manifest = root.GetProperty("manifest");
using var points = JsonDocument.Parse(File.ReadAllText("points.json"));
var vectors = points.RootElement;
Vector3 Point(JsonElement v) { var a = Vec(v); return new Vector3(a[0],a[1],a[2]); }
var center = Point(vectors.GetProperty("light").GetProperty("position"));
float range = vectors.GetProperty("light").GetProperty("radius").GetSingle();
foreach (var v in vectors.GetProperty("intersections").EnumerateArray())
    Check(AshfoxWorldHandle.PointSchedule.Mask(center, range, Point(v.GetProperty("min")), Point(v.GetProperty("max"))) ==
        v.GetProperty("mask").GetInt32(), "caster face mask");
var scheduler = new AshfoxWorldHandle.PointSchedule();
var activation = vectors.GetProperty("initialActivation");
var ids = activation.GetProperty("lights").EnumerateArray().Select(x=>x.GetInt32()).ToArray();
foreach (int id in ids) scheduler.Activate(id, center, range, 0);
foreach (var row in activation.GetProperty("frames").EnumerateArray())
{
    int frame = row.GetProperty("frame").GetInt32();
    var jobs = scheduler.Plan(frame, activation.GetProperty("budget").GetInt32());
    var expected = row.GetProperty("jobs").EnumerateArray().Select(j=>(j[0].GetInt32(),j[1].GetInt32()));
    Check(jobs.Select(j=>(j.light,j.face)).SequenceEqual(expected), "point jobs " + frame);
    foreach (var job in jobs) scheduler.Complete(job, frame);
    Check(ids.Select(id=>scheduler.Fade(id,frame)).SequenceEqual(Vec(row.GetProperty("fade"))), "activation fade");
}
scheduler.Invalidate(new Bounds(new Vector3(2,0,0),Vector3.one),7,false);
var firstJob = scheduler.Plan(7,1)[0];
Check(!firstJob.staticDirty && firstJob.face == 0 && scheduler.Plan(8,1)[0].since == 7, "unsubmitted face remains dirty");
scheduler.Invalidate(new Bounds(Vector3.zero, Vector3.one),8,true);
scheduler.Activate(ids[1], Vector3.up, range, 9);
for(int frame=9;frame<=12;frame++)
    foreach(var job in scheduler.Plan(frame,3)) {
        Check(frame-job.since < AshfoxSdkTuning.MaxAge, "face deadline");
        scheduler.Complete(job,frame);
    }
Check(scheduler.Plan(13,3).Count==0,"dirty faces drained");

var size = manifest.GetProperty("size").GetSingle();
var step = manifest.GetProperty("chunkSize").GetSingle();
var grids = new Dictionary<(int,int),AshfoxShelterGrid>();
foreach (var chunk in manifest.GetProperty("chunks").EnumerateArray())
{
    var boxes = new List<(float[],float[],string)>();
    if (chunk.TryGetProperty("boxColliders",out var colliders))
        foreach (var box in colliders.EnumerateArray())
            boxes.Add((Vec(box.GetProperty("min")),Vec(box.GetProperty("max")),box.GetProperty("kind").GetString()));
    grids[(chunk.GetProperty("cx").GetInt32(),chunk.GetProperty("cz").GetInt32())] = AshfoxWetBinding.Build(boxes);
}
AshfoxShelterGrid At(float x,float z) => grids.TryGetValue(((int)Math.Floor((x+size/2)/step),(int)Math.Floor((z+size/2)/step)),out var grid) ? grid : null;
foreach (var point in root.GetProperty("golden").EnumerateArray())
{
    float x=point.GetProperty("x").GetSingle(), y=point.GetProperty("y").GetSingle(), z=point.GetProperty("z").GetSingle();
    var actual=AshfoxWetBinding.RoofExposure(At(x,z),x,y,z,At);
    Check(Math.Abs(actual-point.GetProperty("exposure").GetSingle())<1e-5f,"roof/halo golden vector mismatch");
}
var parts = root.GetProperty("parts").EnumerateArray().Select(p => (
    p.GetProperty("vertexCount").GetInt32(),
    p.GetProperty("exposure").ValueKind == JsonValueKind.Null ? null : Vec(p.GetProperty("exposure"))
)).ToList();
var mixed = AshfoxWetBinding.MergeExposureParts(parts,parts.Sum(p=>p.Item1));
Check(mixed != null && mixed.Take(parts[0].Item1).All(x=>x==0) && mixed.Skip(parts[0].Item1).All(x=>x==-1),"mixed primitive presence/fallback lost");
Check(AshfoxWetBinding.MergeExposureParts(new List<(int,float[])>{(3,null)},3)==null,"no channel must not set any-present flag");
Check(AshfoxWetBinding.LodTier(new[]{0.42f,0.16f,0f},0.5f,0)==0 && AshfoxWetBinding.LodTier(new[]{0.42f,0.16f,0f},0.2f,0)==1 && AshfoxWetBinding.LodTier(new[]{0.42f,0.16f,0f},0.1f,0)==2,"static scatter LOD draw tier");
var imported=new object(); var clone=new object(); var otherWorldClone=new object();
var first=new AshfoxOwnedVariants<object>(); var second=new AshfoxOwnedVariants<object>();
Check(ReferenceEquals(AshfoxWetBinding.BindChunkMaterial(imported,true,false,()=>throw new Exception("borrowed variant allocated"),first),imported),"first world borrows imported shader without property");
Check(ReferenceEquals(AshfoxWetBinding.BindChunkMaterial(imported,true,false,()=>throw new Exception("borrowed variant allocated"),second),imported),"second world borrows same imported shader");
Check(ReferenceEquals(AshfoxWetBinding.BindChunkMaterial(imported,true,true,()=>clone,first),clone),"first owned variant");
Check(ReferenceEquals(AshfoxWetBinding.BindChunkMaterial(imported,true,true,()=>otherWorldClone,second),otherWorldClone),"second owned variant");
float Roof(float x,float y,float z)=>AshfoxWetBinding.RoofExposure(At(x,z),x,y,z,At);
Check(AshfoxWetBinding.EntityExposure(-4,1,8,Roof)==0f && AshfoxWetBinding.EntityExposure(-4,1,8,(_,_,_)=>1f)==1f,"two owning worlds remain isolated");
Check(AshfoxWetBinding.EntityExposure(-10,1,8,Roof)==1f && AshfoxWetBinding.EntityExposure(-4,1,8,Roof)==0f,"actor/equipment movement");
foreach(var x in new[]{-0.1f,-4f,-10f})
{
    var sampleY=1.5f+AshfoxSdkTuning.ScatterWetProbeY;
    Check(Roof(x,sampleY,8)==(x>=-8?0f:1f),"scatter bind-time roof sampler");
}
var destroyed=new List<object>();
first.Release(destroyed.Add);
Check(destroyed.SequenceEqual(new[]{clone}) && !destroyed.Contains(imported),"borrowed imported material destroyed");
second.Release(destroyed.Add);
Check(destroyed.SequenceEqual(new[]{clone,otherWorldClone}),"variant ownership crossed worlds");
// Import the real exported mesh/primitive streams and expand EXT_mesh_gpu_instancing exactly
// as a Unity glTF importer would. The SDK, not the test importer, binds masks, materials and LOD.
var bytes=File.ReadAllBytes("mixed.bin");
int jsonLength=BitConverter.ToInt32(bytes,12), binStart=28+jsonLength;
using var gltf=JsonDocument.Parse(bytes.AsMemory(20,jsonLength));
var document=gltf.RootElement;
int Num(JsonElement e,string key,int fallback=0)=>e.TryGetProperty(key,out var value)?value.GetInt32():fallback;
float[] Accessor(int index)
{
    var acc=document.GetProperty("accessors")[index];
    var view=document.GetProperty("bufferViews")[Num(acc,"bufferView")];
    int type=Num(acc,"componentType"), count=Num(acc,"count");
    int n=acc.GetProperty("type").GetString() switch {"SCALAR"=>1,"VEC2"=>2,"VEC3"=>3,"VEC4"=>4,_=>throw new Exception("fixture accessor")};
    int width=type==5121?1:type==5123||type==5122?2:4;
    int stride=Num(view,"byteStride",n*width), start=binStart+Num(view,"byteOffset")+Num(acc,"byteOffset");
    var values=new float[count*n];
    for(int i=0;i<count;i++) for(int c=0;c<n;c++)
    {
        int off=start+i*stride+c*width;
        values[i*n+c]=type switch {5121=>bytes[off],5123=>BitConverter.ToUInt16(bytes,off),5122=>BitConverter.ToInt16(bytes,off),5125=>BitConverter.ToUInt32(bytes,off),5126=>BitConverter.ToSingle(bytes,off),_=>throw new Exception("fixture component")};
    }
    return values;
}
var sharedWater=new Material(Shader.Find("Ashfox/WorldWater")){name="world_water"};
var sharedCascade=new Material(sharedWater){name="world_water_cascade"};
sharedWater.SetFloat("_AshfoxHasSkyExposure",0);
sharedCascade.SetFloat("_AshfoxHasSkyExposure",0);
var sharedScatter=new Material(Shader.Find("Imported/PBR")){name="world_scatter"};
var importedMaterials=new[]{sharedWater,sharedCascade,sharedScatter};
(Mesh,Material[]) ImportMesh(int index,string name)
{
    var primitives=document.GetProperty("meshes")[index].GetProperty("primitives");
    var vertices=new List<Vector3>(); var indices=new List<int>();var mats=new List<Material>();
    foreach(var primitive in primitives.EnumerateArray())
    {
        float[] pos=Accessor(primitive.GetProperty("attributes").GetProperty("POSITION").GetInt32());
        int offset=vertices.Count;
        for(int i=0;i<pos.Length;i+=3)vertices.Add(new Vector3(-pos[i],pos[i+1],pos[i+2]));
        indices.AddRange(Accessor(Num(primitive,"indices")).Select(v=>(int)v+offset));
        mats.Add(importedMaterials[Num(primitive,"material")]);
    }
    var mesh=new Mesh{name=name,vertices=vertices.ToArray(),triangles=indices.ToArray(),subMeshCount=mats.Count};
    var min=vertices.Aggregate(Vector3.Min); var max=vertices.Aggregate(Vector3.Max);
    mesh.bounds=new Bounds((min+max)*.5f,max-min);
    mesh.SetUVs(2,vertices.Select(_=>new Vector2(.7f,.23f)).ToList());
    return (mesh,mats.ToArray());
}
GameObject ImportNode(int index,Transform parent)
{
    var node=document.GetProperty("nodes")[index];string name=node.GetProperty("name").GetString();
    var go=new GameObject(name);go.transform.SetParent(parent,false);
    if(node.TryGetProperty("mesh",out var meshIndex))
    {
        var (mesh,mats)=ImportMesh(meshIndex.GetInt32(),name);
        if(node.TryGetProperty("extensions",out var extensions) && extensions.TryGetProperty("EXT_mesh_gpu_instancing",out var gpu))
        {
            var attrs=gpu.GetProperty("attributes");var tr=Accessor(Num(attrs,"TRANSLATION"));var sc=Accessor(Num(attrs,"SCALE"));var ro=Accessor(Num(attrs,"ROTATION"));
            for(int i=0;i<tr.Length;i+=3)
            {
                var child=new GameObject("instance_"+i/3);child.transform.SetParent(go.transform,false);
                child.transform.localPosition=new Vector3(-tr[i],tr[i+1],tr[i+2]);child.transform.localScale=new Vector3(sc[i],sc[i+1],sc[i+2]);
                int q=i/3*4;child.transform.localRotation=new Quaternion(ro[q],-ro[q+1],-ro[q+2],ro[q+3]);
                child.AddComponent<MeshFilter>().sharedMesh=mesh;child.AddComponent<MeshRenderer>().sharedMaterials=mats;
            }
        }
        else {go.AddComponent<MeshFilter>().sharedMesh=mesh;go.AddComponent<MeshRenderer>().sharedMaterials=mats;}
    }
    if(node.TryGetProperty("children",out var children))foreach(var child in children.EnumerateArray())ImportNode(child.GetInt32(),go.transform);
    return go;
}
GameObject ImportChunk()
{
    var chunk=new GameObject("chunk");
    foreach(var n in document.GetProperty("scenes")[0].GetProperty("nodes").EnumerateArray())ImportNode(n.GetInt32(),chunk.transform);
    return chunk;
}
var bodyNode=new GameObject("body");
bodyNode.AddComponent<AshfoxNodeMeta>().waterBodies=new[]{0};
var bodyRenderer=bodyNode.AddComponent<MeshRenderer>();
bool ClassifiesAs(string method)
{
    var predicate=typeof(AshfoxWorldHandle).GetMethod(method, BindingFlags.NonPublic | BindingFlags.Static);
    return (bool)predicate.Invoke(null, new object[]{bodyRenderer});
}
Check(ClassifiesAs("IsWaterRenderer"), "body metadata identifies water");
Check(!ClassifiesAs("IsFloraRenderer"), "body metadata does not identify flora");
var runtime=new GameObject("runtime").AddComponent<AshfoxRuntime>();
var worldA=runtime.LoadWorldFromJson(manifest.GetRawText());
var worldB=runtime.LoadWorldFromJson(manifest.GetRawText());
worldA.RegisterChunk(1,1,new GameObject("neighbor"));
worldB.RegisterChunk(1,1,new GameObject("neighbor"));
GameObject Register(AshfoxWorldHandle world)
{
    var chunk=ImportChunk();
    world.RegisterChunk(0,1,chunk,glb:bytes);
    var water=chunk.transform.Find("mixed_water").gameObject;
    var mf=water.GetComponent<MeshFilter>();
    Check(mf.sharedMesh.subMeshCount==2,"actual mixed primitive mesh");
    var uv=mf.sharedMesh.uv3;
    Check(uv.Length==mf.sharedMesh.vertexCount && uv.Take(parts[0].Item1).All(v=>v.x==0) && uv.Skip(parts[0].Item1).All(v=>v.x==-1) && uv.All(v=>Math.Abs(v.y-.23f)<1e-6f),"RegisterChunk bound mixed UV3 mask and retained Y");
    var mats=water.GetComponent<MeshRenderer>().sharedMaterials;
    Check(mats.All(m=>m.GetFloat("_AshfoxHasSkyExposure")==1 && !ReferenceEquals(m,sharedWater) && !ReferenceEquals(m,sharedCascade)),"actual water materials own enabled exposure");
    Check(chunk.GetComponentsInChildren<MeshRenderer>(true).Count(r=>!r.enabled)==36,"all imported scatter renderers replaced by draw batches");
    return chunk;
}
worldA.Root.SetActive(false);
var chunkA=Register(worldA);var chunkB=Register(worldB);
worldA.SetTimeStage("noon");
worldB.SetTimeStage("golden_hour");
Check(sharedWater.GetFloat("_AshfoxHasSkyExposure")==0 && sharedCascade.GetFloat("_AshfoxHasSkyExposure")==0,"imported water remains unmodified");
worldA.SetWetness(rainIntensity:.8f,surfaceWetness:.9f,puddleCoverage:.6f);
Material RegisterVoxel(AshfoxWorldHandle world, string role)
{
    var root = new GameObject(role);
    var mesh = root.AddComponent<MeshFilter>().sharedMesh = new Mesh { vertices = new Vector3[3] };
    var renderer = root.AddComponent<MeshRenderer>();
    renderer.sharedMaterials = new[] { new Material(Shader.Find("Standard")) { name = role } };
    var layer = new { variation = "rot4", surfaceClass = "glass", borderLayer = -1 };
    var atlas = new { layers = new[] { layer, layer }, rects = new[] { new[] { 0f,0,.5f,1 }, new[] { .5f,0,.5f,1 } } };
    var doc = JsonSerializer.Serialize(new {
        scenes = new[] { new { nodes = new[] { 0 } } }, scene = 0,
        nodes = new[] { new { name = role, mesh = 0, extras = new { ashfoxRole = role } } },
        meshes = new[] { new { primitives = new[] { new { material = 0, attributes = new { POSITION = 0, _SKY_EDGE = 1, _LIGHT_ST = 2, _POM_BOUNDS = 3 } } } } },
        materials = new[] { new { extras = new { ashfoxTerrainArray = atlas } } },
        accessors = new object[] { new { count = 3, type = "VEC3", componentType = 5126, bufferView = 0 },
            new { count = 3, type = "VEC4", componentType = 5121, bufferView = 1, normalized = true },
            new { count = 3, type = "VEC4", componentType = 5121, bufferView = 2 },
            new { count = 3, type = "VEC4", componentType = 5123, bufferView = 3, normalized = true } },
        bufferViews = new[] { new { byteOffset = 0, byteLength = 36 }, new { byteOffset = 36, byteLength = 12 }, new { byteOffset = 48, byteLength = 12 }, new { byteOffset = 60, byteLength = 24 } }
    });
    var json = System.Text.Encoding.UTF8.GetBytes(doc.PadRight((doc.Length+3)/4*4));
    using var stream = new MemoryStream();
    using var writer = new BinaryWriter(stream);
    writer.Write(0x46546C67); writer.Write(2); writer.Write(112+json.Length);
    writer.Write(json.Length); writer.Write(0x4E4F534A); writer.Write(json);
    writer.Write(84); writer.Write(0x004E4942); writer.Write(new byte[36]);
    for (int i=0;i<3;i++) writer.Write(new byte[] {255,128,3,4});
    for (int i=0;i<3;i++) writer.Write(new byte[] {5,6,7,8});
    for (int i=0;i<3;i++) writer.Write(new byte[] {0,128,0,0,255,255,255,255});
    world.RegisterStructure(root, glb:stream.ToArray());
    Check(mesh.waterStreams[3].All(v=>v.x==2),"bounds centre selects second atlas tile");
    Check(mesh.waterStreams[7].All(v=>v.z==3/255f && v.w==4/255f),"normalized face edge bytes");
    Check(mesh.waterStreams[5].All(v=>v.z==7 && v.w==8),"raw face extents");
    var bound = renderer.sharedMaterials.Single();
    Check(bound.GetVectorArray("surfaceLayers")[1].x==1 && bound.GetVectorArray("surfaceRects")[1].x==.5f,"two surface layers");
    Check(role=="terrain" ? bound.shader.name=="Ashfox/WorldTerrainArray" : bound.GetFloat("_BakedStructure")==1,"voxel shader");
    return bound;
}
var terrainSlot = RegisterVoxel(worldA,"terrain");
var structureSlot = RegisterVoxel(worldB,"structure");
worldA.SetQuality("high");
worldB.SetWetness(rainIntensity:.2f,surfaceWetness:.3f,puddleCoverage:.1f);
worldB.SetQuality("mobile");
Check(terrainSlot.GetVector("surfaceQuality").x==16 && terrainSlot.GetVector("surfaceQuality").y==1,"high surface detail and coat");
Check(structureSlot.GetVector("surfaceQuality").x==0 && structureSlot.GetVector("surfaceGates").w==1,"mobile variation only");
Check(worldA.SsrTier.ssrScale == 0.5f, "high uses half-resolution SSR");
Check(worldB.SsrTier.ssrScale == 0f, "mobile disables SSR");
Check(worldA.SsrTier.ssrScale != worldB.SsrTier.ssrScale, "independent world SSR scales");
worldA.UpdateWetness(.5f);
worldB.UpdateWetness(.1f);
var near=new GameObject("near").AddComponent<Camera>();
near.transform.position=new Vector3(0,0,0);near.orthographic=true;near.orthographicSize=1;
var far=new GameObject("far").AddComponent<Camera>();
far.transform.position=new Vector3(0,0,1000);
Camera.main=null;Camera.allCameras=new[]{near,far};
var scatterGolden=root.GetProperty("scatterGolden").EnumerateArray().ToArray();
float Expected(Vector4 pos)=>scatterGolden.First(p=>Math.Abs(p.GetProperty("x").GetSingle()+pos.x)<1e-5f && Math.Abs(p.GetProperty("z").GetSingle()-pos.z)<1e-5f).GetProperty("exposure").GetSingle();
float[] Draw(AshfoxWorldHandle worldAOrB,bool both,Camera supplied=null)
{
    Graphics.Draws.Clear();runtime.Update(0f,supplied);
    Check(Graphics.Draws.Count==(both?4:2),"one scatter draw per world per untagged camera");
    var actual=new List<float>();
    foreach(var draw in Graphics.Draws)
    {
        Check(draw.Camera==near || draw.Camera==far,"instanced draw targets its actual camera");
        Check(draw.Camera==near ? !draw.Mesh.name.EndsWith("_LOD1")&&!draw.Mesh.name.EndsWith("_LOD2") : draw.Mesh.name.EndsWith("_LOD2"),"near and far camera submit distinct LOD tiers");
        Check(draw.Material.shader.name=="Ashfox/WorldLeafBlock" && draw.Material.GetFloat("_IsOpaque")==1,"native scatter shader binding");
        Check(draw.Matrices.Length==12,"whole GPU group preserved");
        var wet=(float)draw.Properties["uAshfoxSurfaceWetness"];
        var owner=Math.Abs(wet-worldA.GetWetness().surfaceWetness)<1e-6f ? worldA : worldB;
        var state=owner.GetWetness();
        Check(Math.Abs(wet-state.surfaceWetness)<1e-6f && Math.Abs((float)draw.Properties["uAshfoxPuddleCoverage"]-state.puddleCoverage)<1e-6f && Math.Abs((float)draw.Properties["uAshfoxRainIntensity"]-state.rainIntensity)<1e-6f,"owning-world wetness and puddles on actual draw");
        var stage = owner == worldA ? "noon" : "golden_hour";
        var sky = owner.Manifest.worldState.timeStages.Single(s => s.stage == stage);
        Check(ColorUtility.TryParseHtmlString(sky.skyColor, out var zenith) &&
            ((Vector4)zenith).Equals(draw.Properties["_AshfoxPuddleZenithColor"]), "owning-world puddle zenith on actual draw");
        Check(ColorUtility.TryParseHtmlString(sky.horizonColor, out var horizon) &&
            ((Vector4)horizon).Equals(draw.Properties["_AshfoxPuddleHorizonColor"]), "owning-world puddle horizon on actual draw");
        Check(owner.SsrTier.ssrScale == (owner == worldA ? 0.5f : 0f), "owning-world SSR scale");
        Check((float)draw.Properties["uAshfoxRippleTime"]==(owner==worldA?.5f:.1f),"owning-world ripple phase");
        var exposures=(float[])draw.Properties["_AshfoxScatterSkyExposure"];
        for(int i=0;i<draw.Matrices.Length;i++)
        {
            Check(Math.Abs(exposures[i]-Expected(draw.Matrices[i].GetColumn(3)))<1e-5f,"actual draw instance has exporter seam/eave sample");
            if(owner==worldAOrB)actual.Add(exposures[i]);
        }
    }
    Check(actual.Count==24,"two camera draws per owning world");
    return actual.ToArray();
}
Draw(worldB,false);
worldA.Root.SetActive(true);
var before=Draw(worldA,true);
worldA.UnloadChunk(0,1);
Draw(worldB,false);
chunkA=Register(worldA);
Check(before.SequenceEqual(Draw(worldA,true)),"unload/reload rebuilds identical instance buffer values");
Camera.allCameras=new[]{far};
Check(before.SequenceEqual(Draw(worldA,true,near)),"explicit camera is submitted even if excluded from enabled-camera enumeration");
Camera.allCameras=new[]{near,far};near.cullingMask=0;
Graphics.Draws.Clear();runtime.Update(0f);
Check(Graphics.Draws.Count==2 && Graphics.Draws.All(d=>d.Camera==far),"each camera retains its own layer visibility");
near.cullingMask=-1;

// Native actor and attached equipment retain nontrivial dry PBR channels and state at both wetness values.
var texture=new Texture2D(2,2);
Material Authored(bool transparent)
{
    var mat=new Material(Shader.Find("Universal Render Pipeline/Lit")){name="authored",renderQueue=transparent?3000:2450};
    foreach(var key in new[]{"_BaseMap","_MetallicGlossMap","_BumpMap","_EmissionMap","_OcclusionMap"})mat.SetTexture(key,texture);
    mat.SetColor("_BaseColor",new Color(.5f,.6f,.7f,.65f));mat.SetColor("_EmissionColor",new Color(.4f,.2f,.8f));
    mat.SetTextureScale("_BaseMap",new Vector2(1.5f,2));mat.SetFloat("_Metallic",.7f);mat.SetFloat("_Smoothness",.63f);
    mat.SetFloat("_Cutoff",.32f);mat.SetFloat("_AlphaClip",transparent?0:1);
    mat.SetFloat("_Cull",0);mat.SetFloat("_SrcBlend",transparent?5:1);mat.SetFloat("_DstBlend",transparent?10:0);mat.SetFloat("_ZWrite",transparent?0:1);
    mat.SetOverrideTag("RenderType",transparent?"Transparent":"TransparentCutout");
    return mat;
}
GameObject Prefab(Material mat,bool anchor)
{
    var go=new GameObject("actor");go.AddComponent<MeshFilter>().sharedMesh=new Mesh{vertices=new[]{Vector3.zero,Vector3.up,Vector3.right}};
    go.AddComponent<MeshRenderer>().sharedMaterial=mat;
    if(anchor)new GameObject("anchor_chest").transform.SetParent(go.transform,false);
    return go;
}
var actorOriginal=Authored(false);var armorOriginal=Authored(true);
var actorPrefab=Prefab(actorOriginal,true);var armorPrefab=Prefab(armorOriginal,false);
worldA.SetWetness(surfaceWetness:0);worldB.SetWetness(surfaceWetness:0);
var actorA=runtime.Spawn("hero",actorPrefab,worldA,new Vector3(4,1,8),Quaternion.identity);
var actorB=runtime.Spawn("hero",actorPrefab,worldB,new Vector3(10,1,8),Quaternion.identity);
var armorA=actorA.Equip("chest",armorPrefab,"armor");var armorB=actorB.Equip("chest",armorPrefab,"armor");
Material VerifyActor(AshfoxAssetActor actor,Material original,float wetness,float exposure)
{
    var mat=actor.GetComponent<MeshRenderer>().sharedMaterial;
    Check(mat!=original && mat.shader.name=="Ashfox/WorldLeafBlock","actual actor variant");
    Check(mat.GetTexture("_MainTex")==texture && mat.GetTexture("_MetallicGlossMap")==texture && mat.GetTexture("_BumpMap")==texture && mat.GetTexture("_EmissionMap")==texture && mat.GetTexture("_OcclusionMap")==texture,"authored PBR textures retained");
    Check(mat.GetColor("_EmissionColor").Equals(original.GetColor("_EmissionColor")) && mat.GetColor("_Color").Equals(original.GetColor("_BaseColor")) && mat.GetTextureScale("_MainTex").Equals(original.GetTextureScale("_BaseMap")),"authored tint and UVs retained");
    foreach(var key in new[]{"_Metallic","_Cutoff","_AlphaClip","_Cull","_SrcBlend","_DstBlend","_ZWrite"})Check(mat.GetFloat(key)==original.GetFloat(key),"authored property "+key);
    Check(mat.GetFloat("_Glossiness")==original.GetFloat("_Smoothness") && mat.renderQueue==original.renderQueue && mat.GetTag("RenderType",false)==original.GetTag("RenderType",false),"authored smoothness and render state");
    Check(mat.GetFloat("_AshfoxEntitySurfaceWetness")==wetness && mat.GetFloat("_AshfoxEntitySkyExposure")==exposure,"owning-world actor wetness and exposure");
    return mat;
}
var dryA=VerifyActor(actorA,actorOriginal,0,0);var dryB=VerifyActor(actorB,actorOriginal,0,1);
VerifyActor(armorA,armorOriginal,0,0);VerifyActor(armorB,armorOriginal,0,1);
worldA.SetWetness(surfaceWetness:.8f);worldB.SetWetness(surfaceWetness:.4f);
runtime.Update(0f);
Check(dryA==VerifyActor(actorA,actorOriginal,.8f,0) && dryB==VerifyActor(actorB,actorOriginal,.4f,1) && dryA!=dryB,"owned actor variants reused across wetness changes");
VerifyActor(armorA,armorOriginal,.8f,0);VerifyActor(armorB,armorOriginal,.4f,1);
Check(!actorOriginal.HasProperty("_AshfoxEntitySurfaceWetness")&&!armorOriginal.HasProperty("_AshfoxEntitySurfaceWetness"),"prefab materials untouched");
// glTFast uses G/B metallic-roughness, XYZ normals and per-texture UV bindings.
var leafShaderSource = File.ReadAllText("AshfoxWorldLeafBlock.shader");
Check(leafShaderSource.Contains("UniversalPipeline", StringComparison.Ordinal),
    "WorldLeafBlock has a UniversalPipeline SubShader");
Shader.RegisterSource(leafShaderSource);
Shader.Find("glTF/PbrMetallicRoughness").DefineProperty("metallicFactor", ShaderPropertyFlags.Gamma);
Shader.Find("Shader Graphs/glTF-pbrMetallicRoughness").DefineProperty("metallicFactor", ShaderPropertyFlags.None);
var gltfTextures = new[] {
    ("baseColorTexture", "_MainTex"),
    ("metallicRoughnessTexture", "_MetallicGlossMap"),
    ("normalTexture", "_BumpMap"),
    ("occlusionTexture", "_OcclusionMap"),
    ("emissiveTexture", "_EmissionMap"),
};
Material GltfPbr(bool transparent, string shaderName = null, float metallicFactor = .5f)
{
    shaderName ??= transparent ? "glTF/PbrMetallicRoughness" : "Shader Graphs/glTF-pbrMetallicRoughness";
    var mat = new Material(Shader.Find(shaderName)) { name = "imported glTF PBR", renderQueue = transparent ? 3000 : 2450 };
    if (!transparent)
    {
        mat.SetFloat("_AlphaClip", 0);
        mat.EnableKeyword("_ALPHATEST_ON");
    }
    for (int i = 0; i < gltfTextures.Length; i++)
    {
        var key = gltfTextures[i].Item1;
        mat.SetTexture(key, new Texture2D(2, 2));
        mat.SetTextureScale(key, new Vector2(1f + i * .16f, 2f - i * .25f));
        mat.SetTextureOffset(key, new Vector2(i * .12f, i * -.09f));
        mat.SetVector(key + "_Rotation", new Vector4(i * .11f, i * -.07f, 0, 0));
        mat.SetFloat(key + "_texCoord", i % 2);
    }
    mat.SetColor("baseColorFactor", new Color(.6f,.4f,.8f,.7f));
    mat.SetColor("emissiveFactor", new Color(.2f,.15f,.65f));
    mat.SetFloat("metallicFactor", metallicFactor);
    mat.SetFloat("roughnessFactor", .37f);
    mat.SetFloat("normalTexture_scale", .84f);
    mat.SetFloat("occlusionTexture_strength", .46f);
    mat.SetFloat("alphaCutoff", .29f);
    mat.SetFloat("_CullMode", 0);
    mat.SetFloat("_SrcBlend", transparent ? 5 : 1);
    mat.SetFloat("_DstBlend", transparent ? 10 : 0);
    mat.SetFloat("_ZWrite", transparent ? 0 : 1);
    mat.SetOverrideTag("RenderType", transparent ? "Transparent" : "TransparentCutout");
    return mat;
}
void VerifyGltfActor(AshfoxAssetActor actor, Material original, float wetness, float exposure)
{
    var mat = actor.GetComponent<MeshRenderer>().sharedMaterial;
    Check(mat != original && mat.shader.name == "Ashfox/WorldLeafBlock" &&
        mat.GetFloat("_ActorGltfPbr") == 1 && mat.GetFloat("_ActorHasMetallicMap") == 1 &&
        mat.GetFloat("_ActorHasNormalMap") == 1, "Built-in glTFast actor uses the Ashfox PBR shader");
    foreach (var (source, target) in gltfTextures)
    {
        var rotation = original.GetVector(source + "_Rotation");
        var uv = new Vector4(rotation.x, rotation.y, original.GetFloat(source + "_texCoord"), 0);
        Check(mat.GetTexture(target) == original.GetTexture(source) &&
            mat.GetTextureScale(target).Equals(original.GetTextureScale(source)) &&
            mat.GetTextureOffset(target).Equals(original.GetTextureOffset(source)) &&
            mat.GetVector(target + "_ActorUv").Equals(uv), "glTFast texture and UV binding: " + source);
    }
    float expectedMetallicInput = original.shader.ResolveShaderInputFloat("metallicFactor", original.GetFloat("metallicFactor"));
    float actualMetallicInput = mat.shader.ResolveShaderInputFloat("_Metallic", mat.GetFloat("_Metallic"));
    Check(Math.Abs(actualMetallicInput - expectedMetallicInput) < 1e-5f,
        $"glTFast shader-input metallic preserved (expected {expectedMetallicInput}, got {actualMetallicInput})");
    foreach (var (source, target) in new[] {
        ("roughnessFactor", "_ActorRoughness"), ("alphaCutoff", "_Cutoff"),
        ("normalTexture_scale", "_BumpScale"), ("occlusionTexture_strength", "_OcclusionStrength"), ("_CullMode", "_Cull"),
        ("_SrcBlend", "_SrcBlend"), ("_DstBlend", "_DstBlend"), ("_ZWrite", "_ZWrite"),
    })
        Check(mat.GetFloat(target) == original.GetFloat(source), "glTFast factor and render state: " + source);
    Check(mat.GetColor("_Color").Equals(original.GetColor("baseColorFactor")) &&
        mat.GetColor("_EmissionColor").Equals(original.GetColor("emissiveFactor")), "glTFast color factors");
    Check(mat.GetFloat("_AlphaClip") == (original.renderQueue == 2450 ? 1 : 0) &&
        mat.renderQueue == original.renderQueue && mat.GetTag("RenderType", false) == original.GetTag("RenderType", false), "glTFast alpha mode");
    Check(mat.GetFloat("_AshfoxEntitySurfaceWetness") == wetness && mat.GetFloat("_AshfoxEntitySkyExposure") == exposure,
        "glTFast actor/equipment receives owning-world wetness");
}
// Switch the already equipped hierarchy, including an unsupported pipeline.
var builtinArmor = VerifyActor(armorA, armorOriginal, .8f, 0);
var urp = new UniversalRenderPipelineAsset();
GraphicsSettings.currentRenderPipeline = urp;
Points.Verify();
runtime.Update(0f);
var wetUrp = VerifyActor(actorA, actorOriginal, .8f, 0);
var armorUrp = VerifyActor(armorA, armorOriginal, .8f, 0);
Check(wetUrp != dryA && armorUrp != builtinArmor, "separate pipeline variants");
int allocated = Material.CreatedCount;
GraphicsSettings.currentRenderPipeline = new UnityEngine.Object();
runtime.Update(0f);
Check(actorA.GetComponent<MeshRenderer>().sharedMaterial == actorOriginal &&
      armorA.GetComponent<MeshRenderer>().sharedMaterial == armorOriginal, "unsupported pipeline restores imported slots");
GraphicsSettings.currentRenderPipeline = null;
runtime.Update(0f);
Check(dryA == VerifyActor(actorA, actorOriginal, .8f, 0) &&
      builtinArmor == VerifyActor(armorA, armorOriginal, .8f, 0), "Built-in instances restored");
GraphicsSettings.currentRenderPipeline = urp;
runtime.Update(0f);
Check(wetUrp == VerifyActor(actorA, actorOriginal, .8f, 0) &&
      armorUrp == VerifyActor(armorA, armorOriginal, .8f, 0) && allocated == Material.CreatedCount, "URP instances reused");
QualitySettings.activeColorSpace = ColorSpace.Linear;
var gltfUrpMat = GltfPbr(false, "Shader Graphs/glTF-pbrMetallicRoughness", .5f);
var urpActor = runtime.Spawn("gltf_urp_actor", Prefab(gltfUrpMat, true), worldB, new Vector3(10, 1, 8), Quaternion.identity);
var urpArmor = urpActor.Equip("chest", Prefab(gltfUrpMat, false));
runtime.Update(0f);
VerifyGltfActor(urpActor, gltfUrpMat, .4f, 1);
VerifyGltfActor(urpArmor, gltfUrpMat, .4f, 1);

// Built-in + Linear project with [Gamma] glTF/PbrMetallicRoughness: shader input for 0.5 must be ~0.21404114, not raw 0.5.
GraphicsSettings.currentRenderPipeline = null;
QualitySettings.activeColorSpace = ColorSpace.Linear;
var gltfBuiltinLinearMat = GltfPbr(true, "glTF/PbrMetallicRoughness", .5f);
worldB.SetWetness(surfaceWetness: 0);
var gltfBuiltinLinearActor = runtime.Spawn("gltf_builtin_linear", Prefab(gltfBuiltinLinearMat, false), worldB, new Vector3(10, 1, 8), Quaternion.identity);
VerifyGltfActor(gltfBuiltinLinearActor, gltfBuiltinLinearMat, 0, 1);
float builtinLinearMetallic = gltfBuiltinLinearActor.GetComponent<MeshRenderer>().sharedMaterial.GetFloat("_Metallic");
Check(Math.Abs(builtinLinearMetallic - Mathf.GammaToLinearSpace(.5f)) < 1e-5f && builtinLinearMetallic < .25f,
    "Built-in glTFast [Gamma] metallicFactor 0.5 converts to linear ~0.214 at shader input");

// Built-in + Gamma project with [Gamma] glTF/PbrMetallicRoughness: shader input for 0.5 stays 0.5.
QualitySettings.activeColorSpace = ColorSpace.Gamma;
var gltfBuiltinGammaMat = GltfPbr(true, "glTF/PbrMetallicRoughness", .5f);
var gltfBuiltinGammaActor = runtime.Spawn("gltf_builtin_gamma", Prefab(gltfBuiltinGammaMat, false), worldB, new Vector3(10, 1, 8), Quaternion.identity);
VerifyGltfActor(gltfBuiltinGammaActor, gltfBuiltinGammaMat, 0, 1);
Check(Math.Abs(gltfBuiltinGammaActor.GetComponent<MeshRenderer>().sharedMaterial.GetFloat("_Metallic") - .5f) < 1e-5f,
    "Built-in glTFast [Gamma] metallicFactor 0.5 stays 0.5 in Gamma color space");
QualitySettings.activeColorSpace = ColorSpace.Linear;

Check(!gltfBuiltinLinearMat.HasProperty("_AshfoxEntitySkyExposure") && !gltfBuiltinGammaMat.HasProperty("_AshfoxEntitySkyExposure"),
    "glTFast prefab materials untouched");
Ambient.Run(manifest.GetRawText());
CameraAudio.Run(manifest.GetRawText());
Console.WriteLine("ASHFOX_NATIVE_WET_OK");
