// Communication abstraction. The tracker/dispatcher only know this contract; swapping Native Messaging for
// (say) a localhost channel means writing one more class that implements it.
//
//   open()          -> {lastSeq}   handshake; idempotent; rejects when the app is unreachable
//   send(batch)     -> {ackedSeq}  batch = {instanceId, baseSeq, events[]}; ackedSeq = highest contiguous seq stored
//   close()                        release the channel (safe to call anytime)
//
// Delivery semantics: at-least-once from the extension; the receiver de-duplicates on (instanceId, seq).

export const PROTOCOL_VERSION = 1;
export const DEFAULT_HOST_NAME = 'com.nivora.pulse.monitor';

export class TransportError extends Error {
  constructor(code, message) { super(message); this.name = 'TransportError'; this.code = code; }
}

export class NativeMessagingTransport {
  #port = null;
  #welcome = null;
  #pending = new Map();
  #nextId = 1;
  #idleTimer = null;

  /**
   * @param {object} o
   * @param {() => object} o.hello  extra fields for the hello message ({instanceId, browser, extensionVersion})
   */
  constructor({
    hostName = DEFAULT_HOST_NAME,
    hello,
    connectNative = name => chrome.runtime.connectNative(name),
    lastError = () => globalThis.chrome?.runtime?.lastError,
    requestTimeoutMs = 5000,
    idleCloseMs = 10_000,
  } = {}) {
    this.hostName = hostName;
    this.hello = hello;
    this.connectNative = connectNative;
    this.lastError = lastError;
    this.requestTimeoutMs = requestTimeoutMs;
    this.idleCloseMs = idleCloseMs;
  }

  async open() {
    if (this.#port && this.#welcome) return this.#welcome;
    this.close();
    this.#connect();
    const reply = await this.#request({ type: 'hello', protocol: PROTOCOL_VERSION, ...this.hello() });
    if (reply.type !== 'welcome') throw new TransportError('BAD_REPLY', `Unexpected reply "${reply.type}" to hello`);
    this.#welcome = reply;
    return reply;
  }

  async send(batch) {
    await this.open();
    const reply = await this.#request({ type: 'batch', ...batch });
    if (reply.type !== 'ack') throw new TransportError('BAD_REPLY', `Unexpected reply "${reply.type}" to batch`);
    return reply;
  }

  close() {
    clearTimeout(this.#idleTimer);
    const port = this.#port;
    this.#port = null;
    this.#welcome = null;
    this.#failAll(new TransportError('CLOSED', 'Connection closed'));
    try { port?.disconnect(); } catch { /* already gone */ }
  }

  #connect() {
    const port = this.connectNative(this.hostName);
    this.#port = port;
    port.onMessage.addListener(msg => this.#onMessage(msg));
    port.onDisconnect.addListener(() => {
      // Reading lastError acknowledges it (otherwise Chrome logs "Unchecked runtime.lastError").
      const message = this.lastError()?.message ?? 'Native host disconnected';
      if (this.#port === port) { this.#port = null; this.#welcome = null; }
      this.#failAll(new TransportError('APP_UNAVAILABLE', message));
    });
  }

  #request(msg) {
    return new Promise((resolve, reject) => {
      const port = this.#port;
      if (!port) return reject(new TransportError('APP_UNAVAILABLE', 'Not connected'));
      const id = String(this.#nextId++);
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new TransportError('TIMEOUT', 'The Nivora Pulse app did not answer in time'));
        this.close();
      }, this.requestTimeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      clearTimeout(this.#idleTimer);
      try { port.postMessage({ ...msg, id }); } catch (e) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new TransportError('APP_UNAVAILABLE', String(e?.message ?? e)));
      }
    });
  }

  #onMessage(msg) {
    const p = this.#pending.get(String(msg?.id));
    if (!p) return;
    clearTimeout(p.timer);
    this.#pending.delete(String(msg.id));
    if (msg.type === 'error') p.reject(new TransportError(msg.code ?? 'ERROR', msg.message ?? 'Receiver error'));
    else p.resolve(msg);
    // Do not hold the native host process (and the worker) open longer than needed.
    if (this.#pending.size === 0) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = setTimeout(() => this.close(), this.idleCloseMs);
    }
  }

  #failAll(error) {
    for (const [id, p] of this.#pending) { clearTimeout(p.timer); p.reject(error); this.#pending.delete(id); }
  }
}
