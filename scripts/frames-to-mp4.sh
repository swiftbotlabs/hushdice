#!/usr/bin/env bash
# Turn the screencast frames of scripts/play-web.cjs into an mp4 with real timing. Usage: scripts/frames-to-mp4.sh <OUT dir>
set -euo pipefail
OUT="$1"; F="$OUT/frames"
python3 - "$F" <<'PY'
import sys, os
d = sys.argv[1]; rows = [l.split() for l in open(os.path.join(d, "times.txt")) if l.strip()]
with open(os.path.join(d, "list.txt"), "w") as o:
    for i, (name, t) in enumerate(rows):
        dur = float(rows[i + 1][1]) - float(t) if i + 1 < len(rows) else 1.0
        o.write(f"file '{name}'\nduration {max(dur, 0.001):.3f}\n")
    o.write(f"file '{rows[-1][0]}'\n")
PY
ffmpeg -y -loglevel error -f concat -safe 0 -i "$F/list.txt" -vf "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p" -c:v libx264 -crf 20 "$OUT/play.mp4"
echo "$OUT/play.mp4"
