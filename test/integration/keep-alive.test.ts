import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserAgent } from "sip.js";
import { realUaFactory } from "../../src/offscreen/sipjs-adapter.js";
import type { UaFactory } from "../../src/offscreen/sip-runtime.js";
import { fakeSdhFactory } from "./fake-sdh.js";
import { FakeWebSocket } from "./fake-websocket.js";
import { CONFIG, makeHarness } from "./harness.js";
import { ackFor, inDialogRequest, isRequest, learnClientTag, notify, serverInvite } from "./sip-fixtures.js";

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

  it("the server stops answering during a call: the phone reconnects and does not end the call", async () => {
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
    await vi.advanceTimersByTimeAsync(30_000); // at least one keep-alive is answered
    expect(h.last().callInProgress).toBe(true);

    first.dead = true;
    const before = h.statuses.length;
    await vi.advanceTimersByTimeAsync(RECONNECTED_MS);

    const second = FakeWebSocket.latest();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(h.last()).toMatchObject({ phase: "ready", reconnecting: false, callInProgress: true });
    expect(h.statuses.slice(before).every((s) => s.callInProgress)).toBe(true);
    expect([...first.sent, ...second.sent].some((m) => isRequest(m, "BYE"))).toBe(false);

    // The call is still there for the other side: its BYE over the new connection ends it.
    second.deliver(inDialogRequest(dialog, "BYE"));
    await vi.waitFor(() => expect(h.last().callInProgress).toBe(false));
    expect(second.sent.some((m) => m.startsWith("SIP/2.0 200") && /^CSeq: \d+ BYE/m.test(m))).toBe(true);
  });
});
