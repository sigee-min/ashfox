// CPU-only Unity surface for executing the generated SDK, not an alternate SDK implementation.
// Rendering calls retain immutable snapshots so assertions observe the native adapter boundary.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using UnityEngine.Rendering;
namespace UnityEngine
{
    public class Object
    {
        public string name; public HideFlags hideFlags;
        internal bool destroyed;
        public static void Destroy(Object value)
        {
            if (value == null) return;
            value.destroyed = true;
            if (value is GameObject go)
            {
                foreach (var r in go.GetComponentsInChildren<Renderer>(true)) r.destroyed = true;
                go.transform.SetParent(null, false);
            }
        }
        public static bool operator ==(Object a, Object b) =>
            ReferenceEquals(a,b) || (a is null && b.destroyed) || (b is null && a.destroyed);
        public static bool operator !=(Object a, Object b) => !(a == b);
        public override bool Equals(object other) => ReferenceEquals(this, other);
        public override int GetHashCode() => GetInstanceID();
        public static T Instantiate<T>(T source) where T : Object => source switch {
            Mesh mesh => (T)(Object)mesh.Copy(),
            Material material => (T)(Object)new Material(material),
            GameObject go => (T)(Object)go.Copy(),
            _ => throw new NotSupportedException(source.GetType().Name)
        };
        public static T Instantiate<T>(T source, Vector3 pos, Quaternion rot) where T : Object
        { var copy = Instantiate(source); if(copy is GameObject go) { go.transform.position=pos; go.transform.rotation=rot; } return copy; }
        public static T Instantiate<T>(T source, Transform parent) where T : Object
        { var copy=Instantiate(source); if(copy is GameObject go) go.transform.SetParent(parent,false); return copy; }
        public static T Instantiate<T>(T source, Transform parent, bool worldPositionStays) where T : Object
        { var copy=Instantiate(source); if(copy is GameObject go) go.transform.SetParent(parent,worldPositionStays); return copy; }
        public int GetInstanceID() => System.Runtime.CompilerServices.RuntimeHelpers.GetHashCode(this);
    }
    public enum HideFlags {HideAndDontSave}
    public sealed class RequireComponent : Attribute {public RequireComponent(Type t){}}
    public class Component : Object
    {
        public GameObject gameObject;
        public Transform transform => gameObject.transform;
        public new string name {get=>gameObject.name;set=>gameObject.name=value;}
        public T GetComponent<T>() where T : Component => gameObject.GetComponent<T>();
        public Component GetComponent(Type type)=>gameObject.GetComponent(type);
        public T GetComponentInParent<T>(bool includeInactive=false) where T : Component { for(var t=transform;t!=null;t=t.parent) {if(t!=transform && !includeInactive && !t.gameObject.activeInHierarchy)continue; var c=t.GetComponent<T>(); if(c!=null)return c;} return null; }
        public T GetComponentInChildren<T>(bool inactive=false) where T : Component => GetComponentsInChildren<T>(inactive).FirstOrDefault();
        public T[] GetComponentsInChildren<T>(bool inactive=false) where T : Component => gameObject.GetComponentsInChildren<T>(inactive);
        public T[] GetComponents<T>() where T : Component => gameObject.GetComponents<T>();
    }
    public class Behaviour : Component { public bool isActiveAndEnabled=>enabled && gameObject.activeInHierarchy; public bool enabled=true; }
    public class MonoBehaviour : Behaviour { }
    public class GameObject : Object
    {
        readonly List<Component> components=new();
        public Transform transform;
        public int layer;
        public bool activeSelf=true;
        public bool activeInHierarchy => activeSelf && (transform.parent==null || transform.parent.gameObject.activeInHierarchy);
        public GameObject(string name="") {this.name=name; transform=AddComponent<Transform>();}
        public T AddComponent<T>() where T : Component { var c=(T)Activator.CreateInstance(typeof(T)); c.gameObject=this; components.Add(c); return c; }
        public T GetComponent<T>() where T : Component => components.OfType<T>().FirstOrDefault();
        public Component GetComponent(Type type)=>components.FirstOrDefault(type.IsInstanceOfType);
        public Component AddComponent(Type type){var c=(Component)Activator.CreateInstance(type);c.gameObject=this;components.Add(c);return c;}
        public T[] GetComponents<T>() where T : Component => components.OfType<T>().ToArray();
        public T GetComponentInChildren<T>(bool inactive=false) where T : Component => GetComponentsInChildren<T>(inactive).FirstOrDefault();
        public T[] GetComponentsInChildren<T>(bool inactive=false) where T : Component => (!activeInHierarchy && !inactive) ? Array.Empty<T>() : components.OfType<T>().Concat(transform.Children.SelectMany(c=>c.gameObject.GetComponentsInChildren<T>(inactive))).ToArray();
        public void SetActive(bool active)=>activeSelf=active;
        internal GameObject Copy() {
            var go=new GameObject(name); go.layer=layer; go.transform.localPosition=transform.localPosition; go.transform.localScale=transform.localScale;
            foreach(var c in components) { if(c is MeshFilter mf) go.AddComponent<MeshFilter>().sharedMesh=mf.sharedMesh; if(c is MeshRenderer mr) go.AddComponent<MeshRenderer>().sharedMaterials=mr.sharedMaterials; }
            foreach(var ch in transform.Children) ch.gameObject.Copy().transform.SetParent(go.transform,false); return go;
        }
    }
    public class Transform : Component, IEnumerable
    {
        public readonly List<Transform> Children=new();
        public Transform parent;
        public Vector3 localPosition, localScale=Vector3.one;
        public Quaternion localRotation=Quaternion.identity;
        public Quaternion rotation {get=>parent==null?localRotation:parent.rotation*localRotation;set=>localRotation=parent==null?value:Quaternion.Inverse(parent.rotation)*value;}
        public Vector3 position {get=>parent==null?localPosition:parent.TransformPoint(localPosition);set=>localPosition=parent==null?value:parent.InverseTransformPoint(value);}
        public Vector3 lossyScale => parent==null?localScale:Vector3.Scale(parent.lossyScale,localScale);
        public Vector3 forward=>rotation*Vector3.forward;
        public Vector3 up=>rotation*Vector3.up;
        public Vector3 right=>rotation*Vector3.right;
        public int childCount=>Children.Count;
        public Transform GetChild(int i)=>Children[i];
        public Transform Find(string name)=>Children.FirstOrDefault(c=>c.name==name);
        public void SetParent(Transform next,bool worldPositionStays=true){var p=position;parent?.Children.Remove(this);parent=next;parent?.Children.Add(this);if(worldPositionStays)position=p;}
        public Vector3 TransformPoint(Vector3 p)=>localToWorldMatrix.MultiplyPoint3x4(p);
        public Vector3 InverseTransformPoint(Vector3 p)=>worldToLocalMatrix.MultiplyPoint3x4(p);
        public Vector3 TransformDirection(Vector3 p)=>rotation*p;
        public Vector3 InverseTransformDirection(Vector3 p)=>Quaternion.Inverse(rotation)*p;
        public Matrix4x4 localToWorldMatrix=>parent==null?Matrix4x4.TRS(localPosition,localRotation,localScale):parent.localToWorldMatrix*Matrix4x4.TRS(localPosition,localRotation,localScale);
        public Matrix4x4 worldToLocalMatrix=>localToWorldMatrix.inverse;
        public void SetPositionAndRotation(Vector3 p,Quaternion q){position=p;rotation=q;}
        public IEnumerator GetEnumerator()=>Children.GetEnumerator();
    }
    public struct Vector2
    {
        public float x,y;
        public Vector2(float x,float y){this.x=x;this.y=y;}
        public static Vector2 zero=>new(0,0); public static Vector2 one=>new(1,1);
        public float sqrMagnitude=>x*x+y*y; public float magnitude=>MathF.Sqrt(sqrMagnitude);
        public static float Distance(Vector2 a,Vector2 b)=>(a-b).magnitude;
        public static Vector2 operator +(Vector2 a,Vector2 b)=>new(a.x+b.x,a.y+b.y);
        public static Vector2 operator -(Vector2 a,Vector2 b)=>new(a.x-b.x,a.y-b.y);
        public static Vector2 operator *(Vector2 a,float b)=>new(a.x*b,a.y*b);
    }
    public struct Vector3
    {
        public float x,y,z;
        public Vector3(float x,float y,float z){this.x=x;this.y=y;this.z=z;}
        public static Vector3 zero=>new(0,0,0); public static Vector3 one=>new(1,1,1);
        public static Vector3 up=>new(0,1,0); public static Vector3 right=>new(1,0,0); public static Vector3 forward=>new(0,0,1);
        public float this[int i] => i==0 ? x : i==1 ? y : z;
        public static Vector3 down=>-up;
        public float sqrMagnitude=>x*x+y*y+z*z; public float magnitude=>MathF.Sqrt(sqrMagnitude);
        public Vector3 normalized=>magnitude>0?this/magnitude:zero;
        public void Normalize()=>this=normalized;
        public static Vector3 Scale(Vector3 a,Vector3 b)=>new(a.x*b.x,a.y*b.y,a.z*b.z);
        public static float Distance(Vector3 a,Vector3 b)=>(a-b).magnitude;
        public static float Dot(Vector3 a,Vector3 b)=>a.x*b.x+a.y*b.y+a.z*b.z;
        public static Vector3 Cross(Vector3 a,Vector3 b)=>new(a.y*b.z-a.z*b.y,a.z*b.x-a.x*b.z,a.x*b.y-a.y*b.x);
        public static Vector3 Lerp(Vector3 a,Vector3 b,float t)=>a+(b-a)*Mathf.Clamp01(t);
        public static Vector3 ProjectOnPlane(Vector3 a,Vector3 n)=>a-n*(Dot(a,n)/n.sqrMagnitude);
        public static Vector3 Min(Vector3 a,Vector3 b)=>new(Math.Min(a.x,b.x),Math.Min(a.y,b.y),Math.Min(a.z,b.z));
        public static Vector3 Max(Vector3 a,Vector3 b)=>new(Math.Max(a.x,b.x),Math.Max(a.y,b.y),Math.Max(a.z,b.z));
        public static Vector3 operator +(Vector3 a,Vector3 b)=>new(a.x+b.x,a.y+b.y,a.z+b.z);
        public static Vector3 operator -(Vector3 a,Vector3 b)=>new(a.x-b.x,a.y-b.y,a.z-b.z);
        public static Vector3 operator -(Vector3 a)=>new(-a.x,-a.y,-a.z);
        public static Vector3 operator *(Vector3 a,float b)=>new(a.x*b,a.y*b,a.z*b);
        public static Vector3 operator *(float b,Vector3 a)=>a*b;
        public static Vector3 operator /(Vector3 a,float b)=>a*(1/b);
    }
    public struct Vector4
    {
        public float x,y,z,w;
        public Vector4(float x,float y,float z,float w){this.x=x;this.y=y;this.z=z;this.w=w;}
        public static Vector4 zero=>new(0,0,0,0);
        public static implicit operator Vector4(Vector3 v)=>new(v.x,v.y,v.z,0);
        public static implicit operator Vector3(Vector4 v)=>new(v.x,v.y,v.z);
        public static Vector4 operator *(Vector4 a,float b)=>new(a.x*b,a.y*b,a.z*b,a.w*b);
        public float this[int i] {get=>i==0?x:i==1?y:i==2?z:w;set{if(i==0)x=value;else if(i==1)y=value;else if(i==2)z=value;else w=value;}}
    }
    public struct Quaternion
    {
        public float x,y,z,w; public Quaternion(float x,float y,float z,float w){this.x=x;this.y=y;this.z=z;this.w=w;}
        public static Quaternion identity=>new(0,0,0,1);
        internal System.Numerics.Quaternion Native=>new(x,y,z,w);
        internal static Quaternion FromNative(System.Numerics.Quaternion q)=>new(q.X,q.Y,q.Z,q.W);
        public static Quaternion Euler(float x,float y,float z)=>FromNative(System.Numerics.Quaternion.CreateFromYawPitchRoll(y*Mathf.Deg2Rad,x*Mathf.Deg2Rad,z*Mathf.Deg2Rad));
        public static Quaternion Euler(Vector3 v)=>Euler(v.x,v.y,v.z);
        public static Quaternion Inverse(Quaternion q)=>FromNative(System.Numerics.Quaternion.Inverse(q.Native));
        public static Quaternion FromToRotation(Vector3 a,Vector3 b)=>throw new NotSupportedException("IK is outside this fixture");
        public static Quaternion LookRotation(Vector3 a,Vector3 b)=>throw new NotSupportedException("look rotation is outside this fixture");
        public static Quaternion AngleAxis(float a,Vector3 b)=>FromNative(System.Numerics.Quaternion.CreateFromAxisAngle(new System.Numerics.Vector3(b.x,b.y,b.z),a*Mathf.Deg2Rad));
        public static Quaternion Slerp(Quaternion a,Quaternion b,float t)=>FromNative(System.Numerics.Quaternion.Slerp(a.Native,b.Native,t));
        public static float Angle(Quaternion a,Quaternion b)=>2*Mathf.Rad2Deg*MathF.Acos(Math.Min(1,MathF.Abs(System.Numerics.Quaternion.Dot(a.Native,b.Native))));
        public static Quaternion operator *(Quaternion a,Quaternion b)=>FromNative(a.Native*b.Native);
        public static Vector3 operator *(Quaternion a,Vector3 b){var v=System.Numerics.Vector3.Transform(new System.Numerics.Vector3(b.x,b.y,b.z),a.Native);return new(v.X,v.Y,v.Z);}
    }
    public struct Matrix4x4
    {
        public float m00,m01,m02,m03,m10,m11,m12,m13,m20,m21,m22,m23,m30,m31,m32,m33;
        // Numerics uses row vectors; transpose the representation at the Unity boundary.
        System.Numerics.Matrix4x4 Native=>new(m00,m10,m20,m30,m01,m11,m21,m31,m02,m12,m22,m32,m03,m13,m23,m33);
        static Matrix4x4 FromNative(System.Numerics.Matrix4x4 m)=>new(){m00=m.M11,m01=m.M21,m02=m.M31,m03=m.M41,m10=m.M12,m11=m.M22,m12=m.M32,m13=m.M42,m20=m.M13,m21=m.M23,m22=m.M33,m23=m.M43,m30=m.M14,m31=m.M24,m32=m.M34,m33=m.M44};
        public static Matrix4x4 identity=>FromNative(System.Numerics.Matrix4x4.Identity);
        public static Matrix4x4 TRS(Vector3 p,Quaternion r,Vector3 s)=>FromNative(System.Numerics.Matrix4x4.CreateScale(s.x,s.y,s.z)*System.Numerics.Matrix4x4.CreateFromQuaternion(r.Native)*System.Numerics.Matrix4x4.CreateTranslation(p.x,p.y,p.z));
        public float determinant=>Native.GetDeterminant();
        public Matrix4x4 inverse {get{System.Numerics.Matrix4x4.Invert(Native,out var m);return FromNative(m);}}
        public Vector4 GetColumn(int i)=>i switch {0=>new(m00,m10,m20,m30),1=>new(m01,m11,m21,m31),2=>new(m02,m12,m22,m32),_=>new(m03,m13,m23,m33)};
        public Vector3 MultiplyPoint(Vector3 v)=>MultiplyPoint3x4(v);
        public Vector3 MultiplyPoint3x4(Vector3 v)=>new(m00*v.x+m01*v.y+m02*v.z+m03,m10*v.x+m11*v.y+m12*v.z+m13,m20*v.x+m21*v.y+m22*v.z+m23);
        public Vector3 MultiplyVector(Vector3 v)=>new(m00*v.x+m01*v.y+m02*v.z,m10*v.x+m11*v.y+m12*v.z,m20*v.x+m21*v.y+m22*v.z);
        public static Matrix4x4 operator *(Matrix4x4 a,Matrix4x4 b)=>FromNative(b.Native*a.Native);
        public static Vector4 operator *(Matrix4x4 a,Vector4 b)=>new(mul(a.GetColumn(0),a.GetColumn(1),a.GetColumn(2),a.GetColumn(3),b,0),mul(a.GetColumn(0),a.GetColumn(1),a.GetColumn(2),a.GetColumn(3),b,1),mul(a.GetColumn(0),a.GetColumn(1),a.GetColumn(2),a.GetColumn(3),b,2),mul(a.GetColumn(0),a.GetColumn(1),a.GetColumn(2),a.GetColumn(3),b,3));
        static float mul(Vector4 a,Vector4 b,Vector4 c,Vector4 d,Vector4 v,int i)=>a[i]*v.x+b[i]*v.y+c[i]*v.z+d[i]*v.w;
    }

    public struct Bounds
    {
        public Vector3 center,size;
        public Bounds(Vector3 center,Vector3 size){this.center=center;this.size=size;}
        public Vector3 extents=>size/2;
        public Vector3 min=>center-extents; public Vector3 max=>center+extents;
        public void Expand(float amount)=>size+=Vector3.one*amount;
        public float SqrDistance(Vector3 p)=>(p-Vector3.Max(min,Vector3.Min(max,p))).sqrMagnitude;
        public void Encapsulate(Bounds b){var lo=Vector3.Min(min,b.min);var hi=Vector3.Max(max,b.max);center=(lo+hi)/2;size=hi-lo;}
    }
    public static class Mathf
    {
        public const float PI=MathF.PI, Deg2Rad=PI/180, Rad2Deg=180/PI;
        public static float Abs(float x)=>MathF.Abs(x); public static int Abs(int x)=>Math.Abs(x);
        public static float Min(params float[] a)=>a.Min(); public static int Min(params int[] a)=>a.Min();
        public static float Max(params float[] a)=>a.Max(); public static int Max(params int[] a)=>a.Max();
        public static float Clamp(float x,float a,float b)=>Math.Clamp(x,a,b); public static int Clamp(int x,int a,int b)=>Math.Clamp(x,a,b);
        public static float Clamp01(float x)=>Clamp(x,0,1); public static float Lerp(float a,float b,float t)=>a+(b-a)*Clamp01(t);
        public static float Sin(float x)=>MathF.Sin(x); public static float Cos(float x)=>MathF.Cos(x); public static float Tan(float x)=>MathF.Tan(x);
        public static float Sqrt(float x)=>MathF.Sqrt(x); public static float Pow(float a,float b)=>MathF.Pow(a,b); public static float Exp(float a)=>MathF.Exp(a);
        public static float Floor(float a)=>MathF.Floor(a); public static int FloorToInt(float a)=>(int)MathF.Floor(a); public static int CeilToInt(float a)=>(int)MathF.Ceiling(a);public static int RoundToInt(float a)=>(int)MathF.Round(a);
        public static float Repeat(float a,float b)=>a-MathF.Floor(a/b)*b; public static float Acos(float a)=>MathF.Acos(a); public static float Atan2(float a,float b)=>MathF.Atan2(a,b);
        public static int NextPowerOfTwo(int n){int v=1;while(v<n)v*=2;return v;}
        public static bool Approximately(float a,float b)=>MathF.Abs(a-b)<1e-6;
        public static float GammaToLinearSpace(float value)=>value<=0.04045f?value/12.92f:MathF.Pow((value+0.055f)/1.055f,2.4f);
    }
    public enum ColorSpace {Uninitialized=-1,Gamma=0,Linear=1}
    public struct Color
    {
        public float r,g,b,a; public Color(float r,float g,float b,float a=1){this.r=r;this.g=g;this.b=b;this.a=a;}
        public static Color gray=>new(.5f,.5f,.5f);
        public static Color white=>new(1,1,1); public static Color black=>new(0,0,0); public static Color clear=>new(0,0,0,0);
        public Color linear=>this;
        public static Color Lerp(Color a,Color b,float t)=>new(Mathf.Lerp(a.r,b.r,t),Mathf.Lerp(a.g,b.g,t),Mathf.Lerp(a.b,b.b,t),Mathf.Lerp(a.a,b.a,t));
        public static Color operator *(Color a,float b)=>new(a.r*b,a.g*b,a.b*b,a.a*b);
        public static implicit operator Vector4(Color a)=>new(a.r,a.g,a.b,a.a);
    }
    public struct Color32 {public byte r,g,b,a; public Color32(byte r,byte g,byte b,byte a){this.r=r;this.g=g;this.b=b;this.a=a;}}
    public static class ColorUtility
    {
        public static bool TryParseHtmlString(string html, out Color color)
        {
            color = Color.white;
            if (html == null || html.Length != 7 || html[0] != '#' ||
                !uint.TryParse(html.Substring(1), System.Globalization.NumberStyles.HexNumber, null, out uint rgb)) return false;
            color = new Color(((rgb >> 16) & 255) / 255f, ((rgb >> 8) & 255) / 255f, (rgb & 255) / 255f);
            return true;
        }
    }
    public class Texture : Object {public int width,height; public FilterMode filterMode; public TextureWrapMode wrapMode; public int anisoLevel;}
    public enum TextureFormat {RGBA32,RGBAHalf,RGHalf,RFloat,RGBAFloat}
    public enum FilterMode {Point,Bilinear,Trilinear}
    public enum TextureWrapMode {Repeat,Clamp}
    public class Texture2D : Texture {
        public float[] heights;
        public void SetPixelData(float[] data,int mip)=>heights=data.ToArray();
        public TextureFormat format;
        public Texture2D(int w,int h,TextureFormat f=TextureFormat.RGBA32,bool mip=false,bool linear=false){width=w;height=h;format=f;}
        public static Texture2D blackTexture=new(1,1),whiteTexture=new(1,1);
        public void SetPixels(Color[] data){} public void SetPixels32(Color32[] data){} public Color[] GetPixels()=>new Color[width*height];
        public void SetPixel(int x,int y,Color c){} public Color GetPixel(int x,int y)=>Color.white;
        public void Apply(bool updateMipmaps=true,bool makeNoLongerReadable=false){} public void LoadRawTextureData(byte[] bytes){}
    }
    public class Texture2DArray : Texture {public Texture2DArray(int w,int h,int d,TextureFormat f,bool mip,bool linear=false){width=w;height=h;} public void SetPixels(Color[] data,int layer,int mip=0){} public void Apply(bool m=true,bool r=false){}}
    public enum CubemapFace { Unknown }
    public enum RenderTextureFormat {RFloat,ARGBHalf,ARGB32,DefaultHDR}
    public class RenderTexture : Texture {public RenderTexture(int w,int h,int depth,RenderTextureFormat format){width=w;height=h;} public TextureDimension dimension; public int volumeDepth; public bool useMipMap,autoGenerateMips;public void Create(){} public void Release(){}}
    public class Shader : Object {
        static readonly Dictionary<string,Shader> shaders=new();
        readonly List<(string Name,ShaderPropertyFlags Flags)> props=new();
        public static Shader Find(string name){if(!shaders.TryGetValue(name,out var sh))shaders[name]=sh=new Shader{name=name};return sh;}
        public void DefineProperty(string propName,ShaderPropertyFlags flags=ShaderPropertyFlags.None){
            int i=FindPropertyIndex(propName);
            if(i>=0)props[i]=(propName,flags); else props.Add((propName,flags));
        }
        public int FindPropertyIndex(string propName)=>props.FindIndex(p=>p.Name==propName);
        public ShaderPropertyFlags GetPropertyFlags(int index)=>index>=0 && index<props.Count?props[index].Flags:ShaderPropertyFlags.None;
        public float ResolveShaderInputFloat(string propName,float raw){
            int i=FindPropertyIndex(propName);
            return QualitySettings.activeColorSpace==ColorSpace.Linear && i>=0 && (props[i].Flags & ShaderPropertyFlags.Gamma)!=0
                ? Mathf.GammaToLinearSpace(raw) : raw;
        }
        public static Shader RegisterSource(string source){
            var m=System.Text.RegularExpressions.Regex.Match(source,@"Shader\s+""([^""]+)""");
            if(!m.Success)throw new InvalidOperationException("Invalid shader source");
            var sh=Find(m.Groups[1].Value);
            sh.props.Clear();
            static string ExtractBlock(string text,int braceStart){
                int depth=0;
                for(int i=braceStart;i<text.Length;i++){
                    if(text[i]=='{')depth++;
                    else if(text[i]=='}' && --depth==0)return text.Substring(braceStart+1,i-braceStart-1);
                }
                throw new InvalidOperationException("Unbalanced shader block");
            }
            var pm=System.Text.RegularExpressions.Regex.Match(source,@"\bProperties\s*\{");
            if(pm.Success){
                var body=ExtractBlock(source,pm.Index+pm.Length-1);
                foreach(var line in body.Split('\n')){
                    var l=System.Text.RegularExpressions.Regex.Match(line,@"^\s*((?:\[[^\]]+\]\s*)*)([A-Za-z_]\w*)\s*\(");
                    if(!l.Success)continue;
                    var flags=System.Text.RegularExpressions.Regex.IsMatch(l.Groups[1].Value,@"\[Gamma\]")
                        ? ShaderPropertyFlags.Gamma : ShaderPropertyFlags.None;
                    sh.DefineProperty(l.Groups[2].Value,flags);
                }
            }
            return sh;
        }
        public static void SetGlobalFloat(string k,float v){} public static void SetGlobalTexture(string k,Texture v){} public static void SetGlobalVector(string k,Vector4 v){} public static void SetGlobalVectorArray(string k,Vector4[] v){} public static void SetGlobalColor(string k,Color v){} public static void SetGlobalMatrix(string k,Matrix4x4 v){}
    }
    public class Material : Object
    {
        public Shader shader;public bool enableInstancing; public int renderQueue=2000;
        readonly Dictionary<string,object> values=new(); readonly Dictionary<string,string> tags=new();readonly HashSet<string> keywords=new();
        public static int CreatedCount { get; private set; }
        public void SetVectorArray(string k,Vector4[] v)=>values[k]=v.ToArray();
        public Vector4[] GetVectorArray(string k)=>(Vector4[])values[k];
        public int FindPass(string pass)=>shader.name=="Ashfox/WorldLeafBlock" && pass=="AshfoxPointDepth" ? 2 : -1;
        public Material(Shader shader){this.shader=shader;CreatedCount++;}
        public Material(Material other) : this(other.shader){name=other.name;CopyPropertiesFromMaterial(other);}
        public void CopyPropertiesFromMaterial(Material other){foreach(var kv in other.values)values[kv.Key]=kv.Value;foreach(var kv in other.tags)tags[kv.Key]=kv.Value;foreach(var k in other.keywords)keywords.Add(k);renderQueue=other.renderQueue;enableInstancing=other.enableInstancing;}
        public bool HasProperty(string k)=>values.ContainsKey(k) || (shader.name=="Ashfox/WorldWater" && k=="_AshfoxHasSkyExposure");
        public void SetFloat(string k,float v)=>values[k]=v;public float GetFloat(string k)=>values.TryGetValue(k,out var v)?Convert.ToSingle(v):0;
        public void SetMatrix(string k,Matrix4x4 v)=>values[k]=v;
        public void SetInt(string k,int v)=>SetFloat(k,v);
        public void SetColor(string k,Color v)=>values[k]=v;public Color GetColor(string k)=>values.TryGetValue(k,out var v)?(Color)v:Color.white;
        public void SetVector(string k,Vector4 v)=>values[k]=v;public Vector4 GetVector(string k)=>values.TryGetValue(k,out var v)?(Vector4)v:Vector4.zero;
        public void SetTexture(string k,Texture v)=>values[k]=v;public Texture GetTexture(string k)=>values.TryGetValue(k,out var v)?(Texture)v:null;
        public void SetTextureScale(string k,Vector2 v)=>values[k+"scale"]=v;public Vector2 GetTextureScale(string k)=>values.TryGetValue(k+"scale",out var v)?(Vector2)v:Vector2.one;
        public void SetTextureOffset(string k,Vector2 v)=>values[k+"off"]=v;public Vector2 GetTextureOffset(string k)=>values.TryGetValue(k+"off",out var v)?(Vector2)v:Vector2.zero;
        public Vector2 mainTextureOffset {get=>GetTextureOffset("_MainTex");set=>SetTextureOffset("_MainTex",value);}
        public Texture mainTexture {get=>GetTexture("_MainTex");set=>SetTexture("_MainTex",value);}
        public void SetOverrideTag(string k,string v)=>tags[k]=v;public string GetTag(string k,bool searchFallbacks,string fallback="")=>tags.TryGetValue(k,out var v)?v:fallback;
        public void EnableKeyword(string k)=>keywords.Add(k);public void DisableKeyword(string k)=>keywords.Remove(k);public bool IsKeywordEnabled(string k)=>keywords.Contains(k);
    }
    public class MaterialPropertyBlock {
        public void SetBuffer(string k,GraphicsBuffer v)=>Values[k]=v;
        public void SetInt(string k,int v)=>Values[k]=v;
        public void SetMatrix(string k,Matrix4x4 v)=>Values[k]=v;
        public readonly Dictionary<string,object> Values=new();
        public void Clear()=>Values.Clear();
        public void SetFloat(string k,float v)=>Values[k]=v;public void SetFloatArray(string k,float[] v)=>Values[k]=v.ToArray();
        public void SetTexture(string k,Texture v)=>Values[k]=v;public void SetVector(string k,Vector4 v)=>Values[k]=v;public void SetVectorArray(string k,Vector4[] v)=>Values[k]=v.ToArray();
    }
    public class Mesh : Object
    {
        public bool isReadable=true;public int[] triangles=Array.Empty<int>();public int subMeshCount=1;public Vector3[] vertices=Array.Empty<Vector3>();public int vertexCount=>vertices.Length;public Bounds bounds;
        public Vector2[] uv2=Array.Empty<Vector2>(),uv3=Array.Empty<Vector2>(); public Vector3[] normals=Array.Empty<Vector3>();
        public readonly Dictionary<int,Vector4[]> waterStreams=new Dictionary<int,Vector4[]>();
        public void SetUVs(int channel,List<Vector4> values){waterStreams[channel]=values.ToArray();}
        public void SetUVs(int channel,List<Vector2> values){if(channel==1)uv2=values.ToArray();else if(channel==2)uv3=values.ToArray();else throw new NotSupportedException();}
        public void GetUVs(int channel,List<Vector2> values){if(channel==1)values.AddRange(uv2);else if(channel==2)values.AddRange(uv3);}
        internal Mesh Copy()=>new(){name=name,vertices=vertices.ToArray(),normals=normals.ToArray(),uv2=uv2.ToArray(),uv3=uv3.ToArray(),bounds=bounds,subMeshCount=subMeshCount};
    }
    public class MeshFilter : Component {public Mesh sharedMesh;}
    public class Renderer : Component
    {
        public void GetSharedMaterials(List<Material> result){result.Clear();result.AddRange(mats);}
        Material[] mats=Array.Empty<Material>();
        public Material[] sharedMaterials {get=>mats.ToArray();set=>mats=value.ToArray();}
        public Material sharedMaterial {get=>mats.FirstOrDefault();set {if(mats.Length==0)mats=new[]{value};else mats[0]=value;}}
        public bool enabled=true,receiveShadows=true;
        public ShadowCastingMode shadowCastingMode;
        public Bounds bounds {
            get {
                var b=GetComponent<MeshFilter>()?.sharedMesh?.bounds??new Bounds();
                var corners=new List<Vector3>();
                foreach(float x in new[]{b.min.x,b.max.x})foreach(float y in new[]{b.min.y,b.max.y})foreach(float z in new[]{b.min.z,b.max.z})corners.Add(transform.TransformPoint(new Vector3(x,y,z)));
                var min=corners.Aggregate(Vector3.Min);var max=corners.Aggregate(Vector3.Max);
                return new Bounds((min+max)*.5f,max-min);
            }
        }
        public Matrix4x4 localToWorldMatrix=>transform.localToWorldMatrix;
    }
    public class MeshRenderer : Renderer {}
    public class SkinnedMeshRenderer : Renderer {
        Mesh mesh;
        public Mesh sharedMesh {get=>destroyed ? throw new InvalidOperationException("destroyed renderer") : mesh;set=>mesh=value;}
        public Transform[] bones=Array.Empty<Transform>();
    }
    public struct LOD {public float screenRelativeTransitionHeight;public Renderer[] renderers;public LOD(float height,Renderer[] r){screenRelativeTransitionHeight=height;renderers=r;}}
    public class LODGroup : Behaviour {public float size=1;public Vector3 localReferencePoint;LOD[] lods=Array.Empty<LOD>();public LOD[] GetLODs()=>lods;public void SetLODs(LOD[] values)=>lods=values;public void RecalculateBounds(){
            var bounds=lods.SelectMany(l=>l.renderers).Select(r=>r.bounds).ToArray();if(bounds.Length==0)return;
            var b=bounds[0];foreach(var next in bounds.Skip(1))b.Encapsulate(next);
            localReferencePoint=transform.InverseTransformPoint(b.center);size=Mathf.Max(b.size.x,b.size.y,b.size.z);
        } public void ForceLOD(int n){}}
    public class Camera : Behaviour {
        public DepthTextureMode depthTextureMode;
        public static Camera main;public static Camera[] allCameras=Array.Empty<Camera>();
        public static int allCamerasCount=>allCameras.Length; public static int GetAllCameras(Camera[] cameras){allCameras.CopyTo(cameras,0);return allCameras.Length;}
        public float[] layerCullDistances=new float[32];public bool layerCullSpherical,useOcclusionCulling;
        public bool orthographic;public float orthographicSize=5,fieldOfView=60,nearClipPlane=.3f,farClipPlane=1000;
        public int cullingMask=-1,pixelWidth=800,pixelHeight=600;public RenderTexture targetTexture;
        public Matrix4x4 worldToCameraMatrix,projectionMatrix;
        public Vector3 WorldToViewportPoint(Vector3 p)=>p; public void CopyFrom(Camera c){} public Matrix4x4 CalculateObliqueMatrix(Vector4 p)=>Matrix4x4.identity;public void Render(){}
    }
    public static class QualitySettings {public static float lodBias=1;public static int maximumLODLevel=0,shadowCascades;public static float shadowDistance,shadowCascade2Split;public static ColorSpace activeColorSpace=ColorSpace.Linear;}
    public static class Graphics {
        public static List<(Camera camera,int count,int shape,int blend)> particles=new();
        public static void RenderPrimitives(RenderParams draw,MeshTopology topology,int vertices,int count)
        {
            particles.Add((draw.camera,count,(int)draw.matProps.Values["_Shape"],(int)draw.material.GetFloat("_DstBlend")));
        }
        public static int submissions; public static void ExecuteCommandBuffer(CommandBuffer c)=>submissions++;
        public record Draw(Mesh Mesh,int SubMesh,Material Material,Matrix4x4[] Matrices,Dictionary<string,object> Properties,Camera Camera);
        public static List<Draw> Draws=new();
        public static void DrawMeshInstanced(Mesh mesh,int subMesh,Material material,Matrix4x4[] matrices,int count,MaterialPropertyBlock block=null,ShadowCastingMode shadow=ShadowCastingMode.On,bool receive=true,int layer=0,Camera camera=null)
        {Draws.Add(new(mesh,subMesh,material,matrices.Take(count).ToArray(),block==null?new():new(block.Values),camera));}
        public static void CopyTexture(Texture src,int se,int sm,Texture dst,int de,int dm){}
        public static void CopyTexture(Texture src,int se,int sm,int sx,int sy,int sw,int sh,Texture dst,int de,int dm,int dx,int dy){}
    }
    public static class JsonUtility
    {
        public static T FromJson<T>(string text)
        {
            var result = JsonSerializer.Deserialize<T>(text, new JsonSerializerOptions { IncludeFields = true });
            // Unity may instantiate omitted nested serializable fields.
            if (result is Ashfox.Runtime.AshfoxWorldManifest world && world.worldState != null)
                world.worldState.life ??= new Ashfox.Runtime.AshfoxWorldLife();
            return result;
        }
    }
    public class Collider : Behaviour {public bool isTrigger;}
    public class BoxCollider : Collider {public Vector3 center,size;}
    public class SphereCollider : Collider {public Vector3 center;public float radius;}
    public class CapsuleCollider : Collider {public Vector3 center;public float radius,height;public int direction;}
    public class TerrainCollider : Collider {public TerrainData terrainData;}
    public class TerrainData : Object {public int heightmapResolution;public Vector3 size;public void SetHeights(int x,int z,float[,] values){}}
    public class Animator : Behaviour {public float speed;public void Rebind(){} public RuntimeAnimatorController runtimeAnimatorController;public void Play(string n,int layer,float time){} public void Update(float dt){}}
    public class RuntimeAnimatorController : Object {public AnimationClip[] animationClips=Array.Empty<AnimationClip>();}
    public class AnimationClip : Object {public float length;public bool isLooping;public void SampleAnimation(GameObject go,float t){}}
    public enum AudioDataLoadState {Unloaded,Loaded}
    public class AudioClip : Object {public AudioDataLoadState loadState;public bool LoadAudioData()=>true;public int samples,frequency,channels;public float length;}
    public class AudioLowPassFilter : Behaviour { public float cutoffFrequency; }
    public class AudioSource : Behaviour {public Audio.AudioMixerGroup outputAudioMixerGroup;public float dopplerLevel;public AudioClip clip;public bool loop,playOnAwake,isPlaying;public float spatialBlend,volume,pitch,minDistance,maxDistance;public int timeSamples;public void Play()=>isPlaying=true; public void Stop()=>isPlaying=false; public void PlayOneShot(AudioClip c){}}
    public enum AudioType {OGGVORBIS,WAV}
    public enum AudioClipLoadType {Streaming,DecompressOnLoad}
    public class UniversalRenderPipelineAsset : Object {}
    public class Light : Behaviour {public Color color;public float intensity,shadowBias,shadowNormalBias,range;public LightType type;public LightShadows shadows;}
    public enum LightType {Directional,Point}
    public enum LightShadows {Soft,None,Hard}
    public enum FogMode {Exponential,ExponentialSquared,Linear}
    public static class RenderSettings {public static bool fog;public static FogMode fogMode;public static Color fogColor,ambientLight,ambientSkyColor,ambientEquatorColor,ambientGroundColor;public static float fogDensity,ambientIntensity;public static Material skybox;public static Light sun;public static AmbientMode ambientMode;}
    public static class GL {public static bool invertCulling;public static Matrix4x4 GetGPUProjectionMatrix(Matrix4x4 m,bool flip)=>m;}
    public static class Debug {public static void LogWarning(object m){} public static void LogError(object m,Object context=null){}}
    public static class Time {public static int frameCount;public static float deltaTime,unscaledDeltaTime,time;}
    public static class Random {public static float value=>0.5f;public static int Range(int min,int max)=>min;public static float Range(float min,float max)=>min;}
    public static class Resources {public static T Load<T>(string s) where T:Object=>null;}
    public struct Rect {public Rect(float x,float y,float w,float h){}}
    public class Sprite : Object {public static Sprite Create(Texture2D tex,Rect r,Vector2 pivot,float ppu,uint extrude=0,SpriteMeshType meshType=SpriteMeshType.FullRect,Vector4 border=default)=>new();}
    public enum SpriteMeshType {FullRect,Tight}
    public struct Plane {}
    public static class GeometryUtility {public static Plane[] CalculateFrustumPlanes(Camera camera)=>Array.Empty<Plane>();public static bool TestPlanesAABB(Plane[] planes,Bounds bounds)=>true;}
    public static class DynamicGI {public static void UpdateEnvironment(){}}
    public static class Application {public static string streamingAssetsPath="";}
    public static class SystemInfo {public static bool supportsInstancing=true;}
}
namespace UnityEngine.Rendering
{
    public enum TextureDimension { Tex2DArray }
    public class CommandBuffer : IDisposable {
        public void SetRenderTarget(RenderTexture t,int m,CubemapFace f,int slice){}
        public void ClearRenderTarget(bool d,bool c,Color v){}
        public void SetGlobalVector(string n,Vector4 v){}
        public void SetGlobalFloat(string n,float v){}
        public static readonly List<(Material material,int sub,int pass)> draws=new();
        public void DrawRenderer(Renderer r,Material m,int sub,int pass)=>draws.Add((m,sub,pass));
        public void Dispose(){}
    }
    public static class GraphicsSettings {public static Object currentRenderPipeline;public static bool useScriptableRenderPipelineBatching;}
    [Flags] public enum ShaderPropertyFlags {None=0,HideInInspector=1,PerRendererData=2,NoScaleOffset=4,Normal=8,HDR=16,Gamma=32,NonModifiableTextureData=64,MainTexture=128,MainColor=256}
    public enum ShadowCastingMode {Off,On,TwoSided,ShadowsOnly}
    public enum RenderQueue {Geometry=2000,AlphaTest=2450,Transparent=3000}
    public enum BlendMode {Zero,One,DstColor,SrcColor,OneMinusDstColor,SrcAlpha,OneMinusSrcColor,DstAlpha,OneMinusDstAlpha,SrcAlphaSaturate,OneMinusSrcAlpha}
    public enum AmbientMode {Skybox,Trilight,Flat}
}
namespace UnityEngine.Events
{
    public class UnityEvent<T> {public void Invoke(T value){}}
    public class UnityEvent<T,U> {public void Invoke(T value,U other){}}
}
namespace UnityEngine.Networking
{
    using UnityEngine;
    public class DownloadHandler {public string text="";public byte[] data=Array.Empty<byte>();}
    public class DownloadHandlerAudioClip : DownloadHandler {public AudioClip audioClip;public bool streamAudio;}
    public class DownloadHandlerBuffer : DownloadHandler {}
    public class UnityWebRequest : IDisposable {
        public enum Result {InProgress,Success,ConnectionError,ProtocolError,DataProcessingError}
        public static UnityWebRequest Get(string url)=>new();public DownloadHandler downloadHandler=new();public Result result; public bool isDone;public string error;public int timeout;
        public void Abort(){} public void Dispose(){} public void SendWebRequest(){}
        public void SetRequestHeader(string name,string value){}
    }
}
