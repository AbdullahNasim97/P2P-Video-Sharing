// Joining over the internet: host and guest run on two separate servers and only
// share an invite code. The meeting relay is a local one, so nothing leaves this
// computer; whether real networks let the two connect is not covered here.
//
// Run: npm run build && npm run test:internet
import assert from 'node:assert/strict';
import { startServer } from '../server/createServer.js';
import { startMeetingRelay } from './lib/meetingRelay.mjs';
import { openTab, openPhone, assertPlaying, step, finish, base, sleep, problems, setup } from './lib/browser.mjs';

const relay = await startMeetingRelay();
const far = await startServer({ httpsPort: null, httpPort: 0, host: '127.0.0.1', quiet: true });
const farBase = `http://127.0.0.1:${far.httpPort}/`;
setup.script = `;window.__nearcastRemote = ${JSON.stringify({ relays: [relay.url], iceServers: [] })};`;

const text = (t) => `document.body.innerText.includes(${JSON.stringify(t)})`;
const joinWith = async (tab, code) => {
  await tab.fill('.direct-join-clean-form input', code);
  await tab.click('Join');
};
const inRoom = `document.querySelector('.room-info-name')?.textContent === 'Far Room'`;
const newGuest = async (name) => {
  const tab = await openTab(farBase);
  // Tabs share the saved name, so the welcome screen may not show.
  await tab.until(`!!document.querySelector('#display-name, .direct-join-clean-form')`, 'the start page');
  if (await tab.eval(`!!document.querySelector('#display-name')`)) {
    await tab.fill('#display-name', name);
    await tab.click('Continue');
  }
  return tab;
};

let host; let guest; let phone; let code;
try {
  await step('host creates an invite code', async () => {
    host = await openTab(base);
    await host.fill('#display-name', 'Host');
    await host.click('Continue');
    await host.fill('#host-room-name', 'Far Room');
    await host.click('Create Room');
    await host.click('Share Screen');
    await host.click('Invite over the internet');
    await host.click('Create Invite Code');
    await host.until(text('Ready. Keep Nearcast open.'), 'going online');
    code = await host.eval(`document.querySelector('.invite-code').value`);
    assert.match(code, /^(\w{4}-){4}\w{4}$/);
    await host.shot('internet-invite');
    await host.click('Close');
  });

  await step('a guest on another server joins with the code and sees the picture', async () => {
    guest = await newGuest('Far Guest');
    await joinWith(guest, code.toLowerCase());
    await guest.until(inRoom, 'joining');
    await assertPlaying(guest);
    await guest.shot('internet-guest');
    await host.until(text('Internet On (1)'), 'the guest count');
    await host.until(`[...document.querySelectorAll('.participant-item')].some((p) => /Far Guest/.test(p.textContent) && /Internet/.test(p.textContent))`, 'the marker');
  });

  await step('chat works in both directions, also with emoji and long messages', async () => {
    const say = async (tab, msg) => {
      await tab.fill('.chat-input', msg);
      await tab.click('Send message');
    };
    const long = '€'.repeat(490); // several parts once escaped
    await say(guest, 'Grüße 👋 from far');
    await host.until(text('Grüße 👋 from far'), 'the guest message');
    await say(guest, long);
    await host.until(text(long), 'the long message');
    await say(host, 'Hello far 🌍');
    await guest.until(text('Hello far 🌍'), 'the host message');
  });

  await step('the relay saw neither the code, the room nor addresses', () => {
    assert.ok(relay.seen.length >= 3);
    assert.equal(relay.rejected.length, 0);
    const all = JSON.stringify(relay.seen);
    for (const secret of [code, code.replaceAll('-', ''), 'Far Room', 'Far Guest', 'candidate', 'v=0']) assert.ok(!all.includes(secret), secret);
  });

  await step('a guest reaches only the invited room', async () => {
    // Speaks to the host's app directly, as a changed guest app could.
    const other = await openTab(base);
    await other.until(`!!document.querySelector('#display-name, #host-room-name')`, 'the start page');
    if (await other.eval(`!!document.querySelector('#display-name')`)) await other.click('Continue');
    await other.fill('#host-room-name', 'Private Room');
    await other.click('Create Room');
    await other.until(`document.querySelector('.room-info-name')?.textContent === 'Private Room'`, 'the other room');
    const spy = await newGuest('Spy');
    await spy.eval(`void (() => { const real = RTCDataChannel.prototype.send; window.__heard = [];
      window.addEventListener('beforeunload', () => {});
      RTCDataChannel.prototype.send = function (d) { if (!this.__spied) { this.__spied = true; window.__channel = this;
        this.addEventListener('message', ({ data }) => window.__heard.push(data)); }
        return real.call(this, typeof d === 'string' ? d.replace('["join-room",{}]', '["join-room",{"roomId":"Private Room"}]') : d); }; })()`);
    await joinWith(spy, code);
    await spy.until(inRoom, 'the invited room, not the one asked for');
    await spy.eval(`void ['["create-room",{"roomId":"Hacked"}]', '["lobby-chat-message",{"text":"spam"}]', '["update-room-settings",{"allowMic":false}]',
      '["kick-user","x"]', '["obs-key"]', '["broadcast-state",true]'].forEach((m) => window.__channel.send('.' + m))`);
    await sleep(1000);
    const heard = (await spy.eval('window.__heard')).join('\n');
    assert.ok(!heard.includes('Private Room') && !heard.includes('lobby-state') && !heard.includes('lobby-chat'), 'nothing about the lobby');
    const lobby = await newGuest('Looker');
    await lobby.go(base);
    await lobby.until(text('Private Room'), 'the lobby');
    assert.equal(await lobby.eval(text('Hacked')), false);
    // Leaves properly; a seat that only lost its connection is kept for a minute.
    await spy.eval(`void [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Leave').click()`);
    await spy.until(`!!document.querySelector('#host-room-name')`, 'the lobby');
    await spy.go('about:blank');
    await other.go('about:blank');
  });

  await step('the phone app joins with the code and plays the picture', async () => {
    phone = await openPhone();
    await phone.eval(`phone.joinByCode('${code}')`);
    await phone.until(`phone.roomState?.id === 'Far Room' && phone.remoteStatus === 'connected'`, 'joining');
    await assertPlaying(phone);
    await phone.eval(`phone.leaveRoom()`);
    await phone.until(`!phone.roomState && phone.remoteStatus === null`, 'leaving');
  });

  await step('reloading the guest page returns to the room', async () => {
    await guest.eval(`void (window.__old = true)`);
    await guest.reload();
    await guest.until(`!window.__old && ${inRoom}`, 'coming back', 30_000);
    await assertPlaying(guest);
    await host.until(`[...document.querySelectorAll('.participant-item')].filter((p) => /Far Guest/.test(p.textContent)).length === 1`, 'one entry for the guest');
  });

  await step('reloading the host page keeps the code, and the guest returns by itself', async () => {
    await host.eval(`void (window.__old = true)`);
    await guest.eval(`void (window.__before = window.__pcs.length)`);
    await host.reload();
    await host.until(`!window.__old && ${text('Internet On')}`, 'the invite after the reload', 30_000);
    await host.click('Share Screen');
    await guest.until(`${inRoom} && window.__pcs.length > window.__before && document.querySelector('video')?.videoWidth > 0`, 'the guest to return', 60_000);
    await assertPlaying(guest);
  });

  await step('a wrong code is explained', async () => {
    const lost = await newGuest('Lost');
    await joinWith(lost, '0000-1111-2222-3333-4444');
    await lost.until(text('Finding the host'), 'progress');
    await lost.shot('internet-finding');
    await lost.until(text('No one answered'), 'the explanation', 40_000);
  });

  await step('turning the invite off disconnects guests; the code stops working', async () => {
    await host.click('Invite over the internet');
    await host.click('Turn Off');
    await guest.until(text('The host closed the internet invite'), 'the message');
    await guest.until(`!!document.querySelector('#host-room-name')`, 'the lobby');
    await host.until(`![...document.querySelectorAll('.participant-item')].some((p) => /Far Guest/.test(p.textContent))`, 'the guest to disappear');
  });

  await step('a locked room asks the guest for the password', async () => {
    const locked = await openTab(base);
    await locked.until(`!!document.querySelector('#host-room-name')`, 'the lobby');
    await locked.fill('#host-room-name', 'Locked Room');
    await locked.fill('#host-room-pass', 'secret');
    await locked.click('Create Room');
    await locked.click('Invite over the internet');
    await locked.click('Create Invite Code');
    await locked.until(text('Ready. Keep Nearcast open.'), 'going online');
    const lockedCode = await locked.eval(`document.querySelector('.invite-code').value`);
    const visitor = await newGuest('Visitor');
    await joinWith(visitor, lockedCode);
    const enter = async (pass) => {
      await visitor.until(text('Password Protected Room'), 'the question');
      await visitor.fill('.dialog input[type=password]', pass);
      await visitor.click('Join Room');
    };
    await enter('wrong');
    await visitor.until(text('That password was wrong'), 'the second question');
    await enter('secret');
    await visitor.until(`document.querySelector('.room-info-name')?.textContent === 'Locked Room'`, 'joining');
  });

  await step('no errors in the pages', () => assert.deepEqual(problems.filter((p) => !/WebSocket/.test(p)), []));
} finally {
  relay.close();
  await far.close();
  await finish();
}
