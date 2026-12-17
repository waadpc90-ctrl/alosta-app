#!/usr/bin/env bash
set -euo pipefail

# Single source of truth build & asset sync pipeline for AlOsta (Android APK + Web PWA + GitHub Pages)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[1/3] Compiling React JSX sources with esbuild..."
npx --yes esbuild src/app-source.jsx --outfile=vendor/app-compiled.js --jsx=transform --minify --charset=utf8 --target=es2020
npx --yes esbuild src/dashboard-source.jsx --outfile=vendor/dashboard-compiled.js --jsx=transform --minify --charset=utf8 --target=es2020

echo "[2/3] Syncing web shells & compiled bundles to Android assets and public/ (Main App only on public/)..."
cp index.html dashboard.html privacy-policy.html sw.js app/src/main/assets/
cp vendor/alosta-engine.js vendor/app-compiled.js vendor/dashboard-compiled.js app/src/main/assets/vendor/
cp index.html download.html privacy-policy.html sw.js public/
cp vendor/alosta-engine.js vendor/app-compiled.js public/vendor/
rm -f public/dashboard.html public/vendor/dashboard-compiled.js public/AlOsta_Dashboard.apk public/AlOsta_All_APKs.zip

echo "[2b] Syncing Main App APK to public/ (Dashboard & combined ZIP stay private/local only)..."
if [ -f AlOsta_App.apk ]; then
  cp AlOsta_App.apk public/AlOsta_App.apk
fi
if [ -f AlOsta_App.apk ] && [ -f AlOsta_Dashboard.apk ]; then
  rm -f AlOsta_All_APKs.zip && zip -q -j AlOsta_All_APKs.zip AlOsta_App.apk AlOsta_Dashboard.apk
fi

echo "[2c] Regenerating server-side legacy password verifier from the client source..."
node scripts/gen-legacy-verify.js

echo "[3/3] Running full Node test suite..."
node --test tests/*.test.js
echo "Build & sync completed cleanly."
