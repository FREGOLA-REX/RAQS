#!/usr/bin/env bash
# Install the local speech-to-text server for voice input (§240): CrispASR's Linux x86-64 CPU build and the
# Cohere Transcribe 2 Nano Q8_0 GGUF model, both pinned and checked by SHA-256.
#
#   bash studio/scripts/install-asr.sh [DIR]      (default DIR: ~/.local/share/raqs/asr)
#
# Studio finds them there by itself; elsewhere, set RAQS_ASR_BIN and RAQS_ASR_MODEL. About 530 MB to download.
set -euo pipefail

dir="${1:-$HOME/.local/share/raqs/asr}"
crispasr_version="v0.8.57"
crispasr_file="crispasr-linux-x86_64.tar.gz"
crispasr_sha256="fbe7f34ce647eb0c76e020bc2295c37d17ae8f166a3a9f009c16877aaec838d4"
model_revision="3288e3c84a0c6deb017035da4ff25406c2874f4e"
model_file="cohere-transcribe-2-nano-q8_0.gguf"
model_sha256="190d17c4cc5eb57cea55d4b8dae41ec1c033c6f7e8a7bd1efcd526d0cc4e9037"

if [ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]; then
  echo "This script installs the Linux x86-64 build only." >&2
  exit 1
fi

mkdir -p "$dir"
cd "$dir"

fetch() {  # fetch URL FILE SHA256: download unless a verified copy is already there
  local url="$1" file="$2" sha="$3"
  if [ -f "$file" ] && echo "$sha  $file" | sha256sum --check --status; then
    echo "already present: $file"
    return
  fi
  echo "downloading $file"
  curl --fail --location --silent --show-error --output "$file.partial" "$url"
  echo "$sha  $file.partial" | sha256sum --check --quiet
  mv "$file.partial" "$file"
}

fetch "https://github.com/CrispStrobe/CrispASR/releases/download/$crispasr_version/$crispasr_file" "$crispasr_file" "$crispasr_sha256"
fetch "https://huggingface.co/cstr/cohere-transcribe-2.0-nano-GGUF/resolve/$model_revision/$model_file" "$model_file" "$model_sha256"
tar -xzf "$crispasr_file"

echo "Installed in $dir:"
echo "  RAQS_ASR_BIN=$dir/crispasr-linux-x86_64/crispasr"
echo "  RAQS_ASR_MODEL=$dir/$model_file"
