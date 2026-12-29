import { header, isRequest, replyTo } from "./sip-fixtures.js";

/**
 * In-memory WebSocket with a small SIP server behind it, for tests that need the real SIP.js
 * transport. The server accepts every REGISTER, and answers a keep-alive if `answersKeepAlive`.
 */
export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static answersKeepAlive = true;
  static latest(): FakeWebSocket {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  }
  static reset(): void {
    FakeWebSocket.instances = [];
    FakeWebSocket.answersKeepAlive = true;
  }

  binaryType = "blob";
  /** SIP messages of the client; keep-alives are only counted. */
  sent: string[] = [];
  keepAlives = 0;
  /** The connection is dead: sends still succeed, nothing arrives, and no `close` event is fired. */
  dead = false;
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor() {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.emit("open", {}));
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    if (data === "\r\n\r\n") {
      this.keepAlives++;
      if (FakeWebSocket.answersKeepAlive) {
        this.deliver("\r\n");
      }
      return;
    }
    this.sent.push(data);
    if (isRequest(data, "REGISTER")) {
      this.deliver(replyTo(data, 200, "OK", { extraHeaders: [`Contact: ${header(data, "Contact")};expires=600`] }));
    }
  }

  close(): void {
    // The closing handshake of a dead connection gets no answer either.
    queueMicrotask(() => this.emit("close", { code: 1000 }));
  }

  /** Server → client. */
  deliver(data: string): void {
    queueMicrotask(() => this.emit("message", { data }));
  }

  private emit(type: string, event: unknown): void {
    if (this.dead) {
      return;
    }
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}
