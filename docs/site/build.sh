#!/bin/bash
# The web page: the start page at the top, the requirements in the folder requirements.
# Usage: docs/site/build.sh FOLDER   (needs uv and node; FOLDER must be empty or missing)
set -euo pipefail
cd "$(dirname "$0")/../.."; out=$(realpath -m "$1")
docs/requirements/render.sh "$out/requirements"
mkdir -p "$out"/{fonts,brand,img,screenshots}
cp docs/site/index.html docs/site/site.css docs/site/og.png "$out/"
cp docs/site/fonts/* "$out/fonts/"
cp packages/design-tokens/brand/leadfair-{lockup,lockup-mono,mark,mark-mono}.svg "$out/brand/"
cp docs/img/*.svg "$out/img/"
cp docs/screenshots/*.png docs/screenshots/*.gif "$out/screenshots/"
links=$(grep -oE "(src|srcset|href)=\"[^\"#]+\"" "$out/index.html" | cut -d"\"" -f2 | grep -v "^https:" || true)
links+=" $(grep -oE "url\(\"[^\"]+\"\)" "$out/site.css" | cut -d"\"" -f2 || true)"
links+=" $(grep -oE "og:image\" content=\"https://otherland1312.github.io/leadfair/[^\"]+" "$out/index.html" | sed "s|.*/leadfair/||" || true)"
for l in $links; do      # every file that the page points to exists
  [ -e "$out/$l" ] || { echo "docs/site: $l does not exist"; exit 1; }
done
echo "$out/index.html"
