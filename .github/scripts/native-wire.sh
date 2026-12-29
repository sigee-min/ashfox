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
mkdir -p "$target_dir"
export CARGO_TARGET_DIR="$target_dir"
# Share debug=0 across setup and the real-export test so Cargo reuses proc-macros
# and skips DWARF debuginfo emission/linking on Bevy's dev/test graphs.
export CARGO_PROFILE_DEV_DEBUG=0

[[ "$(rustc --version)" == "rustc $rust_version "* ]]

# Bevy audio links ALSA on Linux.
sudo apt-get update && sudo apt-get install -y --no-install-recommends libasound2-dev

cargo check --manifest-path "$bevy_manifest" --workspace --all-targets --all-features --locked
cargo check --manifest-path "$bevy_manifest" --no-default-features --locked
cargo build --manifest-path "$bevy_manifest" --no-default-features --example headless --locked
VK_DRIVER_FILES=/opt/google/chrome/vk_swiftshader_icd.json cargo test --manifest-path "$bevy_manifest" --workspace --locked
voxel_manifest="packages/library/sdk/voxel-core/Cargo.toml"
cargo test --manifest-path "$voxel_manifest"
cargo build --release --example vectors --target wasm32-unknown-unknown --manifest-path "$voxel_manifest"
node -e 'WebAssembly.instantiate(require("fs").readFileSync(process.argv[1])).then(({instance})=>{process.exitCode=instance.exports.main(0,0)})' "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/examples/vectors.wasm"

node scripts/buildVoxel.js --rebuild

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
