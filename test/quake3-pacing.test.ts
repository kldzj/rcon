import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import { inspect } from 'node:util';
import { until } from './helpers';
import { fixture, isRconError, ran, sentWith, sleep } from './quake3-helpers';

// The servers here drop packets over their limit, as ioquake3 does; the fixture fails a test whose server dropped any,
// unless the test expects it to.
describe('quake3 pacing', { concurrency: true }, () => {
  for (const replyEnd of ['echo', 'quiet'] as const) {
    test(`${replyEnd}: 25 concurrent sends all succeed with their own replies; none is dropped by the server's limit`, async (t) => {
      const f = fixture(t);
      const limit = { burst: 10, period: 50 };
      const server = await f.server({ rateLimit: limit, reply: (command) => `reply to ${command}\n` });
      const started = performance.now();
      const rcon = await f.connect(server, { replyEnd, burst: limit.burst, refillInterval: limit.period });
      const commands = Array.from({ length: 25 }, (_, i) => `command ${i}`);
      const replies = await Promise.all(commands.map((command) => rcon.send(command)));
      assert.deepEqual(
        replies,
        commands.map((command) => `reply to ${command}\n`),
      );
      assert.deepEqual(ran(server), commands, 'each command ran once, in order');
      // With the connect's getinfo and login check; with echo, each command is two packets. All but the first 10
      // waited for a refill, one every 50 ms.
      const packets = 2 + commands.length * (replyEnd === 'echo' ? 2 : 1);
      assert.equal(server.received.length, packets);
      const waited = performance.now() - started;
      assert.ok(waited >= (packets - limit.burst) * limit.period, `25 commands took ${waited} ms`);
      assert.deepEqual(server.rateLimited, []);
    });
  }

  test('a reconnect waits for the bucket instead of resetting it', async (t) => {
    const f = fixture(t);
    const limit = { burst: 4, period: 500 };
    const server = await f.server({ rateLimit: limit });
    const started = performance.now();
    const rcon = await f.connect(server, { burst: limit.burst, refillInterval: limit.period });
    assert.equal(await rcon.send('a'), 'ran a\n'); // with its echo, the connect's getinfo and login check: the bucket is full
    const reconnected = once(rcon, 'reconnect');
    server.inject(Buffer.from('not Quake 3')); // drops the connection
    await until(() => rcon.state === 'reconnecting');
    const received = server.received.length;
    await sleep(150);
    assert.equal(server.received.length, received, 'the reconnect sent its probe before a token was back');
    await reconnected;
    const waited = performance.now() - started;
    assert.ok(waited >= limit.period, `reconnected after ${waited} ms`);
    assert.equal(await rcon.send('c'), 'ran c\n');
    assert.deepEqual(server.rateLimited, []);
  });

  test('connections to one server share its bucket', async (t) => {
    const f = fixture(t);
    const limit = { burst: 4, period: 250 };
    const server = await f.server({ rateLimit: limit });
    const started = performance.now();
    const options = { burst: limit.burst, refillInterval: limit.period };
    const first = await f.connect(server, options);
    const second = await f.connect(server, options); // with the first's: four packets, the bucket is full
    const waiting = [first.send('first'), second.send('second')];
    await sleep(150);
    assert.deepEqual(ran(server), []);
    assert.deepEqual(await Promise.all(waiting), ['ran first\n', 'ran second\n']);
    // Each command and its echo waited for two tokens.
    const waited = performance.now() - started;
    assert.ok(waited >= 4 * limit.period, `both commands went within ${waited} ms`);
    assert.deepEqual(server.rateLimited, []);
  });

  test('burst: Infinity sends at once, and a server with the limit then drops what is over it', async (t) => {
    const f = fixture(t);
    const server = await f.server({ rateLimit: { burst: 6, period: 10_000 } }, { dropsExpected: true });
    const rcon = await f.connect(server, { burst: Infinity, reconnect: false, probeTimeout: 200, timeout: 300 });
    // The connect took 2 of the 6, and each command takes 2 with its echo: two commands fit, the third is dropped.
    const results = await Promise.allSettled(['a', 'b', 'c'].map((command) => rcon.send(command)));
    assert.deepEqual(
      results.slice(0, 2).map((result) => result.status),
      ['fulfilled', 'fulfilled'],
    );
    assert.equal(results[2]!.status, 'rejected');
    isRconError('timeout')((results[2] as PromiseRejectedResult).reason);
    assert.deepEqual(ran(server), ['a', 'b']);
    assert.ok(server.rateLimited[0]?.text.endsWith(' c'), inspect(server.rateLimited));
  });

  for (const replyEnd of ['echo', 'quiet'] as const) {
    test(`${replyEnd}: packets that wait behind a busy command count when the server gets to them: nothing is dropped after`, async (t) => {
      const f = fixture(t);
      const limit = { burst: 4, period: 50 };
      const server = await f.server({ rateLimit: limit, delay: (command) => (command === 'busy' ? 400 : 0) });
      const rcon = await f.connect(server, { replyEnd, burst: limit.burst, refillInterval: limit.period });
      // `busy` holds the server for 400 ms. What the client sends meanwhile (its echo, the probe after its timeout, the
      // next command) is counted only once the server is free, all at once, however far apart it went.
      await assert.rejects(rcon.send('busy', { timeout: 100 }), isRconError('timeout'));
      const commands = ['next', 'a', 'b', 'c', 'd'];
      const replies = await Promise.all(commands.map((command) => rcon.send(command, { timeout: 5_000 })));
      assert.deepEqual(
        replies,
        commands.map((command) => `ran ${command}\n`),
      );
      assert.deepEqual(server.rateLimited, []);
    });
  }

  for (const replyEnd of ['echo', 'quiet'] as const) {
    for (const abandon of ['timeout', 'cancel'] as const) {
      test(`${replyEnd}: after a ${abandon}, a busy server gets nothing more until it answers the probe; what waits takes no token`, async (t) => {
        const f = fixture(t);
        // No refill within the test: a token spent is gone.
        const burst = replyEnd === 'echo' ? 7 : 5;
        const limit = { burst, period: 10_000 };
        const server = await f.server({ rateLimit: limit, delay: (command) => (command === 'busy' ? 300 : 0) });
        const rcon = await f.connect(server, { replyEnd, burst, refillInterval: limit.period });
        // The connect's getinfo and login check, then `busy` (with its echo) and the probe after it: all but one token.
        const controller = new AbortController();
        const busy = rcon.send('busy', { timeout: abandon === 'timeout' ? 50 : 5_000, signal: controller.signal });
        if (abandon === 'cancel') setTimeout(() => controller.abort(new Error('cancelled')), 50);
        await assert.rejects(busy);
        // The server answers the probe once `busy` is done, at 300 ms: until then `held` waits, and gives up.
        await assert.rejects(rcon.send('held', { timeout: 100 }), isRconError('timeout'));
        assert.equal(sentWith(server, 'held'), 0);
        assert.equal(await rcon.send('next', { timeout: 2_000 }), 'ran next\n'); // the last token
        assert.deepEqual(ran(server), ['busy', 'next']);
        assert.equal(server.infoRequests.length, 2, 'the connect\'s probe and the one after busy');
      });
    }
  }

  for (const replyEnd of ['echo', 'quiet'] as const) {
    test(`${replyEnd}: what another connection sent while a command kept the server busy counts from its answer`, async (t) => {
      const f = fixture(t);
      const limit = { burst: 4, period: 100 };
      const server = await f.server({ rateLimit: limit, delay: (command) => (command === 'busy' ? 400 : 0) });
      const options = { replyEnd, burst: limit.burst, refillInterval: limit.period };
      const first = await f.connect(server, options);
      const second = await f.connect(server, options);
      await sleep(700); // the bucket is as good as new
      const busy = first.send('busy', { timeout: 5_000 });
      await until(() => server.executed.includes('busy'));
      // `x` queues up behind `busy`, and is counted with what else queued once `busy` is done. Right after its reply,
      // `second` sends more than the burst.
      const commands = ['x', 'y', 'z', 'w', 'v'];
      for (const command of commands) assert.equal(await second.send(command, { timeout: 5_000 }), `ran ${command}\n`);
      assert.equal(await busy, 'ran busy\n');
      assert.deepEqual(server.rateLimited, []);
    });
  }

  test('a server that reclaims the bucket of an idle client drops nothing after the idle', async (t) => {
    const f = fixture(t);
    const limit = { burst: 4, period: 100 };
    const server = await f.server({ rateLimit: limit });
    server.reclaimExpired = true;
    const rcon = await f.connect(server, { burst: limit.burst, refillInterval: limit.period });
    assert.equal(await rcon.send('a'), 'ran a\n'); // the bucket is full
    // Idle for over burst × period, so the server's next bucket for this client starts its phase anew; then more
    // packets than the burst.
    await sleep(450);
    const replies = await Promise.all(['b', 'c', 'd'].map((command) => rcon.send(command)));
    assert.deepEqual(replies, ['ran b\n', 'ran c\n', 'ran d\n']);
    assert.deepEqual(server.rateLimited, []);
  });
});
