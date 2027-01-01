// Joins a room across two real networks, through the public meeting relays.
// One side runs `host`, the other `guest`, both with the same INVITE_CODE.
// Shares only Chrome's made-up test picture.
//
// Run: npm run build && INVITE_CODE=... node tests/internet.real.mjs host|guest
import assert from 'node:assert/strict';
import { openTab, assertPlaying, step, finish, base, sleep } from './lib/browser.mjs';
import { parseCode } from '../src/lib/remote.ts';

const role = process.argv[2];
const code = parseCode(process.env.INVITE_CODE ?? '');
assert.ok(code && ['host', 'guest'].includes(role), 'needs a role and INVITE_CODE');
const wait = Number(process.env.WAIT_MS ?? 240_000);

/** How the picture travels, without naming any address. */
const path = `(async () => { for (const pc of window.__pcs) { const all = [...(await pc.getStats()).values()];
  const video = all.find((r) => r.type === 'inbound-rtp' && r.kind === 'video' && r.framesDecoded > 0); if (!video) continue;
  const pair = all.find((r) => r.id === all.find((t) => t.type === 'transport')?.selectedCandidatePairId);
  const by = (id) => all.find((r) => r.id === id);
  return { mine: by(pair.localCandidateId).candidateType, theirs: by(pair.remoteCandidateId).candidateType, protocol: by(pair.localCandidateId).protocol,
    roundTripMs: Math.round(pair.currentRoundTripTime * 1000), frames: video.framesDecoded, bytes: video.bytesReceived, lost: video.packetsLost, size: video.frameWidth + 'x' + video.frameHeight }; } return null; })()`;

const tab = await openTab(base);
await tab.fill('#display-name', `Test ${role}`);
await tab.click('Continue');
if (role === 'host') {
  await step('a guest from another network watches', async () => {
    await tab.eval(`sessionStorage.setItem('nearcast_internet', JSON.stringify({ roomId: 'Real Test', code: '${code}' }))`);
    await tab.reload();
    await tab.fill('#host-room-name', 'Real Test');
    await tab.click('Create Room');
    await tab.click('Share Screen');
    await tab.until(`document.body.innerText.includes('Internet On')`, 'the invite');
    console.log('waiting for the guest');
    await tab.until(`document.body.innerText.includes('Internet On (1)')`, 'the guest', wait);
    await tab.until(`!document.body.innerText.includes('Internet On (1)')`, 'the guest to leave', 120_000);
  });
} else {
  await step('joins a room on another network', async () => {
    const start = Date.now();
    for (;;) {
      await tab.fill('.direct-join-clean-form input', code);
      await tab.click('Join');
      const joined = await tab.until(`document.querySelector('.room-info-name')?.textContent === 'Real Test'`, 'joining', 32_000).catch((e) => e);
      if (joined === true) break;
      console.log((await tab.eval(`[...document.querySelectorAll('[class*=toast], [role=alert], [role=status]')].map((e) => e.innerText).join(' | ')`)).slice(0, 300));
      if (Date.now() - start > wait) throw joined;
    }
    console.log(`joined ${Date.now() - start} ms after the first try`);
    await assertPlaying(tab);
    const a = await tab.eval(path);
    await sleep(10_000);
    const b = await tab.eval(path);
    console.log(JSON.stringify({ ...b, fps: (b.frames - a.frames) / 10, kbps: Math.round(((b.bytes - a.bytes) * 8) / 10_000) }));
    await tab.shot('internet-real');
    await tab.eval(`void [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Leave').click()`);
    await sleep(1000);
  });
}
await finish();
