/**
 * remote.ts — joining a room over the internet, directly between the two devices.
 *
 * The room lives on the host's computer. A guest elsewhere cannot reach that
 * computer by address, so both sides first meet on public Nostr relays, on a
 * topic derived from the invite code. There they swap connection details,
 * encrypted with a key derived from the same code: the relays see neither the
 * code nor the details. Then a direct WebRTC data channel opens, the relays are
 * no longer needed for this guest, and the channel carries the messages that a
 * socket would carry on the local network. Pictures and voices connect
 * separately, as always.
 *
 * The host's side only passes on what a viewer of the invited room needs.
 *
 * This file exists twice, unchanged: src/lib/remote.ts (web and desktop) and
 * mobile/src/services/remote.ts (phone). A unit test compares them.
 */
import { schnorr } from '@noble/curves/secp256k1.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** What differs between a browser and the phone app. */
export interface RemoteDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  RTCPeerConnection: any;
  randomBytes: (length: number) => Uint8Array;
}

/** Public relays that accept short-lived messages without an account. Several, because they come and go. */
export const RELAYS = [
  'wss://nos.lol', 'wss://nostr.mom', 'wss://relay.primal.net', 'wss://relay.snort.social',
  'wss://offchain.pub', 'wss://relay.nostr.net', 'wss://nostr.data.haus',
];
/** They tell each device its public address, and nothing else. */
export const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

/** Tests point these at a relay on this computer. */
const testing = () => (globalThis as { __nearcastRemote?: { relays?: string[]; iceServers?: object[] } }).__nearcastRemote;

/** Nostr events of this kind are passed on but not stored. */
const EVENT_KIND = 25717;
const MAX_GUESTS = 12;
const HELLO_EVERY_MS = 3_000;
const FIND_MS = 25_000;
const CONNECT_MS = 25_000;
const GATHER_MS = 3_000;
const REJOIN_MS = 60_000;
const PING_MS = 5_000;
/** This many checks in a row without a word, and the other side is gone. */
const MAX_SILENT = 6;
/** Data channels carry at least 16 KB per message everywhere. */
const CHUNK = 15_000;
const MAX_MESSAGE = 400_000;

// ── Invite codes ───────────────────────────────────────────────────────────
// 20 characters of 5 bits: 100 random bits, and none that look alike.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function createCode(randomBytes: RemoteDeps['randomBytes']): string {
  const chars = Array.from(randomBytes(20), (b) => ALPHABET[b % 32]).join('');
  return chars.match(/.{4}/g)!.join('-');
}

/** Finds an invite code in what someone typed, pasted or scanned; null when it is something else, like a room name. */
export function parseCode(text: string): string | null {
  const link = /[#&?]join=([^&\s]+)/.exec(text);
  const value = (link ? link[1] : text).trim();
  const grouped = /^[0-9a-z]{4}([-\s][0-9a-z]{4}){4}$/i.test(value);
  if (!grouped && !(/^[0-9A-Z]{20}$/.test(value) && /\d/.test(value))) return null;
  const chars = value.toUpperCase().replace(/[-\s]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return [...chars].every((c) => ALPHABET.includes(c)) ? chars.match(/.{4}/g)!.join('-') : null;
}

// ── Small helpers (the phone has neither TextDecoder nor Buffer) ───────────
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => HEX[b]).join('');
const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
/** JSON with ASCII characters only, so it can be cut and converted anywhere. */
const toJson = (value: unknown) => JSON.stringify(value)
  .replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[n >> 18] + B64[(n >> 12) & 63]
      + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? B64[n & 63] : '=');
  }
  return out;
}
function fromBase64(text: string): Uint8Array {
  const clean = text.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const c of clean) {
    const v = B64.indexOf(c);
    if (v < 0) throw new Error('not base64');
    value = ((value << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) { bits -= 8; out[at++] = (value >> bits) & 255; }
  }
  return out;
}

// ── The meeting point ──────────────────────────────────────────────────────
interface MeetingMessage {
  /** Who sent it. */
  from: 'host' | 'guest';
  type: 'hello' | 'offer' | 'answer' | 'full' | 'refused';
  /** The guest this is about; new for every attempt. */
  id: string;
  sdp?: string;
}

class Meeting {
  private readonly topic: string;
  private readonly key: Uint8Array;
  private readonly secretKey: Uint8Array;
  private readonly publicKey: string;
  private readonly sockets = new Map<string, WebSocket>();
  private readonly seen = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Sent again to a relay that connects a moment later. */
  private recent: { at: number; text: string }[] = [];
  private closed = false;
  private readonly role: MeetingMessage['from'];
  private readonly deps: RemoteDeps;
  private readonly onMessage: (m: MeetingMessage) => void;
  private readonly onReach?: (relays: number) => void;

  constructor(
    code: string, role: MeetingMessage['from'], deps: RemoteDeps,
    onMessage: (m: MeetingMessage) => void, onReach?: (relays: number) => void,
  ) {
    this.role = role;
    this.deps = deps;
    this.onMessage = onMessage;
    this.onReach = onReach;
    const secret = ascii(code.replace(/-/g, ''));
    this.topic = toHex(hkdf(sha256, secret, ascii('nearcast'), ascii('topic'), 32));
    this.key = hkdf(sha256, secret, ascii('nearcast'), ascii('key'), 32);
    // A throwaway identity: relays want signed messages, but nobody needs to know it.
    this.secretKey = deps.randomBytes(32);
    this.publicKey = toHex(schnorr.getPublicKey(this.secretKey));
    for (const url of testing()?.relays ?? RELAYS) this.connect(url, 2_000);
  }

  get reached() {
    return [...this.sockets.values()].filter((s) => s.readyState === 1).length;
  }

  private connect(url: string, retryMs: number) {
    if (this.closed) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      return;
    }
    let openedAt = 0;
    this.sockets.set(url, socket);
    socket.onopen = () => {
      openedAt = Date.now();
      socket.send(JSON.stringify(['REQ', 'nearcast', { kinds: [EVENT_KIND], '#x': [this.topic] }]));
      for (const { at, text } of this.recent) if (Date.now() - at < 15_000) socket.send(text);
      this.onReach?.(this.reached);
    };
    socket.onmessage = ({ data }) => this.receive(String(data));
    socket.onerror = () => {}; // onclose follows
    socket.onclose = () => {
      if (this.closed || this.sockets.get(url) !== socket) return;
      this.onReach?.(this.reached);
      const wait = Date.now() - openedAt < 60_000 ? retryMs : 2_000;
      const timer = setTimeout(() => { this.timers.delete(timer); this.connect(url, Math.min(wait * 2, 60_000)); }, wait);
      this.timers.add(timer);
    };
  }

  private receive(data: string) {
    if (data.length > 200_000) return;
    try {
      const [kind, , event] = JSON.parse(data);
      if (kind !== 'EVENT' || typeof event?.id !== 'string' || this.seen.has(event.id)) return;
      this.seen.add(event.id);
      if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value!);
      const bytes = fromBase64(event.content);
      // Only someone with the invite code can produce a message that opens.
      const plain = xchacha20poly1305(this.key, bytes.subarray(0, 24)).decrypt(bytes.subarray(24));
      const message = JSON.parse(Array.from(plain, (b) => String.fromCharCode(b)).join('')) as MeetingMessage;
      if (message.from !== this.role && typeof message.id === 'string') this.onMessage(message);
    } catch { /* not meant for us */ }
  }

  send(message: Omit<MeetingMessage, 'from'>) {
    if (this.closed) return;
    const nonce = this.deps.randomBytes(24);
    const sealed = xchacha20poly1305(this.key, nonce).encrypt(ascii(toJson({ ...message, from: this.role })));
    const content = new Uint8Array(24 + sealed.length);
    content.set(nonce);
    content.set(sealed, 24);
    const event = {
      pubkey: this.publicKey, created_at: Math.floor(Date.now() / 1000), kind: EVENT_KIND,
      tags: [['x', this.topic]], content: toBase64(content),
    };
    const id = sha256(ascii(JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content])));
    const sig = toHex(schnorr.sign(id, this.secretKey, this.deps.randomBytes(32)));
    const text = JSON.stringify(['EVENT', { ...event, id: toHex(id), sig }]);
    this.recent = [...this.recent.slice(-9), { at: Date.now(), text }];
    for (const socket of this.sockets.values()) if (socket.readyState === 1) socket.send(text);
  }

  close() {
    this.closed = true;
    this.timers.forEach(clearTimeout);
    for (const socket of this.sockets.values()) {
      try { socket.close(); } catch { /* was not open yet */ }
    }
    this.sockets.clear();
  }
}

// ── The direct link ────────────────────────────────────────────────────────
/** Resolves once the connection knows its own addresses (or has looked long enough). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function gathered(pc: any): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, GATHER_MS);
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') done(); };
    if (pc.iceGatheringState === 'complete') done();
  });
}

const newConnection = (deps: RemoteDeps) => new deps.RTCPeerConnection({ iceServers: testing()?.iceServers ?? STUN_SERVERS });

/**
 * Whether this network gives every destination a different public port. Two such
 * networks cannot connect directly, so the host should know beforehand.
 */
export async function isStrictNetwork(deps: RemoteDeps): Promise<boolean> {
  const pc = newConnection(deps);
  try {
    pc.createDataChannel('check');
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    // Each of the STUN servers reports the port it saw; a friendly network shows all the same one.
    const ports = new Map<string, Set<string>>();
    for (const [, address, port] of (pc.localDescription?.sdp ?? '').matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ srflx/gim)) {
      ports.set(address, (ports.get(address) ?? new Set()).add(port));
    }
    return [...ports.values()].some((seen) => seen.size > 1);
  } catch {
    return false;
  } finally {
    pc.close();
  }
}

/** Sends and receives [event, payload] pairs, and notices when the other side is gone. */
class Link {
  private parts = '';
  private silent = 0;
  private closed = false;
  private readonly timer: ReturnType<typeof setInterval>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly channel: any;
  private readonly onClose: () => void;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(channel: any, onEvent: (event: string, payload: unknown) => void, onClose: () => void) {
    this.channel = channel;
    this.onClose = onClose;
    channel.onmessage = ({ data }: { data: unknown }) => {
      this.silent = 0;
      if (typeof data !== 'string') return;
      this.parts += data.slice(1);
      if (this.parts.length > MAX_MESSAGE) return this.close();
      if (data[0] !== '.') return; // more to come
      const text = this.parts;
      this.parts = '';
      try {
        const [event, payload] = JSON.parse(text);
        if (typeof event === 'string' && event !== '~ping') onEvent(event, payload);
      } catch { /* ignore a broken message */ }
    };
    channel.onclose = () => this.close();
    this.timer = setInterval(() => {
      // Counted, not timed: a phone that was paused has messages waiting to be read.
      this.silent += 1;
      if (this.silent > MAX_SILENT) this.close();
      else this.send('~ping');
    }, PING_MS);
  }

  send(event: string, payload?: unknown) {
    if (this.closed || this.channel.readyState !== 'open') return;
    const text = toJson([event, payload]);
    try {
      for (let i = 0; i < text.length; i += CHUNK) {
        this.channel.send((i + CHUNK >= text.length ? '.' : '+') + text.slice(i, i + CHUNK));
      }
    } catch { this.close(); }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.onClose();
  }
}

// ── Host ───────────────────────────────────────────────────────────────────
/** The part of a Socket.IO client that the bridge uses. */
export interface LocalSocket {
  id?: string;
  emit(event: string, ...args: unknown[]): unknown;
  onAny(listener: (event: string, ...args: unknown[]) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  disconnect(): unknown;
}

/** What a guest may ask for. Everything else (creating rooms, the lobby, moderation) stays local. */
const FROM_GUEST = new Set(['set-name', 'join-room', 'leave-room', 'offer', 'answer', 'candidate', 'chat-message', 'toggle-mic']);
const TO_GUEST = new Set([
  'session', 'room-joined', 'room-state-update', 'room-closed', 'kicked', 'banned', 'password-required',
  'chat-message', 'chat-history', 'host-muted', 'error', 'offer', 'answer', 'candidate',
]);
/** After these the guest has no business here any more. */
const ENDS_VISIT = new Set(['room-closed', 'kicked', 'banned']);

interface Guest {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pc: any;
  offer?: string;
  link?: Link;
  local?: LocalSocket;
  token?: string;
  /** Public addresses, to keep someone banned out. */
  addresses?: string[];
  timer?: ReturnType<typeof setTimeout>;
}

export interface RemoteHostOptions {
  code: string;
  roomId: string;
  deps: RemoteDeps;
  /** Opens a connection of its own to the server on this computer, for one guest. */
  connectLocal: () => LocalSocket;
  onChange: (state: { ready: boolean; guests: number }) => void;
}

/** Lets people with the invite code into one room, from anywhere. */
export class RemoteHost {
  private readonly meeting: Meeting;
  private readonly guests = new Map<string, Guest>();
  private readonly options: RemoteHostOptions;
  /** Address -> until when. */
  private readonly banned = new Map<string, number>();
  private closed = false;

  constructor(options: RemoteHostOptions) {
    this.options = options;
    this.meeting = new Meeting(options.code, 'host', options.deps, (m) => this.onMessage(m), () => this.changed());
    this.changed();
  }

  private changed() {
    if (this.closed) return;
    this.options.onChange({
      ready: (this.meeting?.reached ?? 0) > 0,
      guests: [...this.guests.values()].filter((g) => g.link).length,
    });
  }

  private onMessage({ type, id, sdp }: MeetingMessage) {
    if (this.closed || id.length > 40) return;
    const guest = this.guests.get(id);
    if (type === 'hello') {
      if (guest) {
        if (guest.offer && !guest.link) this.meeting.send({ type: 'offer', id, sdp: guest.offer }); // it missed ours
      } else if (this.guests.size >= MAX_GUESTS) this.meeting.send({ type: 'full', id });
      else this.invite(id).catch(() => this.drop(id));
    } else if (type === 'answer' && guest && typeof sdp === 'string' && guest.pc.signalingState === 'have-local-offer') {
      guest.addresses = [...sdp.matchAll(/^a=candidate:\S+ \d \S+ \d+ (\S+) \d+ typ srflx/gm)].map((m) => m[1]);
      if (guest.addresses.some((a) => (this.banned.get(a) ?? 0) > Date.now())) {
        this.meeting.send({ type: 'refused', id });
        return this.drop(id);
      }
      guest.pc.setRemoteDescription({ type: 'answer', sdp }).catch(() => this.drop(id));
    }
  }

  private async invite(id: string) {
    const pc = newConnection(this.options.deps);
    const guest: Guest = { pc };
    this.guests.set(id, guest);
    guest.timer = setTimeout(() => { if (!guest.link) this.drop(id); }, CONNECT_MS + GATHER_MS);
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.drop(id); };
    const channel = pc.createDataChannel('nearcast');
    channel.onopen = () => this.connected(id, guest, channel);
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    if (this.guests.get(id) !== guest) return;
    guest.offer = pc.localDescription.sdp as string;
    this.meeting.send({ type: 'offer', id, sdp: guest.offer });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private connected(id: string, guest: Guest, channel: any) {
    if (this.guests.get(id) !== guest || guest.link) return;
    clearTimeout(guest.timer);
    let budget = 300;
    let refilled = Date.now();
    const link = new Link(channel, (event, payload) => {
      // Far more than a normal visitor sends; stops one that floods us.
      budget = Math.min(300, budget + ((Date.now() - refilled) / 1000) * 40);
      refilled = Date.now();
      if ((budget -= 1) < 0) return this.drop(id);
      if (FROM_GUEST.has(event)) this.fromGuest(id, guest, event, payload);
    }, () => this.drop(id));
    guest.link = link;

    const local = this.options.connectLocal();
    guest.local = local;
    local.on('connect', () => link.send('~ready', local.id));
    local.on('disconnect', () => this.drop(id));
    local.onAny((event, payload) => {
      if (!TO_GUEST.has(event)) return;
      if (event === 'session') guest.token = (payload as { token: string }).token;
      if (event === 'banned') guest.addresses?.forEach((a) => this.banned.set(a, (payload as { expiry: number }).expiry));
      link.send(event, payload);
      if (ENDS_VISIT.has(event)) setTimeout(() => this.drop(id), 1_000);
    });
    this.changed();
  }

  private fromGuest(id: string, guest: Guest, event: string, payload: unknown) {
    if (event === 'join-room') {
      // The code is for this room only, whatever the guest asks for.
      const password = (payload as { password?: unknown } | null)?.password;
      guest.local?.emit(event, { roomId: this.options.roomId, password });
      return;
    }
    if (event === 'set-name') {
      // Someone whose connection dropped is back: free the seat their old connection still holds.
      const token = (payload as { sessionToken?: unknown } | null)?.sessionToken;
      let replaced = false;
      for (const [otherId, other] of this.guests) {
        if (otherId !== id && token && other.token === token) { this.drop(otherId); replaced = true; }
      }
      if (replaced) {
        setTimeout(() => guest.local?.emit(event, payload), 300);
        return;
      }
    }
    guest.local?.emit(event, payload);
  }

  private drop(id: string) {
    const guest = this.guests.get(id);
    if (!guest) return;
    this.guests.delete(id);
    clearTimeout(guest.timer);
    guest.link?.close();
    guest.local?.disconnect();
    try { guest.pc.close(); } catch { /* already closed */ }
    this.changed();
  }

  close() {
    if (this.closed) return;
    for (const { link, local } of this.guests.values()) {
      link?.send('~end');
      local?.emit('leave-room'); // free the seat now, not after the wait for a reconnect
    }
    this.closed = true;
    this.meeting.close();
    const ids = [...this.guests.keys()];
    setTimeout(() => ids.forEach((id) => this.drop(id)), 300); // lets the goodbye out
  }
}

// ── Guest ──────────────────────────────────────────────────────────────────
export type RemoteStatus =
  | 'finding' | 'connecting' | 'connected' | 'reconnecting'
  // The rest are final.
  | 'not-found' | 'blocked' | 'full' | 'refused' | 'ended' | 'offline';

export const isFinal = (s: RemoteStatus) => ['not-found', 'blocked', 'full', 'refused', 'ended', 'offline'].includes(s);

/** What to tell someone when joining did not work. */
export const REMOTE_PROBLEMS: Partial<Record<RemoteStatus, string>> = {
  'not-found': 'No one answered. Check the code, and that the host still has the room open.',
  blocked: 'Found the host, but one of the two networks does not allow a direct connection. Try another network, such as home Wi-Fi instead of mobile data.',
  full: 'This room already has as many internet guests as it can take.',
  refused: 'You are banned from this room.',
  ended: 'The host closed the internet invite.',
  offline: 'Could not get online. Check your internet connection.',
};

/**
 * The guest's end. It looks like a Socket.IO client to the rest of the app, so
 * rooms, chat and calls work the same as on the local network.
 */
export class RemoteSocket {
  id: string | undefined;
  connected = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private listeners = new Map<string, Set<(...args: any[]) => void>>();
  private meeting: Meeting | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private pc: any = null;
  private link: Link | null = null;
  private attempt = '';
  private tries = 0;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private wasConnected = false;
  private lostAt = 0;
  private closed = false;
  private readonly code: string;
  private readonly deps: RemoteDeps;
  private readonly onStatus: (status: RemoteStatus) => void;

  constructor(code: string, deps: RemoteDeps, onStatus: (status: RemoteStatus) => void) {
    this.code = code;
    this.deps = deps;
    this.onStatus = onStatus;
    // Later, so that listeners can be added first.
    this.timers.push(setTimeout(() => this.start(), 0));
  }

  private start() {
    if (this.closed) return;
    this.onStatus(this.wasConnected ? 'reconnecting' : 'finding');
    this.meeting ??= new Meeting(this.code, 'guest', this.deps, (m) => { void this.onMessage(m); });
    this.attempt = toHex(this.deps.randomBytes(12));
    const { attempt } = this;
    const hello = () => {
      if (this.attempt !== attempt || this.pc || this.closed) return;
      this.meeting?.send({ type: 'hello', id: attempt });
      this.timers.push(setTimeout(hello, HELLO_EVERY_MS));
    };
    hello();
    this.timers.push(setTimeout(() => {
      if (this.attempt === attempt && !this.pc) this.retry(this.meeting?.reached ? 'not-found' : 'offline');
    }, FIND_MS));
  }

  private async onMessage({ type, id, sdp }: MeetingMessage) {
    if (id !== this.attempt || this.closed) return;
    if (type === 'full' || type === 'refused') return this.fail(type);
    if (type !== 'offer' || typeof sdp !== 'string' || this.pc) return;
    if (!this.wasConnected) this.onStatus('connecting');
    const pc = newConnection(this.deps);
    this.pc = pc;
    const current = () => this.pc === pc && !this.closed;
    this.timers.push(setTimeout(() => { if (current() && !this.link) this.retry('blocked'); }, CONNECT_MS));
    pc.onconnectionstatechange = () => {
      if (pc.connectionState !== 'failed' || !current()) return;
      if (this.link) this.link.close();
      else this.retry('blocked');
    };
    pc.ondatachannel = ({ channel }: { channel: { readyState: string; onopen: () => void } }) => {
      const open = () => { if (current() && !this.link) this.opened(channel); };
      channel.onopen = open;
      if (channel.readyState === 'open') open();
    };
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc);
      if (current()) this.meeting?.send({ type: 'answer', id, sdp: pc.localDescription.sdp });
    } catch {
      if (current()) this.retry('blocked');
    }
  }

  private opened(channel: unknown) {
    this.link = new Link(channel, (event, payload) => {
      if (event === '~ready') {
        this.id = payload as string;
        this.connected = true;
        this.wasConnected = true;
        this.tries = 0;
        this.lostAt = 0;
        this.meeting?.close(); // found each other: no longer needed
        this.meeting = null;
        this.onStatus('connected');
        this.fire('connect');
      } else if (event === '~end') this.fail('ended');
      else if (!event.startsWith('~')) {
        this.fire(event, payload);
        if (ENDS_VISIT.has(event)) this.close(); // the visit is over; do not try to come back
      }
    }, () => { if (!this.closed) this.lost(); });
  }

  private lost() {
    const was = this.connected;
    this.connected = false;
    this.lostAt = Date.now();
    this.reset();
    if (was) this.fire('disconnect', 'transport close');
    this.start();
  }

  /** Forgets this attempt; the next one starts clean. */
  private reset() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    const { pc, link } = this;
    this.pc = null;
    this.link = null;
    this.attempt = '';
    link?.close();
    try { pc?.close(); } catch { /* already closed */ }
  }

  private retry(reason: RemoteStatus) {
    this.tries += 1;
    const again = this.wasConnected
      ? Date.now() - this.lostAt < REJOIN_MS
      : this.tries < 2 && reason === 'blocked';
    if (!again) return this.fail(this.wasConnected ? 'ended' : reason);
    this.reset();
    this.start();
  }

  private fail(status: RemoteStatus) {
    if (this.closed) return;
    this.close();
    this.fire('remote-failed', status);
    this.onStatus(status);
  }

  private close() {
    this.closed = true;
    this.connected = false;
    this.reset();
    this.meeting?.close();
    this.meeting = null;
  }

  // ── The Socket.IO look-alike ─────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
    return this;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(event: string, listener: (...args: any[]) => void) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  removeAllListeners() {
    this.listeners.clear();
    return this;
  }

  emit(event: string, payload?: unknown) {
    this.link?.send(event, payload);
    return this;
  }

  private fire(event: string, ...args: unknown[]) {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }

  disconnect() {
    // A last message (leaving the room) still has to get out.
    this.removeAllListeners();
    if (this.closed) return this;
    if (!this.link) this.close();
    else setTimeout(() => this.close(), 300);
    return this;
  }
}
