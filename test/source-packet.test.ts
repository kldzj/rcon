import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { RconError } from '../src/errors';
import { encodePacket, MAX_SIZE, nextId, PacketReader } from '../src/protocols/source-packet';

function header(size: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32LE(size, 0);
  return buffer;
}

test('round-trips id, type and body', () => {
  const cases = [
    { id: 1, type: 3, body: Buffer.from('hunter2') },
    { id: -1, type: 2, body: Buffer.alloc(0) },
    { id: 0x7fffffff, type: 0, body: Buffer.of(0x00, 0x01, 0x00, 0x00) },
    { id: 42, type: 2, body: Buffer.from('say héllo 😀', 'utf8') },
  ];
  for (const { id, type, body } of cases) {
    const packet = encodePacket(id, type, body);
    // size (id + type + body + two NULs), id, type, body, two NULs: all little-endian
    assert.equal(packet.length, body.length + 14);
    assert.equal(packet.readInt32LE(0), body.length + 10);
    assert.equal(packet.readInt32LE(4), id);
    assert.equal(packet.readInt32LE(8), type);
    assert.deepEqual(packet.subarray(12, 12 + body.length), body);
    assert.deepEqual(packet.subarray(-2), Buffer.of(0, 0));

    const packets = new PacketReader().push(packet);
    assert.equal(packets.length, 1);
    assert.equal(packets[0]?.id, id);
    assert.equal(packets[0]?.type, type);
    assert.deepEqual(packets[0]?.body, body);
  }
});

test('reader handles a packet split across 1-byte chunks and three packets in one chunk', () => {
  const big = Buffer.alloc(10_000, 'x');
  const packet = encodePacket(7, 0, big);
  const reader = new PacketReader();
  for (let i = 0; i < packet.length - 1; i++) {
    assert.deepEqual(reader.push(packet.subarray(i, i + 1)), [], `byte ${i} completed a packet`);
  }
  const [last] = reader.push(packet.subarray(-1));
  assert.equal(last?.id, 7);
  assert.deepEqual(last?.body, big);

  const three = Buffer.concat([
    encodePacket(1, 0, Buffer.from('one')),
    encodePacket(2, 0, Buffer.alloc(0)),
    encodePacket(3, 2, Buffer.from('three')),
  ]);
  const parsed = reader.push(three);
  assert.deepEqual(
    parsed.map(({ id, type, body }) => [id, type, body.toString()]),
    [
      [1, 0, 'one'],
      [2, 0, ''],
      [3, 2, 'three'],
    ],
  );

  // Two and a half packets, then the rest: the half waits for its other half.
  const fourth = encodePacket(4, 0, Buffer.from('four'));
  const fifth = encodePacket(5, 0, Buffer.from('five'));
  const stream = Buffer.concat([fourth, fifth, fourth]);
  const cut = fourth.length + fifth.length + 5;
  assert.deepEqual(
    reader.push(stream.subarray(0, cut)).map((p) => p.id),
    [4, 5],
  );
  assert.deepEqual(
    reader.push(stream.subarray(cut)).map((p) => p.body.toString()),
    ['four'],
  );
});

test('size under 10 or over 4 MiB throws code protocol', () => {
  assert.equal(MAX_SIZE, 4 * 1024 * 1024);
  const isProtocolError = (error: unknown) => {
    assert.ok(error instanceof RconError);
    assert.equal(error.code, 'protocol');
    return true;
  };
  for (const size of [9, 0, -1, -2_147_483_648, MAX_SIZE + 1, 2_147_483_647]) {
    assert.throws(() => new PacketReader().push(header(size)), isProtocolError, `size ${size}`);
    // also when the size arrives a byte at a time
    const reader = new PacketReader();
    const bytes = header(size);
    for (let i = 0; i < 3; i++) reader.push(bytes.subarray(i, i + 1));
    assert.throws(() => reader.push(bytes.subarray(3)), isProtocolError, `size ${size}, bytewise`);
  }
  // The limits themselves are fine: the reader waits for the rest of the packet.
  assert.deepEqual(new PacketReader().push(header(10)), []);
  assert.deepEqual(new PacketReader().push(header(MAX_SIZE)), []);
});

test('allow() raises the largest size the reader takes, and names what a larger one is; sizes under 10 stay invalid', () => {
  const reader = new PacketReader();
  reader.allow(MAX_SIZE * 2, 'too long for a reply');
  assert.deepEqual(reader.push(header(MAX_SIZE * 2)), []);
  const over = new PacketReader();
  over.allow(MAX_SIZE * 2, 'too long for a reply');
  assert.throws(
    () => over.push(header(MAX_SIZE * 2 + 1)),
    (error) => error instanceof RconError && error.code === 'protocol' && error.message === 'too long for a reply',
  );
  const under = new PacketReader();
  under.allow(MAX_SIZE * 2, 'too long for a reply');
  assert.throws(
    () => under.push(header(9)),
    (error) => error instanceof RconError && error.code === 'protocol' && /may not be a Source rcon server/.test(error.message),
  );
});

test('ids run from 1 to 0x7fffffff and wrap to 1, never 0 or -1', () => {
  assert.equal(nextId(0), 1);
  assert.equal(nextId(1), 2);
  assert.equal(nextId(0x7ffffffe), 0x7fffffff);
  assert.equal(nextId(0x7fffffff), 1);
  assert.equal(nextId(-1), 1);
});
