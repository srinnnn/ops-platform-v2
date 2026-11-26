#!/usr/bin/env bash
set -euo pipefail
scratch=$(mktemp -d)
cleanup() {
  rm -f "$scratch/gitleaks" "$scratch/gitleaks.tar.gz"
  rmdir "$scratch"
}
trap cleanup EXIT
curl --fail --location --silent --show-error --retry 2 \
  https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz \
  -o "$scratch/gitleaks.tar.gz"
echo "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  $scratch/gitleaks.tar.gz" | sha256sum --check
tar -xzf "$scratch/gitleaks.tar.gz" -C "$scratch" gitleaks
base="${1:?expected a base SHA or --all}"
if [[ "$base" == "--all" ]]; then
  range=HEAD
elif [[ "$base" =~ ^[[:xdigit:]]{40}$ ]]; then
  range="$base..HEAD"
else
  echo "Invalid base commit" >&2
  exit 2
fi
"$scratch/gitleaks" git --config .gitleaks.toml --redact --no-banner --log-opts="$range" .
