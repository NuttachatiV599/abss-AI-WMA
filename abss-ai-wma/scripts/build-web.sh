#!/usr/bin/env bash
# Collects what the browser loads into dist/web, for Cloudflare Worker assets:
# the pages (apps/server/public), the two three.js files the 3D twin imports, and the barcode
# reader (scanner.js) and writer (encoder.js).
# On Node, main.ts serves the same paths straight from public/ and node_modules.
set -euo pipefail
cd "$(dirname "$0")/.."
out=dist/web
rm -rf "$out"
mkdir -p "$out/vendor/three/build" "$out/vendor/three/examples/jsm/controls" "$out/vendor/zxing/es/reader" "$out/vendor/zxing/reader" "$out/vendor/zxing/es/writer" "$out/vendor/zxing/writer"
cp -R apps/server/public/. "$out/"
rm "$out"/*.d.ts
cp node_modules/three/build/three.module.js "$out/vendor/three/build/"
cp node_modules/three/examples/jsm/controls/OrbitControls.js "$out/vendor/three/examples/jsm/controls/"
cp node_modules/zxing-wasm/dist/es/share.js "$out/vendor/zxing/es/"
cp node_modules/zxing-wasm/dist/es/reader/index.js "$out/vendor/zxing/es/reader/"
cp node_modules/zxing-wasm/dist/reader/zxing_reader.wasm "$out/vendor/zxing/reader/"
cp node_modules/zxing-wasm/dist/es/writer/index.js "$out/vendor/zxing/es/writer/"
cp node_modules/zxing-wasm/dist/writer/zxing_writer.wasm "$out/vendor/zxing/writer/"
cp node_modules/zxing-wasm/LICENSE "$out/vendor/zxing/"
echo "web assets → $out ($(find "$out" -type f | wc -l) files)"
