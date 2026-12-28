#!/bin/bash
# The requirements, test cases, user stories and decisions as web pages.
# Usage: docs/requirements/render.sh FOLDER   (needs uv; FOLDER must be empty or missing)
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
(cd "$tmp/leadfair" && uvx -q strictdoc@0.33.1 export . --formats=html --output-dir "$tmp/out" > "$tmp/log" 2>&1) || { cat "$tmp/log"; exit 1; }
! grep -iE "^(warning|error)" "$tmp/log" || exit 1
cat docs/requirements/style.css >> "$tmp/out/html/_static/node_content.css"
rm -rf "$tmp"/out/html/_static/{mathjax,mermaid,plantuml,nestor}      # not used here
mkdir -p "$out"; cp -R "$tmp/out/html/." "$out/"
echo "$out/index.html"
