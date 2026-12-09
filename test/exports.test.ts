import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runNode } from './helpers';

// These tests load the built package by its own name, so they need `yarn build` first (the CI order, and prepublishOnly).

test('exports exactly the public API', () => {
  const api = require('@kldzj/rcon') as Record<string, unknown>;
  assert.deepEqual(Object.keys(api).sort(), [
    'RconError',
    'battleye',
    'connect',
    'goldsrc',
    'presets',
    'quake3',
    'source',
    'webrcon',
  ]);
});

test('ESM import works', async () => {
  const r = await runNode(`
    const src = "import { RconError, battleye, connect, goldsrc, presets, quake3, source, webrcon } from '@kldzj/rcon';" +
      "console.log(JSON.stringify([typeof RconError, typeof battleye, typeof connect, typeof goldsrc, typeof quake3, typeof source, typeof webrcon, new RconError('auth', 'x').code, presets.minecraft.port]));";
    require('node:child_process').execFileSync(process.execPath, ['--input-type=module', '-e', src], { stdio: 'inherit' });
  `);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim(), '["function","function","function","function","function","function","function","auth",25575]');
});

test('deep imports are blocked', () => {
  for (const deep of ['@kldzj/rcon/dist/errors', '@kldzj/rcon/dist/index.js', '@kldzj/rcon/src/errors']) {
    assert.throws(() => require(deep), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, deep);
  }
});

test('no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
});
