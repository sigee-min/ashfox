using System;
using System.Collections;
using System.IO;
using System.Linq;
using Ashfox.Runtime;
using NUnit.Framework;
using UnityEngine;
using UnityEngine.SceneManagement;
using UnityEngine.TestTools;
using Object = UnityEngine.Object;

public sealed class ArmorTests
{
    private GameObject _host;
    private GameObject _prefab;
    private GameObject _runtime;

    private static string Armor(string declaration) => "{\"armor\":" + declaration + "}";

    private static string[] Malformed(string socket) => new[]
    {
        "null", "{}", "\"armor\"", "[]",
        "{\"rig\":\"test.humanoid\"}", "{\"slot\":\"" + socket + "\"}",
        "{\"rig\":\"\",\"slot\":\"" + socket + "\"}", "{\"rig\":\"test.humanoid\",\"slot\":\"\"}",
        "{\"rig\":12,\"slot\":\"" + socket + "\"}", "{\"rig\":\"test.humanoid\",\"slot\":12}",
        "{\"rig\":null,\"slot\":\"" + socket + "\"}", "{\"rig\":\"test.humanoid\",\"slot\":null}"
    };

    private static void ExpectRejected(TestDelegate action, string label)
    {
        // JsonUtility may reject an incompatible JSON shape before ReadArmor runs.
        var error = Assert.Catch<Exception>(action, label);
        Assert.That(error, Is.TypeOf<FormatException>().Or.TypeOf<ArgumentException>(), label);
    }

    private IEnumerator CheckSlot(AshfoxAssetActor host, string socket)
    {
        var mount = host.GetAnchor(socket);
        var valid = Armor("{\"rig\":\"test.humanoid\",\"slot\":\"" + socket + "\"}");
        var armor = host.Equip(socket, _prefab, "armor", valid);
        Assert.That(armor != null, Is.True);
        var old = host.Equip(socket, _prefab, "item", "{}");
        Assert.That(old != null && old != armor, Is.True, "absent armor accepted");
        Assert.That(old.Armor, Is.Null);
        yield return null;
        Assert.That(armor == null, Is.True, "successful replacement must retire prior armor");
        Assert.That(mount.childCount, Is.EqualTo(1));
        Assert.That(mount.GetChild(0) == old.transform, Is.True);

        var incompatible = new[]
        {
            "{\"rig\":\"other.rig\",\"slot\":\"" + socket + "\"}",
            "{\"rig\":\"test.humanoid\",\"slot\":\"other_slot\"}"
        };
        foreach (var piece in Malformed(socket).Concat(incompatible))
        {
            var label = socket + ": " + piece;
            ExpectRejected(() => host.Equip(socket, _prefab, "item", Armor(piece)), label);
            yield return null;
            Assert.That(old != null, Is.True, "retain live occupant " + label);
            Assert.That(mount.childCount, Is.EqualTo(1), "no extra instance " + label);
            Assert.That(mount.GetChild(0) == old.transform, Is.True, label);
        }

        // Prove the retained actor is still the runtime-owned slot occupant.
        host.Equip(socket, null);
        yield return null;
        Assert.That(old == null, Is.True);
        Assert.That(mount.childCount, Is.Zero);
    }

    private AshfoxRuntime CreateRuntime()
    {
        _runtime = new GameObject("AshfoxArmorRuntime");
        var runtime = _runtime.AddComponent<AshfoxRuntime>();
        runtime.LoadManifestFromJson(File.ReadAllText(Path.Combine(Application.dataPath, "Tests/manifest.json")));
        Assert.That(runtime.GetAssetEntry("item"), Is.Not.Null);
        Assert.That(runtime.GetAssetEntry("item").armor, Is.Null);
        return runtime;
    }

    [UnityTest]
    public IEnumerator RejectsMalformedArmorReplacement()
    {
        _host = new GameObject("AshfoxArmorHost");
        _prefab = new GameObject("AshfoxArmorPrefab");
        var sockets = new[] { "armor_head", "armor_chest" };
        foreach (var socket in sockets)
            new GameObject("anchor_" + socket).transform.SetParent(_host.transform, false);
        var host = _host.AddComponent<AshfoxAssetActor>();
        host.Initialize(CreateRuntime(), "host",
            AshfoxRuntime.LoadHooksFromJson("{\"rig\":{\"contract\":\"test.humanoid\"}}"), null);
        foreach (var socket in sockets)
            yield return CheckSlot(host, socket);
    }

    private GameObject[] SceneClones() => SceneManager.GetActiveScene().GetRootGameObjects()
        .Where(go => go.name == _prefab.name + "(Clone)").ToArray();

    [UnityTest]
    public IEnumerator RejectsMalformedSpawnWithoutUntrackedClone()
    {
        _prefab = new GameObject("AshfoxArmorPrefab");
        var runtime = CreateRuntime();
        var world = runtime.LoadWorldFromJson(File.ReadAllText("Assets/Tests/world.json"));
        var tracked = runtime.Spawn("item", _prefab, world, Vector3.zero, Quaternion.identity, "{}");
        Assert.That(tracked != null, Is.True, "absent armor accepted");
        Assert.That(tracked.Armor, Is.Null);
        foreach (var piece in Malformed("armor_head"))
        {
            ExpectRejected(() => runtime.Spawn("bad", _prefab, world, Vector3.zero,
                Quaternion.identity, Armor(piece)), piece);
            yield return null;
            Assert.That(SceneClones(), Is.EqualTo(new[] { tracked.gameObject }), piece);
        }
        runtime.Dispose();
        yield return null;
        Assert.That(SceneClones(), Is.Empty, "Dispose must leave no untracked clone");
        Assert.That(_prefab != null, Is.True);
    }

    [UnityTearDown]
    public IEnumerator Cleanup()
    {
        if (_prefab != null)
            foreach (var clone in SceneClones()) Object.Destroy(clone);
        foreach (var go in new[] { _host, _prefab, _runtime })
            if (go != null) Object.Destroy(go);
        yield return null;
    }
}
