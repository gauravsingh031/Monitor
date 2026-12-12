import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeMessagingTransport } from '../src/transport/transport.js';

function fakePort() {
  const l = { msg: [], disc: [] };
  return {
    sent: [],
    onMessage: { addListener: f => l.msg.push(f) },
    onDisconnect: { addListener: f => l.disc.push(f) },
    postMessage(m) { this.sent.push(m); },
    disconnect() {},
    emit(m) { l.msg.forEach(f => f(m)); },
    drop() { l.disc.forEach(f => f()); },
  };
}
const make = (port, extra = {}) => new NativeMessagingTransport({
  hello: () => ({ instanceId: 'i1' }), connectNative: () => port, lastError: () => undefined, requestTimeoutMs: 50, idleCloseMs: 10_000, ...extra,
});

test('hello then batch: correlates replies by id', async () => {
  const port = fakePort(); const t = make(port);
  const open = t.open();
  assert.equal(port.sent[0].type, 'hello');
  port.emit({ type: 'welcome', id: port.sent[0].id, lastSeq: 7 });
  assert.equal((await open).lastSeq, 7);
  const send = t.send({ instanceId: 'i1', baseSeq: 8, events: [] });
  await new Promise(r => setImmediate(r));
  const batch = port.sent.at(-1);
  assert.equal(batch.type, 'batch');
  port.emit({ type: 'ack', id: batch.id, ackedSeq: 9 });
  assert.equal((await send).ackedSeq, 9);
  t.close();
});

test('host error replies reject with the error code', async () => {
  const port = fakePort(); const t = make(port);
  const open = t.open();
  port.emit({ type: 'error', id: port.sent[0].id, code: 'APP_UNAVAILABLE', message: 'no pipe' });
  await assert.rejects(open, e => e.code === 'APP_UNAVAILABLE');
  t.close();
});

test('host process exiting rejects pending requests and allows reconnect', async () => {
  const port = fakePort(); const t = make(port);
  const open = t.open();
  port.drop();
  await assert.rejects(open, e => e.code === 'APP_UNAVAILABLE');
  const port2 = fakePort(); t.connectNative = () => port2;
  const again = t.open();
  port2.emit({ type: 'welcome', id: port2.sent[0].id, lastSeq: 0 });
  assert.equal((await again).type, 'welcome');
  t.close();
});

test('silent host times out instead of hanging the worker', async () => {
  const t = make(fakePort());
  await assert.rejects(t.open(), e => e.code === 'TIMEOUT');
});

test('connectNative throwing (host manifest missing) surfaces as a failure', async () => {
  const t = make(null, { connectNative: () => { throw new Error('Specified native messaging host not found.'); } });
  await assert.rejects(t.open(), /not found/);
});
