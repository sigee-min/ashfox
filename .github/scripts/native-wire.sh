#!/usr/bin/env bash
set -euo pipefail

# Godot SHA-256 is from the official release asset digest. The .NET SHA-256 is of the
# Microsoft archive verified against its release metadata SHA-512.
godot_version=4.5.1
godot_sha256=02ec53d1cc7dbb9cc6355393c61b9ab43d1244751a124f10248a4802830788cd
godot_archive="Godot_v${godot_version}-stable_linux.x86_64"
dotnet_version=8.0.416
dotnet_sha256=5a306ca2f114da1641f5c70596de6ba64a771237f4e7dd1957c99b7b476c1e85

started=$SECONDS
root=$(mktemp -d "$RUNNER_TEMP/ashfox-native-wire.XXXXXX")
mkdir "$root/dotnet"
# No toolchain cache: archives are verified on every install, with zero cache writes on PR or main.
curl --fail --silent --show-error --location --retry 3 --proto "=https" --proto-redir "=https" \
  -o "$root/godot.zip" \
  "https://github.com/godotengine/godot-builds/releases/download/$godot_version-stable/$godot_archive.zip"
echo "$godot_sha256  $root/godot.zip" | sha256sum -c -
unzip -q "$root/godot.zip" -d "$root"
mv "$root/$godot_archive" "$root/godot4"
rm "$root/godot.zip"

curl --fail --silent --show-error --location --retry 3 --proto "=https" --proto-redir "=https" \
  -o "$root/dotnet.tar.gz" \
  "https://builds.dotnet.microsoft.com/dotnet/Sdk/$dotnet_version/dotnet-sdk-$dotnet_version-linux-x64.tar.gz"
echo "$dotnet_sha256  $root/dotnet.tar.gz" | sha256sum -c -
tar -xzf "$root/dotnet.tar.gz" -C "$root/dotnet"
rm "$root/dotnet.tar.gz"

export DOTNET_ROOT="$root/dotnet" DOTNET_MULTILEVEL_LOOKUP=0 DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
[[ "$("$root/godot4" --version)" == "$godot_version.stable.official."* ]]
[[ "$("$root/dotnet/dotnet" --version)" == "$dotnet_version" ]]
printf "%s\n" "$root" "$root/dotnet" >> "$GITHUB_PATH"
printf "%s\n" "DOTNET_ROOT=$DOTNET_ROOT" "DOTNET_MULTILEVEL_LOOKUP=0" \
  "DOTNET_CLI_TELEMETRY_OPTOUT=1" "DOTNET_NOLOGO=1" >> "$GITHUB_ENV"
echo "Native wire toolchain setup: $((SECONDS - started)) s (Godot $godot_version, .NET SDK $dotnet_version)" >> "$GITHUB_STEP_SUMMARY"
