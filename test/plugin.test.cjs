const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const NOW = 1795000000; // Fixed timestamp for deterministic assertions.

const STATIONS = [
  {
    Code: 'A01',
    Name: 'Metro Center',
    LineCode1: 'RD',
    Lat: 38.8983,
    Lon: -77.0281,
    StationTogether1: 'C01',
    Address: { Street: '607 13th St. NW', City: 'Washington', State: 'DC', Zip: '20005' },
  },
  {
    Code: 'C01',
    Name: 'Metro Center',
    LineCode1: 'BL',
    LineCode2: 'OR',
    LineCode3: 'SV',
    Lat: 38.8983,
    Lon: -77.0281,
    StationTogether1: 'A01',
    Address: { Street: '607 13th St. NW', City: 'Washington', State: 'DC', Zip: '20005' },
  },
  {
    Code: 'B01',
    Name: 'Gallery Pl-Chinatown',
    LineCode1: 'RD',
    Lat: 38.8983,
    Lon: -77.0219,
    StationTogether1: 'F01',
    Address: { Street: '630 H St. NW', City: 'Washington', State: 'DC', Zip: '20001' },
  },
  {
    Code: 'F01',
    Name: 'Gallery Pl-Chinatown',
    LineCode1: 'GR',
    LineCode2: 'YL',
    Lat: 38.8983,
    Lon: -77.0219,
    StationTogether1: 'B01',
  },
  {
    Code: 'A15',
    Name: 'Shady Grove',
    LineCode1: 'RD',
    Lat: 39.1198,
    Lon: -77.1649,
    Address: { Street: '15903 Somerville Dr', City: 'Rockville', State: 'MD', Zip: '20855' },
  },
];

const ENTRANCES = [
  { Name: 'G & 12th St NW', StationCode1: 'A01', StationCode2: 'C01', Lat: 38.8983, Lon: -77.0278 },
  { Name: 'F & 11th St NW', StationCode1: 'A01', StationCode2: 'C01', Lat: 38.8973, Lon: -77.0285 },
  { Name: 'H & 7th St NW', StationCode1: 'B01', StationCode2: 'F01', Lat: 38.8983, Lon: -77.0219 },
  { Name: 'Shady Grove Main', StationCode1: 'A15', Lat: 39.1198, Lon: -77.1649 },
];

function makeDay(open, last) {
  return {
    OpeningTime: open,
    FirstTrains: [{ Time: open, DestinationStation: 'A15' }],
    LastTrains: [
      { Time: '23:55', DestinationStation: 'B11' },
      { Time: last, DestinationStation: 'A15' },
    ],
  };
}

const STATION_TIMES = [
  {
    Code: 'A01',
    StationName: 'Metro Center',
    Sunday: makeDay('07:00', '00:11'),
    Monday: makeDay('05:00', '00:11'),
    Tuesday: makeDay('05:00', '00:11'),
    Wednesday: makeDay('05:00', '00:11'),
    Thursday: makeDay('05:00', '00:11'),
    Friday: makeDay('05:00', '01:05'),
    Saturday: makeDay('07:00', '01:05'),
  },
];

const METRO_CENTER = { latitude: 38.8983, longitude: -77.0281 };
const FAR_SHADY_GROVE = { latitude: 39.15, longitude: -77.20 };

let fetchedUrls = [];
let fixOptions = [];
let refreshed = [];

function load(responses, coords, storage = new Map(), distanceUnit = null) {
  let handler, configHandler;
  fetchedUrls = [];
  fixOptions = [];
  refreshed = [];

  // Deliberately omit setTimeout, clearTimeout, setInterval, AbortController, process, and URL
  // to verify the bundled plugin runs inside Pebble's restricted JS sandbox.
  const context = {
    console: { log() {} },
    Date: Object.assign(
      class extends Date {
        constructor(...a) {
          super(...(a.length ? a : [NOW * 1000]));
        }
      },
      { now: () => NOW * 1000, parse: Date.parse },
    ),
    navigator: {
      geolocation: {
        getCurrentPosition: (ok, fail, options) => {
          fixOptions.push(options.maximumAge);
          return coords
            ? ok({ coords, timestamp: coords.at ?? NOW * 1000 })
            : fail({ message: 'denied' });
        },
      },
    },
    fetch: async (url) => {
      fetchedUrls.push(url);
      let body = {};
      if (url.includes('/Rail.svc/json/jStations')) body = { Stations: responses.stations ?? STATIONS };
      else if (url.includes('/Rail.svc/json/jStationEntrances')) body = { Entrances: responses.entrances ?? ENTRANCES };
      else if (url.includes('/Rail.svc/json/jStationTimes')) body = { StationTimes: responses.times ?? STATION_TIMES };
      else if (url.includes('/StationPrediction.svc/json/GetPrediction/')) body = { Trains: responses.trains ?? [] };
      else if (url.includes('/Incidents.svc/json/Incidents')) body = { Incidents: responses.railIncidents ?? [] };
      else if (url.includes('/Incidents.svc/json/ElevatorIncidents')) body = { ElevatorIncidents: responses.elevatorIncidents ?? [] };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
      };
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    Pebble: {
      registerSourceHandler: (h) => (handler = h),
      registerConfigHandler: (h) => (configHandler = h),
      refreshSources: (sources) => refreshed.push(...sources),
      subscribeSource() {},
      readSource: async () => {
        if (!distanceUnit) throw new Error('no units');
        return { instances: [{ properties: { distance: { shortText: { text: distanceUnit } } } }] };
      },
    },
  };

  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/plugin/index.js'), 'utf8'), context);

  const read = (request) =>
    new Promise((resolve) =>
      handler(request, {
        data: (d) => resolve(JSON.parse(JSON.stringify(d))),
        error: (code) => resolve({ code }),
      }),
    );
  read.config = (message) => new Promise((resolve) => configHandler(message, resolve));
  return read;
}

test('departures grouped by station, line and destination, nearest station first, handling BRD/ARR/DLY', async () => {
  const read = load(
    {
      trains: [
        { LocationCode: 'A01', Line: 'RD', DestinationName: 'Shady Grove', Min: 'BRD', Car: '8' },
        { LocationCode: 'A01', Line: 'RD', DestinationName: 'Shady Grove', Min: '5', Car: '6' },
        { LocationCode: 'A01', Line: 'RD', DestinationName: 'Glenmont', Min: 'DLY', Car: null },
        { LocationCode: 'A01', Line: 'RD', DestinationName: 'No Passenger', Min: '2', Car: '8' },
        { LocationCode: 'A01', Line: '--', DestinationName: 'Train', Min: '---', Car: '-' },
        { LocationCode: 'A01', Line: 'RD', DestinationName: 'Shady Grove', Min: '45', Car: '8' },
        { LocationCode: 'C01', Line: 'OR', DestinationName: 'Vienna', Min: 'ARR', Car: '8' },
        { LocationCode: 'B01', Line: 'RD', DestinationName: 'Glenmont', Min: '3', Car: '8' },
      ],
    },
    METRO_CENTER,
  );

  const { instances } = await read({ category: 'transit', item: 'departures' });
  const rows = instances.map((i) => [
    i.properties.station.longText.text,
    i.properties.route.shortText.text,
    i.properties.direction.longText.text,
    i.properties.departures.series.shortText.values.join(','),
    i.properties.upcoming_trains.series.shortText.values.join(','),
  ]);

  assert.deepEqual(rows, [
    ['Metro Center', 'OR', 'Vienna', 'ARR', 'ARR|8'],
    ['Metro Center', 'RD', 'Shady Grove', 'BRD,5 min', 'BRD|8,5 min|6'],
    ['Metro Center', 'RD', 'Glenmont', 'DLY', 'DLY|'],
    ['Gallery Pl-Chinatown', 'RD', 'Glenmont', '3 min', '3 min|8'],
  ]);
  assert.equal(instances[0].properties.walk_time.shortText.text, '0 min');
  assert.equal(instances[0].properties.updated.timestamp.value, NOW);
});

test('far from any station, only the nearest station is returned', async () => {
  const read = load(
    {
      trains: [{ LocationCode: 'A15', Line: 'RD', DestinationName: 'Glenmont', Min: '4', Car: '8' }],
    },
    FAR_SHADY_GROVE,
  );

  const { instances } = await read({ category: 'transit', item: 'departures' });
  assert.deepEqual(
    instances.map((i) => i.properties.station.longText.text),
    ['Shady Grove'],
  );
});

test('transfer stations always group as one station with combined lines and departures', async () => {
  const trains = [
    { LocationCode: 'A01', Line: 'RD', DestinationName: 'Shady Grove', Min: '2', Car: '8' },
    { LocationCode: 'C01', Line: 'BL', DestinationName: 'Franconia-Springfield', Min: '4', Car: '6' },
  ];
  const storage = new Map();
  const grouped = await load({ trains }, METRO_CENTER, storage)({ category: 'transit', item: 'departures' });
  assert.deepEqual(
    grouped.instances.map((i) => [
      i.properties.station.longText.text,
      i.properties.route.shortText.text,
    ]),
    [
      ['Metro Center', 'RD'],
      ['Metro Center', 'BL'],
    ],
  );
  assert.equal(grouped.instances[0].properties.other_names, undefined);

  // Stale saved settings from before removal should still group transfer stations together.
  storage.set('settings', JSON.stringify({ complexes: 'separate' }));
  const read = load({ trains }, METRO_CENTER, storage);
  const withStaleSetting = await read({ category: 'transit', item: 'departures' });
  assert.deepEqual(
    [...new Set(withStaleSetting.instances.map((i) => i.properties.station.longText.text))],
    ['Metro Center'],
  );
  const config = await read.config({ type: 'get' });
  assert.equal(config.settings.complexes, undefined);
});

test('missing location and unsupported source return expected errors', async () => {
  assert.equal((await load({}, null)({ category: 'transit', item: 'departures' })).code, 'PLUGIN_UNAVAILABLE');
  assert.equal((await load({}, METRO_CENTER)({ category: 'transit', item: 'stops' })).code, 'INVALID_REQUEST');
});

test('directory and predictions are cached and settings control refresh and units', async () => {
  const storage = new Map([['settings', JSON.stringify({ horizonMin: 15, walkMPerMin: 40 })]]);
  const trains = [
    { LocationCode: 'A01', Line: 'RD', DestinationName: 'Shady Grove', Min: '4', Car: '8' },
    { LocationCode: 'A01', Line: 'RD', DestinationName: 'Shady Grove', Min: '20', Car: '8' },
  ];
  // ~260 m east of Metro Center entrance, >150 m from platform.
  const slightlyAway = { latitude: 38.8983, longitude: -77.0248 };
  const read1 = load({ trains }, slightlyAway, storage, 'km');
  const first = await read1({ category: 'transit', item: 'departures' });
  assert.deepEqual(first.instances[0].properties.departures.series.shortText.values, ['4 min']);
  assert.equal(first.instances[0].properties.distance.shortText.text, '260 m');
  assert.ok(first.instances[0].properties.walk_time.numericValue.value > 0);
  const initialFetches = fetchedUrls.length;
  assert.ok(initialFetches >= 4);

  const read2 = load({ trains }, slightlyAway, storage, 'km');
  await read2({ category: 'transit', item: 'departures' });
  assert.equal(fetchedUrls.length, 0, 'directory and predictions should come from cache');

  const updated = await read2.config({ type: 'set', settings: { refreshSec: 1, bogus: 99 } });
  assert.equal(updated.settings.refreshSec, 1);
  assert.equal(updated.settings.bogus, undefined);
  await read2({ category: 'transit', item: 'departures' });
  assert.equal(
    fetchedUrls.filter((u) => u.includes('/GetPrediction/')).length,
    1,
    'predictions should refetch while directory stays cached',
  );
  assert.equal(fetchedUrls.filter((u) => u.includes('/jStations')).length, 0);
});

test('alerts filter by nearby lines, sort delays before advisories, and obey settings', async () => {
  const railIncidents = [
    {
      IncidentID: 'adv-1',
      IncidentType: 'Alert',
      LinesAffected: 'OR; SV;',
      Description: 'Expect minor delays on Orange and Silver lines.',
      DateUpdated: '2026-11-18T10:00:00',
    },
    {
      IncidentID: 'dly-1',
      IncidentType: 'Delay',
      LinesAffected: 'RD;',
      Description: 'Red Line single tracking near Metro Center.',
      DateUpdated: '2026-11-18T10:05:00',
    },
    {
      IncidentID: 'other-1',
      IncidentType: 'Delay',
      LinesAffected: 'GR;',
      Description: 'Green Line delay far away.',
      DateUpdated: '2026-11-18T10:10:00',
    },
  ];
  const read = load({ railIncidents }, METRO_CENTER);
  const { instances } = await read({ category: 'transit', item: 'alert' });
  assert.equal(instances[0].properties.title.longText.text, 'Delay');
  assert.equal(instances[0].properties.planned.boolean.value, false);
  assert.equal(instances[0].properties.station.longText.text, 'Metro Center');
  assert.equal(instances[0].properties.routes.shortText.text, 'RD');
  assert.ok(instances.some((i) => i.properties.title.longText.text === 'Alert' && i.properties.planned.boolean.value === true));

  await read.config({ type: 'set', settings: { alerts: 'delays' } });
  const delaysOnly = await read({ category: 'transit', item: 'alert' });
  assert.ok(delaysOnly.instances.every((i) => i.properties.planned.boolean.value === false));

  await read.config({ type: 'set', settings: { alerts: 'none' } });
  const none = await read({ category: 'transit', item: 'alert' });
  assert.deepEqual(none.instances, []);
});

test('station_info returns today hours, entrances with Maps URLs, and station-specific elevator/escalator outages', async () => {
  const elevatorIncidents = [
    {
      UnitName: 'A01N01',
      UnitType: 'ESCALATOR',
      StationCode: 'A01',
      StationName: 'Metro Center',
      LocationDescription: 'Between mezzanine and upper platform',
      SymptomDescription: 'Scheduled Maintenance',
      EstimatedReturnToService: '2026-11-19T05:00:00',
      DateUpdated: '2026-11-18T09:00:00',
    },
    {
      UnitName: 'A15X01',
      UnitType: 'ELEVATOR',
      StationCode: 'A15',
      StationName: 'Shady Grove',
      LocationDescription: 'Garage elevator',
      SymptomDescription: 'Out of service',
      DateUpdated: '2026-11-18T09:00:00',
    },
  ];
  const read = load({ elevatorIncidents }, METRO_CENTER);
  const { instances } = await read({ category: 'transit', item: 'station_info' });
  const mc = instances.find((i) => i.properties.station.longText.text === 'Metro Center');
  assert.ok(mc);
  assert.equal(mc.properties.address, undefined);
  assert.deepEqual(mc.properties.entrances.series.shortText.values, [
    'G & 12th St NW',
    'F & 11th St NW',
  ]);
  assert.deepEqual(mc.properties.entrances.series.longText.values, [
    'https://www.google.com/maps/search/?api=1&query=38.8983,-77.0278',
    'https://www.google.com/maps/search/?api=1&query=38.8973,-77.0285',
  ]);
  assert.match(mc.properties.hours.longText.text, /Opens \d+:\d{2} AM · Last 12:11 AM|Opens \d+:\d{2} AM · Last 1:05 AM/);
  assert.deepEqual(
    mc.properties.outages.series.shortText.values,
    ['Escalator: Between mezzanine and upper platform'],
  );
  assert.match(
    mc.properties.outages.series.longText.values[0],
    /Scheduled Maintenance.*Est\. return: 2026-11-19T05:00:00/,
  );
});

test('first request uses lastFix while requesting a fresh fix, and GPS failure falls back to lastFix', async () => {
  const lastFix = JSON.stringify({ ...METRO_CENTER, at: (NOW - 600) * 1000 });
  const trains = [{ LocationCode: 'A01', Line: 'RD', DestinationName: 'Shady Grove', Min: '3', Car: '8' }];
  const read = load({ trains }, METRO_CENTER, new Map([['lastFix', lastFix]]));

  const first = await read({ category: 'transit', item: 'departures', first: true });
  assert.deepEqual(fixOptions, []);
  assert.equal(first.instances[0].properties.located.timestamp.value, NOW - 600);
  assert.equal(first.instances[0].properties.locating.boolean.value, true);
  assert.ok(refreshed.includes('transit/departures'));

  const next = await read({ category: 'transit', item: 'departures' });
  assert.deepEqual(fixOptions, [20 * 1000]);
  assert.equal(next.instances[0].properties.located.timestamp.value, NOW);
  assert.equal(next.instances[0].properties.locating.boolean.value, false);

  const fallback = await load({ trains }, null, new Map([['lastFix', lastFix]]))({
    category: 'transit',
    item: 'departures',
  });
  assert.equal(fallback.instances[0].properties.located.timestamp.value, NOW - 600);
});
