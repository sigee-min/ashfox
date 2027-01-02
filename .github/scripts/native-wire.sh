#!/usr/bin/env bash
set -euo pipefail

# Pinned Rust toolchain matching packages/library/sdk/bevy/Cargo.toml (`rust-version`).
rust_version=1.97.1
bevy_manifest="packages/library/sdk/bevy/Cargo.toml"
started=$SECONDS

if ! command -v rustup >/dev/null 2>&1; then
  echo "ERROR: rustup is required on the native wire shard to install Rust $rust_version" >&2
  exit 1
fi

rustup toolchain install "$rust_version" --profile minimal --target wasm32-unknown-unknown --no-self-update
export RUSTUP_TOOLCHAIN="$rust_version"
target_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ashfox-bevy-target"
export CARGO_TARGET_DIR="$target_dir"
# Share debug=0 across setup and the real-export test so Cargo reuses proc-macros
# and skips DWARF debuginfo emission/linking on Bevy's dev/test graphs.
export CARGO_PROFILE_DEV_DEBUG=0

[[ "$(rustc --version)" == "rustc $rust_version "* ]]

# The voxel core has its own lock file and target folder: one build job beside the Bevy builds.
CARGO_BUILD_JOBS=1 CARGO_TARGET_DIR="$target_dir-voxel" node scripts/quality/ciUnit.mjs voxel &
voxel=$!
trap 'kill "$voxel" 2>/dev/null && wait "$voxel" || true' EXIT

# Bevy audio links ALSA on Linux.
sudo apt-get update && sudo apt-get install -y --no-install-recommends libasound2-dev

cargo check --manifest-path "$bevy_manifest" --workspace --all-targets --all-features --locked
cargo check --manifest-path "$bevy_manifest" --no-default-features --locked
VK_DRIVER_FILES=/opt/google/chrome/vk_swiftshader_icd.json cargo test --manifest-path "$bevy_manifest" --workspace --no-default-features --locked
wait "$voxel"

if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf "%s\n" \
    "RUSTUP_TOOLCHAIN=$RUSTUP_TOOLCHAIN" \
    "CARGO_TARGET_DIR=$CARGO_TARGET_DIR" \
    "CARGO_PROFILE_DEV_DEBUG=$CARGO_PROFILE_DEV_DEBUG" \
    "ASHFOX_REQUIRE_NATIVE=1" >> "$GITHUB_ENV"
fi
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  echo "Native wire toolchain setup and Bevy checks: $((SECONDS - started)) s (Rust $rust_version)" >> "$GITHUB_STEP_SUMMARY"
fi
