import type { RemoteDeps } from './remote';

/** What remote.ts needs from a browser. */
export const REMOTE_DEPS: RemoteDeps = {
  RTCPeerConnection: window.RTCPeerConnection,
  randomBytes: (length) => crypto.getRandomValues(new Uint8Array(length)),
};
