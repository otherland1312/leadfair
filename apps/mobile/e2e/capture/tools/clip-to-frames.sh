#!/usr/bin/env bash
# A video (e.g. a camera-app recording of a card being picked up) -> a frame folder the replay harness
# reads (f<index>_<t>ms.jpg at the given rate). Not the analysis feed (no CameraX exposure/rotation), so
# prefer the in-app recorder (pull-frames.sh); useful for quick what-ifs.
#   clip-to-frames.sh <video.mp4> <outdir> [fps=15] [width=1600]
set -euo pipefail
in=${1:?video}; out=${2:?outdir}; fps=${3:-15}; w=${4:-1600}
mkdir -p "$out"
tmp=$(mktemp -d)
ffmpeg -loglevel error -i "$in" -vf "fps=$fps,scale=$w:-2" -q:v 3 "$tmp/%05d.jpg"
i=0
for f in $(ls "$tmp" | sort); do
  t=$(( i * 1000 / fps ))
  mv "$tmp/$f" "$(printf '%s/f%05d_%dms.jpg' "$out" "$i" "$t")"
  i=$((i + 1))
done
rmdir "$tmp"
echo '{"card": true, "note": "set inViewMs (ms) when the card is fully in view and held"}' > "$out/clip.json"
echo "$i frames -> $out"
