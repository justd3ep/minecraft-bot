'use strict';

const { Resolver } = require('node:dns').promises;
const net = require('node:net');

function isAternosHost(host) {
  return /(?:^|\.)aternos\.me\.?$/i.test(String(host || ''));
}

// Keep the logical hostname in the Minecraft handshake. Only the socket's
// lookup bypasses stale OS/router caches; never persist a changing DynIP.
function createAternosConnect({ host, port }, logger, { resolve4, connectSocket = net.connect } = {}) {
  return client => {
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    resolver.setServers(['8.8.8.8', '1.1.1.1']);
    const lookup = resolve4 || (name => resolver.resolve4(name));
    const socket = connectSocket({ host, port, family: 4,
      lookup(name, _options, callback) {
        Promise.resolve().then(() => lookup(name)).then(addresses => {
          const address = addresses.find(ip => net.isIPv4(ip));
          if (!address) throw Object.assign(new Error(`No IPv4 address returned for ${name}`), { code: 'ENOTFOUND' });
          logger?.info?.(`Resolved fresh Aternos route ${host}:${port} -> ${address}:${port}`);
          return address;
        }).then(address => callback(null, address, 4), callback);
      },
    });
    client.setSocket(socket);
  };
}

module.exports = { isAternosHost, createAternosConnect };
