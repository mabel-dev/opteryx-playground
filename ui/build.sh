#!/bin/sh
# Rebuild static/vendor/editor.js from ui/editor.js. The output is committed, so
# the container image needs no node. Run after changing editor.js or bumping a
# CodeMirror package.
set -e
cd "$(dirname "$0")"
npm install --silent
mkdir -p ../static/vendor
npx esbuild editor.js --bundle --minify --format=iife --global-name=PlaygroundEditor \
  --target=es2020 --legal-comments=eof --outfile=../static/vendor/editor.js
