#!/usr/bin/env bash
set -euo pipefail

# Single source of truth build & asset sync pipeline for AlOsta (Android APK + Web PWA + GitHub Pages)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[1/3] Compiling React JSX sources with esbuild..."
npx --yes esbuild src/app-source.jsx --outfile=vendor/app-compiled.js --jsx=transform --minify --charset=utf8 --target=es2020
npx --yes esbuild src/dashboard-source.jsx --outfile=vendor/dashboard-compiled.js --jsx=transform --minify --charset=utf8 --target=es2020

echo "[2/3] Syncing web shells & compiled bundles to Android assets and public/..."
cp index.html dashboard.html privacy-policy.html sw.js app/src/main/assets/
cp vendor/alosta-engine.js vendor/app-compiled.js vendor/dashboard-compiled.js app/src/main/assets/vendor/
cp index.html dashboard.html download.html privacy-policy.html sw.js public/
cp vendor/alosta-engine.js vendor/app-compiled.js vendor/dashboard-compiled.js public/vendor/

echo "[3/3] Running full Node test suite..."
node --test tests/*.test.js
echo "Build & sync completed cleanly."
