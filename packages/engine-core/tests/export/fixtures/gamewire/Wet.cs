using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using Ashfox.Runtime;

static void Check(bool result, string message)
{
    if (!result) throw new Exception(message);
}
float[] Vec(JsonElement element) => element.EnumerateArray().Select(x => x.GetSingle()).ToArray();
using var input = JsonDocument.Parse(File.ReadAllText("wet.json"));
var root = input.RootElement;
var manifest = root.GetProperty("manifest");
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
    var sampleY=1.5f+AshfoxWetBinding.ScatterProbeOffset(1f);
    Check(Roof(x,sampleY,8)==(x>=-8?0f:1f),"scatter bind-time roof sampler");
}
var destroyed=new List<object>();
first.Release(destroyed.Add);
Check(destroyed.SequenceEqual(new[]{clone}) && !destroyed.Contains(imported),"borrowed imported material destroyed");
second.Release(destroyed.Add);
Check(destroyed.SequenceEqual(new[]{clone,otherWorldClone}),"variant ownership crossed worlds");
Console.WriteLine("ASHFOX_NATIVE_WET_OK");
