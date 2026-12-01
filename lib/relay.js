// Local relay for simulator apps running with netshim.
//
// netshim connects an app's TCP sockets here and sends one header line:
//   SIMTOOLS/1 <simulator udid> <destination ip> <destination port>\n
// The relay connects to the real destination and passes bytes both ways,
// shaped by that simulator's current mode (looked up live, so switching
// modes affects connections that are already open). Switching a simulator
// to offline drops all of its connections.
'use strict';

const net = require('node:net');

// Speeds in bits per second; delay is added in each direction.
const PROFILES = {
  wifi: null, // pass through at full speed
  '5g': { down: 100e6, up: 50e6, delayMs: 10 },
  lte: { down: 50e6, up: 10e6, delayMs: 50 },
  '3g': { down: 780e3, up: 330e3, delayMs: 100 },
  weak: { down: 240e3, up: 200e3, delayMs: 400 },
};

const HEADER_RE = /^SIMTOOLS\/1 ([0-9A-Fa-f-]{36}) ([0-9A-Fa-f:.]+) (\d{1,5})$/;
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;

function createRelay({ port, getMode }) {
  const connections = new Map(); // udid -> Set of { client, upstream }

  function track(udid, pair) {
    if (!connections.has(udid)) connections.set(udid, new Set());
    connections.get(udid).add(pair);
  }

  function untrack(udid, pair) {
    connections.get(udid)?.delete(pair);
  }

  // Moves bytes from src to dst, adding delay and limiting speed for the
  // simulator's current mode. Order is preserved because each chunk's
  // delivery time is never earlier than the previous one's.
  function pipeShaped(src, dst, udid, direction, initial) {
    let linkFreeAt = 0;
    let lastDeliverAt = 0;
    let queued = 0;

    const deliverLater = (fn, bytes) => {
      const profile = PROFILES[getMode(udid)];
      const now = performance.now();
      let at = now;
      if (profile) {
        const bps = direction === 'up' ? profile.up : profile.down;
        const start = Math.max(now, linkFreeAt);
        linkFreeAt = start + ((bytes * 8) / bps) * 1000;
        at = linkFreeAt + profile.delayMs;
      }
      at = Math.max(at, lastDeliverAt);
      lastDeliverAt = at;
      if (at - now < 1 && queued === 0) return fn();
      queued += bytes;
      if (queued > HIGH_WATER) src.pause();
      setTimeout(() => {
        queued -= bytes;
        fn();
        if (queued < LOW_WATER && src.isPaused() && !src.destroyed) src.resume();
      }, at - now);
    };

    const send = (chunk) =>
      deliverLater(() => {
        if (!dst.destroyed && dst.writable) dst.write(chunk);
      }, chunk.length);

    if (initial && initial.length) send(initial);
    src.on('data', send);
    src.on('end', () => deliverLater(() => dst.end(), 0));
  }

  function handle(client) {
    client.setNoDelay(true);
    let buffered = Buffer.alloc(0);

    const fail = () => client.destroy();
    client.on('error', fail);

    const onHeaderData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const nl = buffered.indexOf(10);
      if (nl < 0) {
        if (buffered.length > 256) fail();
        return;
      }
      client.off('data', onHeaderData);
      client.pause();

      const match = HEADER_RE.exec(buffered.subarray(0, nl).toString('latin1'));
      const rest = buffered.subarray(nl + 1);
      if (!match || !net.isIP(match[2])) return fail();
      const udid = match[1].toUpperCase();
      const host = match[2];
      const destPort = Number(match[3]);
      if (destPort < 1 || destPort > 65535) return fail();
      if (destPort === port && /^(127\.|::1$|::ffff:127\.)/.test(host)) return fail(); // would loop back into the relay

      const mode = getMode(udid);
      if (mode === 'offline') return fail();
      const profile = PROFILES[mode];

      // Opening a TCP connection costs one round trip.
      setTimeout(() => {
        if (client.destroyed) return;
        if (getMode(udid) === 'offline') return fail();
        const upstream = net.connect({ host, port: destPort, allowHalfOpen: true });
        const pair = { client, upstream };
        track(udid, pair);
        upstream.setNoDelay(true);
        upstream.on('connect', () => {
          pipeShaped(client, upstream, udid, 'up', rest);
          pipeShaped(upstream, client, udid, 'down');
          client.resume();
        });
        const closeBoth = () => {
          untrack(udid, pair);
          client.destroy();
          upstream.destroy();
        };
        // A normal close arrives as 'end', which pipeShaped forwards in order
        // after any delayed bytes; errors cut both sides at once.
        upstream.on('error', closeBoth);
        upstream.on('close', () => untrack(udid, pair));
        client.on('close', closeBoth);
      }, profile ? profile.delayMs * 2 : 0);
    };

    client.on('data', onHeaderData);
  }

  const servers = ['127.0.0.1', '::1'].map((host) => {
    const server = net.createServer({ allowHalfOpen: true }, handle);
    server.on('error', (err) => {
      if (host === '::1' && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')) return;
      console.error(`Relay could not listen on ${host}:${port}: ${err.message}`);
    });
    server.listen(port, host);
    return server;
  });

  return {
    port,
    // Cuts every open connection of one simulator (used when it goes offline).
    dropConnections(udid) {
      const set = connections.get(udid);
      if (!set) return 0;
      const count = set.size;
      for (const { client, upstream } of set) {
        client.destroy();
        upstream.destroy();
      }
      set.clear();
      return count;
    },
    close() {
      for (const s of servers) s.close();
    },
  };
}

module.exports = { createRelay, NETWORK_MODES: Object.keys(PROFILES).concat('offline') };
