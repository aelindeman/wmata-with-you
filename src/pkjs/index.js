var PLUGIN_UUID = '2fdcdb71-d13c-4dbf-9063-bc41e5424327';
var REDRAW_MS = 30 * 1000;
var MAX_TIMES = 3;

var MAX_ALERTS_PER_STATION = 3;
var MAX_ROWS_BYTES = 900; // of the watch's 1 KB inbox
var MAX_DETAIL_BYTES = 900;
var MAX_ALERT_TEXT_BYTES = 390; // the watch keeps 400

var latest = null;
var latestAlerts = null;
var latestStationInfo = null;
var status = null; // an error to show instead of trains; until then the watch says it's loading
// Rows are resent every redraw; alerts only when they change, being much bigger.
var queues = { detail: [], rows: [], alerts: [] };
var sentAlerts = '';
var sending = false;

function setting(name, fallback) {
  try {
    var value = JSON.parse(localStorage.getItem('settings'))[name];
    return value === undefined ? fallback : value;
  } catch (e) {
    return fallback;
  }
}

function missedTrains() {
  return setting('missedTrains', 'bracket');
}

function text(property, shape) {
  return property && property[shape] ? property[shape].text : '';
}

function utf8Length(s) {
  return unescape(encodeURIComponent(s)).length;
}

function fit(s, limit) {
  var max = limit || MAX_ALERT_TEXT_BYTES;
  if (utf8Length(s) <= max) return s;
  while (utf8Length(s + '…') > max) s = s.slice(0, -1);
  return s + '…';
}

function clock(seconds) {
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function orderValue(token) {
  if (token === 'DLY') return 999;
  if (token === 'BRD' || token === 'ARR') return 0;
  var n = parseInt(token, 10);
  return isNaN(n) ? 999 : n;
}

/** Up to MAX_TIMES ETA tokens ("BRD", "ARR", "DLY", or whole minutes as string). */
function etaTokens(p, minMins, nowS, updatedS) {
  var series = p.departures && p.departures.series;
  if (!series) return [];
  var times = series.timestamp ? series.timestamp.values : [];
  var labels = series.shortText ? series.shortText.values : [];
  var out = [];
  for (var i = 0; i < times.length; i++) {
    var t = times[i];
    var label = labels[i] || '';
    if (label === 'DLY') {
      out.push('DLY');
    } else if (label === 'BRD' || label === 'ARR') {
      if (nowS - updatedS < 45 && 0 >= minMins) {
        out.push(label);
      }
    } else if (t >= nowS - 30) {
      var mins = Math.max(0, Math.floor((t - nowS) / 60));
      if (mins >= minMins) out.push(String(mins));
    }
    if (out.length >= MAX_TIMES) break;
  }
  return out;
}

function messages() {
  var rows = [];
  var mode = missedTrains();
  var nowS = Date.now() / 1000;
  (latest ? latest.instances : []).forEach(function (instance) {
    var p = instance.properties;
    var walk = p.walk_time ? p.walk_time.numericValue.value : 0;
    var updatedS = p.updated ? p.updated.timestamp.value : nowS;
    var mins = etaTokens(p, mode === 'hide' ? walk : 0, nowS, updatedS);
    if (!mins.length) return;
    rows.push({
      STATION: text(p.station, 'longText'),
      DETAIL: walk ? text(p.walk_time, 'shortText') + ' walk · ' + text(p.distance, 'shortText') : 'In the station',
      WALK: mode === 'bracket' ? walk : 0,
      ROUTE: text(p.route, 'shortText'),
      DIR: text(p.direction, 'longText'),
      MINS: mins,
      FIRST: orderValue(mins[0]),
    });
  });
  var stations = [];
  rows.forEach(function (row) {
    if (stations.indexOf(row.STATION) < 0) stations.push(row.STATION);
  });
  rows.sort(function (a, b) {
    return stations.indexOf(a.STATION) - stations.indexOf(b.STATION) || a.FIRST - b.FIRST;
  });
  if (!rows.length) {
    if (!latest && !status) return [];
    return [{ TOTAL: 0, STATUS: latest ? 'No trains coming soon' : status, LOCATING: 0 }];
  }
  // As many rows per message as fit: a line each, fields separated by tabs.
  var batches = [];
  rows.forEach(function (row, i) {
    var line = [row.STATION, row.DETAIL, row.WALK, row.ROUTE, row.DIR, row.MINS.join(',')].join('\t') + '\n';
    var last = batches[batches.length - 1];
    if (last && utf8Length(last.ROWS + line) <= MAX_ROWS_BYTES) {
      last.ROWS += line;
    } else {
      batches.push({ INDEX: i, TOTAL: rows.length, ROWS: line });
    }
  });
  batches[batches.length - 1].TEXT_SIZE = ['watch', 'small', 'large'].indexOf(setting('textSize', 'watch'));
  var updated = latest.instances[0].properties.updated;
  if (updated) batches[batches.length - 1].AGE = Math.max(0, Math.round(nowS - updated.timestamp.value));
  var located = latest.instances[0].properties.located;
  var locating = latest.instances[0].properties.locating;
  batches[batches.length - 1].LOCATING = locating && locating.boolean.value ? 1 : 0;
  if (located) batches[batches.length - 1].LOC_AGE = Math.max(0, Math.round(nowS - located.timestamp.value));
  return batches;
}

function alertMessages() {
  var perStation = {};
  var alerts = (latestAlerts ? latestAlerts.instances : []).filter(function (instance) {
    var station = text(instance.properties.station, 'longText');
    perStation[station] = (perStation[station] || 0) + 1;
    return perStation[station] <= MAX_ALERTS_PER_STATION;
  });
  if (!alerts.length) return [{ A_TOTAL: 0 }];
  return alerts.map(function (instance, i) {
    var p = instance.properties;
    var start = p.start ? p.start.timestamp.value : 0;
    var prefix = start ? 'Updated ' + clock(start) + '. ' : '';
    return {
      A_INDEX: i,
      A_TOTAL: alerts.length,
      A_STATION: text(p.station, 'longText'),
      A_ROUTES: text(p.routes, 'shortText'),
      A_TITLE: text(p.title, 'longText'),
      A_TEXT: fit(prefix + text(p.text, 'longText'), MAX_ALERT_TEXT_BYTES),
      // 0: delay (unplanned), 1: advisory.
      A_KIND: p.planned && p.planned.boolean.value ? 1 : 0,
    };
  });
}

function sanitizeField(s) {
  return String(s || '').replace(/[\t\r\n]+/g, ' ').trim();
}

function liveEtaLabel(rawLabel, timestamp, nowS, updatedS) {
  if (rawLabel === 'DLY') return 'DLY';
  if (rawLabel === 'BRD' || rawLabel === 'ARR') {
    return nowS - updatedS < 45 ? rawLabel : null;
  }
  if (timestamp >= nowS - 30) {
    return Math.max(0, Math.floor((timestamp - nowS) / 60)) + ' min';
  }
  return null;
}

function headerSubtitle(firstEta, firstCars) {
  var base = '';
  if (firstEta === 'BRD') base = 'Boarding';
  else if (firstEta === 'ARR') base = 'Arriving';
  else if (firstEta === 'DLY') base = 'Delayed';
  else if (firstEta) base = 'Next in ' + firstEta;
  if (!firstCars) return base;
  return base ? base + ' · ' + firstCars + ' cars' : firstCars + ' cars';
}

/**
 * Detail payload for a selected row (`key` is "station\troute\tdirection"):
 * First line: header subtitle.
 * Following lines:
 *   T\t<eta>\t<cars label>
 *   E\t<short outage>\t<long outage>
 *   H\tHours\t<hours>
 *   M\t<entrance name>\t<google maps url>
 */
function detailMessage(key) {
  var nowS = Date.now() / 1000;
  var stationName = key.split('\t')[0];
  var instance = (latest ? latest.instances : []).filter(function (inst) {
    var p = inst.properties;
    return [text(p.station, 'longText'), text(p.route, 'shortText'), text(p.direction, 'longText')].join('\t') === key;
  })[0];

  var trainLines = [];
  var subtitle = '';
  if (instance) {
    var p = instance.properties;
    var updatedS = p.updated ? p.updated.timestamp.value : nowS;
    var depSeries = p.departures && p.departures.series;
    var times = depSeries && depSeries.timestamp ? depSeries.timestamp.values : [];
    var upcoming = p.upcoming_trains && p.upcoming_trains.series && p.upcoming_trains.series.shortText
      ? p.upcoming_trains.series.shortText.values
      : [];
    for (var i = 0; i < upcoming.length; i++) {
      var parts = String(upcoming[i] || '').split('|');
      var eta = liveEtaLabel(parts[0], times[i] || 0, nowS, updatedS);
      if (!eta) continue;
      var cars = parts[1] || '';
      if (!subtitle) subtitle = headerSubtitle(eta, cars);
      trainLines.push('T\t' + sanitizeField(eta) + '\t' + (cars ? cars + '-car train' : 'Train') + '\n');
    }
  }

  var info = (latestStationInfo ? latestStationInfo.instances : []).filter(function (inst) {
    return text(inst.properties.station, 'longText') === stationName;
  })[0];

  var extraLines = [];
  if (info) {
    var ip = info.properties;
    var outages = ip.outages && ip.outages.series;
    var shortList = outages && outages.shortText ? outages.shortText.values : [];
    var longList = outages && outages.longText ? outages.longText.values : [];
    for (var j = 0; j < shortList.length; j++) {
      extraLines.push('E\t' + fit(sanitizeField(shortList[j]), 28) + '\t' + fit(sanitizeField(longList[j] || shortList[j]), 180) + '\n');
    }
    var hours = sanitizeField(text(ip.hours, 'longText'));
    if (hours) extraLines.push('H\tHours\t' + fit(hours, 180) + '\n');
    var entrances = ip.entrances && ip.entrances.series;
    var entranceNames = entrances && entrances.shortText ? entrances.shortText.values : [];
    var entranceUrls = entrances && entrances.longText ? entrances.longText.values : [];
    for (var m = 0; m < entranceNames.length; m++) {
      var eName = fit(sanitizeField(entranceNames[m]), 44);
      var eUrl = sanitizeField(entranceUrls[m] || '');
      if (eName && eUrl) {
        extraLines.push('M\t' + eName + '\t' + eUrl + '\n');
      }
    }
  }

  var list = sanitizeField(subtitle) + '\n';
  var allLines = trainLines.concat(extraLines);
  for (var k = 0; k < allLines.length; k++) {
    if (utf8Length(list + allLines[k]) <= MAX_DETAIL_BYTES) {
      list += allLines[k];
    }
  }
  return { DETAIL: key, DETAIL_LIST: list };
}

function sendNext() {
  var queue = queues.detail.length ? queues.detail : queues.rows.length ? queues.rows : queues.alerts;
  if (sending || !queue.length) return;
  sending = true;
  Pebble.sendAppMessage(queue.shift(), function () {
    sending = false;
    sendNext();
  }, function (e) {
    console.log('sendAppMessage failed: ' + JSON.stringify(e));
    sending = false;
    sendNext();
  });
}

function redraw() {
  queues.rows = messages();
  sendNext();
}

function redrawAlerts() {
  var msgs = alertMessages();
  var json = JSON.stringify(msgs);
  if (json === sentAlerts) return;
  sentAlerts = json;
  queues.alerts = msgs;
  sendNext();
}

Pebble.addEventListener('ready', function () {
  Pebble.subscribeToSource({
    category: 'transit',
    item: 'departures',
    plugin: PLUGIN_UUID,
    onData: function (envelope) {
      latest = envelope;
      redraw();
    },
    onError: function (err) {
      console.log('subscription error: ' + JSON.stringify(err));
      status = err.code === 'PERMISSION_DENIED' ? 'Allow location in the phone app' : 'Can\'t get trains';
      if (!latest) redraw();
    },
  });
  Pebble.subscribeToSource({
    category: 'transit',
    item: 'alert',
    plugin: PLUGIN_UUID,
    onData: function (envelope) {
      latestAlerts = envelope;
      redrawAlerts();
    },
    onError: function (err) {
      console.log('alerts subscription error: ' + JSON.stringify(err));
    },
  });
  Pebble.subscribeToSource({
    category: 'transit',
    item: 'station_info',
    plugin: PLUGIN_UUID,
    onData: function (envelope) {
      latestStationInfo = envelope;
    },
    onError: function (err) {
      console.log('station_info subscription error: ' + JSON.stringify(err));
    },
  });
  redraw();
  setInterval(redraw, REDRAW_MS);
});

Pebble.addEventListener('appmessage', function (e) {
  if (e.payload.OPEN_URL) {
    var url = String(e.payload.OPEN_URL);
    try {
      if (typeof Pebble.openUrl === 'function') {
        var res = Pebble.openUrl(url);
        if (res && typeof res.catch === 'function') res.catch(function () {});
      } else if (typeof Pebble.openURL === 'function') {
        Pebble.openURL(url);
      }
    } catch (err) {
      console.log('openURL failed: ' + err);
    }
    return;
  }
  if (e.payload.DETAIL === undefined) return;
  queues.detail = [detailMessage(e.payload.DETAIL)];
  sendNext();
});
