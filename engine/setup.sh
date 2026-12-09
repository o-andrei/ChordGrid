#!/bin/sh
# Creates engine/.venv with everything analyze.py needs. Needs Homebrew python@3.11.
set -e
cd "$(dirname "$0")"
PY=${PYTHON:-/opt/homebrew/bin/python3.11}
"$PY" -m venv .venv
.venv/bin/pip install -q --upgrade pip wheel
.venv/bin/pip install -q -r requirements.txt
.venv/bin/python -c "import essentia, librosa, mido; print('engine ready')"
