# WMATA With You

This repository is a Pebble smartwatch app for checking train arrival times on WMATA (the Washington, D.C. subway system, aka "Metro" or "Metrorail"), using the WMATA (Washington Metropolican Area Transit Authority) API.

Documentation for the WMATA API is available at <https://developer.wmata.com>.

## Development

- [Pebble SDK](https://developer.repebble.com/llms.txt): required for packaging, building, and testing Pebble smartwatch apps. The core smartwatch application is written in C.
- [Alloy](https://developer.repebble.com/guides/alloy/llms-full.txt): On-device Javascript runtime. Generally compatible with ES6+ (ES2025, ECMA-419) with some quirks. Based on the [Moddable XS Engine](https://www.moddable.com/documentation/readme); see [_XS Conformance_](https://www.moddable.com/documentation/xs/XS%20Conformance) for the subset of functions available.
- `mise`: tools and environment management. Prefix all other tool commands with `mise exec --`, e.g. `mise exec -- yarn install`. Prefer using Mise tasks for common actions.
- `yarn`: packages. Use `mise run install` to set up the repo and install dependencies.
- `dprint`: formatting. Use `mise run format` to quickly format files.
- `mocha`: unit and integration tests. Use `mise run test` and `mise run test-integration` to run tests.
- `fnox`: secrets. Optional; only used for integration tests. fnox configs are not committed and must configure a `WMATA_API_KEY` environment variable.

## File Structure

This app follows a directory structure similar to the Alloy default:

```
wmata-with-you/
  build/                # Build artifacts output directory (contents not committed)
  scripts/
    build-plugin.mjs    # Compiles wmata-api Typescript package to watch-compatible Javascript
    pack-plugin-pbw.py  # Packages final .pbw watch app
  src/
    pkjs/
      index.js          # Presentation layer. Handles forwarding data from the plugin to the UI of the app
    c/
      main.c            # UI code
    plugin/
      index.js          # Generated from main.ts by scripts/build-plugin.mjs
      main.ts           # Bulk of the business logic of the app. Handles geolocation, data fetching and parsing, configuration
  resources/            # App resources (images, fonts)
  package.json          # App manifest
  wscript               # Waf build script
```
