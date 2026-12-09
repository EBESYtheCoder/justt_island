#!/usr/bin/env bash
# Installs the offline voice helper for Justt Island:
#   - a small Python venv with Vosk
#   - the English Vosk model (~40 MB, downloaded once)
#   - a systemd user service that listens on org.justt.Voice
#
# Run it from the extension folder: ./voice/install.sh
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/justt-island/voice"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
MODEL_URL="https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip"
MODEL_NAME="vosk-model-small-en-us-0.15"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

for tool in python3 pip3 curl unzip pw-record; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

python3 -c 'import gi' >/dev/null 2>&1 || die "python3-gi is required (install python3-gi)"
python3 -c 'import venv' >/dev/null 2>&1 || die "python3-venv is required"

mkdir -p "$DATA" "$UNIT_DIR"

say "Creating the Python environment in $DATA/venv"
if [ ! -x "$DATA/venv/bin/python" ]; then
    python3 -m venv --system-site-packages "$DATA/venv"
fi

say "Installing Vosk"
"$DATA/venv/bin/pip" install --quiet --upgrade pip wheel
"$DATA/venv/bin/pip" install --quiet vosk==0.3.45

say "Installing the helper"
install -m 0644 "$SRC/daemon.py" "$DATA/daemon.py"

if [ ! -d "$DATA/model/am" ]; then
    say "Downloading the English model (~40 MB)"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    curl -fL --progress-bar -o "$tmp/model.zip" "$MODEL_URL"
    unzip -q "$tmp/model.zip" -d "$DATA"
    if [ -d "$DATA/$MODEL_NAME" ]; then
        rm -rf "$DATA/model"
        mv "$DATA/$MODEL_NAME" "$DATA/model"
    fi
fi

[ -d "$DATA/model/am" ] || [ -d "$DATA/model/$MODEL_NAME/am" ] || die "the model did not unpack correctly"

say "Installing the systemd user service"
sed "s|@DATA@|$DATA|g" "$SRC/justt-voice.service.in" > "$UNIT_DIR/justt-voice.service"
systemctl --user daemon-reload
systemctl --user enable justt-voice.service
systemctl --user restart justt-voice.service

say "Done. The helper is running."
systemctl --user --no-pager status justt-voice.service | head -n 6 || true
