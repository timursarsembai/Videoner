import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startDisplay } from '../display.mjs';

function fixture() {
  const child = new EventEmitter();
  child.stdio = [null, null, null, new PassThrough()];
  child.kills = 0;
  child.kill = () => { child.kills++; };
  return child;
}

test('display waits for readiness, accepts split notifications, and reports later loss', async () => {
  const child = fixture(); let lost = 0, settled = false;
  const pending = startDisplay({ launch: (_command, args) => {
    assert.deepEqual(args.slice(0, 2), ['-displayfd', '3']); return child;
  }, onLost: () => lost++ });
  pending.then(() => { settled = true; });
  child.stdio[3].write('12'); await Promise.resolve();
  assert.equal(settled, false);
  child.stdio[3].write('\n');
  const display = await pending;
  assert.equal(display.display, ':12'); assert.equal(display.isReady(), true);
  child.emit('exit', 1);
  assert.equal(display.isReady(), false); assert.equal(lost, 1);
  child.emit('error', new Error('private diagnostic'));
  assert.equal(lost, 1);
});

test('intentional display stop does not trigger failure recovery', async () => {
  const child = fixture(); let lost = 0;
  const pending = startDisplay({ launch: () => child, onLost: () => lost++ });
  child.stdio[3].write('0\n'); const display = await pending;
  display.stop(); child.emit('exit', 0);
  assert.equal(display.isReady(), false); assert.equal(lost, 0);
});

for (const mode of ['exit', 'error', 'invalid', 'timeout', 'throw']) {
  test(`display startup ${mode} rejects with a safe code`, async () => {
    const child = fixture();
    const pending = startDisplay({ timeoutMs: 10, launch: () => {
      if (mode === 'throw') throw new Error('secret'); return child;
    } });
    if (mode === 'exit') child.emit('exit', 1);
    if (mode === 'error') child.emit('error', new Error('secret'));
    if (mode === 'invalid') child.stdio[3].write('secret\n');
    await assert.rejects(pending, { message: 'REDDIT_DISPLAY_UNAVAILABLE' });
  });
}
