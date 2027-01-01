// A tiny Nostr relay for the tests, so they do not depend on the public ones.
// It checks signatures like the real ones, and remembers what it has seen.
import { WebSocketServer } from 'ws';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes, bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export async function startMeetingRelay() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const seen = [];
  const rejected = [];
  wss.on('connection', (ws) => {
    ws.topics = new Map();
    ws.on('message', (raw) => {
      const [kind, a, b] = JSON.parse(raw);
      if (kind === 'REQ') {
        ws.topics.set(a, b['#x']);
        ws.send(JSON.stringify(['EOSE', a]));
      } else if (kind === 'EVENT') {
        const id = sha256(utf8ToBytes(JSON.stringify([0, a.pubkey, a.created_at, a.kind, a.tags, a.content])));
        if (bytesToHex(id) !== a.id || !schnorr.verify(hexToBytes(a.sig), id, hexToBytes(a.pubkey))) {
          rejected.push(a);
          return;
        }
        seen.push(a);
        const topic = a.tags.find(([t]) => t === 'x')?.[1];
        for (const client of wss.clients) {
          for (const [sub, topics] of client.topics ?? []) if (topics.includes(topic)) client.send(JSON.stringify(['EVENT', sub, a]));
        }
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${wss.address().port}`,
    seen,
    rejected,
    close: () => { wss.clients.forEach((c) => c.terminate()); wss.close(); },
  };
}
