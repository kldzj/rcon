import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, quake3 } from '../src/index';
import { sharedBucket } from '../src/protocols/token-bucket';
import { runNode, until } from './helpers';
import { FAST, fixture, isRconError, password, sleep, udpHandles } from './quake3-helpers';

// These count the process's sockets, so they run one at a time.

test('process exits at once after close', async (t) => {
  const f = fixture(t);
  const server = await f.server({
    rateLimit: { burst: 10, period: 1_000 },
    delay: (command) => (command === 'hangs' ? new Promise(() => {}) : 0),
  });
  const started = Date.now();
  const result = await runNode(
    `
    const { connect } = require('@kldzj/rcon');
    (async () => {
      const options = { host: '127.0.0.1', port: ${server.port}, password: ${JSON.stringify(password)} };
      const rcon = await connect({ ...options, protocol: 'quake3' });
      console.log(JSON.stringify(await rcon.send('one')));
      // A command in flight while close() runs.
      const pending = rcon.send('hangs').catch((error) => error.code);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await rcon.close();
      console.log(await pending);
      console.log('closed at', Date.now());
    })();
    `,
    15_000,
  );
  const exited = Date.now();
  assert.equal(result.signal, null, `killed; stderr: ${result.stderr}`);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const [reply, code, closedLine] = result.stdout.trim().split('\n');
  assert.equal(reply, JSON.stringify('ran one\n'));
  assert.equal(code, 'closed');
  const closedAt = Number(closedLine?.replace('closed at ', ''));
  assert.ok(closedAt >= started, result.stdout);
  // The bucket keeps six tokens out for 6 s, and its timer must not hold the process.
  assert.ok(exited - closedAt < 2_000, `the child lived ${exited - closedAt} ms after close()`);
});

test('connectTimeout, or an aborted signal, during the login rejects at once and closes the socket', async (t) => {
  const f = fixture(t);
  const server = await f.server();
  server.answersRcon = false; // answers getinfo, never the login check
  const before = await udpHandles();
  const options = { host: '127.0.0.1', port: server.port, password, protocol: quake3() };
  const started = performance.now();
  await assert.rejects(connect({ ...options, connectTimeout: 100 }), isRconError('timeout'));
  assert.ok(performance.now() - started < 1_000);
  assert.equal(await udpHandles(), before);

  const controller = new AbortController();
  const connecting = connect({ ...options, signal: controller.signal });
  await until(() => server.rconPackets.length === 2); // the second login's check is out
  const reason = new Error('stop');
  controller.abort(reason);
  await assert.rejects(connecting, (error) => error === reason);
  assert.equal(await udpHandles(), before);

  // Aborted while the probe waits for a token: a full bucket of 2 that takes 10 s to refill.
  const full = await f.server({ rateLimit: { burst: 2, period: 10_000 } });
  const pacing = { burst: 2, refillInterval: 10_000 };
  const first = await f.connect(full, pacing);
  const sockets = await udpHandles();
  const waiting = new AbortController();
  const second = connect({ ...options, port: full.port, protocol: quake3(pacing), signal: waiting.signal });
  await sleep(100);
  const aborted = performance.now();
  waiting.abort(reason);
  await assert.rejects(second, (error) => error === reason);
  assert.ok(performance.now() - aborted < 1_000);
  assert.equal(full.infoRequests.length, 1, 'the second connection sent its probe');
  assert.equal(await udpHandles(), sockets);
  assert.equal(first.state, 'open');
});

test("close() with a command in flight, waiting for a token, while reconnecting and during a reconnect's login resolves at once", async (t) => {
  const f = fixture(t);
  const server = await f.server({ delay: (command) => (command === 'hangs' ? new Promise(() => {}) : 0) });
  const before = await udpHandles();

  // A command in flight.
  const rcon = await f.connect(server);
  const pending = rcon.send('hangs');
  await until(() => server.executed.includes('hangs'));
  let started = performance.now();
  await rcon.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the command, whose timeout is 10 s');
  await assert.rejects(pending, isRconError('closed'));
  assert.equal(await udpHandles(), before);

  // A command waiting for a token, 10 s away.
  const full = await f.server({ rateLimit: { burst: 2, period: 10_000 } });
  const sockets = await udpHandles();
  const paced = await f.connect(full, { burst: 2, refillInterval: 10_000 });
  const waiting = paced.send('waits');
  await sleep(50);
  started = performance.now();
  await paced.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the token');
  await assert.rejects(waiting, isRconError('closed'));
  assert.equal(await udpHandles(), sockets);

  // Waiting to reconnect.
  const other = await f.server();
  const second = await f.connect(other, { probeTimeout: 100, reconnect: { initialDelay: 60_000 } });
  const disconnected = once(second, 'disconnect');
  other.answering = false;
  await assert.rejects(second.send('unanswered', { timeout: 50 }), isRconError('timeout'));
  await disconnected;
  assert.equal(second.state, 'reconnecting');
  const queued = second.send('queued');
  started = performance.now();
  await second.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the reconnect, 60 s away');
  await assert.rejects(queued, isRconError('closed'));
  assert.equal(await udpHandles(), sockets + 1); // + the other server's

  // Reconnecting, with the probe answered but the login check never.
  other.answering = true;
  const third = await f.connect(other, { probeTimeout: 100, reconnect: { initialDelay: 1, maxDelay: 1 } });
  const lost = once(third, 'disconnect');
  other.answering = false;
  await assert.rejects(third.send('unanswered', { timeout: 50 }), isRconError('timeout'));
  await lost;
  const rconPackets = other.rconPackets.length;
  other.answersRcon = false;
  other.answering = true;
  await until(() => other.rconPackets.length > rconPackets); // the reconnect's login check
  assert.equal(third.state, 'reconnecting');
  started = performance.now();
  await third.close();
  assert.ok(performance.now() - started < 1_000, 'close() waited for the login, which has 10 s'); // connectTimeout
  assert.equal(await udpHandles(), sockets + 1);
});

test("a closed connection's packets that got no answer don't keep its server's bucket", async (t) => {
  const f = fixture(t);
  const server = await f.server({ delay: (command) => (command === 'hangs' ? new Promise(() => {}) : 0) });
  const rcon = await f.connect(server);
  const pending = rcon.send('hangs');
  await until(() => server.executed.includes('hangs'));
  const bucket = sharedBucket(`127.0.0.1:${server.port}`, FAST.burst, FAST.period);
  await rcon.close();
  await assert.rejects(pending, isRconError('closed'));
  // Its answer would go to the closed socket: the bucket forgets itself once its packets would be back.
  await sleep(6 * FAST.period + 200);
  assert.notEqual(sharedBucket(`127.0.0.1:${server.port}`, FAST.burst, FAST.period), bucket);
});
