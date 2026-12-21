#!/usr/bin/env bash
# Collects what the browser loads into dist/web, for Cloudflare Worker assets:
# the 3D twin (apps/server/public) plus the two three.js files its import map points at.
# On Node, main.ts serves the same paths straight from public/ and node_modules.
set -euo pipefail
cd "$(dirname "$0")/.."
out=dist/web
rm -rf "$out"
mkdir -p "$out/vendor/three/build" "$out/vendor/three/examples/jsm/controls"
cp -R apps/server/public/. "$out/"
cp node_modules/three/build/three.module.js "$out/vendor/three/build/"
cp node_modules/three/examples/jsm/controls/OrbitControls.js "$out/vendor/three/examples/jsm/controls/"
echo "web assets → $out ($(find "$out" -type f | wc -l) files)"
