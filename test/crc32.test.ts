import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as zlib from 'node:zlib';
import { crc32 } from '../src/protocols/crc32';

test('crc32 gives the standard check value, and 0 for empty input', () => {
  // The CRC-32 catalogue's check value: CRC-32/ISO-HDLC of the ASCII digits 1 to 9.
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test('crc32 agrees with zlib on random data, as an unsigned 32-bit number', () => {
  for (const length of [1, 2, 3, 4, 7, 8, 255, 256, 1_000, 65_536]) {
    for (let round = 0; round < 8; round++) {
      const data = randomBytes(length);
      const expected = zlib.crc32(data);
      assert.equal(crc32(data), expected, `${length} bytes: ${data.toString('hex').slice(0, 64)}`);
    }
  }
  // The top bit set: an unsigned number, not a negative one.
  assert.equal(crc32(Buffer.of(0xff)), 0xff000000);
});

test('crc32 reads only the bytes of a view, not the buffer behind it', () => {
  const whole = Buffer.from('xx123456789yy');
  assert.equal(crc32(whole.subarray(2, 11)), 0xcbf43926);
});
