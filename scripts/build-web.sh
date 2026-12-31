#!/usr/bin/env bash
set -euo pipefail

# Single source of truth build & asset sync pipeline for AlOsta (Android APK + Web PWA + GitHub Pages)
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[1/3] Compiling React JSX sources with esbuild..."
npx --yes esbuild src/app-source.jsx --outfile=vendor/app-compiled.js --jsx=transform --minify --charset=utf8 --target=es2020
if [ -f src/dashboard-source.jsx ]; then
  npx --yes esbuild src/dashboard-source.jsx --outfile=vendor/dashboard-compiled.js --jsx=transform --minify --charset=utf8 --target=es2020
else
  echo "    (Skipping Dashboard compile: src/dashboard-source.jsx not present)"
fi

echo "[2/3] Syncing web shells & compiled bundles to Android assets and public/ (Main App only on public/)..."
cp index.html privacy-policy.html terms-of-use.html sw.js app/src/main/assets/
if [ -f dashboard.html ]; then
  cp dashboard.html app/src/main/assets/
fi
cp vendor/alosta-engine.js vendor/app-compiled.js app/src/main/assets/vendor/
if [ -f vendor/dashboard-compiled.js ]; then
  cp vendor/dashboard-compiled.js app/src/main/assets/vendor/
fi
cp index.html download.html privacy-policy.html terms-of-use.html 404.html sitemap.xml robots.txt sw.js public/
cp vendor/alosta-engine.js vendor/app-compiled.js public/vendor/
rm -f public/dashboard.html public/vendor/dashboard-compiled.js public/AlOsta_Dashboard.apk public/AlOsta_All_APKs.zip

echo "[2b] Syncing Main App APK to public/ (Dashboard & combined ZIP stay private/local only)..."
if [ -f AlOsta_App.apk ]; then
  cp AlOsta_App.apk public/AlOsta_App.apk
fi
if [ -f AlOsta_App.apk ] && [ -f AlOsta_Dashboard.apk ]; then
  rm -f AlOsta_All_APKs.zip && zip -q -j AlOsta_All_APKs.zip AlOsta_App.apk AlOsta_Dashboard.apk
fi

if [ -f scripts/gen-legacy-verify.js ]; then
  echo "[2c] Regenerating server-side legacy password verifier from the client source..."
  node scripts/gen-legacy-verify.js
else
  echo "[2c] Skipping legacy password verifier (scripts/gen-legacy-verify.js not present)."
fi

if compgen -G "tests/*.test.js" > /dev/null; then
  echo "[3/3] Running full Node test suite..."
  node --test tests/*.test.js
else
  echo "[3/3] Skipping Node test suite (tests/*.test.js not present)."
fi
echo "Build & sync completed cleanly."
