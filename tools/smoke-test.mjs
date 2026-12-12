// End-to-end smoke test: real NativeHost.exe <-> real Receiver.exe <-> SQLite, using Chrome's stdio framing.
// usage: node tools/smoke-test.mjs <Receiver.exe> <NativeHost.exe>            (development mode: private pipe, same-user receiver)
//        node tools/smoke-test.mjs --layout <dir>                              (installed layout: <dir>\host + <dir>\receiver, production
//                                                                               host, service-style ACL pipe, default pipe name, squatter check)
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const layout = process.argv[2] === '--layout';
const [receiverExe, hostExe] = layout
  ? [join(process.argv[3], 'receiver', 'NivoraPulse.Receiver.exe'), join(process.argv[3], 'host', 'NivoraPulse.NativeHost.exe')]
  : process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), 'pulse-smoke-'));
const pipe = layout ? 'NivoraPulse.Monitor.v1' : 'pulse-smoke-' + Date.now();
const db = join(dir, 'pulse.db');
const ID = 'afcdfhjmmcmkkdhcdlfmbbffiolkgeke';
const env = { ...process.env };
if (layout) delete env.NIVORA_PULSE_PIPE; else env.NIVORA_PULSE_PIPE = pipe;
const mySid = execFileSync((process.env.SystemRoot ?? 'C:\\Windows') + '\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh']).toString().trim().split('","')[1].replace(/"/g, '');
const receiverArgs = () => ['--db', db, '--allow-extension', ID, ...(layout ? ['--allow-user', mySid] : ['--pipe', pipe])];

function startHost(origin = `chrome-extension://${ID}/`) {
  const p = spawn(hostExe, [origin], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = Buffer.alloc(0); const waiters = [];
  p.stdout.on('data', d => { buf = Buffer.concat([buf, d]); pump(); });
  p.stderr.on('data', () => {});
  function pump() {
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0) && waiters.length) {
      const n = buf.readUInt32LE(0); const msg = JSON.parse(buf.subarray(4, 4 + n).toString()); buf = buf.subarray(4 + n); waiters.shift()(msg);
    }
  }
  return {
    request(obj) {
      const body = Buffer.from(JSON.stringify(obj)); const head = Buffer.alloc(4); head.writeUInt32LE(body.length);
      const reply = new Promise((res, rej) => { waiters.push(res); setTimeout(() => rej(new Error('timeout')), 8000); });
      p.stdin.write(Buffer.concat([head, body])); return reply;
    },
    close() { p.stdin.end(); },
  };
}

const evt = (seq, extra = {}) => ({ schemaVersion: 1, eventId: 'smoke-' + seq, instanceId: 'smoke-instance-0001', seq, eventType: 'TAB_DEACTIVATED', browser: 'Chrome',
  domain: 'github.com', url: null, timestamp: new Date().toISOString(), tabId: 1, windowId: 1, sessionId: 's', durationMs: 5000, previousDomain: null,
  previousUrl: null, reason: 'smoke', dataQuality: 'OBSERVED', incognito: false, ...extra });

let receiver; let skipRest = false;
try {
  // 1) receiver NOT running => host answers APP_UNAVAILABLE (extension would buffer)
  let host = startHost();
  let r = await host.request({ type: 'hello', id: '1', instanceId: 'smoke-instance-0001' });
  assert.equal(r.type, 'error'); assert.equal(r.code, 'APP_UNAVAILABLE'); assert.equal(r.id, '1');
  host.close();
  console.log('ok  app down -> APP_UNAVAILABLE');

  if (layout) {
    // 1b) a foreign process squats on the pipe name => the production host must refuse to hand it any data
    const squatter = net.createServer(sock => { sock.on('data', () => {}); sock.on('error', () => {}); });
    await new Promise(res => squatter.listen('\\\\.\\pipe\\' + pipe, res));
    host = startHost();
    r = await host.request({ type: 'hello', id: '1b', instanceId: 'smoke-instance-0001' });
    assert.equal(r.type, 'error'); assert.equal(r.code, 'FORBIDDEN'); assert.match(r.message, /service is not installed|not served by the installed/);
    host.close(); await new Promise(res => squatter.close(res));
    console.log('ok  pipe squatter (node.exe) -> host refuses (FORBIDDEN)');
    // 1c) the real receiver run as a console app is not the registered service => the production host must refuse it too.
    // (A genuine service run needs an elevated install; this proves the check fails closed. The relay itself is covered in dev mode.)
    receiver = spawn(receiverExe, receiverArgs(), { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise(res => receiver.stdout.on('data', d => String(d).includes('listening') && res()));
    host = startHost();
    r = await host.request({ type: 'hello', id: '1c', instanceId: 'smoke-instance-0001' });
    assert.equal(r.type, 'error'); assert.equal(r.code, 'FORBIDDEN');
    host.close(); receiver.kill(); receiver = undefined;
    console.log('ok  console receiver (not the service) -> host refuses (FORBIDDEN)');
    console.log('SMOKE TEST PASSED (layout)');
    process.exitCode = 0; skipRest = true;
  }
  if (!skipRest) {

  // 2) receiver up
  receiver = spawn(receiverExe, receiverArgs(), { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise(res => receiver.stdout.on('data', d => String(d).includes('listening') && res()));

  host = startHost();
  r = await host.request({ type: 'hello', id: '2', protocol: 1, instanceId: 'smoke-instance-0001', browser: 'Chrome', extensionVersion: '0.1.0' });
  assert.equal(r.type, 'welcome'); assert.equal(r.lastSeq, 0);
  r = await host.request({ type: 'batch', id: '3', instanceId: 'smoke-instance-0001', baseSeq: 1, events: [evt(1), evt(2, { url: 'https://x.com/p?secret=1#f' })] });
  assert.equal(r.ackedSeq, 2); assert.equal(r.accepted, 2);
  r = await host.request({ type: 'batch', id: '4', instanceId: 'smoke-instance-0001', baseSeq: 1, events: [evt(1), evt(2), evt(3)] });
  assert.equal(r.ackedSeq, 3); assert.equal(r.duplicates, 2); assert.equal(r.accepted, 1);
  console.log('ok  hello / batch / dedupe over real stdio + named pipe');
  host.close();

  // 3) wrong extension origin is refused
  const evil = startHost('chrome-extension://evilevilevilevilevilevilevilevil/');
  r = await evil.request({ type: 'hello', id: '5', instanceId: 'smoke-instance-0001' });
  assert.equal(r.type, 'error'); assert.equal(r.code, 'FORBIDDEN');
  evil.close();
  console.log('ok  unlisted extension origin -> FORBIDDEN');

  // 4) receiver restart keeps state (SQLite)
  receiver.kill(); await new Promise(res => receiver.on('exit', res));
  receiver = spawn(receiverExe, receiverArgs(), { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise(res => receiver.stdout.on('data', d => String(d).includes('listening') && res()));
  host = startHost();
  r = await host.request({ type: 'hello', id: '6', instanceId: 'smoke-instance-0001' });
  assert.equal(r.lastSeq, 3);
  host.close();
  console.log('ok  receiver restart: lastSeq persisted =', r.lastSeq);
  console.log('SMOKE TEST PASSED');
  }
} finally {
  receiver?.kill();
  await new Promise(r => setTimeout(r, 300));
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
