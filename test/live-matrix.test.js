import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/live-matrix.mjs', import.meta.url));

// Even if argument validation regresses, these tests must never launch a live client.
const blockLaunch = `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
childProcess.spawn = () => { throw new Error('Unexpected live launch'); };
syncBuiltinESMExports();`;

function run(...args) {
  const preload = 'data:text/javascript,' + encodeURIComponent(blockLaunch);
  const result = spawnSync(process.execPath, ['--import', preload, script, ...args], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stderr, /Unexpected live launch/);
  return result;
}

test('live matrix rejects worker counts that would silently skip every route', () => {
  for (const value of ['0', '-1', '0.5', 'invalid', '']) {
    const result = run('claude', 'codex', `--parallel=${value}`);
    assert.equal(result.status, 1, value);
    assert.match(result.stderr, /--parallel must be a positive integer/);
    assert.equal(result.stdout, '');
  }
});

test('live matrix rejects invalid selections before starting any client', () => {
  for (const args of [
    ['--paralell=1'], ['--test='], ['--effort='], ['claude', 'codex', 'extra'],
    [''], ['constructor'], ['claude', 'toString'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(result.stdout, '');
  }
});

test('live matrix help describes quota use without starting a run', () => {
  const result = run('--help');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--parallel=N/);
  assert.match(result.stdout, /quota/);
  assert.equal(result.stderr, '');
});
