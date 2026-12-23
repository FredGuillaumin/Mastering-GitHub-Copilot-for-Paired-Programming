'use strict';

/* ================= Persistence ================= */
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem('cw.' + key);
      return v == null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('cw.' + key, JSON.stringify(value)); } catch { /* storage unavailable */ }
  },
};

const state = {
  brightness: store.get('brightness', 35),     // %, used when the schedule below is off
  // Brightness by time of day: nightLevel from `night`, dayLevel from `day`
  // Sleep mode: only a sleep symbol between `from` and `to`
  sleep: Object.assign({ on: true, from: '23:00', to: '06:30' }, store.get('sleep', {})),
  dimSchedule: Object.assign({ on: true, night: '22:30', nightLevel: 20, day: '07:00', dayLevel: 100 }, store.get('dimSchedule', {})),
  clockStyle: store.get('clockStyle', 'analog'), // 'analog' | 'digital'
  clockSize: store.get('clockSize', 120),         // % of the base size, limited to what fits
  color: store.get('color', '#a0a0a0'),          // text color
  secondHand: store.get('secondHand', true),     // red second hand on the analog dial
  // Android app: SwitchBot thermometers read over Bluetooth; sensors[id] = {name, show};
  // main = id of the sensor shown as the large temperature ('' = weather site)
  // source: 'ble' = thermometer heard over Bluetooth (its readings are also recorded on the
  // Freebox once paired); 'freebox' = readings read on the Freebox (recorded there by another phone)
  thermo: (() => {
    const t = Object.assign({ on: true, sensors: {}, main: '' }, store.get('thermo', {}));
    if (t.source !== 'ble' && t.source !== 'freebox') t.source = t.fbxRead ? 'freebox' : 'ble'; // 2.5 settings
    delete t.fbxRelay;
    delete t.fbxRead;
    return t;
  })(),
  showAgenda: store.get('showAgenda', true),     // Android app: next events under the weather
  colorIcons: store.get('colorIcons', true),     // weather symbol in natural colors
  onlyCharging: store.get('onlyCharging', true),  // release the screen when unplugged
  landscapeLock: store.get('landscapeLock', false),  // web version (the APK keeps it natively)
  alarms: store.get('alarms', []),             // [{id, time:'07:00', days:[1..5], enabled, label}]
  location: store.get('location', null),       // {lat, lon, name, auto}
  weather: store.get('weather', null),         // {data, fetchedAt}
};

const $ = (sel) => document.querySelector(sel);

// Bridge to the Android app (APK); null when running in a browser.
const NATIVE = window.HorlogeAndroid || null;
const pad = (n) => String(n).padStart(2, '0');
const DAY_LETTERS = ['D', 'L', 'M', 'M', 'J', 'V', 'S']; // index = Date#getDay()
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];                 // displayed Monday first

/* ================= Brightness ================= */
// Text color + darker shades of it for secondary text and lines.
function applyColor() {
  const n = parseInt(state.color.slice(1), 16);
  const shade = (k) => `rgb(${Math.round(((n >> 16) & 255) * k)}, ${Math.round(((n >> 8) & 255) * k)}, ${Math.round((n & 255) * k)})`;
  const root = document.documentElement.style;
  root.setProperty('--fg', state.color);
  root.setProperty('--fg-soft', shade(0.66));
  root.setProperty('--fg-faint', shade(0.36));
  root.setProperty('--line', shade(0.14));
}

function applyClockSize() {
  document.documentElement.style.setProperty('--clock-k', String(state.clockSize / 100));
  $('#clock-size-val').textContent = `${state.clockSize} %`;
}

function renderColorChoice() {
  let preset = false;
  document.querySelectorAll('.swatch').forEach((b) => {
    b.style.setProperty('--c', b.dataset.color);
    const on = b.dataset.color === state.color;
    b.classList.toggle('on', on);
    preset = preset || on;
  });
  $('#custom-color').value = state.color;
  $('#custom-color').classList.toggle('on', !preset);
}

function setColor(color) {
  state.color = color;
  store.set('color', color);
  applyColor();
  renderColorChoice();
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// Is `now` inside the daily slot from -> to (which may go past midnight, e.g. 22:30 -> 07:00)?
function inTimeSlot(now, from, to) {
  const m = now.getHours() * 60 + now.getMinutes();
  const a = toMinutes(from), b = toMinutes(to);
  if (a === b) return false;
  return a > b ? (m >= a || m < b) : (m >= a && m < b);
}

function isNightTime(now) {
  return inTimeSlot(now, state.dimSchedule.night, state.dimSchedule.day);
}

/* ================= Sleep mode ================= */
const SLEEP_PEEK_MS = 15000;   // a tap shows the clock for that long
let sleepPeekUntil = 0;
let sleepTimer = null;

function renderSleep(now = new Date()) {
  const s = state.sleep;
  const show = s.on && inTimeSlot(now, s.from, s.to) && !ringing
    && $('#settings').hidden && Date.now() >= sleepPeekUntil;
  const el = $('#sleep');
  if (show && el.hidden) {
    // a slightly different place each time it appears (and every few minutes, see renderClock)
    moveSleepIcon();
  }
  el.hidden = !show;
}

function moveSleepIcon() {
  // a few pixels are enough against burn-in; the symbol fills almost the whole screen
  const dx = Math.round((Math.random() - 0.5) * 4), dy = Math.round((Math.random() - 0.5) * 6);
  $('.sleep-icon').style.transform = `translate(${dx}vw, ${dy}vh)`;
}

function peekThroughSleep() {
  if ($('#sleep').hidden) return;
  sleepPeekUntil = Date.now() + SLEEP_PEEK_MS;
  renderSleep();
  clearTimeout(sleepTimer);
  sleepTimer = setTimeout(() => renderSleep(), SLEEP_PEEK_MS + 50);
}

function currentBrightness(now) {
  const s = state.dimSchedule;
  if (!s.on) return state.brightness;
  return isNightTime(now) ? s.nightLevel : s.dayLevel;
}

function setDim(level) {
  document.documentElement.style.setProperty('--dim', (level / 100).toFixed(2));
}

function applyBrightness() {
  setDim(currentBrightness(new Date()));
}

// While a level slider moves, show that level for a moment, then go back to the current one.
let previewTimer = null;
function previewBrightness(level) {
  setDim(level);
  clearTimeout(previewTimer);
  previewTimer = setTimeout(applyBrightness, 2500);
}

/* ================= Clock ================= */
const dateFmt = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });

function buildDial() {
  let s = '';
  for (let i = 0; i < 60; i++) {
    const major = i % 5 === 0;
    const a = (i * Math.PI) / 30;
    const r1 = major ? 80 : 88, r2 = 92;
    if (!major) {
      s += `<circle class="tick" cx="${(100 + Math.sin(a) * 90).toFixed(1)}" cy="${(100 - Math.cos(a) * 90).toFixed(1)}" r="0.6"/>`;
      continue;
    }
    s += `<line class="tick major" x1="${(100 + Math.sin(a) * r1).toFixed(1)}" y1="${(100 - Math.cos(a) * r1).toFixed(1)}" x2="${(100 + Math.sin(a) * r2).toFixed(1)}" y2="${(100 - Math.cos(a) * r2).toFixed(1)}"/>`;
  }
  $('#ticks').innerHTML = s;
}

let shownMinute = '';

// Sweeping second hand: a 60 s CSS rotation (smooth and cheap), re-synchronised with the
// real clock every minute and whenever the app comes back to the foreground.
function syncSecondHand() {
  $('#analog').classList.toggle('no-second', !state.secondHand);
  const hand = $('#hand-s');
  const now = new Date();
  hand.style.animation = 'none';
  void hand.getBoundingClientRect(); // restart the animation
  hand.style.animation = '';
  hand.style.animationDelay = `-${now.getSeconds() + now.getMilliseconds() / 1000}s`;
}

function renderClock(now, force) {
  const key = `${now.getHours()}:${now.getMinutes()}`;
  if (key === shownMinute && !force) return;
  shownMinute = key;
  syncSecondHand();
  applyBrightness(); // brightness schedule (night / day)
  renderSleep(now);
  if (!$('#sleep').hidden && now.getMinutes() % 5 === 0) moveSleepIcon();
  renderAgenda(now);
  $('.clock').classList.toggle('analog', state.clockStyle === 'analog');
  $('.clock').classList.toggle('digital', state.clockStyle !== 'analog');
  $('#hhmm').textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const h = now.getHours() % 12, m = now.getMinutes();
  $('#hand-h').setAttribute('transform', `rotate(${h * 30 + m * 0.5} 100 100)`);
  $('#hand-m').setAttribute('transform', `rotate(${m * 6} 100 100)`);
  $('#date').textContent = dateFmt.format(now);
  renderNextAlarm(now);
}

function tick() {
  const now = new Date();
  renderClock(now);
  checkAlarms(now);
}

function scheduleTick() {
  tick();
  setTimeout(scheduleTick, 1000 - (Date.now() % 1000) + 5);
}

/* ================= Screen wake lock & fullscreen ================= */
let wakeLock = null;
let wakeLockPending = false;

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || wakeLock || wakeLockPending) return;
  wakeLockPending = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
    wakeLock = lock;
    if (!screenShouldStayOn()) updateWakeLock(); // unplugged while the request was pending
  } catch { /* refused (battery saver, etc.) */ }
  wakeLockPending = false;
}

// Nightstand mode: keep the screen on while charging (or while an alarm rings).
let charging = null; // null = unknown (Battery API not available, e.g. iPhone)

function screenShouldStayOn() {
  return !!ringing || !state.onlyCharging || charging !== false;
}

function updateWakeLock() {
  if (NATIVE) { NATIVE.keepScreenOn(screenShouldStayOn()); return; }
  if (screenShouldStayOn()) requestWakeLock();
  else if (wakeLock) { wakeLock.release(); wakeLock = null; }
}

// Battery symbol under the weather: level, yellow bolt while charging, red when low.
function renderBattery(battery) {
  const el = $('#battery');
  if (typeof battery.level !== 'number' || Number.isNaN(battery.level)) { el.hidden = true; return; }
  const pct = Math.round(battery.level * 100);
  const w = Math.max(1, 18 * battery.level).toFixed(1);
  el.innerHTML = '<svg class="cell" viewBox="0 0 28 14" aria-hidden="true">'
    + '<rect x="1" y="1" width="22" height="12" rx="2.5"/><rect class="nub" x="24" y="4.5" width="2.5" height="5" rx="1"/>'
    + `<rect class="level" x="3" y="3" width="${w}" height="8" rx="1"/></svg>`
    + (battery.charging ? '<svg class="bolt" viewBox="0 0 12 16" aria-hidden="true"><path d="M7 0L1 9h4l-1 7 7-10H7z"/></svg>' : '');
  el.append(`${pct} %`);
  el.classList.toggle('low', !battery.charging && pct <= 15);
  el.setAttribute('aria-label', `Batterie ${pct} %${battery.charging ? ', en charge' : ''}`);
  el.hidden = false;
}

async function watchBattery() {
  if (NATIVE) {
    window.onNativeBattery = (level, isCharging) => {
      charging = isCharging;
      updateWakeLock();
      renderBattery({ level, charging: isCharging });
    };
    NATIVE.requestBattery();
    return;
  }
  if (!navigator.getBattery) return;
  try {
    const battery = await navigator.getBattery();
    const update = () => { charging = battery.charging; updateWakeLock(); renderBattery(battery); };
    battery.addEventListener('chargingchange', update);
    battery.addEventListener('levelchange', () => renderBattery(battery));
    update();
  } catch { /* not available */ }
}

function enterFullscreen() {
  if (NATIVE) return; // the Android app is always fullscreen
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (req && !document.fullscreenElement) {
    try {
      const p = req.call(el, { navigationUI: 'hide' });
      if (p && p.then) p.then(applyOrientationLock, () => {});
    } catch { /* not supported */ }
  }
}

function landscapeLocked() {
  return NATIVE && NATIVE.getLandscapeLock ? NATIVE.getLandscapeLock() : state.landscapeLock;
}

// Web version: browsers only allow it in fullscreen or in the installed app; the APK does it natively.
function applyOrientationLock() {
  if (NATIVE) return;
  const o = screen.orientation;
  if (!o) return;
  try {
    if (state.landscapeLock && o.lock) o.lock('landscape').catch(() => {});
    else if (o.unlock) o.unlock();
  } catch { /* not supported */ }
}

/* ================= Sound ================= */
let audioCtx = null;

function unlockAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!audioCtx && AC) audioCtx = new AC();
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
}

function beep(at, freq, dur, volume) {
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(volume, at + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(gain).connect(audioCtx.destination);
  osc.start(at);
  osc.stop(at + dur + 0.05);
}

// A pattern of three soft notes, repeated every 1.5 s with a volume that rises slowly.
function playPattern(volume) {
  if (!audioCtx) return;
  const t = audioCtx.currentTime + 0.05;
  beep(t, 660, 0.18, volume);
  beep(t + 0.25, 880, 0.18, volume);
  beep(t + 0.5, 990, 0.3, volume);
}

/* ================= Radio ================= */
const STATIONS = [
  ['franceinter', 'France Inter', 'https://icecast.radiofrance.fr/franceinter-midfi.mp3'],
  ['franceinfo', 'franceinfo', 'https://icecast.radiofrance.fr/franceinfo-midfi.mp3'],
  ['franceculture', 'France Culture', 'https://icecast.radiofrance.fr/franceculture-midfi.mp3'],
  ['francemusique', 'France Musique', 'https://icecast.radiofrance.fr/francemusique-midfi.mp3'],
  ['fip', 'FIP', 'https://icecast.radiofrance.fr/fip-midfi.mp3'],
  ['mouv', 'Mouv\'', 'https://icecast.radiofrance.fr/mouv-midfi.mp3'],
  ['rtl', 'RTL', 'https://icecast.rtl.fr/rtl-1-44-128'],
  ['europe1', 'Europe 1', 'https://europe1.lmn.fm/europe1.mp3'],
  ['rmc', 'RMC', 'https://audio.bfmtv.com/rmcradio_128.mp3'],
  ['radioclassique', 'Radio Classique', 'https://radioclassique.ice.infomaniak.ch/radioclassique-high.mp3'],
  ['tsfjazz', 'TSF Jazz', 'https://tsfjazz.ice.infomaniak.ch/tsfjazz-high.mp3'],
  ['nrj', 'NRJ', 'https://scdn.nrjaudio.fm/adwz2/fr/30001/mp3_128.mp3'],
  ['rfm', 'RFM', 'https://stream.rfm.fr/rfm.mp3'],
  ['skyrock', 'Skyrock', 'https://icecast.skyrock.net/s/natio_mp3_128k'],
  ['fg', 'Radio FG', 'https://radiofg.impek.com/fg'],
].map(([id, name, url]) => ({ id, name, url }));

const RADIO_START_TIMEOUT_MS = 12000;   // no stream after this: fall back to the beeps
let radio = null;                       // <audio> currently playing (alarm or preview)
let previewing = null;                  // alarm being previewed in the settings

function stationUrl(alarm) {
  if (alarm.sound === 'custom') return alarm.customUrl || null;
  const s = STATIONS.find((x) => x.id === alarm.sound);
  return s ? s.url : null;
}

// Starts a stream; resolves to true once sound actually plays, false on failure/timeout.
function playRadio(url, volume) {
  stopRadio();
  const a = new Audio();
  a.src = url;
  a.volume = volume;
  radio = a;
  return new Promise((resolve) => {
    const done = (ok) => { clearTimeout(timer); resolve(ok); };
    const timer = setTimeout(() => done(false), RADIO_START_TIMEOUT_MS);
    a.addEventListener('playing', () => done(true), { once: true });
    a.addEventListener('error', () => done(false), { once: true });
    a.play().catch(() => done(false));
  });
}

function stopRadio() {
  if (!radio) return;
  radio.pause();
  radio.removeAttribute('src');
  radio.load();
  radio = null;
}

/* ================= Alarms ================= */
const RING_MAX_MS = 10 * 60 * 1000;   // stops by itself after 10 min
const SNOOZE_MS = 9 * 60 * 1000;
const lastFired = {};                  // alarm id -> 'YYYY-M-D HH:MM'
let ringing = null;                    // {alarm, startedAt, timer}
let snooze = restoreSnooze();          // {until, alarm}, kept across restarts

function restoreSnooze() {
  const s = store.get('snooze', null);
  if (!s || Date.now() - s.until > RING_MAX_MS) return null;
  return { until: s.until, alarm: state.alarms.find((a) => a.id === s.alarmId) || { label: 'Réveil', sound: 'beep' } };
}

function setSnooze(value) {
  snooze = value;
  store.set('snooze', value ? { until: value.until, alarmId: value.alarm.id } : null);
}

function saveAlarms() { store.set('alarms', state.alarms); renderNextAlarm(new Date()); }

function minuteKey(d) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fireAlarm(alarm, key) {
  lastFired[alarm.id] = key;
  if (alarm.days.length === 0) {    // single alarm: switched off once it has rung
    alarm.enabled = false;
    saveAlarms();
    renderAlarmList();
  }
  startRinging(alarm);
}

function alarmMatches(alarm, now) {
  if (!alarm.enabled) return false;
  if (alarm.time !== `${pad(now.getHours())}:${pad(now.getMinutes())}`) return false;
  return alarm.days.length === 0 || alarm.days.includes(now.getDay());
}

function checkAlarms(now) {
  if (ringing) {
    if (Date.now() - ringing.startedAt > RING_MAX_MS) stopRinging();
    return;
  }
  if (snooze && now.getTime() >= snooze.until) {
    const a = snooze.alarm;
    setSnooze(null);
    startRinging(a);
    return;
  }
  const key = minuteKey(now);
  for (const alarm of state.alarms) {
    if (lastFired[alarm.id] === key || !alarmMatches(alarm, now)) continue;
    fireAlarm(alarm, key);
    return;
  }
}

// Android app: the system alarm woke the app up (possibly closed or locked) -> ring now,
// even if the minute has passed while it was starting.
function checkNativeRing() {
  if (!NATIVE) return;
  const at = Number(NATIVE.consumePendingRing()); // scheduled time of that alarm, 0 if none
  if (!at || ringing || Date.now() - at > RING_MAX_MS) return;
  if (snooze && Math.abs(snooze.until - at) < 60000) {
    const a = snooze.alarm;
    setSnooze(null);
    startRinging(a);
    return;
  }
  const when = new Date(at);
  const key = minuteKey(when);
  const alarm = state.alarms.find((a) => alarmMatches(a, when));
  if (alarm) {
    if (lastFired[alarm.id] !== key) fireAlarm(alarm, key);
  } else if (!state.alarms.some((a) => lastFired[a.id] === key)) {
    startRinging({ label: 'Réveil', sound: 'beep', days: [] });
  }
}

function startRinging(alarm) {
  unlockAudio();
  stopPreview();
  const url = stationUrl(alarm);
  const ring = { alarm, startedAt: Date.now(), mode: url ? 'radio' : 'beep', timer: null };
  const loop = () => {
    const elapsed = (Date.now() - ring.startedAt) / 1000;
    if (ring.mode === 'radio') {
      if (radio) radio.volume = Math.min(1, 0.1 + elapsed / 60);   // ~1 min to reach full volume
    } else {
      playPattern(Math.min(0.9, 0.05 + elapsed / 60));
    }
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  };
  ringing = ring;
  renderSleep();
  updateWakeLock();
  if (NATIVE) NATIVE.ringStarted(); // makes sure the media volume is audible
  if (url) {
    // Radio unavailable (no network, stream down, cut off): the beeps take over.
    const fallback = () => { if (ringing === ring && ring.mode === 'radio') { stopRadio(); ring.mode = 'beep'; } };
    playRadio(url, 0.1).then((ok) => {
      if (!ok) return fallback();
      if (radio) { radio.addEventListener('error', fallback); radio.addEventListener('ended', fallback); }
    });
  }
  loop();
  ring.timer = setInterval(loop, 1500);
  const now = new Date();
  $('#ring-time').textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  $('#ring-label').textContent = alarm.label || 'Réveil';
  $('#settings').hidden = true;
  $('#ring').hidden = false;
}

function stopRinging() {
  if (!ringing) return;
  clearInterval(ringing.timer);
  stopRadio();
  if (navigator.vibrate) navigator.vibrate(0);
  ringing = null;
  if (NATIVE) NATIVE.ringStopped();
  $('#ring').hidden = true;
  renderSleep();
  renderNextAlarm(new Date());
  updateWakeLock();
}

function snoozeRinging() {
  if (!ringing) return;
  const alarm = ringing.alarm;
  stopRinging();
  setSnooze({ until: Date.now() + SNOOZE_MS, alarm });
  renderNextAlarm(new Date());
}

// Next ring time (Date) among active alarms, or null.
function nextAlarmDate(now) {
  let best = snooze ? new Date(snooze.until) : null;
  for (const a of state.alarms) {
    if (!a.enabled) continue;
    const [h, m] = a.time.split(':').map(Number);
    for (let d = 0; d <= 7; d++) {
      const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, h, m, 0, 0);
      if (c <= now) continue;
      if (a.days.length && !a.days.includes(c.getDay())) continue;
      if (!best || c < best) best = c;
      break;
    }
  }
  return best;
}

const BELL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>';

// Android app: the next ring time is handed to the system alarm clock, which wakes the
// phone and opens the app even when it is closed or locked.
let nativeNext = null;
function scheduleNativeAlarm(next) {
  if (!NATIVE) return;
  const t = next ? next.getTime() : 0;
  if (t !== nativeNext) { nativeNext = t; NATIVE.setNextAlarm(String(t)); }
}

function renderNextAlarm(now) {
  const el = $('#next-alarm');
  const next = nextAlarmDate(now);
  scheduleNativeAlarm(next);
  if (!next) { el.hidden = true; return; }
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diffDays = Math.round((new Date(next.getFullYear(), next.getMonth(), next.getDate()) - today) / 86400000);
  let when = '';
  if (diffDays === 1) when = ' demain';
  else if (diffDays > 1) when = ' ' + new Intl.DateTimeFormat('fr-FR', { weekday: 'long' }).format(next);
  el.innerHTML = BELL_SVG;
  el.append(`${pad(next.getHours())}:${pad(next.getMinutes())}${when}${snooze ? ' (répétition)' : ''}`);
  el.hidden = false;
}

function renderAlarmList() {
  const list = $('#alarm-list');
  list.replaceChildren();
  if (!state.alarms.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'Aucun réveil.';
    list.append(p);
    return;
  }
  for (const alarm of state.alarms) {
    const box = document.createElement('div');
    box.className = 'alarm' + (alarm.enabled ? '' : ' disabled');

    const top = document.createElement('div');
    top.className = 'alarm-top';
    const time = document.createElement('input');
    time.type = 'time';
    time.value = alarm.time;
    time.addEventListener('change', () => { if (time.value) { alarm.time = time.value; alarm.enabled = true; saveAlarms(); renderAlarmList(); } });
    const on = document.createElement('input');
    on.type = 'checkbox';
    on.checked = alarm.enabled;
    on.setAttribute('aria-label', 'Activer');
    on.addEventListener('change', () => { alarm.enabled = on.checked; saveAlarms(); renderAlarmList(); });
    const del = document.createElement('button');
    del.className = 'alarm-del';
    del.textContent = '×';
    del.setAttribute('aria-label', 'Supprimer');
    del.addEventListener('click', () => {
      state.alarms = state.alarms.filter((a) => a !== alarm);
      saveAlarms();
      renderAlarmList();
    });
    top.append(time, on, del);

    const days = document.createElement('div');
    days.className = 'days';
    for (const d of DAY_ORDER) {
      const b = document.createElement('button');
      b.className = 'day' + (alarm.days.includes(d) ? ' on' : '');
      b.textContent = DAY_LETTERS[d];
      b.addEventListener('click', () => {
        alarm.days = alarm.days.includes(d) ? alarm.days.filter((x) => x !== d) : [...alarm.days, d];
        saveAlarms();
        renderAlarmList();
      });
      days.append(b);
    }

    const label = document.createElement('input');
    label.className = 'alarm-label';
    label.placeholder = alarm.days.length ? 'Nom (optionnel)' : 'Nom (optionnel) — sans jour : sonne une seule fois';
    label.value = alarm.label || '';
    label.addEventListener('change', () => { alarm.label = label.value.trim(); saveAlarms(); });

    const soundRow = document.createElement('div');
    soundRow.className = 'alarm-sound';
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', 'Son du réveil');
    const opts = [['beep', 'Bips'], ...STATIONS.map((s) => [s.id, `Radio : ${s.name}`]), ['custom', 'Autre radio (adresse du flux)']];
    for (const [value, text] of opts) sel.append(new Option(text, value));
    sel.value = alarm.sound || 'beep';
    sel.addEventListener('change', () => { stopPreview(); alarm.sound = sel.value; saveAlarms(); renderAlarmList(); });
    const listen = document.createElement('button');
    listen.type = 'button';
    listen.className = 'text-btn listen';
    listen.textContent = previewing === alarm ? 'Arrêter' : 'Écouter';
    listen.addEventListener('click', () => togglePreview(alarm));
    soundRow.append(sel, listen);

    box.append(top, days, label, soundRow);

    if (alarm.sound === 'custom') {
      const custom = document.createElement('input');
      custom.className = 'alarm-label';
      custom.type = 'url';
      custom.placeholder = 'https://… (flux MP3 ou AAC)';
      custom.value = alarm.customUrl || '';
      custom.addEventListener('change', () => { stopPreview(); alarm.customUrl = custom.value.trim(); saveAlarms(); renderAlarmList(); });
      box.append(custom);
      if (alarm.customUrl && !alarm.customUrl.startsWith('https://')) {
        const warn = document.createElement('p');
        warn.className = 'hint';
        warn.textContent = 'L\'adresse doit commencer par https:// (les flux http:// sont bloqués par le navigateur).';
        box.append(warn);
      }
    }
    list.append(box);
  }
}

// Preview of an alarm's sound from the settings.
function togglePreview(alarm) {
  unlockAudio();
  if (previewing === alarm) { stopPreview(); return; }
  stopPreview();
  const url = stationUrl(alarm);
  if (!url) { playPattern(0.5); return; }
  previewing = alarm;
  renderAlarmList();
  playRadio(url, 0.6).then((ok) => {
    if (!ok && previewing === alarm) {
      stopPreview();
      alert('Impossible de lire cette radio (réseau ou adresse du flux). Le réveil sonnera avec les bips.');
    }
  });
}

function stopPreview() {
  if (!previewing) return;
  previewing = null;
  if (!ringing) stopRadio();
  if (!$('#settings').hidden) renderAlarmList();
}

/* ================= SwitchBot thermometers (Android app) ================= */
// Readings are taken from what the sensors broadcast over Bluetooth: a short listening window
// every minute while the app is on screen (no pairing, no SwitchBot account).
const SENSOR_SCAN_MS = 6000;
const SENSOR_STALE_MS = 15 * 60 * 1000;  // older readings are shown dimmed...
const SENSOR_MAX_AGE_MS = 60 * 60 * 1000; // ...and hidden after an hour
const SENSOR_MAX_SHOWN = 2;               // shown by default when found
// id -> {model, temperature, humidity, battery, rssi, at}; the last readings are kept so that
// the values show at once when the app starts again (if less than an hour old).
const sensorReadings = Object.fromEntries(Object.entries(store.get('sensorReadings', {}))
  .filter(([, r]) => r && typeof r.temperature === 'number' && Date.now() - r.at < SENSOR_MAX_AGE_MS));
// At startup (and when the app comes back on screen) listen every 10 s until every displayed
// thermometer has answered, for up to 3 minutes; then once a minute.
const SENSOR_FAST_EVERY_MS = 10 * 1000;
const SENSOR_FAST_FOR_MS = 3 * 60 * 1000;
const SENSOR_FRESH_MS = 2 * 60 * 1000;
let sensorFastUntil = 0;
let sensorScanning = false;
let sensorError = '';
let settingsScanTimer = null;

function sensorsSupported() {
  return !!(NATIVE && NATIVE.scanSensors && NATIVE.hasSensorPermission);
}

function sensorsUsable() {
  return sensorsSupported() && state.thermo.on && !freeboxReadOn() && NATIVE.hasSensorPermission();
}

// Readings can be shown: from Bluetooth here, or from the Freebox.
function sensorsShown() {
  return sensorsSupported() && state.thermo.on && (NATIVE.hasSensorPermission() || freeboxReadOn());
}

function scanSensors() {
  if (!sensorsUsable() || sensorScanning || document.visibilityState !== 'visible') return;
  sensorScanning = true;
  NATIVE.scanSensors(SENSOR_SCAN_MS);
  setTimeout(() => { sensorScanning = false; }, SENSOR_SCAN_MS + 5000); // in case no answer comes back
}

// True while a displayed thermometer (or the main-temperature one) has no fresh reading.
function sensorsMissing() {
  const ids = Object.entries(state.thermo.sensors)
    .filter(([id, s]) => s.show || id === state.thermo.main).map(([id]) => id);
  if (!ids.length) return true; // none known yet: keep looking
  const now = Date.now();
  return ids.some((id) => !sensorReadings[id] || now - sensorReadings[id].at > SENSOR_FRESH_MS);
}

function startSensorFastScan() {
  sensorFastUntil = Date.now() + SENSOR_FAST_FOR_MS;
  scanSensors();
  maybeReadFromFreebox(); // "Données Freebox": read at once
}

function sensorFastTick() {
  if (Date.now() < sensorFastUntil && sensorsMissing()) scanSensors();
  maybeReadFromFreebox();
}

// Called by the Android app at the end of each listening window.
function onNativeSensors(result) {
  sensorScanning = false;
  sensorError = (result && result.error) || '';
  const now = Date.now();
  let added = false;
  for (const s of (result && result.sensors) || []) {
    sensorReadings[s.id] = { ...s, at: now };
    if (!state.thermo.sensors[s.id]) {
      const shown = Object.values(state.thermo.sensors).filter((x) => x.show).length;
      state.thermo.sensors[s.id] = { name: /Outdoor/.test(s.model) ? 'Dehors' : 'Intérieur', show: shown < SENSOR_MAX_SHOWN };
      added = true;
    }
  }
  if (added) store.set('thermo', state.thermo);
  if (result && result.sensors && result.sensors.length) {
    store.set('sensorReadings', sensorReadings);
    maybePublishToFreebox();
  }
  renderSensors();
  if (!$('#settings').hidden) renderSensorSettings();
  maybeReadFromFreebox();
}

/* ---------- Sharing the readings through the Freebox ----------
   Source "Thermomètre externe": the phone hears the thermometers over Bluetooth and, once paired,
   records their readings every 5 minutes in a small file on the Freebox disk.
   Source "Données Freebox": the phone reads that file every 5 minutes (no Bluetooth). */
const FBX_EVERY_MS = 5 * 60 * 1000;
const FBX_RETRY_MS = 60 * 1000;
const fbx = { busy: {}, nextPublish: 0, nextRead: 0, lastPublish: 0, lastRead: 0, dataAt: 0,
  publishError: '', readError: '', pairing: false, pairError: '', explorer: null };

function freeboxSupported() {
  return !!(NATIVE && NATIVE.freeboxInfo);
}

function freeboxInfo() {
  if (!freeboxSupported()) return { paired: false };
  try { return JSON.parse(NATIVE.freeboxInfo()); } catch { return { paired: false }; }
}

// "Données Freebox": the readings come from the Freebox, not from Bluetooth.
function freeboxReadOn() {
  return freeboxSupported() && state.thermo.source === 'freebox';
}

function maybePublishToFreebox() {
  // "Thermomètre externe": what this phone hears is recorded on the Freebox (once paired).
  if (!freeboxSupported() || !state.thermo.on || freeboxReadOn() || fbx.busy.publish) return;
  const now = Date.now();
  if (now < fbx.nextPublish || !freeboxInfo().paired) return;
  const sensors = {};
  for (const [id, r] of Object.entries(sensorReadings)) {
    if (r.remote || now - r.at > SENSOR_MAX_AGE_MS) continue; // only what this phone heard itself
    const s = state.thermo.sensors[id];
    sensors[id] = { name: s ? s.name : 'Thermomètre', model: r.model, temperature: r.temperature,
      humidity: r.humidity, battery: r.battery, at: r.at };
  }
  if (!Object.keys(sensors).length) return;
  fbx.busy.publish = true;
  fbx.nextPublish = now + FBX_EVERY_MS;
  NATIVE.freeboxPublish(JSON.stringify({ v: 1, app: 'Horloge Météo', at: now, sensors }));
}

function maybeReadFromFreebox() {
  if (!freeboxReadOn() || !state.thermo.on || fbx.busy.read || document.visibilityState !== 'visible') return;
  const now = Date.now();
  if (now < fbx.nextRead || !freeboxInfo().paired) return;
  fbx.busy.read = true;
  fbx.nextRead = now + FBX_EVERY_MS;
  NATIVE.freeboxRead();
}

// Readings sent by the other phone: kept when newer than what this phone has.
function mergeFreeboxReadings(data) {
  const now = Date.now();
  let added = false;
  for (const [id, r] of Object.entries((data && data.sensors) || {})) {
    if (!r || typeof r.temperature !== 'number' || typeof r.at !== 'number') continue;
    const at = Math.min(r.at, now);
    if (now - at > SENSOR_MAX_AGE_MS || (sensorReadings[id] && sensorReadings[id].at >= at)) continue;
    sensorReadings[id] = { id, model: r.model || '', temperature: r.temperature, humidity: r.humidity,
      battery: r.battery, at, remote: true };
    if (!state.thermo.sensors[id]) {
      const shown = Object.values(state.thermo.sensors).filter((x) => x.show).length;
      state.thermo.sensors[id] = { name: String(r.name || 'Thermomètre').slice(0, 40), show: shown < SENSOR_MAX_SHOWN };
      added = true;
    }
  }
  if (added) store.set('thermo', state.thermo);
  store.set('sensorReadings', sensorReadings);
  fbx.dataAt = Number(data && data.at) || 0;
}

// Answers from the Android app: {op: 'pair'|'publish'|'read', ok, error, ...}.
function onFreebox(r) {
  if (!r) return;
  if (r.op === 'pair') {
    if (r.pending) { fbx.pairing = true; fbx.pairError = ''; }
    else {
      fbx.pairing = false;
      fbx.pairError = r.ok ? '' : r.error;
      if (r.ok) { fbx.explorer = !!r.explorer; fbx.nextPublish = 0; fbx.nextRead = 0; }
    }
  } else if (r.op === 'publish') {
    fbx.busy.publish = false;
    fbx.publishError = r.ok ? '' : r.error;
    if (r.ok) fbx.lastPublish = Date.now();
    else fbx.nextPublish = Date.now() + FBX_RETRY_MS;
    if (r.error === 'insufficient_rights') fbx.explorer = false;
  } else if (r.op === 'read') {
    fbx.busy.read = false;
    fbx.readError = r.ok ? '' : r.error;
    if (r.ok) {
      fbx.lastRead = Date.now();
      try { mergeFreeboxReadings(JSON.parse(r.data)); } catch { fbx.readError = 'bad_data'; }
      renderSensors();
    } else if (!/not_found/.test(r.error)) fbx.nextRead = Date.now() + FBX_RETRY_MS;
    if (r.error === 'insufficient_rights') fbx.explorer = false;
  }
  if (!$('#settings').hidden) renderFreeboxSettings();
}

function freeboxErrorText(code) {
  if (!code) return '';
  if (/not_found/.test(code)) return 'Aucune mesure sur la Freebox pour l\'instant : sur le téléphone près du thermomètre, choisissez la source « Thermomètre externe » et associez la Freebox (appli ouverte).';
  return {
    not_home: 'Freebox introuvable : il faut être à la maison, connecté au Wi-Fi de la Freebox.',
    denied: 'Demande refusée sur la Freebox.',
    timeout: 'Pas de réponse sur la Freebox à temps : réessayez.',
    new_apps_denied: 'La Freebox refuse les nouvelles applications : autorisez-les dans Freebox OS (Paramètres de la Freebox → Gestion des accès).',
    apps_denied: 'L\'accès des applications est désactivé dans Freebox OS (Paramètres de la Freebox → Gestion des accès).',
    unreachable: 'Freebox injoignable. Hors de la maison, il faut activer l\'accès à distance dans Freebox OS (Paramètres de la Freebox → Accès à distance).',
    insufficient_rights: 'Accès aux fichiers refusé : Freebox OS → Paramètres de la Freebox → Gestion des accès → Applications → Horloge Météo → cocher « Accès au gestionnaire de fichiers ».',
    no_disk: 'Aucun disque sur la Freebox : branchez une clé USB ou un disque dur sur la Freebox.',
    invalid_token: 'L\'accès a été retiré sur la Freebox : dissociez puis associez de nouveau.',
    not_paired: 'Freebox pas encore associée.',
    ratelimited: 'Trop d\'erreurs : la Freebox bloque les essais quelques minutes.',
    bad_data: 'Le fichier de la Freebox est illisible.',
  }[code] || `Erreur Freebox : ${code}`;
}

function renderFreeboxSettings() {
  const block = $('#fbx-block');
  const supported = freeboxSupported() && sensorsSupported() && state.thermo.on;
  block.hidden = !supported;
  $('#thermo-source').closest('.row').hidden = !supported;
  if (!supported) return;
  document.querySelectorAll('#thermo-source button').forEach((b) => b.classList.toggle('on', b.dataset.source === state.thermo.source));
  const info = freeboxInfo();
  const t = state.thermo;
  const hhmm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  let status;
  if (fbx.pairing) status = 'Acceptez la demande « Horloge Météo » sur l\'écran de la Freebox (vous avez 3 minutes)…';
  else if (fbx.pairError) status = freeboxErrorText(fbx.pairError);
  else if (!info.paired) status = (t.source === 'freebox' ? 'Pour lire les données de la Freebox, associez-la : ' : 'Pour enregistrer les mesures sur la Freebox, associez-la : ')
    + 'à la maison, connecté au Wi-Fi de la Freebox, touchez « Associer à la Freebox » puis acceptez sur l\'écran de la Freebox.';
  else {
    status = `Associée à ${info.name || 'la Freebox'}.`;
    if (!info.remote) status += ' Accès à distance non activé : la lecture ne fonctionnera qu\'à la maison.';
    const shownBelow = [fbx.publishError, fbx.readError].includes('insufficient_rights');
    if (fbx.explorer === false && !shownBelow) status += ' ' + freeboxErrorText('insufficient_rights');
  }
  $('#fbx-status').textContent = status;
  const pair = $('#fbx-pair');
  pair.textContent = info.paired ? 'Dissocier la Freebox' : 'Associer à la Freebox';
  pair.disabled = fbx.pairing;
  const lines = [];
  if (info.paired && t.source === 'ble') {
    if (fbx.publishError) lines.push('Enregistrement : ' + freeboxErrorText(fbx.publishError));
    else lines.push(fbx.lastPublish ? `Mesures enregistrées sur la Freebox à ${hhmm(fbx.lastPublish)} (toutes les 5 minutes).` : 'Mesures enregistrées sur la Freebox dès qu\'un thermomètre répond.');
  }
  if (info.paired && t.source === 'freebox') {
    if (fbx.readError) lines.push('Lecture : ' + freeboxErrorText(fbx.readError));
    else if (fbx.lastRead) lines.push(`Lu sur la Freebox à ${hhmm(fbx.lastRead)}${fbx.dataAt ? ` (mesures de ${hhmm(fbx.dataAt)})` : ''}, toutes les 5 minutes.`);
    else lines.push('Lecture sur la Freebox…');
  }
  $('#fbx-info').textContent = lines.join(' ');
  $('#fbx-info').hidden = !lines.length;
}

function formatTemp(t) {
  return `${t.toFixed(1).replace('.', ',')}°`;
}

// Recent reading of the sensor chosen as main temperature, or null (then the weather site is used).
function mainSensorReading() {
  const id = state.thermo.main;
  if (!id || !state.thermo.sensors[id] || !sensorsShown()) return null;
  const r = sensorReadings[id];
  return r && Date.now() - r.at < SENSOR_MAX_AGE_MS ? r : null;
}

// Large temperature next to the weather symbol: chosen sensor if it has a recent reading, else weather site.
function renderMainTemp() {
  const r = mainSensorReading();
  const current = state.weather && state.weather.data && state.weather.data.current;
  const el = $('#w-temp');
  if (r) el.textContent = formatTemp(r.temperature);
  else el.textContent = current ? `${Math.round(current.temperature_2m)}°` : '--°';
  el.classList.toggle('stale', !!r && Date.now() - r.at > SENSOR_STALE_MS);
  el.classList.toggle('web', !r && !!current);
}

function renderSensors() {
  renderMainTemp();
  const el = $('#sensors');
  if (!sensorsShown()) { el.hidden = true; return; }
  const now = Date.now();
  const mainId = mainSensorReading() ? state.thermo.main : '';
  const rows = Object.entries(state.thermo.sensors)
    .filter(([id, s]) => s.show && sensorReadings[id] && now - sensorReadings[id].at < SENSOR_MAX_AGE_MS)
    .map(([id, s]) => {
      const r = sensorReadings[id];
      const row = document.createElement('div');
      row.className = 'sensor' + (now - r.at > SENSOR_STALE_MS ? ' stale' : '');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = s.name;
      // The main sensor's temperature is already shown large: only its humidity here.
      const temp = document.createElement('span');
      temp.className = 't';
      temp.textContent = id === mainId ? '' : formatTemp(r.temperature);
      const hum = document.createElement('span');
      hum.className = 'hum';
      hum.textContent = `${id === mainId ? '' : ' · '}${r.humidity} %${r.battery != null && r.battery <= 15 ? ' · pile faible' : ''}`;
      row.append(name, temp, hum);
      return row;
    });
  // Readings that came from the other phone through the Freebox: said once, under the rows.
  const shownIds = Object.entries(state.thermo.sensors)
    .filter(([id, s]) => s.show && sensorReadings[id] && now - sensorReadings[id].at < SENSOR_MAX_AGE_MS).map(([id]) => id);
  if (shownIds.some((id) => sensorReadings[id].remote)) {
    const via = document.createElement('div');
    via.className = 'via';
    via.textContent = 'via la Freebox';
    rows.push(via);
  }
  el.replaceChildren(...rows);
  el.hidden = rows.length === 0;
}

function renderSensorSettings() {
  const supported = sensorsSupported();
  $('#thermo-on').closest('.row').hidden = !supported;
  if (!supported) return;
  const t = state.thermo;
  $('#thermo-on').checked = t.on;
  const known = Object.keys(t.sensors);
  let status = '';
  if (t.on && !freeboxReadOn()) {
    if (!NATIVE.hasSensorPermission()) status = 'Autorisez « Appareils à proximité » : Paramètres → Applis → Horloge Météo → Autorisations.';
    else if (!NATIVE.isBluetoothOn()) status = 'Activez le Bluetooth du téléphone pour lire les thermomètres.';
    else if (sensorError && sensorError !== 'bluetooth_off') status = `Erreur Bluetooth : ${sensorError}`;
    else if (!known.length) status = sensorScanning ? 'Recherche des thermomètres SwitchBot…'
      : 'Aucun thermomètre trouvé pour l\'instant : approchez-le du téléphone et vérifiez sa pile.';
  }
  $('#thermo-status').textContent = status;
  renderMainTempSetting();
  renderFreeboxSettings();
  const list = $('#thermo-list');
  list.hidden = !t.on;
  list.replaceChildren(...known.map((id) => {
    const s = t.sensors[id];
    const r = sensorReadings[id];
    const box = document.createElement('div');
    box.className = 'thermo-item';
    const top = document.createElement('div');
    top.className = 'top';
    const show = document.createElement('input');
    show.type = 'checkbox';
    show.checked = s.show;
    show.setAttribute('aria-label', 'Afficher');
    show.addEventListener('change', () => { s.show = show.checked; store.set('thermo', t); renderSensors(); });
    const name = document.createElement('input');
    name.type = 'text';
    name.value = s.name;
    name.setAttribute('aria-label', 'Nom du thermomètre');
    name.addEventListener('change', () => {
      s.name = name.value.trim() || 'Thermomètre';
      store.set('thermo', t); renderSensors(); renderMainTempSetting();
    });
    const del = document.createElement('button');
    del.className = 'alarm-del';
    del.textContent = '×';
    del.setAttribute('aria-label', 'Oublier ce thermomètre');
    del.addEventListener('click', () => {
      delete t.sensors[id];
      if (t.main === id) t.main = '';
      store.set('thermo', t); renderSensors(); renderSensorSettings();
    });
    top.append(show, name, del);
    const info = document.createElement('div');
    info.className = 'info';
    info.textContent = r
      ? `${r.model}${r.remote ? ' (via la Freebox)' : ''} · ${formatTemp(r.temperature)} · ${r.humidity} %${r.battery != null ? ` · pile ${r.battery} %` : ''}`
      : 'pas de signal récent';
    box.append(top, info);
    return box;
  }));
}

// Choice of the large temperature: weather site or one of the known thermometers.
function renderMainTempSetting() {
  const t = state.thermo;
  const ids = Object.keys(t.sensors);
  const usable = sensorsSupported() && t.on && ids.length > 0;
  $('#main-temp-row').hidden = !usable;
  $('#main-temp-hint').hidden = !usable || !t.main;
  if (!usable) return;
  const sel = $('#main-temp');
  const opts = [['', 'Site météo'], ...ids.map((id) => [id, `Thermomètre ${t.sensors[id].name}`])];
  sel.replaceChildren(...opts.map(([v, label]) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    return o;
  }));
  sel.value = t.sensors[t.main] ? t.main : '';
}

// While the settings are open, listen more often to find new sensors quickly.
function startSettingsScan() {
  clearInterval(settingsScanTimer);
  if (!sensorsSupported()) return;
  scanSensors();
  settingsScanTimer = setInterval(scanSensors, 15000);
}

function stopSettingsScan() {
  clearInterval(settingsScanTimer);
  settingsScanTimer = null;
}

/* ================= Agenda (Android app) ================= */
// Next events of today and tomorrow, read from the calendars synced on the phone (Google Agenda).
const AGENDA_MAX = 3;
const DAY_MS = 86400000;

function calendarSupported() {
  return !!(NATIVE && NATIVE.getEvents && NATIVE.hasCalendarPermission);
}

function agendaAvailable() {
  return calendarSupported() && state.showAgenda && NATIVE.hasCalendarPermission();
}

// Local midnight of a time; all-day events are stored at UTC midnight.
function dayOf(ms, allDay) {
  const d = new Date(ms);
  return allDay ? new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
    : new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function upcomingEvents(now, max = AGENDA_MAX) {
  const today = dayOf(now.getTime(), false);
  const after = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 2); // end of tomorrow
  let events = [];
  try {
    events = JSON.parse(NATIVE.getEvents(String(today.getTime() - DAY_MS), String(after.getTime() + DAY_MS)));
  } catch { return []; }
  return events.map((e) => {
    if (e.allDay) {
      const start = dayOf(e.begin, true), end = dayOf(e.end, true);
      if (end <= today || start >= after) return null;
      const day = start < today ? today : start;
      return { ...e, day, sort: day.getTime() - 1 };
    }
    if (e.end <= now.getTime() || e.begin >= after.getTime()) return null;
    const start = dayOf(e.begin, false);
    return { ...e, day: start < today ? today : start, sort: Math.max(e.begin, today.getTime()) };
  }).filter(Boolean).sort((a, b) => a.sort - b.sort).slice(0, max);
}

// Settings: what the app finds on the phone, to understand an empty agenda.
function agendaDiagnostic() {
  let info = {};
  try { info = JSON.parse(NATIVE.calendarInfo ? NATIVE.calendarInfo() : '{}'); } catch { info = {}; }
  const count = upcomingEvents(new Date(), Infinity).length;
  if (info.error) return `Erreur de lecture de l'agenda : ${info.error}`;
  if (!info.calendars) {
    return 'Aucun agenda trouvé sur le téléphone : vérifiez Paramètres → Mots de passe et comptes → Google → Synchronisation du compte → Agenda.';
  }
  const accounts = (info.accounts || []).join(', ');
  const events = count === 0 ? 'aucun événement aujourd\'hui ni demain'
    : `${count} événement${count > 1 ? 's' : ''} aujourd'hui et demain`;
  return `${info.calendars} agenda${info.calendars > 1 ? 's' : ''} trouvé${info.calendars > 1 ? 's' : ''}${accounts ? ` (${accounts})` : ''} : ${events}.`;
}

function renderAgenda(now = new Date()) {
  const el = $('#agenda');
  if (!agendaAvailable()) { el.hidden = true; return; }
  const today = dayOf(now.getTime(), false).getTime();
  const rows = upcomingEvents(now).map((e) => {
    const tomorrow = e.day.getTime() > today;
    const row = document.createElement('div');
    row.className = 'event';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = e.color || 'var(--fg-soft)';
    const when = document.createElement('span');
    when.className = 'when';
    if (e.allDay) {
      when.textContent = tomorrow ? 'demain' : 'aujourd\'hui';
    } else {
      const t = new Date(e.begin);
      const time = e.begin <= now.getTime() ? 'en cours' : `${pad(t.getHours())}:${pad(t.getMinutes())}`;
      when.textContent = tomorrow ? `demain ${time}` : time;
    }
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = e.title || '(sans titre)';
    row.append(dot, when, title);
    return row;
  });
  el.replaceChildren(...rows);
  el.hidden = rows.length === 0;
}

/* ================= Weather ================= */
const WEATHER_REFRESH_MS = 15 * 60 * 1000;

const WMO = {
  0: ['Ciel dégagé', 'clear'], 1: ['Plutôt dégagé', 'partly'], 2: ['Partiellement nuageux', 'partly'], 3: ['Couvert', 'cloudy'],
  45: ['Brouillard', 'fog'], 48: ['Brouillard givrant', 'fog'],
  51: ['Bruine légère', 'drizzle'], 53: ['Bruine', 'drizzle'], 55: ['Bruine dense', 'drizzle'],
  56: ['Bruine verglaçante', 'drizzle'], 57: ['Bruine verglaçante', 'drizzle'],
  61: ['Pluie faible', 'rain'], 63: ['Pluie', 'rain'], 65: ['Pluie forte', 'rain'],
  66: ['Pluie verglaçante', 'rain'], 67: ['Pluie verglaçante', 'rain'],
  71: ['Neige faible', 'snow'], 73: ['Neige', 'snow'], 75: ['Neige forte', 'snow'], 77: ['Grains de neige', 'snow'],
  80: ['Averses faibles', 'rain'], 81: ['Averses', 'rain'], 82: ['Averses violentes', 'rain'],
  85: ['Averses de neige', 'snow'], 86: ['Fortes averses de neige', 'snow'],
  95: ['Orage', 'storm'], 96: ['Orage avec grêle', 'storm'], 99: ['Orage avec grêle', 'storm'],
};

const CLOUD = '<path class="mask cloud" d="M18 46H46A10 10 0 0 0 46 26A14 14 0 0 0 19 24A11 11 0 0 0 18 46Z"/>';
const sun = (cx, cy, r) => {
  let rays = '';
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    const x1 = cx + Math.cos(a) * (r + 4), y1 = cy + Math.sin(a) * (r + 4);
    const x2 = cx + Math.cos(a) * (r + 9), y2 = cy + Math.sin(a) * (r + 9);
    rays += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"/>`;
  }
  return `<g class="sun"><circle cx="${cx}" cy="${cy}" r="${r}"/>${rays}</g>`;
};
const moon = (s = 1, tx = 0, ty = 0) =>
  `<path class="moon" transform="translate(${tx} ${ty}) scale(${s})" d="M40 12A20 20 0 1 0 52 44A16 16 0 0 1 40 12Z"/>`;
const up = (inner) => `<g transform="translate(0 -8)">${inner}</g>`;

function weatherIcon(kind, isDay) {
  let body;
  switch (kind) {
    case 'clear': body = isDay ? sun(32, 32, 11) : moon(); break;
    case 'partly': body = (isDay ? sun(24, 22, 8) : moon(0.6, 6, 2)) + CLOUD; break;
    case 'cloudy': body = CLOUD; break;
    case 'fog': body = up(CLOUD) + '<g class="fog"><line x1="14" y1="48" x2="50" y2="48"/><line x1="18" y1="55" x2="46" y2="55"/></g>'; break;
    case 'drizzle': body = up(CLOUD) + '<g class="rain"><line x1="24" y1="46" x2="22" y2="50"/><line x1="34" y1="46" x2="32" y2="50"/><line x1="44" y1="46" x2="42" y2="50"/></g>'; break;
    case 'rain': body = up(CLOUD) + '<g class="rain"><line x1="24" y1="45" x2="20" y2="56"/><line x1="34" y1="45" x2="30" y2="56"/><line x1="44" y1="45" x2="40" y2="56"/></g>'; break;
    case 'snow': body = up(CLOUD) + '<g class="snow"><circle cx="22" cy="50" r="1.4"/><circle cx="32" cy="54" r="1.4"/><circle cx="42" cy="50" r="1.4"/><circle cx="27" cy="58" r="1.4"/><circle cx="37" cy="58" r="1.4"/></g>'; break;
    case 'storm': body = up(CLOUD) + '<path class="bolt" d="M34 42L27 52H35L30 61"/>'; break;
    default: body = CLOUD;
  }
  return `<svg viewBox="0 0 64 64" aria-hidden="true">${body}</svg>`;
}

function describe(code) { return WMO[code] || ['—', 'cloudy']; }

// Only the symbol and the temperature; #w-desc is used for status messages only.
function weatherMessage(text) {
  $('#w-desc').textContent = text;
  $('#w-desc').hidden = !text;
}

function renderWeather() {
  const loc = state.location;
  const w = state.weather;
  if (!w || !w.data || !w.data.current) {
    weatherMessage(loc ? 'Chargement…' : 'Choisissez un lieu dans les réglages');
    renderMainTemp();
    return;
  }
  const { current } = w.data;
  const [label, kind] = describe(current.weather_code);
  $('#w-icon').innerHTML = weatherIcon(kind, current.is_day);
  $('#w-icon').classList.toggle('colored', state.colorIcons);
  $('#w-icon').setAttribute('aria-label', label);
  renderMainTemp();
  // Old data (no network for a while): say so discreetly.
  const t = new Date(w.fetchedAt);
  weatherMessage(Date.now() - w.fetchedAt > 8 * WEATHER_REFRESH_MS ? `météo de ${pad(t.getHours())}:${pad(t.getMinutes())}` : '');
}

let weatherLoading = false;

async function fetchWeather() {
  const loc = state.location;
  if (!loc || weatherLoading) return;
  weatherLoading = true;
  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${loc.lat}&longitude=${loc.lon}`
    + '&current=temperature_2m,weather_code,is_day'
    + '&timezone=auto';
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    state.weather = { data, fetchedAt: Date.now() };
    store.set('weather', state.weather);
  } catch {
    if (!state.weather) weatherMessage('Météo indisponible (réseau ?)');
  } finally {
    weatherLoading = false;
    renderWeather();
  }
}

function maybeRefreshWeather() {
  if (!state.weather || Date.now() - state.weather.fetchedAt > WEATHER_REFRESH_MS) fetchWeather();
}

/* ================= Location ================= */
function setLocation(loc) {
  const prev = state.location;
  const moved = !prev || Math.abs(prev.lat - loc.lat) > 0.05 || Math.abs(prev.lon - loc.lon) > 0.05;
  state.location = loc;
  store.set('location', loc);
  if (moved) {
    state.weather = null;
    store.set('weather', null);
  }
  renderLocation();
  renderWeather();
  if (moved) fetchWeather(); else maybeRefreshWeather();
}

function renderLocation() {
  const loc = state.location;
  $('#loc-current').textContent = loc
    ? `Actuel : ${loc.name}${loc.auto ? ' (position du téléphone)' : ''}`
    : 'Aucun lieu choisi.';
}

async function reverseGeocode(lat, lon) {
  try {
    const res = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=fr`);
    const j = await res.json();
    return j.city || j.locality || j.principalSubdivision || null;
  } catch { return null; }
}

function locateWithGps() {
  if (!navigator.geolocation) { $('#loc-current').textContent = 'Géolocalisation non disponible.'; return; }
  $('#loc-current').textContent = 'Localisation en cours…';
  navigator.geolocation.getCurrentPosition(async (pos) => {
    const lat = +pos.coords.latitude.toFixed(3);
    const lon = +pos.coords.longitude.toFixed(3);
    const name = (await reverseGeocode(lat, lon)) || `${lat}, ${lon}`;
    setLocation({ lat, lon, name, auto: true });
  }, () => {
    $('#loc-current').textContent = 'Position refusée : recherchez une ville ci-dessous.';
    if (!state.location) weatherMessage('Choisissez un lieu dans les réglages');
  }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 3600000 });
}

async function searchCity(query) {
  const out = $('#city-results');
  out.replaceChildren();
  if (!query) return;
  try {
    const res = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=8&language=fr&format=json`);
    const j = await res.json();
    const results = j.results || [];
    if (!results.length) { out.textContent = 'Aucun résultat.'; return; }
    for (const r of results) {
      const b = document.createElement('button');
      b.className = 'city-result';
      b.type = 'button';
      b.textContent = r.name + ' ';
      const small = document.createElement('small');
      small.textContent = [r.admin1, r.country].filter(Boolean).join(', ');
      b.append(small);
      b.addEventListener('click', () => {
        setLocation({ lat: r.latitude, lon: r.longitude, name: r.name, auto: false });
        out.replaceChildren();
        $('#city-input').value = '';
      });
      out.append(b);
    }
  } catch {
    out.textContent = 'Recherche impossible (réseau ?).';
  }
}

/* ================= Settings ================= */
function openSettings() {
  $('#brightness').value = state.brightness;
  renderDimSettings();
  renderSleepSettings();
  $('#only-charging').checked = state.onlyCharging;
  $('#landscape-lock').checked = landscapeLocked();
  $('#landscape-hint').hidden = !!NATIVE;
  $('#second-hand').checked = state.secondHand;
  $('#color-icons').checked = state.colorIcons;
  renderStyleButtons();
  $('#clock-size').value = state.clockSize;
  renderColorChoice();
  renderAlarmList();
  renderLocation();
  renderAndroidSettings();
  renderSensorSettings();
  startSettingsScan();
  $('#app-version').textContent = NATIVE && NATIVE.getVersion
    ? `Horloge Météo ${NATIVE.getVersion()} · application Android`
    : 'Horloge Météo · version web';
  $('#settings').hidden = false;
}

function renderAndroidSettings() {
  if (!NATIVE) return;
  $('#android-section').hidden = false;
  $('#fullscreen').hidden = true;
  $('#alarm-hint').textContent = 'Le réveil sonne même si l\'application est fermée ou le téléphone verrouillé (vérifiez que le volume « média » n\'est pas coupé).';
  $('#auto-start').checked = NATIVE.getAutoStart();
  const canClose = !!NATIVE.getCloseUnplugged;
  $('#close-unplugged').closest('.row').hidden = !canClose;
  if (canClose) $('#close-unplugged').checked = NATIVE.getCloseUnplugged();
  $('#close-unplugged-hint').hidden = !canClose || !$('#close-unplugged').checked;
  const overlay = NATIVE.canDrawOverlays();
  $('#overlay-btn').hidden = overlay;
  $('#overlay-status').textContent = overlay
    ? 'Ouverture automatique autorisée.'
    : 'Pour s\'ouvrir toute seule, l\'application a besoin de l\'autorisation « Superposition sur d\'autres applis ».';
  $('#show-agenda').checked = state.showAgenda;
  $('#show-agenda').closest('.row').hidden = !calendarSupported();
  const calendar = calendarSupported() && NATIVE.hasCalendarPermission();
  $('#agenda-status').textContent = !state.showAgenda ? ''
    : !calendar ? 'Accès à l\'agenda non autorisé : Paramètres → Applis → Horloge Météo → Autorisations → Agenda.'
    : agendaDiagnostic();
  const fsi = NATIVE.canRingWhenLocked();
  $('#fsi-btn').hidden = fsi;
  $('#fsi-status').textContent = fsi ? '' : 'Pour sonner téléphone verrouillé, autorisez les « notifications plein écran ».';
}

function closeSettings() {
  $('#settings').hidden = true;
  stopPreview();
  stopSettingsScan();
  renderNextAlarm(new Date());
  sleepPeekUntil = Date.now() + SLEEP_PEEK_MS; // leave the clock visible a moment after the settings
  clearTimeout(sleepTimer);
  sleepTimer = setTimeout(() => renderSleep(), SLEEP_PEEK_MS + 50);
}

function renderSleepSettings() {
  const s = state.sleep;
  $('#sleep-on').checked = s.on;
  $('#sleep-settings').hidden = !s.on;
  $('#sleep-from').value = s.from;
  $('#sleep-to').value = s.to;
}

function renderDimSettings() {
  const s = state.dimSchedule;
  $('#dim-on').checked = s.on;
  $('#dim-settings').hidden = !s.on;
  $('#brightness-row').hidden = s.on; // the manual slider only applies without the schedule
  $('#dim-night').value = s.night;
  $('#dim-day').value = s.day;
  $('#dim-night-level').value = s.nightLevel;
  $('#dim-day-level').value = s.dayLevel;
  $('#dim-night-val').textContent = `${s.nightLevel} %`;
  $('#dim-day-val').textContent = `${s.dayLevel} %`;
}

function renderStyleButtons() {
  document.querySelectorAll('.seg button[data-style]').forEach((b) => b.classList.toggle('on', b.dataset.style === state.clockStyle));
}

function wireUi() {
  // First touch: sound + fullscreen (both require a user gesture)
  document.addEventListener('pointerdown', () => { updateWakeLock(); enterFullscreen(); }, { once: true });

  $('#open-settings').addEventListener('click', openSettings);
  $('#close-settings').addEventListener('click', closeSettings);

  $('#brightness').addEventListener('input', (e) => {
    state.brightness = Number(e.target.value);
    applyBrightness();
    store.set('brightness', state.brightness);
  });
  const saveSleep = () => { store.set('sleep', state.sleep); renderSleepSettings(); };
  $('#sleep-on').addEventListener('change', (e) => { state.sleep.on = e.target.checked; saveSleep(); });
  $('#sleep-from').addEventListener('change', (e) => { if (e.target.value) { state.sleep.from = e.target.value; saveSleep(); } });
  $('#sleep-to').addEventListener('change', (e) => { if (e.target.value) { state.sleep.to = e.target.value; saveSleep(); } });
  // A tap during sleep mode shows the clock for a moment
  $('#sleep').addEventListener('pointerdown', peekThroughSleep);
  const saveDim = () => { store.set('dimSchedule', state.dimSchedule); renderDimSettings(); applyBrightness(); };
  $('#dim-on').addEventListener('change', (e) => { state.dimSchedule.on = e.target.checked; saveDim(); });
  $('#dim-night').addEventListener('change', (e) => { if (e.target.value) { state.dimSchedule.night = e.target.value; saveDim(); } });
  $('#dim-day').addEventListener('change', (e) => { if (e.target.value) { state.dimSchedule.day = e.target.value; saveDim(); } });
  for (const [id, key] of [['#dim-night-level', 'nightLevel'], ['#dim-day-level', 'dayLevel']]) {
    $(id).addEventListener('input', (e) => {
      state.dimSchedule[key] = Number(e.target.value);
      store.set('dimSchedule', state.dimSchedule);
      renderDimSettings();
      previewBrightness(state.dimSchedule[key]);
    });
  }
  $('#clock-size').addEventListener('input', (e) => {
    state.clockSize = Number(e.target.value);
    store.set('clockSize', state.clockSize);
    applyClockSize();
  });
  document.querySelectorAll('.seg button[data-style]').forEach((b) => b.addEventListener('click', () => {
    state.clockStyle = b.dataset.style;
    store.set('clockStyle', state.clockStyle);
    renderStyleButtons();
    renderClock(new Date(), true);
  }));
  document.querySelectorAll('.swatch').forEach((b) => b.addEventListener('click', () => setColor(b.dataset.color)));
  $('#custom-color').addEventListener('input', (e) => setColor(e.target.value));
  $('#second-hand').addEventListener('change', (e) => {
    state.secondHand = e.target.checked;
    store.set('secondHand', state.secondHand);
    syncSecondHand();
  });
  $('#color-icons').addEventListener('change', (e) => {
    state.colorIcons = e.target.checked;
    store.set('colorIcons', state.colorIcons);
    renderWeather();
  });
  $('#only-charging').addEventListener('change', (e) => {
    state.onlyCharging = e.target.checked;
    store.set('onlyCharging', state.onlyCharging);
    updateWakeLock();
  });
  $('#landscape-lock').addEventListener('change', (e) => {
    if (NATIVE && NATIVE.setLandscapeLock) { NATIVE.setLandscapeLock(e.target.checked); return; }
    state.landscapeLock = e.target.checked;
    store.set('landscapeLock', state.landscapeLock);
    if (state.landscapeLock) enterFullscreen();
    applyOrientationLock();
  });
  $('#fullscreen').addEventListener('click', enterFullscreen);
  if (NATIVE) {
    $('#auto-start').addEventListener('change', (e) => NATIVE.setAutoStart(e.target.checked));
    $('#close-unplugged').addEventListener('change', (e) => {
      if (NATIVE.setCloseUnplugged) NATIVE.setCloseUnplugged(e.target.checked);
      $('#close-unplugged-hint').hidden = !e.target.checked;
    });
    $('#show-agenda').addEventListener('change', (e) => {
      state.showAgenda = e.target.checked;
      store.set('showAgenda', state.showAgenda);
      if (state.showAgenda && calendarSupported() && !NATIVE.hasCalendarPermission()) NATIVE.requestCalendarPermission();
      renderAndroidSettings();
      renderAgenda();
    });
    window.onFreebox = onFreebox;
    $('#fbx-pair').addEventListener('click', () => {
      if (freeboxInfo().paired) {
        if (!confirm('Dissocier la Freebox ? Il faudra de nouveau accepter sur la Freebox pour la réassocier.')) return;
        NATIVE.freeboxForget();
        Object.assign(fbx, { explorer: null, pairError: '', publishError: '', readError: '', lastPublish: 0, lastRead: 0 });
        setTimeout(renderFreeboxSettings, 300);
        return;
      }
      fbx.pairing = true;
      fbx.pairError = '';
      renderFreeboxSettings();
      NATIVE.freeboxPair();
    });
    document.querySelectorAll('#thermo-source button').forEach((b) => b.addEventListener('click', () => {
      if (state.thermo.source === b.dataset.source) return;
      state.thermo.source = b.dataset.source;
      store.set('thermo', state.thermo);
      Object.assign(fbx, { nextRead: 0, nextPublish: 0, readError: '', publishError: '' });
      if (freeboxReadOn()) maybeReadFromFreebox();
      else {
        if (!NATIVE.hasSensorPermission()) NATIVE.requestSensorPermission();
        startSensorFastScan();
        maybePublishToFreebox();
      }
      renderSensors();
      renderSensorSettings();
    }));
    $('#main-temp').addEventListener('change', (e) => {
      state.thermo.main = e.target.value;
      store.set('thermo', state.thermo);
      renderSensors();
      renderMainTempSetting();
    });
    $('#thermo-on').addEventListener('change', (e) => {
      state.thermo.on = e.target.checked;
      store.set('thermo', state.thermo);
      if (state.thermo.on && sensorsSupported() && !freeboxReadOn() && !NATIVE.hasSensorPermission()) NATIVE.requestSensorPermission();
      renderSensorSettings();
      renderSensors();
      scanSensors();
    });
    window.onNativeSensors = onNativeSensors;
    window.onNativeSensorPermission = () => {
      sensorFastUntil = Date.now() + SENSOR_FAST_FOR_MS;
      if (!$('#settings').hidden) renderSensorSettings();
      scanSensors();
    };
    window.onNativeCalendarPermission = () => {
      if (!$('#settings').hidden) renderAndroidSettings();
      renderAgenda();
    };
    $('#overlay-btn').addEventListener('click', () => NATIVE.openOverlaySettings());
    $('#fsi-btn').addEventListener('click', () => NATIVE.openFullScreenSettings());
  }

  $('#add-alarm').addEventListener('click', () => {
    state.alarms.push({ id: Date.now().toString(36), time: '07:00', days: [1, 2, 3, 4, 5], enabled: true, label: '', sound: 'beep' });
    saveAlarms();
    renderAlarmList();
  });
  $('#test-sound').addEventListener('click', () => { unlockAudio(); playPattern(0.5); });

  $('#use-gps').addEventListener('click', locateWithGps);
  $('#city-form').addEventListener('submit', (e) => { e.preventDefault(); searchCity($('#city-input').value.trim()); });

  $('#stop').addEventListener('click', stopRinging);
  $('#snooze').addEventListener('click', snoozeRinging);

  // Any tap keeps sound unlocked (some browsers suspend it in the background)
  document.addEventListener('pointerdown', unlockAudio, { passive: true });

  // Double-tap on the clock: fullscreen
  $('#clock-panel').addEventListener('dblclick', enterFullscreen);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onAppVisible();
  });
  window.onNativeResume = onAppVisible; // called by the Android app
  // Android Back button: closes the settings first (returns true when handled)
  window.onNativeBack = () => {
    if ($('#settings').hidden) return false;
    closeSettings();
    return true;
  };
  window.addEventListener('online', maybeRefreshWeather);
}

function onAppVisible() {
  renderSleep();
  startSensorFastScan();
  updateWakeLock();
  tick();
  checkNativeRing();
  syncSecondHand();
  renderAgenda();
  renderNextAlarm(new Date());
  maybeRefreshWeather();
  if (!$('#settings').hidden) renderAndroidSettings();
}

/* ================= Startup ================= */
function init() {
  applyColor();
  applyClockSize();
  applyBrightness();
  buildDial();
  wireUi();
  applyOrientationLock();
  scheduleTick();
  renderWeather();
  unlockAudio();      // works without a touch when the browser allows it
  watchBattery();
  updateWakeLock();
  checkNativeRing();

  if (state.location) maybeRefreshWeather();
  if (!state.location || state.location.auto) locateWithGps();
  setInterval(maybeRefreshWeather, 60 * 1000);
  renderSensors(); // last known readings, before the first answer
  setTimeout(startSensorFastScan, 500);
  setInterval(sensorFastTick, SENSOR_FAST_EVERY_MS);
  setInterval(() => { scanSensors(); renderSensors(); maybeReadFromFreebox(); }, 60 * 1000);

  if (!NATIVE && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init();
