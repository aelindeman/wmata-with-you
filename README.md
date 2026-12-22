# DC Metro (`wmata-pebble`)

A Pebble watchapp and plugin for live Washington, D.C. Metrorail departures, service alerts, and station elevator/escalator outages and hours. Adapted from Core Devices' `nyc-subway` app, powered by [`@aelindeman/wmata-api`](../wmata-api), and using assets from `wmata-with-you`.

## Features

- **Nearby stations**: Finds stations with an entrance within 800 m (or the single nearest station), up to 5. Transfer stations (`Metro Center`, `Gallery Pl-Chinatown`, `L'Enfant Plaza`, `Fort Totten`) are grouped as a single station.
- **Live departures**: Shows line bullet (color-coded on color watches), destination, and up to 3 arrival times (`BRD`, `ARR`, `DLY`, or minutes), bracketing or hiding trains sooner than your walk time.
- **Filters**: Filter departures per station by line and destination.
- **Alerts**: Highlights active WMATA rail delays (filled circle `!`) and advisories (square `!`).
- **Detail view**: Selecting a train row shows active alerts on that line, upcoming trains with car counts and exact statuses, station elevator/escalator outages (selectable for full description and estimated return), today's opening/last-train hours, and station entrances (selectable to open in Google Maps on your phone).
- **Plugin sources**: Exposes `transit/departures`, `transit/alert`, and `transit/station_info`.

## Development

The plugin bundles `@aelindeman/wmata-api` into `src/plugin/index.js` using `esbuild` and injects `WMATA_API_KEY` at build time. Because the key is compiled into `src/plugin/index.js`, that generated file is listed in `.gitignore` and must not be committed.

### Install tools and dependencies

`mise.toml` installs `fnox`, `node`, `uv`, `yarn`, and `pebble-tool` (via `mise`'s `uv`-backed `pypi:pebble-tool` backend):

```sh
mise install
mise run install
# or: yarn install
```

### Install the Pebble SDK

```sh
mise run install-pebble-sdk
```

This runs automatically as a dependency of `mise run build` and is a no-op once an SDK is active.

### Run tests

Runs the plugin bundle build with a dummy test key (`--test`) and executes unit tests inside a restricted VM matching Pebble's plugin runtime (no timers, `AbortController`, `process`, or `URL`):

```sh
mise run test
# or: yarn test
```

### Build plugin and package `.pbw`

Configure `WMATA_API_KEY` in `fnox.local.toml` (already listed in `.gitignore`), then run:

```sh
mise run build
```

This ensures the Pebble SDK is installed, injects `WMATA_API_KEY` via `fnox exec`, bundles `src/plugin/index.js`, compiles the C watchapp for all target platforms, and packages `build/wmata-pebble.pbw`.

To build without `fnox`:

```sh
WMATA_API_KEY=your-key mise exec -- yarn build
```
