#!/bin/sh

set -eu

esbuild \
  src/plugin/*.ts \
  --outfile=src/plugin/index.js \
  --bundle \
  --format=iife \
  --target=es2025 \
  --minify \
  --define:__WMATA_API_KEY__="\"${WMATA_API_KEY:-}\""
