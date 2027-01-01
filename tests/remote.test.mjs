// Invite codes, and what a guest from the internet is allowed to do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { webcrypto } from 'node:crypto';
import { createCode, parseCode } from '../src/lib/remote.ts';

const randomBytes = (n) => webcrypto.getRandomValues(new Uint8Array(n));

test('web and phone use the same internet code', () => {
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.equal(read('src/lib/remote.ts'), read('mobile/src/services/remote.ts'));
});

test('an invite code survives being typed, pasted and linked', () => {
  for (let i = 0; i < 200; i++) {
    const code = createCode(randomBytes);
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/);
    for (const text of [code, code.toLowerCase(), ` ${code}\n`, code.replaceAll('-', ' '), `https://example.org/#join=${code}`]) {
      assert.equal(parseCode(text), code, text);
    }
  }
  assert.equal(parseCode('O1IL-0000-0000-0000-000o'), '0111-0000-0000-0000-0000');
});

test('room names are not taken for invite codes', () => {
  for (const name of ['', 'Design Sync', 'Cozy Dining Room', 'UUUU-UUUU-UUUU-UUUU-UUUU', 'ABCD-EFGH', 'CozyDiningRoomNumber', 'https://192.168.1.5:3001/#Room']) {
    assert.equal(parseCode(name), null, name);
  }
});
