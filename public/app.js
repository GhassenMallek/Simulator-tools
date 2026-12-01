'use strict';

const $ = (sel) => document.querySelector(sel);
const deviceSelect = $('#device');

// What each network mode does to apps on the selected simulator.
const MODE_INFO = {
  wifi: 'Wi-Fi: apps have normal internet.',
  '5g': '5G: about 100 Mbit/s down, 50 up, 20 ms round trip.',
  lte: 'LTE: about 50 Mbit/s down, 10 up, 100 ms round trip.',
  '3g': '3G: about 780 kbit/s down, 330 up, 200 ms round trip.',
  weak: 'Weak signal: about 240 kbit/s, almost 1 second round trip.',
  offline: 'Offline: apps have no internet, and open connections were cut.',
};

let devices = [];
let activeMode = null;

// ------------------------------------------------------------ basics

async function api(path, { method = 'GET', json, blob } = {}) {
  const init = { method, headers: {} };
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  } else if (blob) {
    init.headers['Content-Type'] = blob.type || 'application/octet-stream';
    init.body = blob;
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error('Simulator Tools server is not reachable. Is `npm start` still running?');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

let toastTimer;
function toast(message, kind = 'ok', ms = 3500) {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// Runs an action, disables its control meanwhile, and shows errors as toasts.
async function guarded(control, fn) {
  if (control) control.disabled = true;
  try {
    return await fn();
  } catch (err) {
    toast(err.message, 'error', 8000);
  } finally {
    if (control) control.disabled = false;
  }
}

function currentDevice() {
  return devices.find((d) => d.udid === deviceSelect.value);
}

function bootedUdid() {
  const d = currentDevice();
  if (!d) throw new Error('No simulator selected. Create one in Xcode, then click refresh.');
  if (d.state !== 'Booted') throw new Error(`${d.name} isn't running. Click Boot first.`);
  return d.udid;
}

// ------------------------------------------------------------ devices

async function loadDevices() {
  const previous = deviceSelect.value || localStorage.getItem('simtools.udid');
  ({ devices } = await api('/api/devices'));
  deviceSelect.replaceChildren();
  const groups = [
    ['Running', devices.filter((d) => d.state === 'Booted')],
    ['Not running', devices.filter((d) => d.state !== 'Booted')],
  ];
  for (const [label, list] of groups) {
    if (!list.length) continue;
    const group = document.createElement('optgroup');
    group.label = label;
    for (const d of list) group.append(new Option(`${d.name} · ${d.runtime}`, d.udid));
    deviceSelect.append(group);
  }
  if (devices.some((d) => d.udid === previous)) deviceSelect.value = previous;
  else if (devices.length) deviceSelect.value = devices[0].udid; // list is sorted booted-first
  await onDeviceChange();
}

async function onDeviceChange() {
  const d = currentDevice();
  localStorage.setItem('simtools.udid', d ? d.udid : '');
  const state = $('#device-state');
  state.textContent = !d ? 'No simulators found' : d.state === 'Booted' ? 'Running' : 'Not running';
  state.classList.toggle('on', d?.state === 'Booted');
  $('#boot').hidden = !d || d.state === 'Booted';

  const s = await api(`/api/state?udid=${encodeURIComponent(d ? d.udid : '')}`);
  activeMode = s.mode;
  $('#old-mac-change').hidden = !s.oldMacChange;
  renderNetwork();
  restoreLocation();
}

deviceSelect.addEventListener('change', () => guarded(null, onDeviceChange));
$('#refresh').addEventListener('click', (e) => guarded(e.currentTarget, loadDevices));
$('#boot').addEventListener('click', (e) =>
  guarded(e.currentTarget, async () => {
    const d = currentDevice();
    toast(`Booting ${d.name}…`, 'info', 30000);
    await api('/api/boot', { method: 'POST', json: { udid: d.udid } });
    await loadDevices();
    toast(`${d.name} is running.`);
  }),
);

// ------------------------------------------------------------ camera

const video = $('#video');
const viewfinder = $('.viewfinder');
let stream = null;

function stopCamera() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
  viewfinder.classList.remove('live');
  $('#camera-toggle').textContent = 'Turn on camera';
  $('#snap').disabled = true;
}

$('#camera-toggle').addEventListener('click', async (e) => {
  const toggle = e.currentTarget;
  if (stream) return stopCamera();
  await guarded(toggle, async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('This browser can\'t use the camera here. Open the app in Chrome or Safari at http://127.0.0.1:4747.');
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
    } catch (err) {
      throw new Error(
        err.name === 'NotAllowedError'
          ? 'Camera access was blocked. Allow the camera for this page in your browser (and in System Settings › Privacy & Security › Camera).'
          : `Couldn't open the camera: ${err.message}`,
      );
    }
    video.srcObject = stream;
    viewfinder.classList.add('live');
    toggle.textContent = 'Turn off camera';
    $('#snap').disabled = false;
  });
});

$('#snap').addEventListener('click', (e) =>
  guarded(e.currentTarget, async () => {
    const udid = bootedUdid();
    if (!video.videoWidth) throw new Error('The camera is still starting. Try again in a second.');
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    const flash = $('#flash');
    flash.classList.remove('go');
    void flash.offsetWidth;
    flash.classList.add('go');
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    await addMedia(udid, blob, 'photo.jpg');
  }),
);

async function addMedia(udid, blob, name) {
  const res = await api(`/api/media?udid=${encodeURIComponent(udid)}&name=${encodeURIComponent(name)}`, {
    method: 'POST',
    blob,
  });
  showCapture(res.url, 'In Photos', blob.type.startsWith('video/'));
  toast(`Added to the simulator's Photos library.`);
}

async function addFiles(files) {
  const udid = bootedUdid();
  for (const file of files) await addMedia(udid, file, file.name);
}

$('#file').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  guarded(null, () => addFiles(files));
});

const cameraCard = $('#camera-card');
cameraCard.addEventListener('dragover', (e) => {
  e.preventDefault();
  cameraCard.classList.add('dragging');
});
cameraCard.addEventListener('dragleave', (e) => {
  if (!cameraCard.contains(e.relatedTarget)) cameraCard.classList.remove('dragging');
});
cameraCard.addEventListener('drop', (e) => {
  e.preventDefault();
  cameraCard.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  if (files.length) guarded(null, () => addFiles(files));
});

$('#screenshot').addEventListener('click', (e) =>
  guarded(e.currentTarget, async () => {
    const res = await api('/api/screenshot', { method: 'POST', json: { udid: bootedUdid() } });
    showCapture(res.url, 'Screenshot', false);
    toast('Screenshot saved in the captures folder.');
  }),
);

function showCapture(url, label, isVideo) {
  const link = document.createElement('a');
  link.className = 'capture';
  link.href = url;
  link.target = '_blank';
  link.title = 'Open full size';
  const media = document.createElement(isVideo ? 'video' : 'img');
  media.src = url;
  if (isVideo) media.muted = true;
  else media.alt = label;
  const tag = document.createElement('span');
  tag.textContent = label;
  link.append(media, tag);
  $('#captures').prepend(link);
}

// ------------------------------------------------------------ network

function renderNetwork() {
  for (const b of document.querySelectorAll('#modes button')) {
    const on = b.dataset.mode === activeMode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  }
  const el = $('#net-status');
  const name = currentDevice()?.name || 'this simulator';
  if (!activeMode) {
    el.textContent = `No network simulation on ${name}: apps use your Mac's normal internet.`;
    el.className = 'net-status';
  } else {
    el.textContent = `${MODE_INFO[activeMode]} Only ${name} is affected.`;
    el.className = `net-status ${activeMode === 'offline' ? 'danger' : activeMode === 'wifi' ? 'on' : 'warn'}`;
  }
}

$('#modes').addEventListener('click', (e) => {
  const button = e.target.closest('button[data-mode]');
  if (!button) return;
  guarded(button, async () => {
    const udid = bootedUdid();
    const mode = button.dataset.mode;
    const first = !activeMode || activeMode === 'wifi';
    if (first && mode !== 'wifi') toast('Setting up network control for this simulator…', 'info', 30000);
    const res = await api('/api/network', { method: 'POST', json: { udid, mode } });
    activeMode = res.mode;
    renderNetwork();
    const label = button.textContent.trim().replace(/Cellular$/, ' cellular');
    toast(
      res.restarted.length
        ? `${label} is on. Restarted ${res.restarted.join(', ')} so the setting applies.`
        : `${label} is on for ${currentDevice()?.name || 'this simulator'}.`,
    );
  });
});

$('#network-reset').addEventListener('click', (e) =>
  guarded(e.currentTarget, async () => {
    await api('/api/network/reset', { method: 'POST', json: { udid: bootedUdid() } });
    activeMode = null;
    renderNetwork();
    toast('Network is back to normal on this simulator.');
  }),
);

$('#undo-mac').addEventListener('click', (e) =>
  guarded(e.currentTarget, async () => {
    toast('Enter your Mac password in the dialog to remove the old limit…', 'info', 120000);
    await api('/api/old-mac-change/undo', { method: 'POST', json: {} });
    $('#old-mac-change').hidden = true;
    toast('The old Mac network limit is removed.');
  }),
);

// ------------------------------------------------------------ location

let map = null;
let marker = null;

function initMap() {
  if (!window.L) {
    $('#map').textContent = 'The map could not load (no internet?). You can still type coordinates below.';
    return;
  }
  map = L.map('map', {
    worldCopyJump: true,
    minZoom: 2,
    maxBounds: [[-85, -720], [85, 720]],
    maxBoundsViscosity: 1,
  }).setView([30, 10], 2);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);
  map.on('click', (e) => setLocation(e.latlng.lat, e.latlng.lng));
  new ResizeObserver(() => map.invalidateSize()).observe($('#map'));
}

function placeMarker(lat, lon) {
  $('#lat').value = lat.toFixed(6);
  $('#lon').value = lon.toFixed(6);
  if (!map) return;
  if (!marker) {
    marker = L.marker([lat, lon], { draggable: true }).addTo(map);
    marker.on('dragend', () => {
      const p = marker.getLatLng();
      setLocation(p.lat, p.lng);
    });
  } else {
    marker.setLatLng([lat, lon]);
  }
}

function removeMarker() {
  if (marker) marker.remove();
  marker = null;
}

function wrapLon(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function setLocation(lat, lon, { zoom, label } = {}) {
  lon = wrapLon(lon);
  return guarded(null, async () => {
    const udid = bootedUdid();
    await api('/api/location', { method: 'POST', json: { udid, lat, lon } });
    placeMarker(lat, lon);
    if (map && zoom) map.setView([lat, lon], zoom);
    localStorage.setItem(`simtools.loc.${udid}`, JSON.stringify({ lat, lon, label: label || null }));
    $('#loc-status').textContent = `Simulator is at ${lat.toFixed(5)}, ${lon.toFixed(5)}${label ? ` (${label})` : ''}.`;
    toast('Simulator location updated.');
  });
}

function restoreLocation() {
  const d = currentDevice();
  const saved = d && JSON.parse(localStorage.getItem(`simtools.loc.${d.udid}`) || 'null');
  if (saved) {
    placeMarker(saved.lat, saved.lon);
    $('#loc-status').textContent = `Last set from here: ${saved.lat.toFixed(5)}, ${saved.lon.toFixed(5)}${saved.label ? ` (${saved.label})` : ''}.`;
  } else {
    removeMarker();
    $('#lat').value = '';
    $('#lon').value = '';
    $('#loc-status').textContent = '';
  }
}

$('#coords').addEventListener('submit', (e) => {
  e.preventDefault();
  const lat = Number($('#lat').value.replace(',', '.'));
  const lon = Number($('#lon').value.replace(',', '.'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return toast('Latitude must be between -90 and 90, longitude between -180 and 180.', 'error');
  }
  setLocation(lat, lon, { zoom: map && map.getZoom() < 12 ? 14 : undefined });
});

$('#here').addEventListener('click', (e) => {
  const button = e.currentTarget;
  if (!navigator.geolocation) return toast('This browser can\'t read your location. Open the app in Chrome or Safari.', 'error');
  button.disabled = true;
  toast('Finding your current location…', 'info', 30000);
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      button.disabled = false;
      setLocation(pos.coords.latitude, pos.coords.longitude, { zoom: 15, label: 'your current location' });
    },
    (err) => {
      button.disabled = false;
      const reason =
        err.code === err.PERMISSION_DENIED
          ? 'Location access was blocked. Allow location for this page in your browser, and for the browser in System Settings › Privacy & Security › Location Services.'
          : err.code === err.TIMEOUT
            ? 'Finding your location took too long. Try again.'
            : `Couldn't get your location: ${err.message}`;
      toast(reason, 'error', 9000);
    },
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 },
  );
});

$('#loc-clear').addEventListener('click', (e) =>
  guarded(e.currentTarget, async () => {
    const udid = bootedUdid();
    await api('/api/location/clear', { method: 'POST', json: { udid } });
    localStorage.removeItem(`simtools.loc.${udid}`);
    restoreLocation();
    toast('Simulated location cleared.');
  }),
);

// Place search (OpenStreetMap Nominatim).
const results = $('#results');
$('#search').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  if (!q) return;
  guarded($('#search-btn'), async () => {
    let places;
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(q)}`, {
        headers: { 'Accept-Language': navigator.language || 'en' },
      });
      if (!res.ok) throw new Error();
      places = await res.json();
    } catch {
      throw new Error('Place search is unavailable right now. Click the map or type coordinates instead.');
    }
    results.replaceChildren();
    if (!places.length) {
      results.hidden = true;
      return toast(`No places found for “${q}”.`, 'info');
    }
    for (const p of places) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = p.display_name;
      b.addEventListener('click', () => {
        results.hidden = true;
        setLocation(Number(p.lat), Number(p.lon), { zoom: 15, label: p.display_name.split(',')[0] });
      });
      li.append(b);
      results.append(li);
    }
    results.hidden = false;
  });
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#search')) results.hidden = true;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') results.hidden = true;
});

// ------------------------------------------------------------ start

initMap();
guarded(null, loadDevices);
