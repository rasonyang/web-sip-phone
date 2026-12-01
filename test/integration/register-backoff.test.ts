import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockTransport } from "./mock-transport.js";
import { header, isRequest, replyTo } from "./sip-fixtures.js";
import { CONFIG, makeHarness } from "./harness.js";

vi.mock("../../src/offscreen/media.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeMicPermission: () => Promise.resolve("granted" as const)
}));

const CHALLENGE = `WWW-Authenticate: Digest realm="voice.example.com", nonce="abc123", algorithm=MD5, qop="auth"`;

type Answer = { status: number; reason: string; headers?: string[] };

/**
 * A registrar behind the mock transport. A REGISTER with no Authorization header gets the
 * 401 challenge SIP.js answers by itself; one that carries credentials gets `answer()`.
 * Every credentialed REGISTER is logged with its time, which is what the lockout counts.
 */
function registrar(answer: (n: number) => Answer | "ok") {
  const attempts: number[] = [];
  const original = MockTransport.prototype.send;
  vi.spyOn(MockTransport.prototype, "send").mockImplementation(function (this: MockTransport, message: string) {
    const result = original.call(this, message);
    if (isRequest(message, "REGISTER")) {
      queueMicrotask(() => {
        if (/expires=0\b/i.test(message)) {
          this.deliver(replyTo(message, 200, "OK")); // an unregister, from a stop()
          return;
        }
        if (!/^Authorization:/im.test(message)) {
          this.deliver(replyTo(message, 401, "Unauthorized", { extraHeaders: [CHALLENGE] }));
          return;
        }
        attempts.push(Date.now());
        const a = answer(attempts.length);
        this.deliver(
          a === "ok"
            ? replyTo(message, 200, "OK", { extraHeaders: [`Contact: ${header(message, "Contact").replace(/;expires=\d+/i, "")};expires=100`] })
            : replyTo(message, a.status, a.reason, { extraHeaders: a.headers })
        );
      });
    }
    return result;
  });
  return attempts;
}

beforeEach(() => {
  MockTransport.instances = [];
  MockTransport.failConnects = 0;
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const FORBIDDEN: Answer = { status: 403, reason: "Forbidden" };

describe("a credential the registrar refuses (real SIP.js stack)", () => {
  it("1. at most 4 REGISTERs in the first ten minutes, and at most one per ten minutes after", async () => {
    const attempts = registrar(() => FORBIDDEN);
    const h = makeHarness();
    const t0 = Date.now();
    await h.runtime.start(CONFIG);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(attempts.filter((t) => t - t0 <= 600_000)).toHaveLength(4);
    expect(h.last().lastError).toMatchObject({ failure: "CREDENTIAL_REJECTED", sipStatus: 403 });
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(attempts.filter((t) => t - t0 > 600_000 && t - t0 <= 1200_000)).toHaveLength(1);
    expect(attempts.filter((t) => t - t0 > 1200_000 && t - t0 <= 1800_000)).toHaveLength(1);
  });

  it("1b. clicking Retry now every few seconds still stays within 6 in ten minutes", async () => {
    const attempts = registrar(() => FORBIDDEN);
    const h = makeHarness();
    const t0 = Date.now();
    await h.runtime.start(CONFIG);
    for (let i = 0; i < 120; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      h.runtime.retry();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts.filter((t) => t - t0 <= 600_000)).toHaveLength(6);
  });

  it("2. a new credential the registrar accepts registers on its first attempt, ladder reset", async () => {
    const attempts = registrar((n) => (n <= 2 ? FORBIDDEN : "ok"));
    const h = makeHarness();
    await h.runtime.start(CONFIG);
    await vi.advanceTimersByTimeAsync(40_000); // rejected twice, now waiting 2 min
    expect(attempts).toHaveLength(2);
    h.runtime.resync();
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toHaveLength(2); // still gated

    // The page provisions a fresh credential: a different config, so nothing is held back.
    const before = attempts.length;
    await h.runtime.start({ ...CONFIG, password: "fresh" });
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts.length).toBe(before + 1);
    expect(h.last().phase).toBe("ready");
    expect(h.last().errors).not.toContain("REGISTRATION_FAILED");
    expect(h.last().reconnect).toBeNull();
  });

  it("3. a 503 with Retry-After: 120 gets no REGISTER for 120 s, even with retry() and resync()", async () => {
    // 503 is final for the unauthenticated REGISTER too, so answer it before the challenge.
    const sent: number[] = [];
    const original = MockTransport.prototype.send;
    vi.spyOn(MockTransport.prototype, "send").mockImplementation(function (this: MockTransport, message: string) {
      const result = original.call(this, message);
      if (isRequest(message, "REGISTER")) {
        sent.push(Date.now());
        queueMicrotask(() => this.deliver(replyTo(message, 503, "Service Unavailable", { extraHeaders: ["Retry-After: 120"] })));
      }
      return result;
    });
    const h = makeHarness();
    const t0 = Date.now();
    await h.runtime.start(CONFIG);
    expect(sent).toHaveLength(1);
    expect(h.last().lastError).toMatchObject({ failure: "SERVER_REFUSED", sipStatus: 503 });
    expect(h.last().reconnect?.nextAttemptAt).toBe(t0 + 120_000);
    for (const at of [10_000, 30_000, 50_000, 70_000, 90_000, 110_000]) {
      await vi.advanceTimersByTimeAsync(at - (Date.now() - t0));
      h.runtime.retry();
      if (at === 50_000) h.runtime.resync();
    }
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent).toHaveLength(2);
    expect(sent[1] - t0).toBe(120_000);
  });

  it("4. a refresh answered 403 takes the phone out of READY at once and onto the ladder", async () => {
    const attempts = registrar((n) => (n === 1 ? "ok" : FORBIDDEN));
    const h = makeHarness();
    await h.runtime.start(CONFIG);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.last().phase).toBe("ready");
    const first = attempts[0];
    // SIP.js refreshes at 99 % of the 100 s the registrar granted, with no delegate of its own.
    await vi.advanceTimersByTimeAsync(99_000 + 10);
    expect(attempts).toHaveLength(2);
    expect(h.last().phase).toBe("registering");
    expect(h.last().link.registration).toBe("down");
    expect(h.last().errors).toContain("REGISTRATION_FAILED");
    expect(h.last().registrationExpiresAt).toBeNull();
    expect(h.last().lastError).toMatchObject({ failure: "CREDENTIAL_REJECTED", sipStatus: 403 });
    expect(h.last().reconnect?.nextAttemptAt).toBe(attempts[1] + 30_000);
    expect(attempts[1] - first).toBe(99_000);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(attempts).toHaveLength(3);
  });

  it("4b. an accepted refresh keeps the phone registered and moves the expiry", async () => {
    const attempts = registrar(() => "ok");
    const h = makeHarness();
    await h.runtime.start(CONFIG);
    await vi.advanceTimersByTimeAsync(99_000 + 10);
    expect(attempts).toHaveLength(2);
    expect(h.last().phase).toBe("ready");
    expect(h.last().registrationExpiresAt).toBe(Date.now() + 100_000 - 10);
  });
});
