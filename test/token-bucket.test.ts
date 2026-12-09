import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { join } from 'node:path';
import { ARRIVAL_MARGIN, sharedBucket, TokenBucket } from '../src/protocols/token-bucket';
import type { Sent } from '../src/protocols/token-bucket';
import { svcRateLimit, svcReclaimable } from './servers/quake3';
import type { LeakyBucket } from './servers/quake3';
import { runNode } from './helpers';

/** Lets granted takes run their callbacks: setImmediate isn't mocked, so it runs after every pending promise job. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Fake timers and a fake clock, which `t.mock.timers.tick()` moves together. */
function fakeClock(t: TestContext): void {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
}

const open = new AbortController().signal;

test('burst of 10 is immediate, the 11th waits about 1000 ms', async (t) => {
  fakeClock(t);
  const bucket = new TokenBucket(10, 1_000, { now: () => Date.now() });
  const granted: number[] = [];
  for (let i = 1; i <= 12; i++) void bucket.take(open).then(() => granted.push(i));
  await flush();
  assert.deepEqual(granted, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  t.mock.timers.tick(999);
  await flush();
  assert.equal(granted.length, 10, 'the server would still drop the 11th');
  // The server lets it in at 1,000 ms; the client waits the margin on top, for packets that arrive a little early.
  t.mock.timers.tick(ARRIVAL_MARGIN);
  await flush();
  assert.equal(granted.length, 10);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(granted, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

  // From then on one per second, on the server's phase: the margin doesn't add up.
  t.mock.timers.tick(999);
  await flush();
  assert.equal(granted.length, 11);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(granted.length, 12);
});

test('take() rejects with signal.reason when aborted', async (t) => {
  fakeClock(t);
  const bucket = new TokenBucket(1, 1_000, { now: () => Date.now() });
  const reason = new Error('stop');
  // Already aborted: rejects at once, and takes nothing.
  await assert.rejects(bucket.take(AbortSignal.abort(reason)), (error) => error === reason);
  await bucket.take(open);

  // Aborted while it waits: rejects at once, and the take behind it goes when it would have, taking its turn.
  const controller = new AbortController();
  const waiting = bucket.take(controller.signal);
  const log: string[] = [];
  void bucket.take(open).then(() => log.push('next'));
  t.mock.timers.tick(500);
  controller.abort(reason);
  await assert.rejects(waiting, (error) => error === reason);
  t.mock.timers.tick(599);
  await flush();
  assert.deepEqual(log, []);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(log, ['next'], 'the aborted take took a token');
});

/** A small, seeded random number generator, so that a failure can be repeated. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let r = Math.imul(a ^ (a >>> 15), 1 | a);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Takes from a bucket at random moments, some at once, and returns when each packet was sent, on the fake clock: a
 * take of 2, as a command and its echo, sends two packets at once. Time moves one millisecond at a time while a take
 * waits: the fake clock reads the end of a tick in every timer it runs. One `await` per step lets a granted take's
 * callback run before the clock moves on.
 */
async function sendTimes(
  t: TestContext,
  random: () => number,
  bucket: TokenBucket,
  takes: number,
  maxCost = 1,
): Promise<number[]> {
  const sent: number[] = [];
  let granted = 0;
  for (let i = 0; i < takes; i++) {
    const cost = 1 + Math.floor(random() * maxCost);
    void bucket.take(open, cost).then(() => {
      granted++;
      for (let packet = 0; packet < cost; packet++) sent.push(Date.now());
    });
    await null;
    if (random() < 0.5) {
      let gap = Math.floor(random() * 400);
      for (; gap > 0 && granted <= i; gap--) {
        t.mock.timers.tick(1);
        await null;
      }
      t.mock.timers.tick(gap); // nobody waits: nothing to time
    }
  }
  while (granted < takes) {
    t.mock.timers.tick(1);
    await null;
  }
  return sent;
}

/** Sys_Milliseconds() when the packets start: a bucket with `lastTime` 0 is one not in use, never reclaimed. */
const SERVER_UPTIME = 60_000;

/**
 * How many of the packets ioquake3's SVC_RateLimitAddress drops, each arriving `delay(i)` ms after it was sent. When
 * the client's bucket could be reclaimed, `reclaim()` says whether a new address took it meanwhile.
 */
function dropped(
  sent: number[],
  delay: (i: number) => number,
  burst: number,
  period: number,
  reclaim: () => boolean = () => false,
): number {
  const arrivals = sent.map((time, i) => SERVER_UPTIME + time + delay(i)).sort((a, b) => a - b);
  let bucket: LeakyBucket | undefined;
  return arrivals.filter((now) => {
    if (bucket && svcReclaimable(bucket, burst, period, now) && reclaim()) bucket = undefined;
    bucket ??= { burst: 0, lastTime: now }; // SVC_BucketForAddress: a new bucket
    return svcRateLimit(bucket, burst, period, now);
  }).length;
}

test('the server never drops a packet the bucket lets go, while the network delays each by less than the margin', async (t) => {
  fakeClock(t);
  const settings = [
    { burst: 10, period: 500 },
    { burst: 3, period: 250 },
    { burst: 1, period: 200 },
    // Refills shorter than the margin.
    { burst: 2, period: 40 },
    { burst: 4, period: 30 },
    { burst: 10, period: 50 },
    { burst: 10, period: 10 },
  ];
  for (let seed = 1; seed <= 70; seed++) {
    const random = mulberry32(seed);
    const { burst, period } = settings[seed % settings.length]!;
    // Takes of 1 and, where the burst allows, of 2: a command with its echo.
    const bucket = new TokenBucket(burst, period, { now: () => Date.now() });
    const sent = await sendTimes(t, random, bucket, 30, Math.min(burst, 2));
    const jitter = sent.map(() => Math.floor(random() * ARRIVAL_MARGIN)); // 0 to margin - 1 ms
    const context = `seed ${seed}: burst ${burst}, period ${period}`;
    // The server reclaims the client's idle bucket never, always, or some of the times it could.
    assert.equal(dropped(sent, (i) => jitter[i]!, burst, period), 0, `${context}, never reclaimed`);
    assert.equal(dropped(sent, (i) => jitter[i]!, burst, period, () => true), 0, `${context}, always reclaimed`);
    const reclaims = mulberry32(seed + 1_000);
    const sometimes = () => reclaims() < 0.5;
    assert.equal(dropped(sent, (i) => jitter[i]!, burst, period, sometimes), 0, `${context}, sometimes reclaimed`);
  }
});

test("a first packet that arrives late moves the server's phase: packets sent back to back after it still fit", async (t) => {
  fakeClock(t);
  // A connection's packets: a getinfo, whose answer it waits for, then the login check, then commands with their
  // echoes, each command taken as soon as the one before went. The getinfo arrives `late`, so the server's phase starts
  // that much after the client's; the others arrive at once.
  const costs = [1, 1, ...Array.from({ length: 25 }, () => 2)];
  for (const { burst, period } of [
    { burst: 10, period: 50 },
    { burst: 10, period: 1_000 },
    { burst: 4, period: 30 },
  ]) {
    for (let late = 1; late < ARRIVAL_MARGIN; late += 7) {
      const bucket = new TokenBucket(burst, period, { now: () => Date.now() });
      const sent: number[] = [];
      for (const [index, cost] of costs.entries()) {
        let granted = false;
        void bucket.take(open, cost).then(() => {
          granted = true;
          for (let packet = 0; packet < cost; packet++) sent.push(Date.now());
        });
        await null;
        while (!granted) {
          t.mock.timers.tick(1);
          await null;
        }
        if (index === 0) t.mock.timers.tick(late); // the getinfo's answer
      }
      const drops = dropped(sent, (i) => (i === 0 ? late : 0), burst, period);
      assert.equal(drops, 0, `burst ${burst}, period ${period}: the first packet ${late} ms late`);
      t.mock.timers.tick(60_000);
    }
  }
});

test("after an idle long enough for the server to reclaim its bucket, the client's phase is never ahead", async (t) => {
  fakeClock(t);
  const bucket = new TokenBucket(10, 1_000, { now: () => Date.now() });
  const sent: number[] = [];
  const send = (count: number) => {
    for (let i = 0; i < count; i++) void bucket.take(open).then(() => sent.push(Date.now()));
  };
  send(10);
  await flush();
  // Idle for over burst × period: SVC_BucketForAddress may reclaim the bucket for a new address, and the client's
  // next packet then gets a new one, whose phase starts at that packet, not on the old bucket's phase.
  t.mock.timers.tick(10_500);
  send(11);
  await flush();
  for (let ms = 0; ms < 2_000 && sent.length < 21; ms++) {
    t.mock.timers.tick(1);
    await flush();
  }
  assert.equal(sent.length, 21);
  assert.equal(sent[20]! - sent[10]!, 1_000 + ARRIVAL_MARGIN, 'the 11th after the idle went one refill after the 1st');
  assert.equal(dropped(sent, () => 0, 10, 1_000, () => true), 0, 'reclaimed');
  assert.equal(dropped(sent, () => 0, 10, 1_000), 0, 'not reclaimed');
});

test("answered() counts packets from their answer if it came late: a busy server took them only then", async (t) => {
  fakeClock(t);
  /** When `count` more takes are granted, in ms from `start`. */
  const times = async (bucket: TokenBucket, count: number, start: number) => {
    const sent: number[] = [];
    for (let i = 0; i < count; i++) void bucket.take(open).then(() => sent.push(Date.now() - start));
    await flush();
    for (let ms = 0; ms < 5_000 && sent.length < count; ms++) {
      t.mock.timers.tick(1);
      await flush();
    }
    return sent;
  };
  // Four packets at 0 ms. The server ran the first, a command, for 400 ms; the other three queued up behind it, and it
  // took them only then, all at once. Their answers come at 400 ms.
  const delay = (i: number) => (i >= 1 && i < 4 ? 400 : 0);
  const unaware = new TokenBucket(4, 100, { now: () => Date.now() });
  let start = Date.now();
  await unaware.take(open, 4);
  t.mock.timers.tick(400);
  const early = [0, 0, 0, 0, ...(await times(unaware, 3, start))];
  assert.deepEqual(early.slice(4), [400, 400, 400], 'without the answers, they all go at once');
  assert.ok(dropped(early, delay, 4, 100) > 0, 'and the server drops some');

  t.mock.timers.tick(60_000);
  const bucket = new TokenBucket(4, 100, { now: () => Date.now() });
  start = Date.now();
  await bucket.take(open, 2); // say, another connection's command and its echo
  const sent = await bucket.take(open, 2);
  t.mock.timers.tick(400);
  // The server handles packets in order: an answer to the last two shows it handled the first two by then as well.
  sent.answered();
  const late = [0, 0, 0, 0, ...(await times(bucket, 3, start))];
  // As if all four had gone at 400: the fifth a refill after, with the margin, and so on.
  assert.deepEqual(late.slice(4), [400 + 100 + ARRIVAL_MARGIN, 400 + 200 + ARRIVAL_MARGIN, 400 + 300 + ARRIVAL_MARGIN]);
  assert.equal(dropped(late, delay, 4, 100), 0);
});

test('a packet answered long after it went counts once, after the others: those sent since keep their places', async (t) => {
  fakeClock(t);
  const bucket = new TokenBucket(4, 100, { now: () => Date.now() });
  const start = Date.now();
  // One packet whose answer comes only after 30 more went, one a refill apart: say it was lost, and a later answer of
  // the same connection settles it.
  const lost = await bucket.take(open);
  const sent: number[] = [];
  const send = async (count: number) => {
    const goal = sent.length + count;
    for (let i = 0; i < count; i++) void bucket.take(open).then(() => sent.push(Date.now() - start));
    await flush();
    for (let ms = 0; ms < 10_000 && sent.length < goal; ms++) {
      t.mock.timers.tick(1);
      await flush();
    }
  };
  await send(30);
  const answeredAt = Date.now() - start;
  lost.answered();
  await send(3);
  const after = sent.slice(30);
  // It counts as one more packet, now: the next ones wait at most a refill longer than they would have.
  assert.ok(after[2]! - answeredAt <= 4 * 100 + ARRIVAL_MARGIN, `the three went at ${after.join(', ')} ms, the answer came at ${answeredAt}`);
  const arrivals = [answeredAt, ...sent];
  assert.equal(dropped(arrivals, () => 0, 4, 100), 0);
});

test('a bucket waits for the answers to its packets before it is forgotten; a released one waits for none', async (t) => {
  fakeClock(t);
  let idle = 0;
  const bucket = new TokenBucket(2, 100, { now: () => Date.now(), onIdle: () => idle++ });
  const sent = await bucket.take(open, 2);
  // The server is busy for 5 s: its count of these may still come.
  t.mock.timers.tick(5_000);
  assert.equal(idle, 0);
  sent.answered();
  assert.equal(idle, 0, 'they count from now');
  t.mock.timers.tick(200 + ARRIVAL_MARGIN);
  assert.equal(idle, 1);

  const unsent = await bucket.take(open);
  t.mock.timers.tick(5_000);
  assert.equal(idle, 1);
  unsent.released(); // say, its connection closed: it counts from when it went
  assert.equal(idle, 2);
  unsent.answered(); // too late: nothing to do
  assert.equal(idle, 2);
});

test('take(signal, 2) takes two tokens at once, in order, and waits without polling', async (t) => {
  fakeClock(t);
  let clockReads = 0;
  const bucket = new TokenBucket(3, 1_000, {
    now: () => {
      clockReads++;
      return Date.now();
    },
  });
  const log: string[] = [];
  void bucket.take(open, 2).then(() => log.push('a'));
  void bucket.take(open, 2).then(() => log.push('b')); // one token left: waits for a second
  void bucket.take(open).then(() => log.push('c')); // fits, but waits its turn behind b
  await flush();
  assert.deepEqual(log, ['a']);
  const reads = clockReads;
  t.mock.timers.tick(1_000 + ARRIVAL_MARGIN - 1);
  await flush();
  assert.deepEqual(log, ['a']);
  assert.ok(clockReads - reads < 5, `the bucket read the clock ${clockReads - reads} times while it waited`);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(log, ['a', 'b']);
  // Three taken at 1,100 ms, on the phase of 1,000; one more back at 2,000: c goes then, with the margin.
  t.mock.timers.tick(999);
  await flush();
  assert.deepEqual(log, ['a', 'b']);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(log, ['a', 'b', 'c']);

  // Two tokens needed, more than a refill after the last take: the next comes back on the phase, and the bucket
  // sleeps until then.
  let lateReads = 0;
  const late = new TokenBucket(10, 1_000, {
    now: () => {
      lateReads++;
      return Date.now();
    },
  });
  const times: number[] = [];
  const start = Date.now();
  for (let i = 0; i < 10; i++) void late.take(open).then(() => times.push(Date.now() - start));
  await flush();
  t.mock.timers.tick(1_500); // one back since 1,000 ms (1,100 with the margin): 9 taken
  void late.take(open, 2).then(() => times.push(Date.now() - start));
  const before = lateReads;
  for (let ms = 0; ms < 1_000 && times.length < 11; ms++) {
    t.mock.timers.tick(1);
    await flush();
  }
  assert.equal(times[10], 2_000 + ARRIVAL_MARGIN);
  assert.ok(lateReads - before < 5, `the bucket read the clock ${lateReads - before} times while it waited`);

  assert.throws(() => bucket.take(open, 4), RangeError);
  assert.throws(() => bucket.take(open, 0), RangeError);
  assert.throws(() => bucket.take(open, 1.5), RangeError);
});

test('without the margin, the same delays get packets dropped: the margin is what keeps them in', async (t) => {
  fakeClock(t);
  let drops = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const random = mulberry32(seed);
    const bucket = new TokenBucket(3, 250, { now: () => Date.now(), margin: 0 });
    const sent = await sendTimes(t, random, bucket, 30);
    // Exactly at the server's limit: on time, nothing is dropped.
    assert.equal(dropped(sent, () => 0, 3, 250), 0, `seed ${seed}`);
    // The first packet late, the others on time: the server's phase starts later than the client's.
    drops += dropped(sent, (i) => (i === 0 ? ARRIVAL_MARGIN - 1 : 0), 3, 250);
  }
  assert.ok(drops > 0, 'a late first packet never cost a drop, so the test shows nothing');
});

test('a bucket reports idle once every token is back and nobody waits', async (t) => {
  fakeClock(t);
  let idle = 0;
  const bucket = new TokenBucket(2, 1_000, { now: () => Date.now(), onIdle: () => idle++ });
  const answered = async () => (await bucket.take(open)).answered();
  await answered();
  await answered();
  t.mock.timers.tick(2_000 + ARRIVAL_MARGIN - 1);
  assert.equal(idle, 0, 'a token was still out');
  t.mock.timers.tick(1);
  assert.equal(idle, 1);

  // A take that waits and is then aborted leaves the bucket idle once the others are back.
  await answered();
  await answered();
  const controller = new AbortController();
  const waiting = bucket.take(controller.signal);
  controller.abort(new Error('stop'));
  await assert.rejects(waiting);
  t.mock.timers.tick(2_000 + ARRIVAL_MARGIN);
  assert.equal(idle, 2);
});

test('connections share one bucket per server and settings; a drained one is forgotten', async () => {
  const key = '127.0.0.1:27960';
  /** The shared bucket, after taking a token from it, answered, so that it goes idle like any other. */
  const used = async (server: string, burst: number, refill: number) => {
    const bucket = sharedBucket(server, burst, refill);
    (await bucket.take(open)).answered();
    return bucket;
  };
  const bucket = await used(key, 3, 20);
  assert.equal(await used(key, 3, 20), bucket);
  assert.notEqual(await used('127.0.0.1:27961', 3, 20), bucket, 'another port');
  assert.notEqual(await used('[::1]:27960', 3, 20), bucket, 'another address');
  assert.notEqual(await used(key, 4, 20), bucket, 'another burst');
  assert.notEqual(await used(key, 3, 21), bucket, 'another refill');
  // Kept while a token is out: the server may still count it.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sharedBucket(key, 3, 20), bucket);
  // Two tokens, 20 ms each, and the margin: forgotten after that.
  await new Promise((resolve) => setTimeout(resolve, 40 + ARRIVAL_MARGIN + 50));
  assert.notEqual(await used(key, 3, 20), bucket);
});

test("a bucket's timers never keep the process alive", async () => {
  const module = join(__dirname, '../src/protocols/token-bucket.js');
  const started = Date.now();
  const result = await runNode(`
    const { sharedBucket } = require(${JSON.stringify(module)});
    (async () => {
      const open = new AbortController().signal;
      const bucket = sharedBucket('127.0.0.1:27960', 2, 60_000);
      await bucket.take(open);
      await bucket.take(open);
      bucket.take(open); // waits a minute for a token
      console.log('done');
    })();
  `);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'done');
  assert.ok(Date.now() - started < 5_000, 'the child waited for the bucket');
});

test('with a gap, each packet goes at least the gap and the margin after the last one counted; an answer moves it', async (t) => {
  // Urban Terror drops an rcon packet within 180 ms of the last one it took, whoever sent it, and has no burst.
  fakeClock(t);
  const bucket = new TokenBucket(Infinity, 1_000, { gap: 180, now: () => Date.now() });
  const granted: number[] = [];
  const sent: Sent[] = [];
  for (let i = 1; i <= 3; i++) {
    void bucket.take(open).then((taken) => {
      granted.push(i);
      sent.push(taken);
    });
  }
  await flush();
  assert.deepEqual(granted, [1], 'the first went at once');
  t.mock.timers.tick(180 + ARRIVAL_MARGIN - 1);
  await flush();
  assert.deepEqual(granted, [1]);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(granted, [1, 2]);
  // The server answers the second 50 ms later: it took it by then, so the third goes the gap and margin after that.
  t.mock.timers.tick(50);
  sent[1]!.answered();
  t.mock.timers.tick(180 + ARRIVAL_MARGIN - 1);
  await flush();
  assert.deepEqual(granted, [1, 2]);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(granted, [1, 2, 3]);
  // Two packets can't go back to back with a gap.
  assert.throws(() => bucket.take(open, 2), RangeError);
});

test('a gap and a burst together: the later of the two decides', async (t) => {
  fakeClock(t);
  const bucket = new TokenBucket(2, 1_000, { gap: 300, now: () => Date.now() });
  const granted: number[] = [];
  for (let i = 1; i <= 3; i++) void bucket.take(open).then(() => granted.push(Date.now()));
  for (let ms = 0; ms < 1_200; ms++) {
    await flush();
    t.mock.timers.tick(1);
  }
  // The second waits for the gap; the third for the burst: 1,000 ms after the first, then the margin.
  assert.deepEqual(granted, [0, 300 + ARRIVAL_MARGIN, 1_000 + ARRIVAL_MARGIN]);
});

test('sharedBucket() keeps buckets with different gaps apart', () => {
  const server = '127.0.0.1:27961';
  const plain = sharedBucket(server, 10, 1_000);
  assert.equal(sharedBucket(server, 10, 1_000, 0), plain);
  assert.notEqual(sharedBucket(server, 10, 1_000, 180), plain);
  assert.equal(sharedBucket(server, 10, 1_000, 180), sharedBucket(server, 10, 1_000, 180));
});
