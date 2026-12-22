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

rustup toolchain install "$rust_version" --profile minimal --component clippy --no-self-update
export RUSTUP_TOOLCHAIN="$rust_version"
target_dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ashfox-bevy-target"
mkdir -p "$target_dir"
export CARGO_TARGET_DIR="$target_dir"

[[ "$(rustc --version)" == "rustc $rust_version "* ]]

cargo check --manifest-path "$bevy_manifest" --workspace --all-targets --all-features --locked
cargo check --manifest-path "$bevy_manifest" --no-default-features --locked
cargo test --manifest-path "$bevy_manifest" --workspace --locked

if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf "%s\n" \
    "RUSTUP_TOOLCHAIN=$RUSTUP_TOOLCHAIN" \
    "CARGO_TARGET_DIR=$CARGO_TARGET_DIR" \
    "ASHFOX_REQUIRE_NATIVE=1" >> "$GITHUB_ENV"
fi
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  echo "Native wire toolchain setup and Bevy checks: $((SECONDS - started)) s (Rust $rust_version)" >> "$GITHUB_STEP_SUMMARY"
fi
