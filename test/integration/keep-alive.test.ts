import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserAgent } from "sip.js";
import { realUaFactory } from "../../src/offscreen/sipjs-adapter.js";
import type { UaFactory } from "../../src/offscreen/sip-runtime.js";
import { fakeSdhFactory } from "./fake-sdh.js";
import { FakeWebSocket } from "./fake-websocket.js";
import { CONFIG, makeHarness } from "./harness.js";
import { ackFor, cancel, inDialogRequest, isRequest, learnClientTag, notify, serverInvite } from "./sip-fixtures.js";

vi.mock("../../src/offscreen/media.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeMicPermission: () => Promise.resolve("granted" as const)
}));

// The phone's own factory with the real SIP.js transport, so that its keep-alive settings are
// tested too. Only WebRTC, which Node does not have, is replaced.
const factory: UaFactory = {
  create(config, delegate) {
    const created = realUaFactory.create(config, delegate);
    const { configuration } = created.ua as unknown as UserAgent;
    (configuration as { sessionDescriptionHandlerFactory: unknown }).sessionDescriptionHandlerFactory = fakeSdhFactory;
    return created;
  }
};

/** Longest time from a connection's death to its detection: one interval (20 s) and the wait for the answer (10 s). */
const DETECTED_MS = 30_000;
/** On top of it the first step of the reconnect ladder, 1 s plus at most 30 % jitter. */
const RECONNECTED_MS = DETECTED_MS + 1_500;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  FakeWebSocket.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function registered() {
  const h = makeHarness(factory);
  await h.runtime.start(CONFIG);
  await vi.waitFor(() => expect(h.last().phase).toBe("ready"));
  return h;
}

const registers = (ws: FakeWebSocket): number => ws.sent.filter((m) => isRequest(m, "REGISTER")).length;

describe("keep-alive over the real SIP.js transport", () => {
  it("the server stops answering: the phone reports it, reconnects and registers again", async () => {
    const h = await registered();
    const first = FakeWebSocket.latest();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.keepAlives).toBeGreaterThanOrEqual(3);
    expect(FakeWebSocket.instances).toHaveLength(1);

    first.dead = true;
    const before = h.statuses.length;
    await vi.advanceTimersByTimeAsync(RECONNECTED_MS);

    const since = h.statuses.slice(before);
    expect(since[0]).toMatchObject({ reconnecting: true, link: { registration: "down", websocket: "connecting" } });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(registers(FakeWebSocket.latest())).toBe(1);
    expect(h.last()).toMatchObject({ phase: "ready", reconnecting: false, errors: [], link: { registration: "up" } });
  });

  it("the server never answers a keep-alive: the phone stays registered", async () => {
    FakeWebSocket.answersKeepAlive = false;
    const h = await registered();
    const before = h.statuses.length;
    await vi.advanceTimersByTimeAsync(300_000);

    expect(FakeWebSocket.latest().keepAlives).toBeGreaterThanOrEqual(10);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(h.statuses.slice(before).some((s) => s.reconnecting || s.phase !== "ready")).toBe(false);
    expect(h.last()).toMatchObject({ phase: "ready", reconnecting: false });
  });

  it("a transport that resync() has replaced does not take the new one down", async () => {
    const h = await registered();
    const first = FakeWebSocket.latest();
    await vi.advanceTimersByTimeAsync(30_000);
    first.dead = true;
    h.runtime.resync();
    await vi.advanceTimersByTimeAsync(100);
    expect(h.last()).toMatchObject({ phase: "ready", reconnecting: false });

    const before = h.statuses.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.statuses.slice(before).some((s) => s.reconnecting || s.phase !== "ready")).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(registers(FakeWebSocket.latest())).toBe(1);
  });
});

/** An answered call on a connection on which at least one keep-alive has been answered. */
async function inCall() {
  const h = await registered();
  const first = FakeWebSocket.latest();
  const response = (start: string): Promise<string> =>
    vi.waitFor(() => {
      const found = first.sent.find((m) => m.startsWith(start) && /^CSeq: \d+ INVITE/m.test(m));
      expect(found).toBeDefined();
      return found!;
    });
  const { raw, dialog } = serverInvite({ user: "1001", domain: "voice.example.com" });
  first.deliver(raw);
  learnClientTag(await response("SIP/2.0 180"), dialog);
  first.deliver(notify(dialog, "talk"));
  first.deliver(ackFor(await response("SIP/2.0 200"), dialog));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.last().callInProgress).toBe(true);
  return { h, dialog, first };
}

const count = (method: string): number =>
  FakeWebSocket.instances.flatMap((ws) => ws.sent).filter((m) => isRequest(m, method)).length;

async function expectNextInviteRings(): Promise<void> {
  const ws = FakeWebSocket.latest();
  const { raw, dialog } = serverInvite({ user: "1001", domain: "voice.example.com" });
  ws.deliver(raw);
  await vi.waitFor(() => {
    const answer = ws.sent.find((m) => /^SIP\/2\.0 (180|4)/.test(m) && m.includes(dialog.callId));
    expect(answer).toMatch(/^SIP\/2\.0 180/);
  });
}

describe("the connection dies during a call", () => {
  it("control: a call whose connection lives is never checked", async () => {
    const { h } = await inCall();
    h.runtime.checkCall();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(count("UPDATE")).toBe(0);
    expect(h.last().callInProgress).toBe(true);
  });

  it("the other side hangs up after the reconnect and its BYE is lost: the next check ends the call", async () => {
    const { h, first } = await inCall();
    first.dead = true;
    await vi.advanceTimersByTimeAsync(RECONNECTED_MS);
    h.runtime.checkCall(); // the heartbeat
    await vi.advanceTimersByTimeAsync(1_000);
    expect(count("UPDATE")).toBe(2);
    expect(h.last().callInProgress).toBe(true);

    FakeWebSocket.updateStatus = 481;
    h.runtime.checkCall();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.last().callInProgress).toBe(false);
    await expectNextInviteRings();
    const checks = count("UPDATE");
    h.runtime.checkCall(); // the next call has not outlived a connection
    expect(count("UPDATE")).toBe(checks);
  });

  it("the other side still has the call: the phone reconnects and does not end it", async () => {
    const { h, dialog, first } = await inCall();
    first.dead = true;
    const before = h.statuses.length;
    await vi.advanceTimersByTimeAsync(RECONNECTED_MS + 60_000);

    const second = FakeWebSocket.latest();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(h.last()).toMatchObject({ phase: "ready", reconnecting: false, callInProgress: true });
    expect(h.statuses.slice(before).every((s) => s.callInProgress)).toBe(true);
    expect(count("UPDATE")).toBe(1);
    expect(count("BYE")).toBe(0);

    // The call is still there for the other side: its BYE over the new connection ends it.
    second.deliver(inDialogRequest(dialog, "BYE"));
    await vi.waitFor(() => expect(h.last().callInProgress).toBe(false));
    expect(second.sent.some((m) => m.startsWith("SIP/2.0 200") && /^CSeq: \d+ BYE/m.test(m))).toBe(true);
  });

  it("the other side hung up meanwhile (481): the call ends and the next INVITE rings", async () => {
    const { h, first } = await inCall();
    first.dead = true; // the BYE is lost with it
    FakeWebSocket.updateStatus = 481;
    await vi.advanceTimersByTimeAsync(RECONNECTED_MS);
    expect(h.last()).toMatchObject({ phase: "ready", callInProgress: false });
    await expectNextInviteRings();
  });

  it("nobody answers for the call (408): it ends and the next INVITE rings", async () => {
    const { h, first } = await inCall();
    first.dead = true;
    FakeWebSocket.updateStatus = null;
    await vi.advanceTimersByTimeAsync(RECONNECTED_MS + 32_000);
    expect(h.last()).toMatchObject({ phase: "ready", callInProgress: false });
    await expectNextInviteRings();
  });

  it("any other refusal says nothing about the call, which stays", async () => {
    const { h, first } = await inCall();
    first.dead = true;
    FakeWebSocket.updateStatus = 501;
    await vi.advanceTimersByTimeAsync(RECONNECTED_MS + 60_000);
    expect(h.last()).toMatchObject({ phase: "ready", callInProgress: true });
  });

  it("the check is lost with a second connection: its timeout does not end the call", async () => {
    const { h, first } = await inCall();
    first.dead = true;
    FakeWebSocket.updateStatus = null;
    while (count("UPDATE") === 0) await vi.advanceTimersByTimeAsync(100);
    const second = FakeWebSocket.latest();
    second.close();
    FakeWebSocket.updateStatus = 200;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(count("UPDATE")).toBe(2);
    expect(h.last()).toMatchObject({ phase: "ready", callInProgress: true });
  });

  // No heartbeat runs in these: whether the INVITE can be answered must not depend on a timer.
  describe("an INVITE while the phone still holds a call that has outlived its connection", () => {
    async function invited(updateStatus: number | null) {
      const { h, dialog: oldCall, first } = await inCall();
      first.dead = true;
      await vi.advanceTimersByTimeAsync(RECONNECTED_MS);
      expect(h.last()).toMatchObject({ phase: "ready", callInProgress: true });
      FakeWebSocket.updateStatus = updateStatus;
      const { raw, dialog } = serverInvite({ user: "1001", domain: "voice.example.com" });
      FakeWebSocket.latest().deliver(raw);
      await vi.advanceTimersByTimeAsync(100);
      const answers = (): string[] =>
        FakeWebSocket.instances
          .flatMap((ws) => ws.sent)
          .filter((m) => m.startsWith("SIP/2.0 ") && m.includes(dialog.callId) && /^CSeq: \d+ INVITE/m.test(m))
          .map((m) => m.slice(8, 11))
          .filter((code) => code >= "200");
      return { h, oldCall, dialog, answers };
    }

    it("rings at once if the other side no longer has that call", async () => {
      const { h, answers } = await invited(481);
      expect(h.ringing()).toBe(true);
      expect(h.last().callInProgress).toBe(true);
      expect(answers()).toEqual([]);
    });

    it("gets 486 if the call goes on, which stays as it is", async () => {
      const { h, answers } = await invited(200);
      expect(answers()).toEqual(["486"]);
      expect(h.ringing()).toBe(false);
      expect(h.last().callInProgress).toBe(true);
      expect(count("BYE")).toBe(0);
    });

    it("is dropped if its caller gives up before the answer; the phone is idle afterwards", async () => {
      const { h, dialog, answers } = await invited(null);
      FakeWebSocket.latest().deliver(cancel(dialog));
      await vi.advanceTimersByTimeAsync(40_000); // the check has timed out
      expect(answers()).toEqual(["487"]);
      expect(h.ringing()).toBe(false);
      expect(h.last().callInProgress).toBe(false);
      await expectNextInviteRings();
    });

    it("rings if the other side ends that call before the answer", async () => {
      const { h, oldCall, answers } = await invited(null);
      expect(answers()).toEqual([]);
      FakeWebSocket.latest().deliver(inDialogRequest(oldCall, "BYE"));
      await vi.advanceTimersByTimeAsync(100);
      expect(h.ringing()).toBe(true);
      expect(answers()).toEqual([]);
    });

    it("gets 480 from stop(), and does not ring during it", async () => {
      const { h, answers } = await invited(null);
      const rung = h.ringtoneCalls.filter((c) => c === "start").length;
      void h.runtime.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(answers()).toEqual(["480"]);
      expect(h.ringtoneCalls.filter((c) => c === "start")).toHaveLength(rung);
    });
  });
});
