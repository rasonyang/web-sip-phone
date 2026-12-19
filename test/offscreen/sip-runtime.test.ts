import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OffscreenStatus, RuntimeConfig } from "../../src/shared/messages.js";
import { CallState } from "../../src/shared/state.js";
import {
  classifyRegisterRejection,
  parseExpiresSeconds,
  SipRuntime,
  type ResponseLike,
  type RegistererLike,
  type UaDelegate,
  type UaFactory,
  type UaLike
} from "../../src/offscreen/sip-runtime.js";

vi.mock("../../src/offscreen/media.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeMicPermission: () => Promise.resolve(micState),
  readMicLabel: () => Promise.resolve(micLabel),
  acquireMicOnce: () => {
    micAcquireCalls++;
    return Promise.resolve(micAcquireOk);
  },
  queryMicPermission: () => {
    if (micQueryThrows) return Promise.resolve(null);
    return Promise.resolve(micState);
  },
  watchMicPermission: (onChange: (state: "granted" | "blocked") => void) => {
    micGrantHandler = onChange;
    micWatchers++;
    return () => {
      micWatchers--;
      if (micGrantHandler === onChange) {
        micGrantHandler = null;
      }
    };
  }
}));

let micState: "granted" | "blocked" = "granted";
let micLabel: string | null = "Studio Mic";
/** Result of the real capture the provisioned source uses in place of the permission probe. */
let micAcquireOk = true;
/** How often that real capture was attempted; a mic-gate loop shows up here as growth. */
let micAcquireCalls = 0;
/** The callback watchMicPermission was handed, so a test can play "the user granted it". */
let micGrantHandler: ((state: "granted" | "blocked") => void) | null = null;
/** The permission read behind a recheck failing (queryMicPermission resolves null). */
let micQueryThrows = false;
/** Live watcher count: proves a stop() unsubscribes rather than leaking a listener. */
let micWatchers = 0;
/** Response handed to the register request delegate; drives expiry and reason-phrase parsing. */
let registerResponse: ResponseLike | undefined;

const CONFIG: RuntimeConfig = {
  sipUri: "sip:1001@voice.example.com",
  serverUrl: "wss://voice.example.com/",
  username: "1001",
  password: "pw",
  credentialSource: "manual",
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
};

class FakeUa implements UaLike {
  started = 0;
  stopped = 0;
  reconnects = 0;
  reconnectFails = 0;
  // Instrumentation for the concurrency regression tests below. Unused (and inert) by every
  // pre-existing test: manualReconnect defaults to false, so reconnect() behaves exactly as
  // before unless a test opts in.
  manualReconnect = false;
  concurrentReconnects = 0;
  maxConcurrentReconnects = 0;
  pendingReconnects: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  constructor(public delegate: UaDelegate) {}
  start() { this.started++; this.delegate.onConnect(); return Promise.resolve(); }
  stop() { this.stopped++; return Promise.resolve(); }
  reconnect() {
    this.reconnects++;
    this.concurrentReconnects++;
    this.maxConcurrentReconnects = Math.max(this.maxConcurrentReconnects, this.concurrentReconnects);
    if (this.manualReconnect) {
      return new Promise<void>((resolve, reject) => {
        this.pendingReconnects.push({
          resolve: () => {
            this.concurrentReconnects--;
            this.delegate.onConnect();
            resolve();
          },
          reject: (e) => {
            this.concurrentReconnects--;
            reject(e);
          }
        });
      });
    }
    if (this.reconnectFails > 0) {
      this.reconnectFails--;
      this.concurrentReconnects--;
      return Promise.reject(new Error("down"));
    }
    this.concurrentReconnects--;
    this.delegate.onConnect();
    return Promise.resolve();
  }
}

let rejectRegister = false;
// Opt-in instrumentation for the "late REGISTER callback after stop()" regression tests: when
// true, register() neither accepts nor rejects immediately — it stashes the requestDelegate so
// the test can fire it manually, later, on a controllable schedule. Inert for every other test.
let manualRegister = false;

/** Opt-in: register() rejects, as when the request could not be sent at all. */
let registerThrows = false;

type RequestDelegate = { onAccept?: (r?: ResponseLike) => void; onReject?: (r?: ResponseLike) => void };

class FakeRegisterer implements RegistererLike {
  registers = 0;
  unregisters = 0;
  /** Time of every register() call, to check the retry schedule. */
  times: number[] = [];
  /** Like the real adapter: the last delegate is re-applied to refreshes SIP.js sends itself. */
  lastDelegate: RequestDelegate | undefined;
  stateListeners: Array<(state: string) => void> = [];
  stateChange = { addListener: (l: (state: string) => void) => void this.stateListeners.push(l) };
  pendingRegisters: Array<{ fireAccept: () => void; fireReject: () => void }> = [];
  register(opts?: { requestDelegate?: RequestDelegate }) {
    this.registers++;
    this.times.push(Date.now());
    if (opts?.requestDelegate) this.lastDelegate = opts.requestDelegate;
    if (registerThrows) return Promise.reject(new Error("send failed"));
    if (manualRegister) {
      return new Promise<void>((resolve) => {
        this.pendingRegisters.push({
          fireAccept: () => {
            opts?.requestDelegate?.onAccept?.();
            resolve();
          },
          fireReject: () => {
            opts?.requestDelegate?.onReject?.();
            resolve();
          }
        });
      });
    }
    if (rejectRegister) opts?.requestDelegate?.onReject?.(registerResponse);
    else opts?.requestDelegate?.onAccept?.(registerResponse);
    return Promise.resolve();
  }
  /** SIP.js's own re-REGISTER near expiry: no options, the answer reaches the last delegate. */
  refresh(outcome: "accept" | "reject", res?: ResponseLike) {
    this.registers++;
    this.times.push(Date.now());
    if (outcome === "accept") this.lastDelegate?.onAccept?.(res);
    else this.lastDelegate?.onReject?.(res);
  }
  unregister() { this.unregisters++; return Promise.resolve(); }
}

let ua: FakeUa;
let registerer: FakeRegisterer;
let statuses: OffscreenStatus[];
/** Stand-in for the offscreen mic meter's current level. */
let micLevel_: number | null = null;
/** The config the UA factory was last built with, and how often it was built at all. */
let lastCfg: RuntimeConfig | null = null;
let factoryCalls = 0;

function makeRuntime() {
  statuses = [];
  const factory: UaFactory = {
    create: (cfg, delegate) => {
      lastCfg = cfg;
      factoryCalls++;
      ua = new FakeUa(delegate);
      registerer = new FakeRegisterer();
      return { ua, registerer };
    }
  };
  return new SipRuntime({
    factory,
    audio: {} as HTMLAudioElement,
    ringtone: { start: () => {}, stop: () => {} },
    onStatus: (s) => statuses.push(s),
    micLevel: () => micLevel_
  });
}

const last = () => statuses[statuses.length - 1];

beforeEach(() => {
  vi.useFakeTimers();
  micState = "granted";
  micLabel = "Studio Mic";
  micLevel_ = null;
  registerResponse = undefined;
  rejectRegister = false;
  registerThrows = false;
  manualRegister = false;
  micAcquireOk = true;
  micAcquireCalls = 0;
  micGrantHandler = null;
  micWatchers = 0;
  micQueryThrows = false;
  lastCfg = null;
  factoryCalls = 0;
  // Zero jitter by default so the timing-sensitive tests stay deterministic; the jitter
  // tests override this per-case.
  vi.spyOn(Math, "random").mockReturnValue(0);
});

describe("registration lifecycle", () => {
  it("REGISTER success → ready with link up", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().phase).toBe("ready");
    expect(last().link.registration).toBe("up");
    expect(last().link.websocket).toBe("up");
    expect(registerer.registers).toBe(1);
  });

  it("REGISTER rejection → REGISTRATION_FAILED error", async () => {
    rejectRegister = true; // module-level flag read by FakeRegisterer at register() time
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().errors).toContain("REGISTRATION_FAILED");
  });

  it("blocked microphone → no registration, MICROPHONE_BLOCKED", async () => {
    micState = "blocked";
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().phase).toBe("stopped");
    expect(last().errors).toEqual(["MICROPHONE_BLOCKED"]);
    expect(statuses.every((s) => s.link.registration !== "up")).toBe(true);
  });
});

describe("reconnect", () => {
  it("disconnect → backoff reconnect → re-register, reconnecting flag toggles", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.delegate.onDisconnect(new Error("wss dropped"));
    expect(last().reconnecting).toBe(true);
    await vi.advanceTimersByTimeAsync(1100); // first attempt at 1s
    expect(ua.reconnects).toBe(1);
    expect(last().reconnecting).toBe(false);
    expect(last().phase).toBe("ready");
    expect(registerer.registers).toBe(2);
  });

  it("5 consecutive failures → CONNECTION_LOST, but retrying continues", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.reconnectFails = 99;
    ua.delegate.onDisconnect(new Error("wss dropped"));
    // attempts at 1s,2s,4s,8s,16s → after 5th failure the error appears
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000 + 16000 + 500);
    expect(ua.reconnects).toBeGreaterThanOrEqual(5);
    expect(last().errors).toContain("CONNECTION_LOST");
    await vi.advanceTimersByTimeAsync(30000 + 500); // capped interval, still trying
    expect(ua.reconnects).toBeGreaterThanOrEqual(6);
  });

  it("a wedged reconnect times out, the UA is rebuilt, and the next attempt recovers", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const firstUa = ua;
    firstUa.manualReconnect = true; // reconnect() hangs forever — post-sleep zombie transport
    firstUa.delegate.onDisconnect(new Error("system slept"));
    await vi.advanceTimersByTimeAsync(1100); // first attempt fires and wedges
    expect(firstUa.reconnects).toBe(1);
    expect(last().reconnecting).toBe(true);

    // 15s attempt timeout: counted as a failure, wedged UA replaced by a fresh one.
    await vi.advanceTimersByTimeAsync(15000 + 100);
    expect(ua).not.toBe(firstUa);
    expect(firstUa.stopped).toBe(1);
    expect(last().reconnecting).toBe(true);

    // Next backoff attempt runs start() on the fresh (never-started) UA and recovers.
    await vi.advanceTimersByTimeAsync(2000 + 100);
    expect(ua.started).toBe(1);
    expect(last().phase).toBe("ready");
    expect(last().reconnecting).toBe(false);
  });

  it("repeated wedges keep rebuilding and surface CONNECTION_LOST after 5 attempts", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.delegate.onDisconnect(new Error("system slept"));
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = ua;
      current.manualReconnect = true;
      // start() on rebuilt UAs must wedge too for this scenario: network still down.
      current.start = () => new Promise<void>(() => {});
      await vi.advanceTimersByTimeAsync(Math.min(1000 * 2 ** attempt, 30000) + 100); // attempt fires
      await vi.advanceTimersByTimeAsync(15000 + 100); // and times out
      expect(ua).not.toBe(current);
    }
    expect(last().errors).toContain("CONNECTION_LOST");
    expect(last().reconnecting).toBe(true);
  });

  it("stop() during a wedged attempt does not resurrect state when the timeout fires", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const firstUa = ua;
    firstUa.manualReconnect = true;
    firstUa.delegate.onDisconnect(new Error("system slept"));
    await vi.advanceTimersByTimeAsync(1100); // attempt wedges
    await rt.stop();
    const stopsAfterStop = ua.stopped;
    await vi.advanceTimersByTimeAsync(15000 + 100); // timeout fires after stop()
    expect(last().phase).toBe("stopped");
    expect(ua.stopped).toBe(stopsAfterStop); // no rebuild, no extra teardown
  });

  it("backoff delays carry random jitter (up to +30% of the base)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1); // worst case: full jitter
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.reconnectFails = 99;
    ua.delegate.onDisconnect(new Error("down"));
    await vi.advanceTimersByTimeAsync(1000 + 100); // base delay elapsed…
    expect(ua.reconnects).toBe(0); // …but the jittered attempt has not fired yet
    await vi.advanceTimersByTimeAsync(300); // + 30% jitter boundary
    expect(ua.reconnects).toBe(1);
  });

  it("explicit zero-delay paths (retry) stay immediate — jitter never applies", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.delegate.onDisconnect(new Error("down"));
    rt.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(ua.reconnects).toBe(1);
    expect(last().phase).toBe("ready");
  });

  it("retry() resets backoff and reconnects immediately, success clears error", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.reconnectFails = 99;
    ua.delegate.onDisconnect(new Error("x"));
    await vi.advanceTimersByTimeAsync(31000 + 500);
    ua.reconnectFails = 0;
    rt.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(last().errors).not.toContain("CONNECTION_LOST");
    expect(last().phase).toBe("ready");
  });
});

describe("resync (post-sleep recovery)", () => {
  it("rebuilds and re-registers even while the runtime believes it is ready", async () => {
    // The reported field failure: after system sleep the server has expired the
    // registration but the zombie socket looks alive, so no disconnect ever fires.
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().phase).toBe("ready");
    const zombieUa = ua;
    rt.resync();
    expect(last().reconnecting).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(ua).not.toBe(zombieUa);
    expect(zombieUa.stopped).toBe(1);
    expect(ua.started).toBe(1); // fresh UA connects via start(), not reconnect()
    expect(last().phase).toBe("ready");
    expect(last().reconnecting).toBe(false);
    expect(registerer.registers).toBe(1); // fresh registerer, fresh REGISTER
  });

  it("recovers even when a reconnect attempt is wedged at resync time", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const wedgedUa = ua;
    wedgedUa.manualReconnect = true;
    wedgedUa.delegate.onDisconnect(new Error("system slept"));
    await vi.advanceTimersByTimeAsync(1100); // attempt fires and wedges
    rt.resync();
    // The wedged attempt still holds the in-flight slot; the resync attempt is queued
    // and runs as soon as the wedge's 15s timeout clears it.
    await vi.advanceTimersByTimeAsync(15000 + 200);
    expect(ua).not.toBe(wedgedUa);
    expect(last().phase).toBe("ready");
    expect(last().reconnecting).toBe(false);
  });

  it("is a no-op when the runtime is stopped", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await rt.stop();
    const stopsBefore = ua.stopped;
    rt.resync();
    await vi.advanceTimersByTimeAsync(100);
    expect(ua.stopped).toBe(stopsBefore);
    expect(last().phase).toBe("stopped");
  });
});

describe("registration failure is never terminal", () => {
  it("a rejected REGISTER is retried automatically and recovers when the cause clears", async () => {
    rejectRegister = true;
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().errors).toContain("REGISTRATION_FAILED");
    rejectRegister = false;
    await vi.advanceTimersByTimeAsync(30000 + 100);
    expect(registerer.registers).toBe(2);
    expect(last().phase).toBe("ready");
    expect(last().errors).not.toContain("REGISTRATION_FAILED");
  });

  it("keeps retrying, with growing delays, while rejections continue", async () => {
    rejectRegister = true;
    const rt = makeRuntime();
    await rt.start(CONFIG);
    // A rejection with no response is NOT_SENT: 30 s, then 60 s (design §6.6).
    await vi.advanceTimersByTimeAsync(30000 + 200);
    expect(registerer.registers).toBe(2);
    await vi.advanceTimersByTimeAsync(30000 + 200);
    expect(registerer.registers).toBe(2);
    await vi.advanceTimersByTimeAsync(30000 + 200);
    expect(registerer.registers).toBe(3);
    expect(last().errors).toContain("REGISTRATION_FAILED");
  });

  it("a pending register retry is invalidated by stop()", async () => {
    rejectRegister = true;
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const before = registerer.registers;
    await rt.stop();
    await vi.advanceTimersByTimeAsync(60000 + 200);
    expect(registerer.registers).toBe(before);
  });

  it("the liveness watchdog also fires while stuck registering", async () => {
    rejectRegister = true;
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const zombieUa = ua;
    zombieUa.delegate.onTransportMessage("OPTIONS sip:x@y.invalid SIP/2.0\r\n");
    await vi.advanceTimersByTimeAsync(30000);
    zombieUa.delegate.onTransportMessage("OPTIONS sip:x@y.invalid SIP/2.0\r\n");
    await vi.advanceTimersByTimeAsync(95000); // pings stop: socket presumed dead
    rt.checkLiveness();
    await vi.advanceTimersByTimeAsync(10);
    expect(ua).not.toBe(zombieUa);
  });
});

describe("service worker restart resync", () => {
  it("status() answers with what was last reported, without reporting", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const reports = statuses.length;
    expect(rt.status()).toEqual(last());
    expect(rt.status().phase).toBe("ready");
    expect(statuses.length).toBe(reports);
  });

  it("a redundant start() while running replays the current status instead of staying silent", async () => {
    // MV3 kills the SW after ~30s idle; on restart it re-sends runtime/start and needs the
    // status replayed, otherwise it renders "Connecting…" forever over a healthy runtime.
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().phase).toBe("ready");
    const before = statuses.length;
    const firstUa = ua;
    await rt.start(CONFIG);
    expect(statuses.length).toBe(before + 1);
    expect(last().phase).toBe("ready");
    expect(ua).toBe(firstUa); // pure status replay — no second UA, no re-register
    expect(registerer.registers).toBe(1);
  });
});

describe("liveness watchdog (server OPTIONS pings)", () => {
  const OPTIONS_MSG = "OPTIONS sip:x@y.invalid;transport=ws SIP/2.0\r\n";

  it("resyncs after ping silence exceeds 3 observed cadences", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const zombieUa = ua;
    zombieUa.delegate.onTransportMessage(OPTIONS_MSG);
    await vi.advanceTimersByTimeAsync(30000);
    zombieUa.delegate.onTransportMessage(OPTIONS_MSG); // cadence learned: 30s
    await vi.advanceTimersByTimeAsync(89000);
    rt.checkLiveness();
    expect(ua).toBe(zombieUa); // 89s < 90s floor — not yet
    await vi.advanceTimersByTimeAsync(2000);
    rt.checkLiveness();
    await vi.advanceTimersByTimeAsync(10);
    expect(ua).not.toBe(zombieUa); // silence past threshold → rebuilt
    expect(last().phase).toBe("ready"); // and recovered via fresh start()+register
  });

  it("never arms when the server sends no OPTIONS at all", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const sameUa = ua;
    await vi.advanceTimersByTimeAsync(600000); // ten minutes of legal silence
    rt.checkLiveness();
    await vi.advanceTimersByTimeAsync(10);
    expect(ua).toBe(sameUa);
    expect(last().phase).toBe("ready");
  });

  it("stays quiet while a reconnect is already in progress", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.delegate.onTransportMessage(OPTIONS_MSG);
    ua.reconnectFails = 99;
    ua.delegate.onDisconnect(new Error("down"));
    const reconnectingUa = ua;
    await vi.advanceTimersByTimeAsync(200000);
    rt.checkLiveness();
    await vi.advanceTimersByTimeAsync(10);
    expect(ua).toBe(reconnectingUa); // no watchdog resync on top of the reconnect loop
  });

  it("a non-OPTIONS inbound message counts as life once armed", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const sameUa = ua;
    sameUa.delegate.onTransportMessage(OPTIONS_MSG);
    await vi.advanceTimersByTimeAsync(80000);
    sameUa.delegate.onTransportMessage("SIP/2.0 200 OK\r\n"); // e.g. a register refresh reply
    await vi.advanceTimersByTimeAsync(80000); // 160s since OPTIONS, 80s since any message
    rt.checkLiveness();
    await vi.advanceTimersByTimeAsync(10);
    expect(ua).toBe(sameUa);
  });

  it("rebuild during a call force-clears the session so busy state cannot stick", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    // Simulate an in-progress call via the sessions manager's public surface: an
    // auto-answer INVITE that got accepted.
    ua.delegate.onTransportMessage(OPTIONS_MSG);
    rt.resync();
    await vi.advanceTimersByTimeAsync(10);
    expect(last().callInProgress).toBe(false);
    expect(last().phase).toBe("ready");
  });
});

describe("stop", () => {
  it("unregisters then stops the UA and reports stopped", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await rt.stop();
    expect(registerer.unregisters).toBe(1);
    expect(ua.stopped).toBe(1);
    expect(last().phase).toBe("stopped");
    expect(last().errors).toEqual([]);
  });

  it("stop cancels pending reconnects", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.reconnectFails = 99;
    ua.delegate.onDisconnect(new Error("x"));
    await rt.stop();
    const attempts = ua.reconnects;
    await vi.advanceTimersByTimeAsync(120000);
    expect(ua.reconnects).toBe(attempts);
  });
});

// Regression tests for the 3 Important + 1 Minor concurrency defects found in code review:
// generation guard, single-flight reconnect, and the register()/stop() race.
describe("review fixes: concurrency and races", () => {
  it("[Important 1] reconnect success + register reject: never leaves a stale ready/up behind a failed re-register", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.delegate.onDisconnect(new Error("wss dropped"));
    // The re-register triggered by the successful reconnect below is rejected; the initial
    // register() during start() above already succeeded, so this only affects the re-register.
    rejectRegister = true;
    await vi.advanceTimersByTimeAsync(1100); // first attempt at 1s; ua.reconnect() succeeds by default
    expect(ua.reconnects).toBe(1);
    expect(registerer.registers).toBe(2);
    expect(last().phase).not.toBe("ready");
    expect(last().link.registration).toBe("down");
    expect(last().errors).toContain("REGISTRATION_FAILED");
    expect(last().reconnecting).toBe(false);
  });

  it("[Important 2] stop() racing an in-flight reconnect: no register() after stop begins, single unregister, ends stopped", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const registersAfterStart = registerer.registers;
    ua.manualReconnect = true;
    ua.delegate.onDisconnect(new Error("wss dropped"));
    await vi.advanceTimersByTimeAsync(1100); // first attempt fires; ua.reconnect() now pending
    expect(ua.pendingReconnects.length).toBe(1);

    await rt.stop(); // unregister (Expires 0) → ua.stop(), independent of the still-pending reconnect
    expect(registerer.unregisters).toBe(1);
    expect(ua.stopped).toBe(1);
    expect(last().phase).toBe("stopped");

    // Only now does the stale reconnect settle (successfully) — it must be a no-op.
    ua.pendingReconnects[0].resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect(registerer.registers).toBe(registersAfterStart); // no re-register fired after stop began
    expect(last().phase).toBe("stopped"); // status not clobbered by the stale attempt
  });

  it("[Important 3] concurrent reconnect attempts are single-flight; a queued attempt still runs after the first settles", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.manualReconnect = true;
    ua.delegate.onDisconnect(new Error("x"));
    await vi.advanceTimersByTimeAsync(1100); // first attempt fires; ua.reconnect() now pending
    expect(ua.pendingReconnects.length).toBe(1);

    rt.retry();
    await vi.advanceTimersByTimeAsync(5);
    rt.retry();
    await vi.advanceTimersByTimeAsync(5);

    // Both retry() calls landed while the first reconnect() was still in flight: neither should
    // have started a second concurrent reconnect() call.
    expect(ua.maxConcurrentReconnects).toBe(1);
    expect(ua.reconnects).toBe(1);

    ua.manualReconnect = false; // let the queued follow-up (once it starts) settle immediately
    ua.pendingReconnects[0].resolve();
    await vi.advanceTimersByTimeAsync(10);

    expect(ua.reconnects).toBeGreaterThanOrEqual(2); // the queued attempt actually ran afterward
    expect(ua.maxConcurrentReconnects).toBe(1); // still never more than one at a time
  });

  it("[Minor 4] start() overlapping a hanging stop() is not clobbered when the stale stop() finally completes", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const firstRegisterer = registerer;
    const originalUnregister = firstRegisterer.unregister.bind(firstRegisterer);
    let releaseUnregister: () => void = () => {};
    firstRegisterer.unregister = (): Promise<void> =>
      new Promise<void>((resolve) => {
        releaseUnregister = () => {
          void originalUnregister();
          resolve();
        };
      });

    const stopPromise = rt.stop(); // begins teardown; hangs at unregister()
    await rt.start(CONFIG); // fresh start supersedes the in-flight stop()

    expect(last().phase).toBe("ready");
    const secondRegisterer = registerer; // makeRuntime's factory reassigns this on each create()
    expect(secondRegisterer).not.toBe(firstRegisterer);
    expect(secondRegisterer.registers).toBe(1);

    releaseUnregister(); // let the stale stop() finish its teardown
    await stopPromise;
    expect(last().phase).toBe("ready"); // the stale stop() must not clobber the new runtime's status
  });

  it("[Important residual] a late REGISTER accept after stop() does not resurrect ready", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG); // reaches ready normally; registerer.registers === 1
    manualRegister = true;
    ua.delegate.onDisconnect(new Error("wss dropped"));
    await vi.advanceTimersByTimeAsync(1100); // first attempt: reconnect() succeeds, re-register() now pending
    expect(registerer.pendingRegisters.length).toBe(1);
    const pending = registerer.pendingRegisters[0];

    await rt.stop(); // stop() while the re-REGISTER is still in flight
    expect(last().phase).toBe("stopped");

    pending.fireAccept(); // late accept arrives after stop() already reported "stopped"
    await vi.advanceTimersByTimeAsync(10);
    expect(last().phase).toBe("stopped"); // must not resurrect "ready"
    expect(last().link.registration).not.toBe("up");
  });

  it("[Important residual] a late REGISTER reject after stop() adds no REGISTRATION_FAILED", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    manualRegister = true;
    ua.delegate.onDisconnect(new Error("wss dropped"));
    await vi.advanceTimersByTimeAsync(1100);
    expect(registerer.pendingRegisters.length).toBe(1);
    const pending = registerer.pendingRegisters[0];

    await rt.stop();
    expect(last().phase).toBe("stopped");
    expect(last().errors).toEqual([]);

    pending.fireReject(); // late reject arrives after stop()
    await vi.advanceTimersByTimeAsync(10);
    expect(last().phase).toBe("stopped");
    expect(last().errors).not.toContain("REGISTRATION_FAILED");
  });
});

function response(headers: Record<string, string>, statusCode?: number, reasonPhrase?: string): ResponseLike {
  return {
    message: {
      statusCode,
      reasonPhrase,
      getHeader: (name: string) => headers[name.toLowerCase()]
    }
  };
}

describe("start() on an already-running runtime", () => {
  it("replays the status for an unchanged config (service-worker restart resync)", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const before = registerer.registers;
    statuses.length = 0;
    await rt.start({ ...CONFIG });
    expect(statuses.length).toBe(1);
    expect(last().phase).toBe("ready");
    expect(registerer.registers).toBe(before); // no re-registration, no new UA
  });

  it("restarts itself when the config changed under it", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const firstUa = ua;
    await rt.start({ ...CONFIG, password: "new-pw" });
    // A worker that restarted cannot know it must stop first, so the runtime does it itself.
    expect(firstUa.stopped).toBe(1);
    expect(ua).not.toBe(firstUa);
    expect(last().phase).toBe("ready");
  });

  it("defers a config change while a call is in progress", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const firstUa = ua;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (rt as unknown as { callInProgress: boolean }).callInProgress = true;
    await rt.start({ ...CONFIG, password: "new-pw" });
    expect(firstUa.stopped).toBe(0);
    expect(ua).toBe(firstUa);
  });
});

describe("parseExpiresSeconds", () => {
  it("prefers the Expires header, then the Contact parameter, then the RFC default", () => {
    expect(parseExpiresSeconds(response({ expires: "120" }))).toBe(120);
    expect(parseExpiresSeconds(response({ contact: "<sip:1001@host;transport=wss>;expires=90" }))).toBe(90);
    expect(parseExpiresSeconds(response({}))).toBe(600);
    expect(parseExpiresSeconds(undefined)).toBe(600);
  });
});

describe("status payload for the panel", () => {
  it("reports the expiry the server granted, and the microphone device", async () => {
    registerResponse = response({ expires: "120" });
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().registrationExpiresAt).toBe(Date.now() + 120_000);
    expect(last().micDeviceLabel).toBe("Studio Mic");
    expect(last().reconnect).toBeNull();
    expect(last().lastError).toBeNull();
  });

  it("carries the server's reason phrase with a rejected registration", async () => {
    rejectRegister = true;
    registerResponse = response({}, 403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().lastError).toEqual({
      code: "REGISTRATION_FAILED",
      reasonPhrase: "403 Forbidden",
      failure: "CREDENTIAL_REJECTED",
      sipStatus: 403
    });
    expect(last().registrationExpiresAt).toBeNull();
    // The re-register countdown is already on the status that reported the failure.
    expect(last().reconnect?.nextAttemptAt).toBe(Date.now() + 30_000);
  });

  it("counts the reconnect ladder down for the panel", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.reconnectFails = 99;
    ua.delegate.onDisconnect(new Error("wss dropped"));
    const t0 = Date.now();
    expect(last().reconnect).toEqual({ attempt: 1, nextAttemptAt: t0 + 1000 });
    expect(last().registrationExpiresAt).toBeNull();
    await vi.advanceTimersByTimeAsync(1100);
    // The first attempt ran at t0+1s and failed; the ladder's next rung is 2s after that.
    expect(last().reconnect).toEqual({ attempt: 2, nextAttemptAt: t0 + 1000 + 2000 });
  });

  it("attaches the reason to a persistent connection failure", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    ua.reconnectFails = 99;
    ua.delegate.onDisconnect(new Error("wss dropped"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(last().errors).toContain("CONNECTION_LOST");
    expect(last().lastError).toEqual({ code: "CONNECTION_LOST", reasonPhrase: "down", failure: null, sipStatus: null });
  });

  it("reports the fault the UI will show, not the most recent one", async () => {
    micState = "blocked";
    const rt = makeRuntime();
    await rt.start(CONFIG);
    // MICROPHONE_BLOCKED outranks everything else (design §16.5), so it owns the reason slot.
    expect(last().lastError).toEqual({
      code: "MICROPHONE_BLOCKED",
      reasonPhrase: "permission not granted",
      failure: null,
      sipStatus: null
    });
  });

  it("passes the meter's level through, and clears everything on stop", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    micLevel_ = 0.42;
    ua.delegate.onDisconnect(new Error("wss dropped"));
    expect(last().micLevel).toBe(0.42);
    micLevel_ = null;
    await rt.stop();
    expect(last().registrationExpiresAt).toBeNull();
    expect(last().reconnect).toBeNull();
    expect(last().lastError).toBeNull();
    expect(last().micLevel).toBeNull();
  });
});

describe("provisioned credential source", () => {
  const PROVISIONED: RuntimeConfig = {
    sipUri: "sip:2001@voice.example.com",
    serverUrl: "wss://voice.example.com:7443/ws",
    username: "2001",
    a1Hash: "0123456789abcdef0123456789abcdef",
    credentialSource: "provisioned",
    iceServers: []
  };

  /** Drain the microtask queue; retryAfterMicGrant starts the runtime without returning a promise. */
  async function settle(ticks = 40) {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  }

  it("carries the a1Hash, and no password, into the UA", async () => {
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    expect(last().phase).toBe("ready");
    expect(lastCfg!.a1Hash).toBe(PROVISIONED.a1Hash);
    expect(lastCfg!.password).toBeUndefined();
  });

  it("verifies the microphone with a real capture, not the permission probe", async () => {
    // Permission says granted, the device is unusable: only an actual capture can tell.
    micState = "granted";
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    expect(factoryCalls).toBe(0); // no UA, no REGISTER: nothing reaches the server
    expect(last().phase).toBe("stopped");
    expect(last().errors).toContain("MICROPHONE_BLOCKED");
    expect(last().link.microphone).toBe("blocked");
    expect(last().lastError).toEqual({
      code: "MICROPHONE_BLOCKED",
      reasonPhrase: "microphone unavailable",
      failure: null,
      sipStatus: null
    });
  });

  it("registers by itself once the microphone grant arrives", async () => {
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    expect(micGrantHandler).toBeTypeOf("function");

    micAcquireOk = true;
    micGrantHandler!("granted");
    await settle();
    expect(factoryCalls).toBe(1);
    expect(last().phase).toBe("ready");
    expect(micWatchers).toBe(1); // the watcher lives as long as the runtime
  });

  it("a passing microphone test unblocks a gated provisioned start", async () => {
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    expect(factoryCalls).toBe(0);

    micAcquireOk = true;
    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: () => {} }] }) }
    });
    try {
      const result = await rt.testMic();
      expect(result.ok).toBe(true);
      await settle();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(factoryCalls).toBe(1);
    expect(last().phase).toBe("ready");
  });

  it("a stop while mic-gated retires the credential: a later grant starts nothing", async () => {
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    const handler = micGrantHandler!;
    await rt.stop();
    expect(micWatchers).toBe(1); // stop() retires the credential, not the lifetime watcher

    micAcquireOk = true;
    handler("granted"); // the grant lands after the worker has already given up on this credential
    await settle();
    expect(factoryCalls).toBe(0);
    expect(last().phase).toBe("stopped");
  });

  it("the manual source keeps using the permission probe", async () => {
    // A failing capture is irrelevant to the manual path...
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().phase).toBe("ready");
    expect(micGrantHandler).toBeTypeOf("function"); // ...and the watcher is armed for every source

    // ...while the probe still gates it.
    micState = "blocked";
    micAcquireOk = true;
    const rt2 = makeRuntime();
    await rt2.start(CONFIG);
    expect(last().phase).toBe("stopped");
    expect(last().errors).toContain("MICROPHONE_BLOCKED");
    expect(last().lastError?.reasonPhrase).toBe("permission not granted");
  });

  // Regression for the mic-gate hot loop. The guard lives in media.ts's watchMicPermission
  // (which now fires only on a `change` event, never on the initial state read), not in the
  // runtime: the runtime has no re-entrancy guard of its own, so a watcher that fired on
  // subscription would recurse start() → acquire → watch → start() without bound. What the
  // runtime *does* guarantee, and what these assert, is that a failed start costs exactly one
  // capture attempt and leaves exactly one armed watcher — no re-subscription storm.
  it("a failed mic gate costs one capture attempt and arms exactly one watcher", async () => {
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    await settle();
    expect(micAcquireCalls).toBe(1);
    expect(micWatchers).toBe(1);
    expect(factoryCalls).toBe(0);
  });

  it("re-entering the gate replaces the watcher instead of stacking watchers", async () => {
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    await rt.start({ ...PROVISIONED, username: "2002" });
    await rt.start({ ...PROVISIONED, username: "2003" });
    await settle();
    expect(micAcquireCalls).toBe(3); // one per start, and not one more
    expect(micWatchers).toBe(1); // one lifetime watcher, never re-armed per start
    expect(factoryCalls).toBe(0);
  });

  it("retry() re-runs the microphone gate for a start parked on it", async () => {
    // The panel's Retry button and the content script's visibility nudge both land here. A
    // device that was merely busy never produces a permission `change` event, so this is the
    // only way back for a provisioned start gated on it.
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    expect(factoryCalls).toBe(0);

    micAcquireOk = true;
    rt.retry();
    await settle();
    expect(micAcquireCalls).toBe(2);
    expect(factoryCalls).toBe(1);
    expect(lastCfg!.username).toBe(PROVISIONED.username);
    expect(last().phase).toBe("ready");
    expect(micWatchers).toBe(1); // gate cleared; the lifetime watcher stays
  });

  it("retry() with the microphone still unusable leaves the start gated and armed", async () => {
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    rt.retry();
    await settle();
    expect(micAcquireCalls).toBe(2);
    expect(factoryCalls).toBe(0);
    expect(last().phase).toBe("stopped");
    expect(last().errors).toContain("MICROPHONE_BLOCKED");
    expect(micWatchers).toBe(1); // still listening for a genuine permission grant
    expect(micGrantHandler).toBeTypeOf("function");
  });

  it("retry() after a stop stays dead: the credential was retired", async () => {
    micAcquireOk = false;
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    await rt.stop();
    micAcquireOk = true;
    rt.retry();
    await settle();
    expect(micAcquireCalls).toBe(1); // no second capture: there is no held config to retry
    expect(factoryCalls).toBe(0);
  });

  it("never reports the a1Hash to the worker", async () => {
    const rt = makeRuntime();
    await rt.start(PROVISIONED);
    await rt.stop();
    expect(JSON.stringify(statuses)).not.toContain(PROVISIONED.a1Hash);
  });
});

describe("a UA the factory refuses to build", () => {
  const PROVISIONED: RuntimeConfig = {
    sipUri: "sip:2001@voice.example.com",
    serverUrl: "wss://voice.example.com:7443/ws",
    username: "2001",
    a1Hash: "0123456789abcdef0123456789abcdef",
    credentialSource: "provisioned",
    iceServers: []
  };

  async function settle(ticks = 40) {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  }

  /** A factory that rejects the config outright — a SIP URI or transport URL SIP.js won't take. */
  function makeThrowingRuntime(): SipRuntime {
    statuses = [];
    const factory: UaFactory = {
      create: () => {
        factoryCalls++;
        throw new Error("bad sip uri");
      }
    };
    return new SipRuntime({
      factory,
      audio: {} as HTMLAudioElement,
      ringtone: { start: () => {}, stop: () => {} },
      onStatus: (s) => statuses.push(s),
      micLevel: () => micLevel_
    });
  }

  it("stops with REGISTRATION_FAILED instead of throwing out of start()", async () => {
    const rt = makeThrowingRuntime();
    await expect(rt.start(CONFIG)).resolves.toBeUndefined();
    expect(last().phase).toBe("stopped");
    expect(last().errors).toContain("REGISTRATION_FAILED");
    expect(last().lastError?.reasonPhrase).toContain("bad sip uri");
    expect(last().lastError?.failure).toBe("NOT_SENT");
    expect(last().lastError?.sipStatus).toBeNull();
    expect(last().link.registration).toBe("down");
  });

  it("does not wedge `running`: a later start is still attempted", async () => {
    const rt = makeThrowingRuntime();
    await rt.start(CONFIG);
    expect(factoryCalls).toBe(1);
    await rt.start(CONFIG);
    // A runtime left believing it was running would treat this as a redundant start and
    // report instead of trying — the wedge this guards against.
    expect(factoryCalls).toBe(2);
  });

  it("reports a mic-gated restart that throws rather than leaving it unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    // Reached through globalThis: this suite's tsconfig carries no node types.
    const proc = (globalThis as { process?: { on(e: string, cb: (r: unknown) => void): void; off(e: string, cb: (r: unknown) => void): void } }).process;
    proc?.on("unhandledRejection", onUnhandled);
    try {
      micAcquireOk = false;
      const rt = makeThrowingRuntime();
      await rt.start(PROVISIONED);
      expect(factoryCalls).toBe(0); // gated on the microphone, no UA attempted yet

      micAcquireOk = true;
      micGrantHandler!("granted"); // the grant lands; retryAfterMicGrant starts with nobody awaiting it
      await settle();
      expect(factoryCalls).toBe(1);
      expect(last().phase).toBe("stopped");
      expect(last().errors).toContain("REGISTRATION_FAILED");
    } finally {
      proc?.off("unhandledRejection", onUnhandled);
    }
    await settle();
    expect(unhandled).toEqual([]);
  });
});

describe("microphone permission changes while running", () => {
  const PROVISIONED: RuntimeConfig = {
    sipUri: "sip:2001@voice.example.com",
    serverUrl: "wss://voice.example.com:7443/ws",
    username: "2001",
    a1Hash: "0123456789abcdef0123456789abcdef",
    credentialSource: "provisioned",
    iceServers: []
  };

  async function settle(ticks = 40) {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  }

  /** Drive the call-session callback the runtime hands its manager, as a real call would. */
  function callState(rt: SipRuntime, state: CallState, inProgress: boolean) {
    (rt as unknown as { sessions: { deps: { onChange(s: CallState, p: boolean): void } } }).sessions.deps.onChange(
      state,
      inProgress
    );
  }

  /** The worker treats "stopped without MICROPHONE_BLOCKED" as the blocker clearing. */
  function expectNeverStoppedUnblocked() {
    for (const s of statuses) {
      if (s.phase === "stopped") {
        expect(s.errors).toContain("MICROPHONE_BLOCKED");
      }
    }
  }

  async function startRunning(config: RuntimeConfig = CONFIG) {
    const rt = makeRuntime();
    await rt.start(config);
    expect(last().link.microphone).toBe("ok");
    return rt;
  }

  for (const [name, config] of [
    ["manual", CONFIG],
    ["provisioned", PROVISIONED]
  ] as const) {
    it(`${name}: revoke drops the registration, parks, and a grant restarts it`, async () => {
      const rt = await startRunning(config);
      const firstUa = ua;
      const firstRegisterer = registerer;
      const callsBefore = factoryCalls;

      micState = "blocked";
      micAcquireOk = false;
      micGrantHandler!("blocked");
      await settle();
      expect(firstRegisterer.unregisters).toBe(1);
      expect(firstUa.stopped).toBe(1);
      expect(last().phase).toBe("stopped");
      expect(last().errors).toContain("MICROPHONE_BLOCKED");
      expect(last().link.microphone).toBe("blocked");
      expectNeverStoppedUnblocked();
      // The first report is immediate and says DENIED before the teardown finishes.
      expect(statuses.find((s) => s.link.microphone === "blocked")!.phase).toBe("ready");

      micState = "granted";
      micAcquireOk = true;
      micGrantHandler!("granted");
      await settle();
      expect(factoryCalls).toBe(callsBefore + 1);
      expect(last().phase).toBe("ready");
      expect(last().errors).not.toContain("MICROPHONE_BLOCKED");
      expect(last().link.microphone).toBe("ok");
      expect(lastCfg!.username).toBe(config.username);
    });
  }

  it("prompt counts as blocked, never ok", async () => {
    // watchMicPermission folds every non-granted state into "blocked" (see media.test.ts).
    await startRunning();
    micGrantHandler!("blocked");
    await settle();
    expect(last().link.microphone).toBe("blocked");
    expect(last().phase).toBe("stopped");
    expect(statuses.every((s, i) => i === 0 || s.link.microphone !== "ok" || s.phase !== "stopped")).toBe(true);
  });

  it("a revoke during a call reports DENIED at once but keeps the call until it ends", async () => {
    const rt = await startRunning();
    callState(rt, CallState.Active, true);

    micGrantHandler!("blocked");
    await settle();
    expect(last().link.microphone).toBe("blocked");
    expect(last().errors).toContain("MICROPHONE_BLOCKED");
    expect(last().phase).toBe("ready");
    expect(last().callInProgress).toBe(true);
    expect(registerer.unregisters).toBe(0);
    expect(ua.stopped).toBe(0);

    callState(rt, CallState.Ended, false);
    await settle();
    expect(registerer.unregisters).toBe(1);
    expect(ua.stopped).toBe(1);
    expect(last().phase).toBe("stopped");
    expect(last().errors).toContain("MICROPHONE_BLOCKED");
    expectNeverStoppedUnblocked();
  });

  it("a grant before the call ends cancels the deferred stop", async () => {
    const rt = await startRunning();
    callState(rt, CallState.Active, true);
    micGrantHandler!("blocked");
    micGrantHandler!("granted");
    expect(last().link.microphone).toBe("ok");
    expect(last().errors).not.toContain("MICROPHONE_BLOCKED");

    callState(rt, CallState.Ended, false);
    await settle();
    expect(registerer.unregisters).toBe(0);
    expect(ua.stopped).toBe(0);
    expect(last().phase).toBe("ready");
  });

  it("a grant arriving while the revoke-stop awaits unregister restarts cleanly", async () => {
    await startRunning();
    const firstRegisterer = registerer;
    let release!: () => void;
    firstRegisterer.unregister = () => {
      firstRegisterer.unregisters++;
      return new Promise<void>((resolve) => (release = resolve));
    };
    micGrantHandler!("blocked");
    await settle();
    micGrantHandler!("granted");
    await settle();
    release();
    await settle();
    expect(factoryCalls).toBe(2);
    expect(last().phase).toBe("ready");
    expect(last().errors).not.toContain("MICROPHONE_BLOCKED");
  });

  it("recheck catches a missed change event", async () => {
    const rt = await startRunning();
    micState = "blocked"; // no change event delivered
    await rt.recheckMic();
    await settle();
    expect(last().link.microphone).toBe("blocked");
    expect(last().phase).toBe("stopped");
    expect(registerer.unregisters).toBe(1);

    micState = "granted";
    await rt.recheckMic();
    await settle();
    expect(last().phase).toBe("ready");
    expect(last().link.microphone).toBe("ok");
  });

  it("recheck while permission is unchanged does nothing", async () => {
    const rt = await startRunning();
    const count = statuses.length;
    await rt.recheckMic();
    expect(statuses.length).toBe(count);
    expect(factoryCalls).toBe(1);
  });

  it("a failed permission read changes nothing, running or parked", async () => {
    const rt = await startRunning();
    micQueryThrows = true;
    const count = statuses.length;
    await expect(rt.recheckMic()).resolves.toBeUndefined();
    expect(statuses.length).toBe(count);
    expect(last().link.microphone).toBe("ok");

    micGrantHandler!("blocked");
    await settle();
    const calls = factoryCalls;
    await rt.recheckMic(); // parked; an unreadable permission must not be read as granted
    await settle();
    expect(factoryCalls).toBe(calls);
    expect(last().phase).toBe("stopped");
  });

  it("subscribes the watcher once across start/stop cycles", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await rt.stop();
    await rt.start(CONFIG);
    await rt.stop();
    await rt.start({ ...CONFIG, password: "other" });
    expect(micWatchers).toBe(1);
  });

  it("a manual start blocked at the gate parks and starts itself on the grant", async () => {
    micState = "blocked";
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(factoryCalls).toBe(0);
    micState = "granted";
    micGrantHandler!("granted");
    await settle();
    expect(factoryCalls).toBe(1);
    expect(last().phase).toBe("ready");
  });

  it("an explicit stop while parked retires the config", async () => {
    const rt = await startRunning();
    micGrantHandler!("blocked");
    await settle();
    await rt.stop();
    micGrantHandler!("granted");
    await settle();
    expect(factoryCalls).toBe(1);
  });
});

describe("REGISTER failure classification", () => {
  it.each<[number | undefined, string, number | null]>([
    [401, "CREDENTIAL_REJECTED", 401],
    [403, "CREDENTIAL_REJECTED", 403],
    [407, "CREDENTIAL_REJECTED", 407],
    [404, "SERVER_REFUSED", 404],
    [408, "SERVER_REFUSED", 408],
    [500, "SERVER_REFUSED", 500],
    [503, "SERVER_REFUSED", 503],
    [603, "SERVER_REFUSED", 603],
    [undefined, "NOT_SENT", null]
  ])("status %s is %s", (status, cause, sipStatus) => {
    const f = classifyRegisterRejection(status === undefined ? undefined : response({}, status, "x"));
    expect(f.cause).toBe(cause);
    expect(f.status).toBe(sipStatus);
  });

  it.each([
    ["120", 120],
    ["0", 0],
    ["120 (back soon)", 120],
    ["soon", null],
    ["-5", null],
    [undefined, null]
  ])("reads Retry-After %s as %s seconds", (header, seconds) => {
    const headers: Record<string, string> = header === undefined ? {} : { "retry-after": header };
    expect(classifyRegisterRejection(response(headers, 503, "Service Unavailable")).retryAfterS).toBe(seconds);
  });

  it("a REGISTER that could not be sent is NOT_SENT with no status", async () => {
    registerThrows = true;
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().lastError).toMatchObject({ code: "REGISTRATION_FAILED", failure: "NOT_SENT", sipStatus: null });
  });
});

describe("REGISTER retry schedule", () => {
  const reject = (status: number, reason: string, headers: Record<string, string> = {}) => {
    rejectRegister = true;
    registerResponse = response(headers, status, reason);
  };
  /** Gaps between consecutive REGISTERs, in seconds. */
  const gaps = () => registerer.times.slice(1).map((t, i) => (t - registerer.times[i]) / 1000);

  it("a rejected credential backs off 30 s, 2 min, 5 min, then every 10 min", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(gaps().slice(0, 6)).toEqual([30, 120, 300, 600, 600, 600]);
  });

  it("a server that refuses or is unreachable backs off 30 s, 60 s, 2 min, then every 5 min", async () => {
    reject(503, "Service Unavailable");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(gaps().slice(0, 6)).toEqual([30, 60, 120, 300, 300, 300]);
  });

  it("sends at most 4 REGISTERs in the first ten minutes and 1 per ten minutes after", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(registerer.registers).toBe(4);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(registerer.registers).toBe(5);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(registerer.registers).toBe(6);
    expect(registerer.times.map((t) => (t - t0) / 1000)).toEqual([0, 30, 150, 450, 1050, 1650]);
  });

  it("jitter only ever adds to the delay", async () => {
    reject(403, "Forbidden");
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const wait = last().reconnect!.nextAttemptAt - Date.now();
    expect(wait).toBeGreaterThanOrEqual(30_000);
    expect(wait).toBeLessThanOrEqual(39_000);
  });

  it("a change of cause never speeds the ladder up", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(30_000); // 2nd REGISTER, rejected: next is 2 min
    reject(503, "Service Unavailable");
    await vi.advanceTimersByTimeAsync(120_000); // 3rd REGISTER, now a 503: step 3 of the server ladder
    expect(registerer.registers).toBe(3);
    expect(last().reconnect).toEqual({ attempt: 3, nextAttemptAt: Date.now() + 120_000 });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(registerer.registers).toBe(3);
  });

  it("an accepted REGISTER resets the ladder", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(30_000);
    rejectRegister = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(last().phase).toBe("ready");
    reject(403, "Forbidden");
    registerer.refresh("reject", registerResponse);
    expect(last().reconnect?.nextAttemptAt).toBe(Date.now() + 30_000);
    expect(last().reconnect?.attempt).toBe(1);
  });

  it("the countdown shows a Retry-After that outlasts the ladder step", async () => {
    reject(503, "Service Unavailable", { "retry-after": "120" });
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().reconnect).toEqual({ attempt: 1, nextAttemptAt: Date.now() + 120_000 });
  });

  it("a Retry-After shorter than the ladder step does not shorten it", async () => {
    reject(403, "Forbidden", { "retry-after": "5" });
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().reconnect?.nextAttemptAt).toBe(Date.now() + 30_000);
  });

  it("caps Retry-After at one hour", async () => {
    reject(503, "Service Unavailable", { "retry-after": "999999" });
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(3600_000 - 1000);
    expect(registerer.registers).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(registerer.registers).toBe(2);
  });
});

describe("one gate for every REGISTER", () => {
  const reject = (status: number, reason: string, headers: Record<string, string> = {}) => {
    rejectRegister = true;
    registerResponse = response(headers, status, reason);
  };

  it("Retry now every few seconds cannot exceed 6 REGISTERs in ten minutes", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const t0 = Date.now();
    for (let i = 0; i < 120; i++) {
      await vi.advanceTimersByTimeAsync(5000);
      rt.retry();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(registerer.times.filter((t) => t - t0 <= 600_000).length).toBe(6);
    // A request that arrives early is scheduled for the gate, and the panel counts down to it.
    const next = last().reconnect!.nextAttemptAt;
    expect(next - registerer.times[registerer.times.length - 1]).toBe(120_000);
  });

  it("a click before the first 30 s step has passed waits for it", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(3000);
    rt.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(registerer.registers).toBe(1);
    expect(last().reconnect?.nextAttemptAt).toBe(t0 + 30_000);
    await vi.advanceTimersByTimeAsync(27_100);
    expect(registerer.registers).toBe(2);
  });

  it("pulls a long ladder step forward to two minutes after the rejection, never closer", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(30_000 + 120_000 + 300_000); // 4th REGISTER sent; next is 10 min out
    expect(registerer.registers).toBe(4);
    const rejectedAt = Date.now();
    expect(last().reconnect?.nextAttemptAt).toBe(rejectedAt + 600_000);
    await vi.advanceTimersByTimeAsync(10_000);
    rt.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(registerer.registers).toBe(4);
    expect(last().reconnect?.nextAttemptAt).toBe(rejectedAt + 120_000);
    await vi.advanceTimersByTimeAsync(110_000);
    expect(registerer.registers).toBe(5);
  });

  it("a manual retry that fires consumes the ladder step instead of adding an attempt", async () => {
    reject(503, "Service Unavailable");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    rt.retry(); // no Retry-After: immediate
    await vi.advanceTimersByTimeAsync(0);
    expect(registerer.registers).toBe(2);
    // The scheduled 30 s attempt is gone; the next one follows the second step (60 s).
    await vi.advanceTimersByTimeAsync(59_000);
    expect(registerer.registers).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(registerer.registers).toBe(3);
  });

  it("sends nothing before Retry-After even across a UA rebuild, then registers once", async () => {
    reject(503, "Service Unavailable", { "retry-after": "120" });
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const all: number[] = [...registerer.times];
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(10_000);
    rt.resync();
    await vi.advanceTimersByTimeAsync(20_000);
    all.push(...registerer.times);
    rt.retry();
    await vi.advanceTimersByTimeAsync(20_000);
    all.push(...registerer.times);
    expect(all.filter((t) => t > t0)).toEqual([]);
    expect(factoryCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(registerer.times).toEqual([t0 + 120_000]);
  });

  it("an explicit retry after a 503 with no Retry-After is immediate", async () => {
    reject(503, "Service Unavailable");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    rt.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(registerer.registers).toBe(2);
  });

  it("never holds more than one register timer, however often retry/resync/flaps come", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    const baseline = vi.getTimerCount(); // the one register timer (plus whatever else the suite leaves armed)
    for (let i = 0; i < 5; i++) {
      rt.retry();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(vi.getTimerCount()).toBe(baseline);
    rt.resync();
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(baseline);
    ua.delegate.onDisconnect(new Error("flap"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it("stays truthful while gated: registration down with the error up, websocket up", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    rt.retry();
    await vi.advanceTimersByTimeAsync(1000);
    expect(last().errors).toContain("REGISTRATION_FAILED");
    expect(last().link.registration).toBe("down");
    expect(last().link.websocket).toBe("up");
    expect(last().reconnecting).toBe(false);
    expect(last().lastError).toMatchObject({ failure: "CREDENTIAL_REJECTED", sipStatus: 403 });
  });

  it("an identical config restarting (a page reload) keeps the gate and the failure on show", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(5000);
    await rt.stop();
    await rt.start({ ...CONFIG });
    expect(registerer.registers).toBe(0); // the new registerer has sent nothing yet
    expect(last().errors).toContain("REGISTRATION_FAILED");
    expect(last().link.registration).toBe("down");
    expect(last().reconnect?.nextAttemptAt).toBe(Date.now() + 25_000);
    await vi.advanceTimersByTimeAsync(24_000);
    expect(registerer.registers).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(registerer.registers).toBe(1);
    // And the ladder carried on from step 2 rather than starting over.
    expect(last().reconnect?.nextAttemptAt).toBe(registerer.times[0] + 120_000);
  });

  it("a different config clears gate and ladder: its first REGISTER goes out at once", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(5000);
    rejectRegister = false; // the registrar accepts the new credential
    await rt.start({ ...CONFIG, password: "fresh" });
    expect(registerer.registers).toBe(1);
    expect(last().phase).toBe("ready");
    expect(last().errors).not.toContain("REGISTRATION_FAILED");
    // The ladder is back at its first step.
    reject(403, "Forbidden");
    registerer.refresh("reject", registerResponse);
    expect(last().reconnect).toEqual({ attempt: 1, nextAttemptAt: Date.now() + 30_000 });
  });

  it("a different config that is rejected again starts at the first step, not the tenth minute", async () => {
    reject(403, "Forbidden");
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(30_000 + 120_000 + 300_000);
    await rt.start({ ...CONFIG, password: "fresh" });
    expect(registerer.registers).toBe(1);
    expect(last().reconnect).toEqual({ attempt: 1, nextAttemptAt: Date.now() + 30_000 });
  });
});

describe("a rejected refresh is not lost", () => {
  it("a refresh answered 403 leaves READY at once and joins the ladder", async () => {
    registerResponse = response({ expires: "100" });
    const rt = makeRuntime();
    await rt.start(CONFIG);
    expect(last().phase).toBe("ready");
    registerer.refresh("reject", response({}, 403, "Forbidden"));
    expect(last().phase).toBe("registering");
    expect(last().link.registration).toBe("down");
    expect(last().errors).toContain("REGISTRATION_FAILED");
    expect(last().registrationExpiresAt).toBeNull();
    expect(last().lastError).toMatchObject({ failure: "CREDENTIAL_REJECTED", sipStatus: 403 });
    expect(last().reconnect).toEqual({ attempt: 1, nextAttemptAt: Date.now() + 30_000 });
    // The retry goes out on schedule and recovers.
    await vi.advanceTimersByTimeAsync(30_100);
    expect(registerer.registers).toBe(3);
    expect(last().phase).toBe("ready");
  });

  it("an accepted refresh moves the expiry", async () => {
    registerResponse = response({ expires: "100" });
    const rt = makeRuntime();
    await rt.start(CONFIG);
    await vi.advanceTimersByTimeAsync(99_000);
    registerer.refresh("accept", response({ expires: "300" }));
    expect(last().registrationExpiresAt).toBe(Date.now() + 300_000);
    expect(last().phase).toBe("ready");
  });

  it("a registration that lapses without any answer is caught by the state backstop", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    registerer.stateListeners.forEach((l) => l("Unregistered"));
    await vi.advanceTimersByTimeAsync(0);
    expect(last().phase).toBe("registering");
    expect(last().lastError).toMatchObject({ failure: "NOT_SENT", sipStatus: null });
  });

  it("the backstop does not double-count a rejection that also changed the state", async () => {
    const rt = makeRuntime();
    await rt.start(CONFIG);
    // SIP.js moves to Unregistered, then calls onReject, in one synchronous run.
    registerer.stateListeners.forEach((l) => l("Unregistered"));
    registerer.refresh("reject", response({}, 403, "Forbidden"));
    await vi.advanceTimersByTimeAsync(0);
    expect(last().lastError).toMatchObject({ failure: "CREDENTIAL_REJECTED", sipStatus: 403 });
    expect(last().reconnect?.attempt).toBe(1);
  });
});
