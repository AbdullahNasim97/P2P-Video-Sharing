// Tells whether this network lets two devices connect directly: asks several
// servers which public port they see for one and the same socket. The same port
// everywhere is good; a different one each time blocks most direct connections.
// Prints no addresses.
//
// Run: node tests/internet.nat.mjs
import dgram from 'node:dgram';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import os from 'node:os';

const SERVERS = [['stun.l.google.com', 19302], ['stun1.l.google.com', 19302], ['stun.cloudflare.com', 3478], ['stun.nextcloud.com', 3478]];
const socket = dgram.createSocket('udp4');
await new Promise((r) => socket.bind(0, r));
const ask = async ([host, port]) => {
  const { address } = await dns.lookup(host, { family: 4 });
  const id = randomBytes(12);
  const request = Buffer.concat([Buffer.from([0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]), id]);
  return new Promise((resolve) => {
    const timer = setInterval(() => socket.send(request, port, address), 500);
    const stop = (v) => { clearInterval(timer); clearTimeout(end); socket.off('message', on); resolve(v); };
    const end = setTimeout(stop, 4000, null);
    const on = (m) => {
      if (!m.subarray(8, 20).equals(id)) return;
      for (let i = 20; i < m.length;) {
        const type = m.readUInt16BE(i); const len = m.readUInt16BE(i + 2);
        if (type === 0x20) return stop({ port: m.readUInt16BE(i + 6) ^ 0x2112, ip: (m.readUInt32BE(i + 8) ^ 0x2112a442) >>> 0 });
        i += 4 + len + ((4 - (len % 4)) % 4);
      }
    };
    socket.on('message', on);
    socket.send(request, port, address);
  });
};
const local = socket.address().port;
const seen = [];
for (const server of SERVERS) {
  const r = await ask(server).catch(() => null);
  seen.push(r);
  console.log(server[0], r ? `port ${r.port === local ? 'kept' : 'changed'}` : 'no answer');
}
const ok = seen.filter(Boolean);
console.log(`different public ports: ${new Set(ok.map((r) => r.port)).size}, different public addresses: ${new Set(ok.map((r) => r.ip)).size}, answers: ${ok.length}`);
console.log('own IPv6 address:', Object.values(os.networkInterfaces()).flat().some((a) => a.family === 'IPv6' && /^[23]/.test(a.address)) ? 'yes' : 'no');
socket.close();
