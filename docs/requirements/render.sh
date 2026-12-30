#!/bin/bash
# The requirements, test cases, user stories and decisions as web pages. StrictDoc reads the "@relation" markers in
# the code and test sources and shows them as File relations; each acceptance criterion also lists its tests by name
# (tools/trace/criteria-tests.ts fills a TESTS field into the copy of stories.sdoc).
# Usage: docs/requirements/render.sh FOLDER   (needs uv and node; FOLDER must be empty or missing)
set -euo pipefail
cd "$(dirname "$0")/../.."
out=$(realpath -m "$1")
[ -e "$out" ] && [ -n "$(ls -A "$out")" ] && { echo "$out is not empty"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/leadfair/docs/requirements"
cp docs/requirements/*.sdoc "$tmp/leadfair/docs/requirements/"
version=$(node -p 'require("./package.json").version')
sed -i "0,/^TITLE: .*/s//&\nVERSION: $version/" "$tmp"/leadfair/docs/requirements/*.sdoc
cp docs/requirements/strictdoc_config.py "$tmp/leadfair/"
node tools/trace/criteria-tests.ts "$tmp/leadfair" > /dev/null
# the source files with markers, as they are in the working tree (StrictDoc renders a page for each)
node tools/trace/markers.ts --list | while read -r f; do mkdir -p "$tmp/leadfair/$(dirname "$f")"; cp "$f" "$tmp/leadfair/$f"; done
(cd "$tmp/leadfair" && uvx -q strictdoc@0.33.1 export . --formats=html --output-dir "$tmp/out" > "$tmp/log" 2>&1) || { cat "$tmp/log"; exit 1; }
! grep -iE "^(warning|error)" "$tmp/log" || exit 1
cat docs/requirements/style.css >> "$tmp/out/html/_static/node_content.css"
# Mermaid with the ELK layout and the leadfair settings (see docs/requirements/mermaid-elk.js)
(cd docs/requirements/vendor/layout-elk && sha256sum -c --quiet SHA256SUMS)
mkdir -p "$tmp/out/html/_static/mermaid/elk"
cp -R docs/requirements/vendor/layout-elk/{mermaid-layout-elk.esm.min.mjs,chunks,LICENSE*} "$tmp/out/html/_static/mermaid/elk/"
printf '\n' >> "$tmp/out/html/_static/mermaid/mermaid.min.js"
cat docs/requirements/mermaid-elk.js >> "$tmp/out/html/_static/mermaid/mermaid.min.js"
rm -rf "$tmp"/out/html/_static/{mathjax,plantuml,nestor}      # not used here
mkdir -p "$out"; cp -R "$tmp/out/html/." "$out/"
echo "$out/index.html"
