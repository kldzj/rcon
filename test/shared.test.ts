import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { address, MAX_REPLY_BYTES, PACKET_COST, ReplyParts } from '../src/protocols/shared';

test('address() puts an IPv6 host in brackets', () => {
  assert.equal(address('127.0.0.1', 27015), '127.0.0.1:27015');
  assert.equal(address('::1', 27015), '[::1]:27015');
  assert.equal(address('example.com', 25575), 'example.com:25575');
});

test('ReplyParts counts each part as its bytes plus PACKET_COST, so empty parts count too', () => {
  assert.equal(new ReplyParts().limit, MAX_REPLY_BYTES);
  assert.equal(MAX_REPLY_BYTES, 16 * 1024 * 1024);
  assert.equal(PACKET_COST, 14);

  // 7 empty parts cost 98 of 100; the 8th goes over.
  const empty = new ReplyParts(100);
  for (let i = 0; i < 7; i++) assert.equal(empty.add(Buffer.alloc(0)), true, `empty part ${i}`);
  assert.equal(empty.add(Buffer.alloc(0)), false);

  // A part of 86 bytes costs exactly 100; anything more goes over.
  const exact = new ReplyParts(100);
  assert.equal(exact.add(Buffer.alloc(100 - PACKET_COST)), true);
  assert.equal(exact.add(Buffer.alloc(0)), false);
  assert.equal(new ReplyParts(100).add(Buffer.alloc(101 - PACKET_COST)), false);
});

test('ReplyParts keeps a copy of each part, never a view into a larger buffer', () => {
  const chunk = Buffer.from('xx héllo xx 😀');
  const parts = new ReplyParts();
  parts.add(chunk.subarray(2, 9));
  assert.equal(chunk.subarray(13).toString(), '😀');
  parts.add(chunk.subarray(13, 15)); // the emoji's first two bytes...
  parts.add(chunk.subarray(15)); // ...and the last two: joined as bytes, decoded once
  chunk.fill('z'); // the network buffer is reused or changed: the reply isn't
  assert.equal(parts.decode('utf8'), ' héllo😀');
});
