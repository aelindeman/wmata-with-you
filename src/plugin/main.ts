import {
  createWmataClient,
  type ElevatorIncident,
  type RailIncident,
  type RailPrediction,
  type RailStation,
  type RailStationTimes,
  type StationDaySchedule,
} from "@aelindeman/wmata-api";

declare const __WMATA_API_KEY__: string;

interface PebbleSourceRequest {
  category?: string;
  item?: string;
  first?: boolean;
}

interface PebbleSourceResponder {
  data(payload: Record<string, unknown>): void;
  error(code: string, message: string): void;
}

interface PebbleConfigMessage {
  type?: string;
  settings?: Record<string, unknown>;
}

interface PebbleHost {
  registerSourceHandler(
    handler: (request: PebbleSourceRequest, respond: PebbleSourceResponder) => void,
  ): void;
  registerConfigHandler(
    handler: (
      message: PebbleConfigMessage,
      respond: (reply: Record<string, unknown>) => void,
    ) => void,
  ): void;
  refreshSources(sources: string[]): void;
  subscribeSource(source: { category: string; item: string }): void;
  readSource(source: { category: string; item: string }): Promise<{
    instances: Array<{
      properties: {
        distance: { shortText: { text: string } };
      };
    }>;
  }>;
}

declare const Pebble: PebbleHost;

const RADIUS_M = 800;
const MAX_STATIONS = 5;
const MAX_TIMES = 6;
const WALK_FACTOR = 1.5;
const AT_STATION_M = 150;
const ENTRANCE_TO_PLATFORM_MIN = 2; // stairs, escalators, and fare gates
const VALID_LINES = new Set(["RD", "OR", "YL", "GR", "BL", "SV"]);
const WEEKDAYS: Array<keyof Pick<
  RailStationTimes,
  "Sunday" | "Monday" | "Tuesday" | "Wednesday" | "Thursday" | "Friday" | "Saturday"
>> = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const SETTINGS_KEY = "settings";
const FIX_MAX_AGE_MS = 20 * 1000;
const START_FIX_MAX_AGE_MS = 5 * 60 * 1000;
const START_STALE_MS = 60 * 1000;
const LAST_FIX_KEY = "lastFix";

const DIRECTORY_CACHE_KEY = "wmata_directory_v2";
const DIRECTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PREDICTIONS_CACHE_KEY = "wmata_predictions";
const INCIDENTS_CACHE_KEY = "wmata_incidents";
const INCIDENTS_REFRESH_MS = 5 * 60 * 1000;
const CACHE_SLACK_MS = 5 * 1000;

interface Settings {
  refreshSec: number;
  missedTrains: string;
  horizonMin: number;
  walkMPerMin: number;
  alerts: string;
  textSize: string;
}

const DEFAULT_SETTINGS: Settings = {
  refreshSec: 60,
  missedTrains: "bracket",
  horizonMin: 30,
  walkMPerMin: 80,
  alerts: "all",
  textSize: "watch",
};

const UNITS = { category: "preferences", item: "units" };

interface CompactEntrance {
  name: string;
  lat: number;
  lon: number;
}

interface CompactStop {
  code: string;
  name: string;
  lines: string[];
  lat: number;
  lon: number;
  together: string[];
}

type DayHours = [string, string]; // [openHHMM, lastHHMM]

interface Directory {
  at: number;
  stops: CompactStop[];
  entrances: Record<string, CompactEntrance[]>; // code -> entrances
  times: Record<string, Record<string, DayHours>>; // code -> weekday index ("0".."6") -> [open, last]
}

interface GroupedStation {
  name: string;
  codes: string[];
  stops: CompactStop[];
  lines: string[];
  entrances: CompactEntrance[];
  meters: number;
  platformMeters: number;
}

interface PredictionsCache {
  key: string;
  at: number;
  trains: RailPrediction[];
}

interface IncidentsCache {
  at: number;
  railIncidents: RailIncident[];
  elevatorIncidents: ElevatorIncident[];
}

interface ParsedTrain {
  mins: number;
  label: string;
  isDelayed: boolean;
  time: number;
  cars: string;
}

interface Fix {
  latitude: number;
  longitude: number;
  at: number;
}

const client = createWmataClient({
  apiKey: __WMATA_API_KEY__,
  fetch,
});

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

function unique<T>(values: T[]): T[] {
  return values.filter((v, i) => values.indexOf(v) === i);
}

function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.pow(Math.sin(dLat / 2), 2) +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.pow(Math.sin(dLon / 2), 2);
  return 6371000 * 2 * Math.asin(Math.sqrt(a));
}

function extractLines(station: RailStation): string[] {
  const raw = [station.LineCode1, station.LineCode2, station.LineCode3, station.LineCode4];
  const lines: string[] = [];
  for (const code of raw) {
    const norm = code ? code.trim().toUpperCase() : "";
    if (norm && VALID_LINES.has(norm) && lines.indexOf(norm) < 0) {
      lines.push(norm);
    }
  }
  return lines.sort();
}

function toServiceMinutes(hhmm: string): number {
  const parts = hhmm.split(":");
  if (parts.length < 2) return -1;
  let h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(m)) return -1;
  // Treat after-midnight service hours (00:00–03:59) as end of the previous service day.
  if (h < 4) h += 24;
  return h * 60 + m;
}

function latestLastTrain(day?: StationDaySchedule): string {
  if (!day || !Array.isArray(day.LastTrains) || !day.LastTrains.length) return "";
  let best = "";
  let bestMin = -1;
  for (const t of day.LastTrains) {
    if (!t || !t.Time) continue;
    const mins = toServiceMinutes(t.Time);
    if (mins > bestMin) {
      bestMin = mins;
      best = t.Time;
    }
  }
  return best;
}

function formatTime12h(hhmm: string): string {
  const parts = hhmm.split(":");
  if (parts.length < 2) return hhmm;
  const h24 = parseInt(parts[0], 10);
  const m = parts[1];
  if (isNaN(h24)) return hhmm;
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${m} ${period}`;
}

function roundCoord(n: number): number {
  return Math.round(n * 100000) / 100000;
}

function loadDirectory(): Promise<Directory> {
  const cached = readJson<Directory>(DIRECTORY_CACHE_KEY);
  if (cached && cached.stops && cached.stops.length && Date.now() - cached.at < DIRECTORY_TTL_MS) {
    return Promise.resolve(cached);
  }
  return Promise.all([
    client.getRailStations(),
    client.getRailStationEntrances().catch(() => ({ Entrances: [] })),
    client.getRailStationTimes().catch(() => ({ StationTimes: [] })),
  ]).then(([stationsResp, entrancesResp, timesResp]) => {
    const stops: CompactStop[] = [];
    for (const s of stationsResp.Stations || []) {
      if (typeof s.Lat !== "number" || typeof s.Lon !== "number") continue;
      const together = [s.StationTogether1, s.StationTogether2]
        .map((c) => (c ? c.trim().toUpperCase() : ""))
        .filter((c) => c.length > 0);
      stops.push({
        code: s.Code.trim().toUpperCase(),
        name: s.Name.trim(),
        lines: extractLines(s),
        lat: roundCoord(s.Lat),
        lon: roundCoord(s.Lon),
        together,
      });
    }

    const entrances: Record<string, CompactEntrance[]> = {};
    const addEntrance = (codeRaw: string | null | undefined, entrance: CompactEntrance) => {
      const code = codeRaw ? codeRaw.trim().toUpperCase() : "";
      if (!code) return;
      if (!entrances[code]) entrances[code] = [];
      entrances[code].push(entrance);
    };
    for (const e of entrancesResp.Entrances || []) {
      if (typeof e.Lat !== "number" || typeof e.Lon !== "number") continue;
      const lat = roundCoord(e.Lat);
      const lon = roundCoord(e.Lon);
      const name = (e.Name || e.Description || "").trim() || `${lat},${lon}`;
      const entrance: CompactEntrance = { name, lat, lon };
      addEntrance(e.StationCode1, entrance);
      addEntrance(e.StationCode2, entrance);
    }

    const times: Record<string, Record<string, DayHours>> = {};
    for (const st of timesResp.StationTimes || []) {
      const code = st.Code.trim().toUpperCase();
      const map: Record<string, DayHours> = {};
      for (let d = 0; d < WEEKDAYS.length; d++) {
        const schedule = st[WEEKDAYS[d]];
        if (schedule && schedule.OpeningTime) {
          map[String(d)] = [schedule.OpeningTime, latestLastTrain(schedule)];
        }
      }
      times[code] = map;
    }

    const dir: Directory = {
      at: Date.now(),
      stops,
      entrances,
      times,
    };
    writeJson(DIRECTORY_CACHE_KEY, dir);
    return dir;
  });
}

function groupedStations(directory: Directory): GroupedStation[] {
  // Group linked transfer stations via StationTogether links or identical trimmed name.
  const byCode: Record<string, CompactStop> = {};
  for (const stop of directory.stops) {
    byCode[stop.code] = stop;
  }

  const visited: Record<string, boolean> = {};
  const groups: CompactStop[][] = [];

  for (const start of directory.stops) {
    if (visited[start.code]) continue;
    const queue = [start];
    const group: CompactStop[] = [];
    visited[start.code] = true;
    while (queue.length) {
      const cur = queue.shift()!;
      group.push(cur);
      for (const linkedCode of cur.together) {
        const linked = byCode[linkedCode];
        if (linked && !visited[linked.code]) {
          visited[linked.code] = true;
          queue.push(linked);
        }
      }
      for (const candidate of directory.stops) {
        if (!visited[candidate.code] && candidate.name === cur.name) {
          visited[candidate.code] = true;
          queue.push(candidate);
        }
      }
    }
    group.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
    groups.push(group);
  }

  return groups.map((stops) => {
    const name = stops[0].name;
    const codes = unique(stops.map((s) => s.code));
    const lines = unique(stops.reduce<string[]>((acc, s) => acc.concat(s.lines), [])).sort();
    const seenEntrances: Record<string, boolean> = {};
    const entrances: CompactEntrance[] = [];
    for (const code of codes) {
      const list = directory.entrances[code];
      if (!list) continue;
      for (const e of list) {
        const key = `${e.name}|${e.lat}|${e.lon}`;
        if (!seenEntrances[key]) {
          seenEntrances[key] = true;
          entrances.push(e);
        }
      }
    }
    return {
      name,
      codes,
      stops,
      lines,
      entrances,
      meters: Infinity,
      platformMeters: Infinity,
    };
  });
}

function nearbyStations(
  directory: Directory,
  lat: number,
  lon: number,
): GroupedStation[] {
  const all = groupedStations(directory)
    .map((station) => {
      let platformMeters = Infinity;
      let meters = Infinity;
      for (const stop of station.stops) {
        platformMeters = Math.min(platformMeters, distanceM(lat, lon, stop.lat, stop.lon));
      }
      if (station.entrances.length) {
        const withDist = station.entrances
          .map((e) => ({ e, d: distanceM(lat, lon, e.lat, e.lon) }))
          .sort((a, b) => a.d - b.d);
        station.entrances = withDist.map((x) => x.e);
        meters = withDist[0].d;
      } else {
        meters = platformMeters;
      }
      station.meters = meters;
      station.platformMeters = platformMeters;
      return station;
    })
    .sort((a, b) => a.meters - b.meters);

  const near = all.filter((s) => s.meters <= RADIUS_M);
  return (near.length ? near : all.slice(0, 1)).slice(0, MAX_STATIONS);
}

function currentPosition(first?: boolean): Promise<Fix> {
  const last = readJson<Fix>(LAST_FIX_KEY);
  if (first && last) return Promise.resolve(last);
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const fix: Fix = {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          at: position.timestamp || Date.now(),
        };
        writeJson(LAST_FIX_KEY, fix);
        resolve(fix);
      },
      (e) => {
        if (last) resolve(last);
        else reject(e);
      },
      { maximumAge: first ? START_FIX_MAX_AGE_MS : FIX_MAX_AGE_MS, timeout: 10 * 1000 },
    );
  });
}

function settings(): Settings {
  const saved = readJson<Record<string, unknown>>(SETTINGS_KEY);
  const out: Record<string, unknown> = {};
  (Object.keys(DEFAULT_SETTINGS) as Array<keyof Settings>).forEach((k) => {
    out[k] = saved && saved[k] !== undefined ? saved[k] : DEFAULT_SETTINGS[k];
  });
  return out as unknown as Settings;
}

function shortText(value: string): { text: string } {
  return { text: String(value) };
}

function distanceText(meters: number, unit: string): string {
  if (unit === "km") {
    return meters < 1000 ? `${Math.round(meters / 10) * 10} m` : `${(meters / 1000).toFixed(1)} km`;
  }
  const miles = meters / 1609.34;
  return miles < 0.1 ? `${Math.round((meters * 3.28084) / 10) * 10} ft` : `${miles.toFixed(1)} mi`;
}

function distanceUnit(): Promise<string> {
  return Pebble.readSource(UNITS)
    .then((envelope) => envelope.instances[0].properties.distance.shortText.text)
    .catch(() => "mi");
}

function predictionsFor(stations: GroupedStation[]): Promise<PredictionsCache> {
  const allCodes = unique(stations.reduce<string[]>((acc, s) => acc.concat(s.codes), [])).sort();
  const key = allCodes.join(",");
  const cached = readJson<PredictionsCache>(PREDICTIONS_CACHE_KEY);
  if (cached && cached.key === key && Date.now() - cached.at < settings().refreshSec * 1000 - CACHE_SLACK_MS) {
    return Promise.resolve(cached);
  }
  return client.getRailPredictions(allCodes).then((response) => {
    const result: PredictionsCache = {
      key,
      at: Date.now(),
      trains: response.Trains || [],
    };
    writeJson(PREDICTIONS_CACHE_KEY, result);
    return result;
  });
}

function cachedIncidents(maxAgeMs: number): IncidentsCache | null {
  const cached = readJson<IncidentsCache>(INCIDENTS_CACHE_KEY);
  return cached && Date.now() - cached.at < maxAgeMs ? cached : null;
}

function incidentsFor(maxAgeMs: number): Promise<IncidentsCache> {
  const cached = cachedIncidents(maxAgeMs);
  if (cached) return Promise.resolve(cached);
  return Promise.all([
    client.getRailIncidents().catch(() => ({ Incidents: [] })),
    client.getElevatorIncidents().catch(() => ({ ElevatorIncidents: [] })),
  ]).then(([rail, elevator]) => {
    const result: IncidentsCache = {
      at: Date.now(),
      railIncidents: rail.Incidents || [],
      elevatorIncidents: elevator.ElevatorIncidents || [],
    };
    writeJson(INCIDENTS_CACHE_KEY, result);
    return result;
  });
}

function parsePrediction(train: RailPrediction, updatedS: number, horizonMin: number): ParsedTrain | null {
  const minRaw = train.Min ? String(train.Min).trim().toUpperCase() : "";
  if (!minRaw || minRaw === "---") return null;

  const carRaw = train.Car ? String(train.Car).trim() : "";
  const cars = /^\d+$/.test(carRaw) ? carRaw : "";

  if (minRaw === "BRD") {
    return { mins: 0, label: "BRD", isDelayed: false, time: updatedS, cars };
  }
  if (minRaw === "ARR") {
    return { mins: 0, label: "ARR", isDelayed: false, time: updatedS, cars };
  }
  if (minRaw === "DLY") {
    return { mins: -1, label: "DLY", isDelayed: true, time: updatedS, cars };
  }
  if (/^\d+$/.test(minRaw)) {
    const n = parseInt(minRaw, 10);
    if (n > horizonMin) return null;
    return { mins: n, label: `${n} min`, isDelayed: false, time: updatedS + n * 60, cars };
  }
  return null;
}

function trainOrderValue(t: ParsedTrain): number {
  return t.isDelayed ? 999 : t.mins;
}

function departures(
  stations: GroupedStation[],
  trains: RailPrediction[],
  updatedS: number,
  prefs: Settings,
  unit: string,
  locatedS: number,
  locating: boolean,
): Array<Record<string, unknown>> {
  const instances: Array<Record<string, unknown>> = [];

  for (const station of stations) {
    const walkMin =
      station.platformMeters <= AT_STATION_M
        ? 0
        : Math.ceil((station.meters * WALK_FACTOR) / prefs.walkMPerMin) + ENTRANCE_TO_PLATFORM_MIN;

    const rows: Record<string, { route: string; dest: string; trains: ParsedTrain[] }> = {};

    for (const train of trains) {
      const locCode = train.LocationCode ? train.LocationCode.trim().toUpperCase() : "";
      if (station.codes.indexOf(locCode) < 0) continue;

      const line = train.Line ? train.Line.trim().toUpperCase() : "";
      if (!VALID_LINES.has(line)) continue;

      const dest = (train.DestinationName || train.Destination || "").trim();
      if (!dest || /^(no passenger|nopssngr|ss|train)$/i.test(dest)) continue;

      const parsed = parsePrediction(train, updatedS, prefs.horizonMin);
      if (!parsed) continue;

      const key = `${line}|${dest}`;
      if (!rows[key]) {
        rows[key] = { route: line, dest, trains: [] };
      }
      rows[key].trains.push(parsed);
    }

    const sortedRows = Object.keys(rows)
      .map((k) => rows[k])
      .sort((a, b) => {
        const aFirst = Math.min(...a.trains.map(trainOrderValue));
        const bFirst = Math.min(...b.trains.map(trainOrderValue));
        return (
          aFirst - bFirst ||
          (a.route < b.route ? -1 : a.route > b.route ? 1 : 0) ||
          (a.dest < b.dest ? -1 : a.dest > b.dest ? 1 : 0)
        );
      });

    for (const row of sortedRows) {
      const rowTrains = row.trains
        .sort((a, b) => trainOrderValue(a) - trainOrderValue(b))
        .slice(0, MAX_TIMES);
      const first = rowTrains[0];
      instances.push({
        instanceId: `${station.codes[0]}-${row.route}-${row.dest}`,
        properties: {
          name: { longText: shortText(`${row.route} to ${row.dest} at ${station.name}`) },
          route: { shortText: shortText(row.route) },
          direction: { longText: shortText(row.dest) },
          station: { longText: shortText(station.name) },
          distance: {
            numericValue: { value: Math.round(station.meters), unit: "m" },
            shortText: shortText(distanceText(station.meters, unit)),
          },
          walk_time: {
            numericValue: { value: walkMin, unit: "min" },
            shortText: shortText(`${walkMin} min`),
          },
          next_departure: {
            timestamp: { value: first.time },
            shortText: shortText(first.label),
          },
          departures: {
            series: {
              timestamp: { values: rowTrains.map((t) => t.time) },
              shortText: { values: rowTrains.map((t) => t.label) },
            },
          },
          upcoming_trains: {
            series: {
              shortText: { values: rowTrains.map((t) => `${t.label}|${t.cars}`) },
            },
          },
          updated: { timestamp: { value: updatedS } },
          located: { timestamp: { value: locatedS } },
          locating: { boolean: { value: locating } },
        },
      });
    }
  }

  return instances;
}

function parseAffectedLines(raw?: string): string[] {
  if (!raw) return [];
  return unique(
    raw
      .split(";")
      .map((s) => s.trim().toUpperCase())
      .filter((s) => VALID_LINES.has(s)),
  );
}

function parseTimestampSec(raw: string | undefined, fallbackS: number): number {
  if (!raw) return fallbackS;
  const ms = Date.parse(raw);
  return isNaN(ms) ? fallbackS : Math.floor(ms / 1000);
}

function alertInstances(
  stations: GroupedStation[],
  incidents: RailIncident[],
  nowS: number,
  prefs: Settings,
): Array<Record<string, unknown>> {
  if (prefs.alerts === "none") return [];

  const instances: Array<{ order: [number, number, number]; data: Record<string, unknown> }> = [];
  for (const incident of incidents) {
    const type = (incident.IncidentType || "Alert").trim();
    const planned = type.toLowerCase() !== "delay";
    if (prefs.alerts === "delays" && planned) continue;

    const affected = parseAffectedLines(incident.LinesAffected);
    if (!affected.length) continue;

    const startS = parseTimestampSec(incident.DateUpdated, nowS);
    stations.forEach((station, stationIndex) => {
      const routes = affected.filter((line) => station.lines.indexOf(line) >= 0);
      if (!routes.length) return;
      instances.push({
        order: [planned ? 1 : 0, stationIndex, -startS],
        data: {
          instanceId: `${incident.IncidentID}@${station.codes[0]}`,
          properties: {
            name: { longText: shortText(`${routes.join(" ")} ${type.toLowerCase()} at ${station.name}`) },
            station: { longText: shortText(station.name) },
            routes: { shortText: shortText(routes.join(" ")), longText: shortText(routes.join(" ")) },
            title: { longText: shortText(type) },
            text: { longText: shortText((incident.Description || "").trim()) },
            planned: { boolean: { value: planned } },
            start: { timestamp: { value: startS } },
          },
        },
      });
    });
  }

  return instances
    .sort((a, b) => {
      for (let i = 0; i < 3; i++) {
        if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i];
      }
      return 0;
    })
    .map((entry) => entry.data);
}

function unitTypeLabel(unitType?: string): string {
  const upper = (unitType || "").trim().toUpperCase();
  if (upper === "ELEVATOR") return "Elevator";
  if (upper === "ESCALATOR") return "Escalator";
  return upper ? upper.charAt(0) + upper.slice(1).toLowerCase() : "Unit";
}

function todayHoursText(directory: Directory, station: GroupedStation, nowDate: Date): string {
  const dayKey = String(nowDate.getDay());
  let earliestOpen = "";
  let earliestOpenMin = Infinity;
  let latestClose = "";
  let latestCloseMin = -1;

  for (const code of station.codes) {
    const entry = directory.times[code]?.[dayKey];
    if (!entry) continue;
    const [open, close] = entry;
    if (open) {
      const m = toServiceMinutes(open);
      if (m >= 0 && m < earliestOpenMin) {
        earliestOpenMin = m;
        earliestOpen = open;
      }
    }
    if (close) {
      const m = toServiceMinutes(close);
      if (m > latestCloseMin) {
        latestCloseMin = m;
        latestClose = close;
      }
    }
  }

  if (!earliestOpen && !latestClose) return "";
  const parts: string[] = [];
  if (earliestOpen) parts.push(`Opens ${formatTime12h(earliestOpen)}`);
  if (latestClose) parts.push(`Last ${formatTime12h(latestClose)}`);
  return parts.join(" · ");
}

function stationInfoInstances(
  directory: Directory,
  stations: GroupedStation[],
  elevatorIncidents: ElevatorIncident[],
  nowDate: Date,
): Array<Record<string, unknown>> {
  return stations.map((station) => {
    const outages = elevatorIncidents.filter(
      (inc) => inc.StationCode && station.codes.indexOf(inc.StationCode.trim().toUpperCase()) >= 0,
    );
    const shortList: string[] = [];
    const longList: string[] = [];

    for (const o of outages) {
      const type = unitTypeLabel(o.UnitType);
      const loc = (o.LocationDescription || "").trim();
      const reason = (o.SymptomDescription || "").trim();
      shortList.push(`${type}: ${loc || reason || "Out of service"}`);

      const details: string[] = [];
      details.push(loc ? `${type} out: ${loc}.` : `${type} out of service.`);
      if (reason) details.push(`Reason: ${reason}.`);
      if (o.EstimatedReturnToService) {
        details.push(`Est. return: ${o.EstimatedReturnToService}.`);
      }
      longList.push(details.join(" "));
    }

    return {
      instanceId: `info-${station.codes[0]}`,
      properties: {
        name: { longText: shortText(`${station.name} info`) },
        station: { longText: shortText(station.name) },
        station_codes: { shortText: shortText(station.codes.join(",")) },
        entrances: {
          series: {
            shortText: { values: station.entrances.map((e) => e.name) },
            longText: {
              values: station.entrances.map(
                (e) => `https://www.google.com/maps/search/?api=1&query=${e.lat},${e.lon}`,
              ),
            },
          },
        },
        hours: { longText: shortText(todayHoursText(directory, station, nowDate)) },
        outages: {
          series: {
            shortText: { values: shortList },
            longText: { values: longList },
          },
        },
      },
    };
  });
}

Pebble.registerSourceHandler((request, respond) => {
  const item = request && request.category === "transit" ? request.item : undefined;
  if (item !== "departures" && item !== "alert" && item !== "station_info") {
    respond.error("INVALID_REQUEST", "Unsupported DC Metro source.");
    return;
  }

  if (item === "alert" && settings().alerts === "none") {
    respond.data({ instances: [] });
    return;
  }

  if (item === "departures") {
    Pebble.subscribeSource(UNITS);
  }

  currentPosition(request.first).then(
    (coords) =>
      loadDirectory().then((directory) => {
        const prefs = settings();
        const stations = nearbyStations(
          directory,
          coords.latitude,
          coords.longitude,
        );

        if (item === "alert") {
          return incidentsFor(2 * INCIDENTS_REFRESH_MS).then((incidents) => {
            respond.data({
              validUntilMs: Date.now() + INCIDENTS_REFRESH_MS,
              instances: alertInstances(
                stations,
                incidents.railIncidents,
                Math.floor(Date.now() / 1000),
                prefs,
              ),
            });
          });
        }

        if (item === "station_info") {
          return incidentsFor(2 * INCIDENTS_REFRESH_MS).then((incidents) => {
            respond.data({
              validUntilMs: Date.now() + INCIDENTS_REFRESH_MS,
              instances: stationInfoInstances(
                directory,
                stations,
                incidents.elevatorIncidents,
                new Date(),
              ),
            });
          });
        }

        const shouldRefreshIncidents = !cachedIncidents(INCIDENTS_REFRESH_MS);
        const refreshIncidents = shouldRefreshIncidents
          ? incidentsFor(0).then(
              () => {
                Pebble.refreshSources(["transit/alert", "transit/station_info"]);
              },
              (e: unknown) => {
                const message = e instanceof Error ? e.message : String(e);
                console.log(`incidents failed: ${message}`);
              },
            )
          : null;

        return Promise.all([predictionsFor(stations), distanceUnit(), refreshIncidents]).then(
          ([predictions, unit]) => {
            const locating = !!request.first && Date.now() - coords.at > START_STALE_MS;
            const instances = departures(
              stations,
              predictions.trains,
              Math.floor(predictions.at / 1000),
              prefs,
              unit,
              Math.floor(coords.at / 1000),
              locating,
            );
            respond.data({
              validUntilMs: Date.now() + prefs.refreshSec * 1000,
              instances,
            });
            if (locating) {
              Pebble.refreshSources(["transit/departures"]);
            }
          },
        );
      }),
    (e: unknown) => {
      const message = e && typeof e === "object" && "message" in e
        ? String((e as { message: unknown }).message)
        : String(e);
      respond.error("PLUGIN_UNAVAILABLE", `No location: ${message}`);
    },
  ).catch((e: unknown) => {
    const message = e instanceof Error ? e.message : String(e);
    respond.error("UNKNOWN", message);
  });
});

Pebble.registerConfigHandler((message, respond) => {
  if (message && message.type === "set") {
    const next = settings() as unknown as Record<string, unknown>;
    (Object.keys(DEFAULT_SETTINGS) as Array<keyof Settings>).forEach((k) => {
      if (message.settings && typeof message.settings[k] === typeof DEFAULT_SETTINGS[k]) {
        next[k] = message.settings[k];
      }
    });
    writeJson(SETTINGS_KEY, next);
    Pebble.refreshSources(["transit/departures", "transit/alert", "transit/station_info"]);
  }
  respond({ settings: settings() });
});
