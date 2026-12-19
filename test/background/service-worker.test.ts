import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeChrome, type FakeChrome } from "../fakes/chrome.js";
import type { DisplayState } from "../../src/shared/state.js";
import { toPageState } from "../../src/shared/page-protocol.js";

let fake: FakeChrome;
beforeEach(() => {
  vi.resetModules();
  fake = installFakeChrome();
});

const ACCOUNT = { domain: "voice.example.com", username: "1001", password: "pw" };

function seedConfig(config: Record<string, unknown>) {
  const merged = {
    account: null,
    allowSites: [],
    stunUrl: "",
    turn: null,
    dotPosition: null,
    manualOverride: false,
    ...config
  } as Record<string, unknown>;
  fake._localData["websipphone.account"] = merged.account;
  fake._localData["websipphone.allowSites"] = merged.allowSites;
  fake._localData["websipphone.stun"] = merged.stunUrl;
  fake._localData["websipphone.turn"] = merged.turn;
  fake._localData["websipphone.dotPosition"] = merged.dotPosition;
  fake._localData["websipphone.manualOverride"] = merged.manualOverride;
}

async function boot(config: Record<string, unknown>) {
  seedConfig(config);
  const mod = await import("../../src/background/service-worker.js");
  await mod.initServiceWorker();
  return mod;
}

function offscreenStatus(overrides: Record<string, unknown> = {}) {
  return {
    target: "background",
    type: "offscreen/status",
    status: {
      phase: "ready",
      errors: [],
      reconnecting: false,
      link: { registration: "up", websocket: "up", microphone: "ok", media: "idle" },
      callInProgress: false,
      registrationExpiresAt: null,
      reconnect: null,
      micDeviceLabel: null,
      micLevel: null,
      lastError: null,
      ...overrides
    }
  };
}

describe("service worker lifecycle", () => {
  it("does not start the runtime with no allow-site tab", async () => {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    expect(fake._offscreenOpen).toBe(false);
  });

  it("starts offscreen + runtime when the first allow-site tab opens", async () => {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    const start = fake.sentRuntimeMessages.find(
      (m) => (m as { type?: string }).type === "runtime/start"
    ) as { config: { sipUri: string; serverUrl: string } };
    expect(start.config.sipUri).toBe("sip:1001@voice.example.com");
    expect(start.config.serverUrl).toBe("wss://voice.example.com/");
  });

  it("only one runtime/start for multiple tabs", async () => {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    fake._openTab(2, "https://crm.example.com/b");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    const starts = fake.sentRuntimeMessages.filter((m) => (m as { type?: string }).type === "runtime/start");
    expect(starts.length).toBe(1);
  });

  it("stops the runtime when the last allow-site tab closes", async () => {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    fake._closeTab(1);
    await vi.waitFor(() => {
      expect(fake.sentRuntimeMessages.some((m) => (m as { type?: string }).type === "runtime/stop")).toBe(true);
      expect(fake._offscreenOpen).toBe(false);
    });
  });

  it("does not start when unconfigured", async () => {
    await boot({ account: null, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    await new Promise((r) => setTimeout(r, 10));
    expect(fake._offscreenOpen).toBe(false);
  });

  it("recovers the evaluate() chain after a rejected offscreen open", async () => {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com", "app.example.com"] });

    const originalCreateDocument = fake.offscreen.createDocument;
    let failed = false;
    fake.offscreen.createDocument = async (...args: unknown[]) => {
      if (!failed) {
        failed = true;
        throw new Error("simulated createDocument failure");
      }
      return (originalCreateDocument as (...a: unknown[]) => Promise<void>)(...args);
    };

    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(failed).toBe(true));
    expect(fake._offscreenOpen).toBe(false);

    fake._openTab(2, "https://app.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
  });
});

describe("account change while running", () => {
  const runtimeTypes = () =>
    fake.sentRuntimeMessages.map((m) => (m as { type?: string }).type).filter((t) => t?.startsWith("runtime/"));

  async function bootAndStart() {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    fake.sentRuntimeMessages.length = 0;
  }

  it("restarts the runtime with the new credentials on save", async () => {
    await bootAndStart();
    seedConfig({ account: { ...ACCOUNT, username: "1002" }, allowSites: ["crm.example.com"] });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await vi.waitFor(() => {
      expect(runtimeTypes()).toContain("runtime/stop");
      expect(runtimeTypes()).toContain("runtime/start");
    });
    const types = runtimeTypes();
    expect(types.indexOf("runtime/stop")).toBeLessThan(types.indexOf("runtime/start"));
    const start = fake.sentRuntimeMessages.find((m) => (m as { type?: string }).type === "runtime/start") as {
      config: { sipUri: string };
    };
    expect(start.config.sipUri).toBe("sip:1002@voice.example.com");
    // The offscreen document is reused, not torn down.
    expect(fake._offscreenOpen).toBe(true);
  });

  it("re-saving an unchanged account does not restart the runtime", async () => {
    await bootAndStart();
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
  });

  it("defers the restart during a call and applies it when the call ends", async () => {
    await bootAndStart();
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: true }), {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    seedConfig({ account: { ...ACCOUNT, password: "new-pw" }, allowSites: ["crm.example.com"] });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]); // live call untouched
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: false }), {}, () => {});
    await vi.waitFor(() => {
      expect(runtimeTypes()).toContain("runtime/stop");
      expect(runtimeTypes()).toContain("runtime/start");
    });
    const start = fake.sentRuntimeMessages.find((m) => (m as { type?: string }).type === "runtime/start") as {
      config: { password: string };
    };
    expect(start.config.password).toBe("new-pw");
  });
});

describe("ICE servers", () => {
  const STUN = "stun:stun.example.com:3478";
  const runtimeTypes = () =>
    fake.sentRuntimeMessages.map((m) => (m as { type?: string }).type).filter((t) => t?.startsWith("runtime/"));
  const lastIceServers = () =>
    (
      fake.sentRuntimeMessages.filter((m) => (m as { type?: string }).type === "runtime/start").at(-1) as
        | { config: { iceServers: unknown } }
        | undefined
    )?.config.iceServers;

  async function bootAndStart(config: Record<string, unknown> = {}) {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"], ...config });
    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(lastIceServers()).toBeDefined());
  }
  function saveStun(stunUrl: string) {
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com"], stunUrl });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
  }

  it("starts the runtime with no ICE server by default", async () => {
    await bootAndStart();
    expect(lastIceServers()).toEqual([]);
  });

  it("starts the runtime with the STUN server when one is set", async () => {
    await bootAndStart({ stunUrl: STUN });
    expect(lastIceServers()).toEqual([{ urls: STUN }]);
  });

  it("gives a provisioned credential the same ICE servers", async () => {
    await boot({ allowSites: ["crm.example.com"], stunUrl: STUN });
    fake._openTab(1, "https://crm.example.com/");
    const credential = {
      sipDomain: "voice.example.com",
      wssUrl: "wss://voice.example.com:7443/ws",
      account: "2001",
      a1Hash: "0123456789abcdef0123456789abcdef",
      expiresAt: Date.now() + 3_600_000
    };
    fake.runtime.onMessage.fire(
      { target: "background", type: "page/provision", credential },
      { tab: { id: 1, url: "https://crm.example.com/" }, frameId: 0 },
      () => {}
    );
    await vi.waitFor(() => expect(lastIceServers()).toEqual([{ urls: STUN }]));
  });

  it("restarts the runtime when the STUN server is set, and again when it is cleared", async () => {
    await bootAndStart();
    fake.sentRuntimeMessages.length = 0;
    saveStun(STUN);
    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    expect(lastIceServers()).toEqual([{ urls: STUN }]);

    fake.sentRuntimeMessages.length = 0;
    saveStun("");
    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    expect(lastIceServers()).toEqual([]);
  });

  it("defers a STUN change during a call until the call ends", async () => {
    await bootAndStart();
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: true }), {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    fake.sentRuntimeMessages.length = 0;
    saveStun(STUN);
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]); // live call untouched
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: false }), {}, () => {});
    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    expect(lastIceServers()).toEqual([{ urls: STUN }]);
  });
});

describe("page reload does not own the call", () => {
  const runtimeTypes = () =>
    fake.sentRuntimeMessages.map((m) => (m as { type?: string }).type).filter((t) => t?.startsWith("runtime/"));

  async function bootInCall() {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: true }), {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    fake.sentRuntimeMessages.length = 0;
  }

  it("refreshing the only Allow Site tab touches the runtime not at all", async () => {
    await bootInCall();
    fake._navigateTab(1, "https://crm.example.com/"); // F5: same URL reloads
    await new Promise((r) => setTimeout(r, 20));
    // No runtime/stop means no BYE; no runtime/start means no fresh REGISTER and no new INVITE
    // or WebRTC negotiation. The SIP session and its Call-ID are simply never touched.
    expect(runtimeTypes()).toEqual([]);
    expect(fake._offscreenOpen).toBe(true);
  });

  it("keeps the runtime alive with no Allow Site tabs while a call is active", async () => {
    await bootInCall();
    fake._closeTab(1); // the reload window, or a navigation away: allowTabCount drops to 0
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
    expect(fake._offscreenOpen).toBe(true);

    fake._openTab(1, "https://crm.example.com/"); // the page comes back
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]); // already running: not restarted
    expect(fake._offscreenOpen).toBe(true);
  });

  it("tears the runtime down once the call ends with no Allow Site tabs left", async () => {
    await bootInCall();
    fake._closeTab(1);
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: false }), {}, () => {});
    await vi.waitFor(() => expect(runtimeTypes()).toContain("runtime/stop"));
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
  });

  it("a reloaded tab gets the current state back from ui/getState", async () => {
    await bootInCall();
    let reply: unknown;
    fake.runtime.onMessage.fire({ target: "background", type: "ui/getState" }, { tab: { id: 1 } }, (r: unknown) => (reply = r));
    await vi.waitFor(() => expect(reply).toBeDefined());
    const ts = reply as { state: { runtime: string; busy: boolean } };
    expect(ts.state.runtime).toBe("READY");
    expect(ts.state.busy).toBe(true); // the existing call, shown to a content script that never saw it start
  });
});

// An MV3 worker is killed when idle while the offscreen document, and the runtime in it, live on.
describe("a restarted worker and the runtime that outlived the last one", () => {
  const SITE = "crm.example.com";
  const CONFIG = { account: ACCOUNT, allowSites: [SITE] };
  const CREDENTIAL = {
    sipDomain: "voice.example.com",
    wssUrl: "wss://voice.example.com:7443/ws",
    account: "2001",
    a1Hash: "0123456789abcdef0123456789abcdef",
    expiresAt: Date.now() + 3_600_000,
    origin: `https://${SITE}`,
    receivedAt: Date.now()
  };
  /** What the worker told the runtime to do, its status questions left out. */
  const commands = () =>
    fake.sentRuntimeMessages
      .map((m) => (m as { type?: string }).type)
      .filter((t) => t?.startsWith("runtime/") && t !== "runtime/getStatus");
  const lastStart = () =>
    fake.sentRuntimeMessages.filter((m) => (m as { type?: string }).type === "runtime/start").at(-1) as {
      config: Record<string, unknown>;
    };
  const credentialHeld = () => fake._sessionData["websipphone.provisioned"] !== undefined;
  const rest = () => new Promise((r) => setTimeout(r, 20));

  /** The document is open with a runtime in it, and answers status questions with `status`. */
  function survivor(status: Record<string, unknown> | null) {
    fake._offscreenOpen = true;
    fake._offscreenStatus = status === null ? undefined : offscreenStatus(status).status;
  }
  function report(status: Record<string, unknown>) {
    survivor(status);
    fake.runtime.onMessage.fire(offscreenStatus(status), {}, () => {});
  }
  function tab(id: number) {
    fake._tabs.push({ id, url: `https://${SITE}/` });
  }

  it("tears the idle runtime down when the last tab closed", async () => {
    survivor({ callInProgress: false });
    await boot(CONFIG);
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
    expect(commands()).toEqual(["runtime/stop"]);
  });

  it("tears it down when the tab closes just after the worker woke", async () => {
    survivor({ callInProgress: false });
    tab(1);
    await boot(CONFIG);
    fake._closeTab(1);
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
    expect(commands()).toEqual(["runtime/start", "runtime/stop"]);
  });

  it("tears down a runtime that is still starting, and so reports itself stopped", async () => {
    survivor({ phase: "stopped" });
    await boot(CONFIG);
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
    expect(commands()).toEqual(["runtime/stop"]);
  });

  it("leaves a live call and its provisioned credential alone, then tears down at hang-up", async () => {
    fake._sessionData["websipphone.provisioned"] = CREDENTIAL;
    survivor({ callInProgress: true });
    await boot({ account: null, allowSites: [SITE] });
    await rest();
    expect(commands()).toEqual([]);
    expect(fake._offscreenOpen).toBe(true);
    expect(credentialHeld()).toBe(true);

    report({ callInProgress: false });
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
    expect(commands()).toEqual(["runtime/stop"]);
    expect(credentialHeld()).toBe(false);
  });

  it("tears down when the end of the call is what woke the worker", async () => {
    survivor({ callInProgress: false });
    seedConfig(CONFIG);
    const mod = await import("../../src/background/service-worker.js");
    report({ callInProgress: false });
    await mod.initServiceWorker();
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
    expect(commands()).toEqual(["runtime/stop"]);
  });

  it("with a tab open, sends the start again once and never a stop", async () => {
    survivor({ callInProgress: false });
    tab(1);
    await boot(CONFIG);
    report({ callInProgress: false }); // the running runtime replays its status
    await rest();
    expect(commands()).toEqual(["runtime/start"]);
    expect(fake._offscreenOpen).toBe(true);
  });

  it("keeps the runtime when one tab closed and another opened during a call", async () => {
    fake._sessionData["websipphone.provisioned"] = CREDENTIAL;
    survivor({ callInProgress: true });
    await boot({ account: null, allowSites: [SITE] });
    fake._openTab(2, `https://${SITE}/`);
    await rest();
    report({ callInProgress: false });
    await rest();
    expect(commands()).toEqual(["runtime/start"]);
    expect(lastStart().config.a1Hash).toBe(CREDENTIAL.a1Hash);
    expect(fake._offscreenOpen).toBe(true);
    expect(credentialHeld()).toBe(true);
  });

  it("applies a config changed during a call after hang-up", async () => {
    survivor({ callInProgress: true });
    tab(1);
    await boot(CONFIG);
    seedConfig({ ...CONFIG, account: { ...ACCOUNT, password: "new-pw" } });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await rest();
    expect(commands()).toEqual([]);

    // The runtime compares this config with the one it runs, and restarts itself.
    report({ callInProgress: false });
    await vi.waitFor(() => expect(commands()).toEqual(["runtime/start"]));
    expect(lastStart().config.password).toBe("new-pw");
  });

  it("meters the microphone for a panel opened during a call", async () => {
    survivor({ callInProgress: true });
    tab(1);
    await boot(CONFIG);
    fake.runtime.onMessage.fire({ target: "background", type: "ui/panelState", open: true }, { tab: { id: 1 } }, () => {});
    await vi.waitFor(() => expect(commands()).toEqual(["runtime/micMeter"]));
  });

  it("does not create a document only to ask", async () => {
    await boot(CONFIG);
    await rest();
    expect(fake._offscreenOpen).toBe(false);
    expect(fake.sentRuntimeMessages.map((m) => (m as { type?: string }).type)).not.toContain("runtime/getStatus");
  });

  describe("when the document does not answer", () => {
    it("stops nothing and keeps the credential until a report says there is no call", async () => {
      fake._sessionData["websipphone.provisioned"] = CREDENTIAL;
      survivor(null);
      await boot({ account: null, allowSites: [SITE] });
      await rest();
      expect(commands()).toEqual([]);
      expect(credentialHeld()).toBe(true);

      report({ callInProgress: true });
      await rest();
      expect(commands()).toEqual([]);
      expect(credentialHeld()).toBe(true);

      report({ callInProgress: false });
      await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
      expect(commands()).toEqual(["runtime/stop"]);
      expect(credentialHeld()).toBe(false);
    });

    it("asks again at the next evaluation", async () => {
      survivor(null);
      await boot(CONFIG);
      await rest();
      expect(fake._offscreenOpen).toBe(true);

      survivor({ callInProgress: false });
      fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
      await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
    });

    it("with a tab open, sends the start, and again after a call that may have ignored it", async () => {
      survivor(null);
      tab(1);
      await boot(CONFIG);
      expect(commands()).toContain("runtime/start");
      expect(commands()).not.toContain("runtime/stop");
      fake.sentRuntimeMessages.length = 0;

      report({ callInProgress: true });
      await rest();
      expect(commands()).toEqual([]);

      report({ callInProgress: false });
      await rest();
      report({ callInProgress: false });
      await rest();
      expect(commands()).toEqual(["runtime/start"]);
    });
  });
});

describe("broadcast", () => {
  it("sends per-tab state to every Allow Site tab", async () => {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    fake.sentTabMessages.length = 0;
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: true }), {}, () => {});
    await vi.waitFor(() => expect(fake.sentTabMessages.length).toBeGreaterThan(0));
    const msg = fake.sentTabMessages.find((m) => m.tabId === 1)!.message as { state: { runtime: string; busy: boolean } };
    expect(msg.state.runtime).toBe("READY");
    expect(msg.state.busy).toBe(true);
  });

  it("ui/getState replies with current TabState", async () => {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    let reply: unknown;
    fake.runtime.onMessage.fire(
      { target: "background", type: "ui/getState" },
      { tab: { id: 1 } },
      (r: unknown) => (reply = r)
    );
    await vi.waitFor(() => expect(reply).toBeDefined());
    expect((reply as { state: { runtime: string } }).state.runtime).toBeDefined();
  });
});

describe("status detail relay", () => {
  async function bootTwoTabs() {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"], turn: { enabled: true, url: "turn:t", username: "u", credential: "c" } });
    fake._openTab(1, "https://crm.example.com/");
    fake._openTab(2, "https://crm.example.com/other");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    fake.sentTabMessages.length = 0;
  }

  const stateFor = (tabId: number) =>
    (fake.sentTabMessages.filter((m) => m.tabId === tabId).pop()!.message as { state: DisplayState }).state;

  it("relays every new payload field to all allow-site tabs, in sync", async () => {
    await bootTwoTabs();
    fake.runtime.onMessage.fire(
      offscreenStatus({
        registrationExpiresAt: 1_770_000_600_000,
        reconnect: { attempt: 4, nextAttemptAt: 1_770_000_016_000 },
        micDeviceLabel: "Studio Mic",
        lastError: { code: "REGISTRATION_FAILED", reasonPhrase: "403 Forbidden", failure: "CREDENTIAL_REJECTED", sipStatus: 403 }
      }),
      {},
      () => {}
    );
    await vi.waitFor(() => expect(fake.sentTabMessages.filter((m) => m.tabId === 2).length).toBeGreaterThan(0));
    for (const tabId of [1, 2]) {
      const details = stateFor(tabId).details;
      expect(details.account).toBe("1001");
      expect(details.domain).toBe("voice.example.com");
      expect(details.turnConfigured).toBe(true);
      expect(details.registrationExpiresAt).toBe(1_770_000_600_000);
      expect(details.reconnect).toEqual({ attempt: 4, nextAttemptAt: 1_770_000_016_000 });
      expect(details.micDeviceLabel).toBe("Studio Mic");
      expect(details.lastError).toEqual({ code: "REGISTRATION_FAILED", reasonPhrase: "403 Forbidden", failure: "CREDENTIAL_REJECTED", sipStatus: 403 });
    }
    expect(stateFor(1)).toEqual(stateFor(2));
    // The password never reaches a page, whatever else does.
    expect(JSON.stringify(fake.sentTabMessages)).not.toContain(ACCOUNT.password);
  });

  it("runs microphone metering only while a panel is expanded, and never levels to a collapsed tab", async () => {
    await bootTwoTabs();
    const meterCalls = () =>
      fake.sentRuntimeMessages
        .filter((m) => (m as { type?: string }).type === "runtime/micMeter")
        .map((m) => (m as { on: boolean }).on);
    const levelMessages = () => fake.sentTabMessages.filter((m) => (m.message as { type?: string }).type === "mic/level");

    // Collapsed everywhere: a level tick reaches nobody.
    fake.runtime.onMessage.fire({ target: "background", type: "offscreen/micLevel", level: 0.5 }, {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(levelMessages()).toEqual([]);
    expect(meterCalls()).toEqual([]);

    // Tab 1 expands its panel → metering on, and only tab 1 gets levels.
    fake.runtime.onMessage.fire({ target: "background", type: "ui/panelState", open: true }, { tab: { id: 1 } }, () => {});
    await vi.waitFor(() => expect(meterCalls()).toEqual([true]));
    fake.runtime.onMessage.fire({ target: "background", type: "offscreen/micLevel", level: 0.5 }, {}, () => {});
    await vi.waitFor(() => expect(levelMessages().length).toBe(1));
    expect(levelMessages()[0].tabId).toBe(1);

    // Collapsing the last open panel switches metering back off.
    fake.runtime.onMessage.fire({ target: "background", type: "ui/panelState", open: false }, { tab: { id: 1 } }, () => {});
    await vi.waitFor(() => expect(meterCalls()).toEqual([true, false]));
  });

  it("stops metering when the tab showing the panel is closed", async () => {
    await bootTwoTabs();
    fake.runtime.onMessage.fire({ target: "background", type: "ui/panelState", open: true }, { tab: { id: 1 } }, () => {});
    await new Promise((r) => setTimeout(r, 10));
    fake._closeTab(1);
    await vi.waitFor(() => {
      const meter = fake.sentRuntimeMessages.filter((m) => (m as { type?: string }).type === "runtime/micMeter");
      expect(meter[meter.length - 1]).toMatchObject({ on: false });
    });
  });

  it("routes the panel's microphone test to the offscreen runtime", async () => {
    await bootTwoTabs();
    fake.sentRuntimeMessages.length = 0;
    fake.runtime.onMessage.fire({ target: "background", type: "ui/testMic" }, { tab: { id: 1 } }, () => {});
    await vi.waitFor(() =>
      expect(fake.sentRuntimeMessages.some((m) => (m as { type?: string }).type === "runtime/testMic")).toBe(true)
    );
  });

  it("restarts a runtime that stopped itself once the microphone gate clears", async () => {
    await bootTwoTabs();
    // Blocked at start: the runtime stops itself, so the worker must not keep believing it runs.
    fake.runtime.onMessage.fire(offscreenStatus({ phase: "stopped", errors: ["MICROPHONE_BLOCKED"] }), {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    fake.sentRuntimeMessages.length = 0;
    fake.runtime.onMessage.fire(offscreenStatus({ phase: "stopped", errors: [] }), {}, () => {});
    await vi.waitFor(() =>
      expect(fake.sentRuntimeMessages.some((m) => (m as { type?: string }).type === "runtime/start")).toBe(true)
    );
  });
});

describe("content script + install", () => {
  it("registers one dynamic content script per allow site on config change", async () => {
    await boot({ account: ACCOUNT, allowSites: [] });
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await vi.waitFor(() => expect(fake.registeredScripts.length).toBe(1));
    expect(fake.registeredScripts[0]).toMatchObject({
      id: "web-sip-phone-crm.example.com",
      matches: ["https://crm.example.com/*"]
    });
  });

  it("opens options page at Allow Sites on first install", async () => {
    await boot({});
    fake.runtime.onInstalled.fire({ reason: "install" });
    await vi.waitFor(() => expect(fake.optionsOpened).toBe(1));
    expect(fake._sessionData["websipphone.openSection"]).toBe("sites");
  });

  it("registers the content script for the top frame only, with no stylesheet", async () => {
    await boot({ allowSites: ["crm.example.com"] });
    expect(fake.registeredScripts[0]).toMatchObject({ js: ["content.js"], allFrames: false });
    expect(fake.registeredScripts[0]).not.toHaveProperty("css");
  });
});

describe("revoking open tabs", () => {
  /**
   * The content scripts: tab ids with a live instance. Each answers a re-check by checking in,
   * as the real one does, with the sender Chrome would attach (never scrubbed), and withdraws on
   * a `site/revoked` — the worker's reply, or a pushed one, so the tests do not care which.
   */
  let live: Set<number>;
  let revoked: number[];
  const revokedTabs = () => [...revoked].sort();
  const rechecks = () => fake.sentTabMessages.filter((m) => (m.message as { type?: string }).type === "site/recheck");
  const withdraw = (tabId: number) => {
    if (live.delete(tabId)) {
      revoked.push(tabId);
    }
  };
  beforeEach(() => {
    live = new Set();
    revoked = [];
    fake._tabMessageHandler = (tabId, message) => {
      const type = (message as { type?: string }).type;
      if (!live.has(tabId)) {
        return undefined;
      }
      if (type === "script/ping") {
        return true;
      }
      if (type === "site/revoked") {
        withdraw(tabId);
      } else if (type === "site/recheck") {
        fake.runtime.onMessage.fire({ target: "background", type: "site/checkIn" }, fake._senderFor(tabId), (reply) => {
          if ((reply as { type?: string } | undefined)?.type === "site/revoked") {
            withdraw(tabId);
          }
        });
      }
      return undefined;
    };
  });
  /** Options' Remove revokes the permission right after `config/changed`: model it landing first. */
  const revokePermission = (host: string) => fake.permissions.remove({ origins: [`https://${host}/*`] });

  it("removing a site revokes its open tabs only, and a change that removes nothing revokes nowhere", async () => {
    fake._tabs.push(
      { id: 1, url: "https://crm.example.com/" },
      { id: 2, url: "https://app.example.com/" },
      { id: 3, url: "https://other.example.com/" }
    );
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com", "app.example.com"] });
    live = new Set([1, 2]);

    seedConfig({ account: { ...ACCOUNT, username: "1002" }, allowSites: ["crm.example.com", "app.example.com"] });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(revokedTabs()).toEqual([]);
    expect(rechecks()).toEqual([]);

    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    // Already hidden from tabs.query by the time the worker asks: only the check-in can tell.
    await revokePermission("app.example.com");
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await vi.waitFor(() => expect(revokedTabs()).toEqual([2]));
    // Every tab is asked, since none can be picked out by URL; only the removed site withdraws.
    expect(rechecks().map((m) => m.tabId).sort()).toEqual([1, 2, 3]);
    await new Promise((r) => setTimeout(r, 20));
    expect(revokedTabs()).toEqual([2]);
  });

  it("a removed site's tab is revoked whether or not its permission is gone yet", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" }, { id: 2, url: "https://app.example.com/" });
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com", "app.example.com"] });
    live = new Set([1, 2]);
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await vi.waitFor(() => expect(revokedTabs()).toEqual([2]));
    // Options' remove lands afterwards, and Chrome reports it: nothing more to withdraw.
    await revokePermission("app.example.com");
    fake.permissions.onRemoved.fire({ origins: ["https://app.example.com/*"] });
    await new Promise((r) => setTimeout(r, 20));
    expect(revokedTabs()).toEqual([2]);
  });

  // A stopped worker woken by Options' own config/changed has already read the new list in
  // init, so the in-memory diff is empty: the message must carry what changed.
  const changed = (sites?: { added: string[]; removed: string[] }) =>
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed", ...(sites ? { sites } : {}) }, {}, () => {});

  it("a cold worker revokes a removed site's open tabs from the sites named in the message", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" }, { id: 2, url: "https://app.example.com/" });
    live = new Set([1, 2]);
    await revokePermission("crm.example.com");
    await boot({ account: ACCOUNT, allowSites: ["app.example.com"] });
    changed({ added: [], removed: ["crm.example.com"] });
    await vi.waitFor(() => expect(revokedTabs()).toEqual([1]));
  });

  it("a cold worker injects into open tabs of an added site named in the message", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" });
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    // The start-up pass injected already; model the tab as script-less again for the message.
    fake._scriptTabs.clear();
    fake.executedScripts.length = 0;
    changed({ added: ["crm.example.com"], removed: [] });
    await vi.waitFor(() => expect(fake.executedScripts.map((i) => i.target.tabId)).toEqual([1]));
  });

  it("ignores named sites that the current list contradicts", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" }, { id: 2, url: "https://app.example.com/" });
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    live = new Set([1]);
    fake.executedScripts.length = 0;
    // Removed crm but it is listed again; added app but it is no longer listed.
    changed({ added: ["app.example.com"], removed: ["crm.example.com"] });
    await new Promise((r) => setTimeout(r, 20));
    expect(revokedTabs()).toEqual([]);
    expect(fake.executedScripts).toEqual([]);
  });

  // Cold wake: the message arrives while doInit is still before its own content-script sync, so
  // the two syncs overlap. Unserialized, the second write threw and aborted the handler.
  async function coldWake(config: Record<string, unknown>, sites: { added: string[]; removed: string[] }) {
    // Real storage and scripting calls take a while; with instant fakes doInit's sync finishes
    // before the handler's starts and the overlap never happens.
    const get = fake.scripting.getRegisteredContentScripts;
    fake.scripting.getRegisteredContentScripts = async () => {
      const registered = await get();
      await new Promise((r) => setTimeout(r, 15));
      return registered;
    };
    seedConfig(config);
    const mod = await import("../../src/background/service-worker.js");
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed", sites }, {}, () => {});
    await mod.initServiceWorker();
  }
  const scriptFor = (host: string) => ({ id: `web-sip-phone-${host}`, matches: [`https://${host}/*`] });

  it("a cold wake racing doInit's own sync still revokes the removed site's open tabs", async () => {
    fake.registeredScripts.push(scriptFor("crm.example.com"));
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" });
    live = new Set([1]);
    await revokePermission("crm.example.com");
    await coldWake({ account: ACCOUNT, allowSites: [] }, { added: [], removed: ["crm.example.com"] });
    await vi.waitFor(() => expect(revokedTabs()).toEqual([1]));
    expect(fake.registeredScripts).toEqual([]);
  });

  it("a cold wake racing doInit's own sync still injects into the added site's open tabs", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" });
    await coldWake({ account: ACCOUNT, allowSites: ["crm.example.com"] }, { added: ["crm.example.com"], removed: [] });
    await vi.waitFor(() => expect(fake.executedScripts.map((i) => i.target.tabId)).toEqual([1]));
    expect(fake.registeredScripts.map((s) => s.id)).toEqual(["web-sip-phone-crm.example.com"]);
  });

  it("revokes open tabs even when an earlier step of the handler throws", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" });
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    live = new Set([1]);
    fake.scripting.registerContentScripts = async () => {
      throw new Error("simulated register failure");
    };
    seedConfig({ account: ACCOUNT, allowSites: ["app.example.com"] });
    await revokePermission("crm.example.com");
    changed({ added: [], removed: ["crm.example.com"] });
    await vi.waitFor(() => expect(revokedTabs()).toEqual([1]));
  });

  it("tolerates a malformed sites field", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" });
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    live = new Set([1]);
    fake.runtime.onMessage.fire(
      { target: "background", type: "config/changed", sites: { added: "x", removed: null } },
      {},
      () => {}
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(revokedTabs()).toEqual([]);
  });

  it("a host permission revoked outside Options revokes the tabs whose origin is no longer granted", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" }, { id: 2, url: "https://app.example.com/" });
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com", "app.example.com"] });
    live = new Set([1, 2]);
    // Chrome now hides tab 2's URL from the worker; only its check-in's sender still shows it.
    fake._grantedOrigins = ["https://crm.example.com/*"];
    expect((await fake.tabs.query()).find((t) => t.id === 2)).toEqual({ id: 2 });
    fake.permissions.onRemoved.fire({ origins: ["https://app.example.com/*"] });
    await vi.waitFor(() => expect(revokedTabs()).toEqual([2]));
  });

  it("a cold worker woken by the revoke still finds the tab, and the tab stops counting", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" });
    live = new Set([1]);
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    const mod = await import("../../src/background/service-worker.js");
    await mod.initServiceWorker();
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    await revokePermission("crm.example.com");
    fake.permissions.onRemoved.fire({ origins: ["https://crm.example.com/*"] });
    await vi.waitFor(() => expect(revokedTabs()).toEqual([1]));
    // No Allow Site tab the extension may still run on: the runtime goes with it.
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
  });

  describe("judging a check-in", () => {
    const checkIn = async (sender: unknown) => {
      const replies: unknown[] = [];
      fake.runtime.onMessage.fire({ target: "background", type: "site/checkIn" }, sender, (r) => replies.push(r));
      await vi.waitFor(() => expect(replies).toHaveLength(1));
      return replies[0];
    };
    const REVOKED = { target: "content", type: "site/revoked" };

    beforeEach(() => {
      fake._tabs.push({ id: 1, url: "https://crm.example.com/app" });
    });

    it("a still-allowed, still-granted page is left alone", async () => {
      await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
      expect(await checkIn(fake._senderFor(1))).toBeUndefined();
    });

    it("an unlisted page is told to withdraw", async () => {
      await boot({ account: ACCOUNT, allowSites: ["app.example.com"] });
      expect(await checkIn(fake._senderFor(1))).toEqual(REVOKED);
    });

    it("a listed page whose host permission is gone is told to withdraw", async () => {
      fake._grantedOrigins = [];
      await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
      expect(await checkIn(fake._senderFor(1))).toEqual(REVOKED);
    });

    it("a prerendered page is judged on its site alone, never for being prerendered", async () => {
      await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
      expect(await checkIn(fake._senderFor(1, { documentLifecycle: "prerender" }))).toBeUndefined();
      fake._grantedOrigins = [];
      expect(await checkIn(fake._senderFor(1, { documentLifecycle: "prerender" }))).toEqual(REVOKED);
    });

    it("a sub-frame is judged on its own document's URL", async () => {
      await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
      const frame = { tab: { id: 1, url: "https://crm.example.com/app" }, frameId: 4 };
      expect(await checkIn({ ...frame, url: "https://crm.example.com/embed" })).toBeUndefined();
      expect(await checkIn({ ...frame, url: "https://ads.example.net/" })).toEqual(REVOKED);
    });

    it("no URL, or a grant Chrome cannot answer, is no verdict", async () => {
      await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
      expect(await checkIn({ frameId: 0 })).toBeUndefined();
      fake.permissions.contains = async () => {
        throw new Error("simulated contains failure");
      };
      expect(await checkIn(fake._senderFor(1))).toBeUndefined();
    });
  });

  it("repeated hellos from an allowed page open one grace window and never push its deadline back", async () => {
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake._openTab(1, "https://crm.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    const sender = { tab: { id: 1, url: "https://crm.example.com/" }, url: "https://crm.example.com/", frameId: 0 };
    const hello = () => fake.runtime.onMessage.fire({ target: "background", type: "page/hello" }, sender, () => {});
    const lastFault = () =>
      (
        fake.sentRuntimeMessages.filter((m) => (m as { target?: string }).target === "options").at(-1) as {
          state: DisplayState;
        }
      ).state.details.provisionFault;
    vi.useFakeTimers();
    try {
      hello();
      await vi.advanceTimersByTimeAsync(6_000);
      hello();
      hello();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(lastFault()).toBe("NOT_RECEIVED");
      // A hello after the fault leaves it standing and opens no new window.
      hello();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(lastFault()).toBe("NOT_RECEIVED");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("injection into already-open tabs", () => {
  const injectedTabs = () => fake.executedScripts.map((s) => s.target.tabId).sort((a, b) => a - b);
  const pings = () => fake.sentTabMessages.filter((m) => (m.message as { type?: string }).type === "script/ping");
  /** Tabs whose content script is alive: they answer the ping, as the real instance does. */
  function liveScripts(ids: number[]) {
    const live = new Set(ids);
    fake._tabMessageHandler = (tabId, message) =>
      (message as { type?: string }).type === "script/ping" && live.has(tabId) ? true : undefined;
    return live;
  }
  const changed = (sites: { added: string[]; removed: string[] }) =>
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed", sites }, {}, () => {});

  it("a worker start injects into the open Allow Site tabs that have no script, and nowhere else", async () => {
    fake._tabs.push(
      { id: 1, url: "https://crm.example.com/queue" },
      { id: 2, url: "https://other.example.com/" },
      { id: 3, url: "http://crm.example.com/" }, // public host over plain http: not an Allow Site match
      { id: 4, url: "http://192.168.31.55:8080/agent" },
      { id: 5, url: "chrome://extensions/" },
      { id: 6, url: "https://crm.example.com/live" }
    );
    liveScripts([6]);
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com", "192.168.31.55"] });
    expect(injectedTabs()).toEqual([1, 4]);
    for (const s of fake.executedScripts) {
      expect(s).toEqual({ target: { tabId: s.target.tabId, allFrames: false }, files: ["content.js"] });
    }
    expect(fake.optionsOpened).toBe(0);
  });

  it("pings the top frame only, and only tabs that pass the URL and grant filters", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" }, { id: 2, url: "https://other.example.com/" });
    await boot({ allowSites: ["crm.example.com"] });
    expect(pings().map((m) => m.tabId)).toEqual([1]);
    expect(pings()[0].options).toEqual({ frameId: 0 });
  });

  it("scale: 20 Allow Site tabs over 3 sites plus 10 others inject exactly the dead ones, once each", async () => {
    const hosts = ["a.example.com", "b.example.com", "c.example.com"];
    const dead: number[] = [];
    const alive: number[] = [];
    for (let id = 1; id <= 20; id++) {
      fake._tabs.push({ id, url: `https://${hosts[id % 3]}/page${id}` });
      (id % 4 === 0 ? alive : dead).push(id);
    }
    for (let id = 21; id <= 30; id++) {
      fake._tabs.push({ id, url: `https://elsewhere${id}.example.org/` });
    }
    liveScripts(alive);
    await boot({ allowSites: hosts });
    expect(injectedTabs()).toEqual(dead);
    for (const s of fake.executedScripts) {
      expect(s).toEqual({ target: { tabId: s.target.tabId, allFrames: false }, files: ["content.js"] });
    }
  });

  it("skips tabs whose host permission is not granted, and one failing tab does not stop the rest", async () => {
    fake._tabs.push(
      { id: 1, url: "https://crm.example.com/" },
      { id: 2, url: "https://app.example.com/" },
      { id: 3, url: "https://app.example.com/b" }
    );
    fake._grantedOrigins = ["https://app.example.com/*"];
    fake._failInjectTabs.add(2);
    await boot({ allowSites: ["crm.example.com", "app.example.com"] });
    expect(injectedTabs()).toEqual([3]);
  });

  it("a worker woken cold by a page's hello injects nothing when every script is alive", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/a" }, { id: 2, url: "https://app.example.com/b" });
    liveScripts([1, 2]);
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com", "app.example.com"] });
    const mod = await import("../../src/background/service-worker.js");
    fake.runtime.onMessage.fire({ target: "background", type: "page/hello" }, fake._senderFor(1), () => {});
    await mod.initServiceWorker();
    expect(pings().map((m) => m.tabId).sort()).toEqual([1, 2]);
    expect(fake.executedScripts).toEqual([]);
  });

  it("install and update inject at boot, not again from onInstalled; install still opens Options", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" });
    await boot({ allowSites: ["crm.example.com"] });
    expect(injectedTabs()).toEqual([1]);

    // The injected tab now has a script; had the injection run again it would be a duplicate.
    fake._scriptTabs.clear();
    fake.executedScripts.length = 0;
    fake.runtime.onInstalled.fire({ reason: "update" });
    fake.runtime.onInstalled.fire({ reason: "chrome_update" });
    fake.runtime.onInstalled.fire({ reason: "install" });
    await vi.waitFor(() => expect(fake.optionsOpened).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.executedScripts).toEqual([]);
    expect(fake._sessionData["websipphone.openSection"]).toBe("sites");
  });

  it("adding a site injects into its open tabs only; sites already allowed are left alone", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" }, { id: 2, url: "https://app.example.com/" });
    liveScripts([1]);
    await boot({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    fake.executedScripts.length = 0;
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com", "app.example.com"] });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await vi.waitFor(() => expect(injectedTabs()).toEqual([2]));

    // A config change that adds nothing (an account edit) injects nowhere.
    fake.executedScripts.length = 0;
    seedConfig({ account: { ...ACCOUNT, username: "1002" }, allowSites: ["crm.example.com", "app.example.com"] });
    fake.runtime.onMessage.fire({ target: "background", type: "config/changed" }, {}, () => {});
    await vi.waitFor(() =>
      expect(fake.sentRuntimeMessages.some((m) => JSON.stringify(m).includes("sip:1002@"))).toBe(true)
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.executedScripts).toEqual([]);
  });

  it("a cold wake by a config/changed that added a site injects into its script-less tab exactly once", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/" });
    // A slow injection keeps doInit's start-up pass in flight while the handler's pass starts;
    // unserialized, the handler's ping would land before the first script is up.
    const executeScript = fake.scripting.executeScript;
    fake.scripting.executeScript = async (...args: Parameters<typeof executeScript>) => {
      await new Promise((res) => setTimeout(res, 30));
      return executeScript(...args);
    };
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    const mod = await import("../../src/background/service-worker.js");
    changed({ added: ["crm.example.com"], removed: [] });
    await mod.initServiceWorker();
    await vi.waitFor(() => expect(pings().length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 80));
    expect(injectedTabs()).toEqual([1]);
  });

  it("a tab that never answers the ping does not hold up the others, and is injected after the timeout", async () => {
    fake._tabs.push({ id: 1, url: "https://crm.example.com/hung" }, { id: 2, url: "https://crm.example.com/dead" });
    fake._tabMessageHandler = (tabId, message) =>
      (message as { type?: string }).type === "script/ping" && tabId === 1 ? new Promise(() => {}) : undefined;
    seedConfig({ account: ACCOUNT, allowSites: ["crm.example.com"] });
    const mod = await import("../../src/background/service-worker.js");
    const init = mod.initServiceWorker();
    await vi.waitFor(() => expect(injectedTabs()).toEqual([2]));
    await init; // settles once the timeout has passed
    expect(injectedTabs()).toEqual([1, 2]);
  }, 5000);
});

describe("host-page provisioning", () => {
  const PROV = {
    sipDomain: "voice.example.com",
    wssUrl: "wss://voice.example.com:7443/ws",
    account: "2001",
    a1Hash: "0123456789abcdef0123456789abcdef",
    expiresAt: Date.now() + 3_600_000
  };
  const SITE_SENDER = { tab: { id: 1, url: "https://crm.example.com/app" }, frameId: 0 };
  const SITE = "crm.example.com";

  /** Flush the promise chain evaluate() runs on; works under fake timers, unlike vi.waitFor. */
  async function settle(ticks = 40) {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  }

  const runtimeTypes = () =>
    fake.sentRuntimeMessages.map((m) => (m as { type?: string }).type).filter((t) => t?.startsWith("runtime/"));
  const starts = () =>
    fake.sentRuntimeMessages.filter((m) => (m as { type?: string }).type === "runtime/start") as Array<{
      config: Record<string, unknown>;
    }>;
  const lastStart = () => starts()[starts().length - 1];

  function fire(msg: Record<string, unknown>, sender: unknown = SITE_SENDER, respond: (r?: unknown) => void = () => {}) {
    fake.runtime.onMessage.fire({ target: "background", ...msg }, sender, respond);
  }
  const provision = (credential: Record<string, unknown> = PROV, sender: unknown = SITE_SENDER) =>
    fire({ type: "page/provision", credential }, sender);
  const deprovision = (sender: unknown = SITE_SENDER) => fire({ type: "page/deprovision" }, sender);

  /** Boot with one open Allow Site tab; `account` null means no manual credential at all. */
  async function bootWithTab(account: Record<string, unknown> | null = null, extra: Record<string, unknown> = {}) {
    await boot({ account, allowSites: [SITE], ...extra });
    fake._openTab(1, "https://crm.example.com/app");
    if (account) {
      await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    } else {
      await new Promise((r) => setTimeout(r, 10));
    }
    fake.sentRuntimeMessages.length = 0;
  }

  it("1. provisions a credential the runtime starts with, and never writes it to local storage", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));

    const cfg = lastStart().config;
    expect(cfg.a1Hash).toBe(PROV.a1Hash);
    expect(cfg.credentialSource).toBe("provisioned");
    expect(cfg.sipUri).toBe("sip:2001@voice.example.com");
    expect(cfg.serverUrl).toBe(PROV.wssUrl); // verbatim: nothing derived from it
    expect("password" in cfg).toBe(false);

    expect(fake._sessionData["websipphone.provisioned"]).toMatchObject({
      ...PROV,
      origin: "https://crm.example.com"
    });
    // The one storage area the Options page reads must never learn a provisioned secret.
    expect(JSON.stringify(fake._localData)).not.toContain(PROV.a1Hash);
  });

  it("2. ignores page messages from an unallowed site, a subframe, or no tab at all", async () => {
    await bootWithTab();
    provision(PROV, { tab: { id: 2, url: "https://evil.example/" } });
    provision(PROV, { ...SITE_SENDER, frameId: 3 });
    provision(PROV, {});
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
    expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
  });

  it("3. a provisioned credential takes precedence over the manual account", async () => {
    await bootWithTab(ACCOUNT);
    fake.runtime.onMessage.fire(offscreenStatus(), {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    fake.sentRuntimeMessages.length = 0;

    provision();
    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    expect(lastStart().config).toMatchObject({ sipUri: "sip:2001@voice.example.com", credentialSource: "provisioned" });
  });

  it("4. re-provisioning a different credential restarts; an identical one does not", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));

    provision({ ...PROV, account: "2002" });
    await vi.waitFor(() => expect(starts().length).toBe(2));
    expect(runtimeTypes()).toEqual(["runtime/start", "runtime/stop", "runtime/start"]);
    expect(lastStart().config.sipUri).toBe("sip:2002@voice.example.com");

    fake.sentRuntimeMessages.length = 0;
    provision({ ...PROV, account: "2002" });
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
  });

  it("5. deprovisioning falls back to the manual account", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentRuntimeMessages.length = 0;

    deprovision();
    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    expect(lastStart().config).toMatchObject({ sipUri: "sip:1001@voice.example.com", credentialSource: "manual" });
    expect(lastStart().config.password).toBe(ACCOUNT.password);
    expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
  });

  it("5b. deprovisioning with no manual account stops the runtime outright", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    fake.sentRuntimeMessages.length = 0;

    deprovision();
    await vi.waitFor(() => {
      expect(runtimeTypes()).toEqual(["runtime/stop"]);
      expect(fake._offscreenOpen).toBe(false);
    });
  });

  it("6. an expired credential is dropped, and one that arrives expired is never taken", async () => {
    await bootWithTab(ACCOUNT);
    vi.useFakeTimers();
    try {
      provision({ ...PROV, expiresAt: Date.now() + 5000 });
      await settle();
      expect(lastStart().config.credentialSource).toBe("provisioned");
      fake.sentRuntimeMessages.length = 0;

      await vi.advanceTimersByTimeAsync(5001);
      await settle();
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
      expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]);
      expect(lastStart().config).toMatchObject({ sipUri: "sip:1001@voice.example.com", credentialSource: "manual" });

      fake.sentRuntimeMessages.length = 0;
      provision({ ...PROV, expiresAt: Date.now() - 1 });
      await settle();
      expect(runtimeTypes()).toEqual([]);
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("7. losing the last Allow Site tab clears the credential for good", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentRuntimeMessages.length = 0;

    fake._closeTab(1);
    await vi.waitFor(() => {
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
      expect(runtimeTypes()).toContain("runtime/stop");
    });

    fake.sentRuntimeMessages.length = 0;
    fake._openTab(1, "https://crm.example.com/app");
    await vi.waitFor(() => expect(starts().length).toBe(1));
    expect(lastStart().config).toMatchObject({ sipUri: "sip:1001@voice.example.com", credentialSource: "manual" });
  });

  it("7b. a tab that comes back mid-call keeps the credential, and hang-up does not recycle the runtime", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: true }), {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    fake.sentRuntimeMessages.length = 0;

    fake._closeTab(1);
    await new Promise((r) => setTimeout(r, 10));
    // The call keeps the runtime, and the credential is still held while it does.
    expect(fake._sessionData["websipphone.provisioned"]).toBeDefined();
    expect(runtimeTypes()).not.toContain("runtime/stop");

    fake._openTab(1, "https://crm.example.com/app");
    await new Promise((r) => setTimeout(r, 10));
    fake.sentRuntimeMessages.length = 0;
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: false }), {}, () => {});
    await new Promise((r) => setTimeout(r, 20));

    expect(runtimeTypes()).toEqual([]);
    expect(fake._offscreenOpen).toBe(true);
    expect(fake._sessionData["websipphone.provisioned"]).toBeDefined();
    expect(lastTabState().details.provisionStatus).toBe("ACTIVE");
    expect(lastTabState().details.credentialSource).toBe("PROVISIONED");
  });

  it("7c. with no tab back at hang-up, the credential is dropped and the runtime torn down then", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: true }), {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    fake.sentRuntimeMessages.length = 0;

    fake._closeTab(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(fake._sessionData["websipphone.provisioned"]).toBeDefined();
    expect(fake._offscreenOpen).toBe(true);

    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: false }), {}, () => {});
    await vi.waitFor(() => {
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
      expect(runtimeTypes()).toContain("runtime/stop");
      expect(fake._offscreenOpen).toBe(false);
    });
  });

  it("7d. the teardown broadcast keeps the last measured microphone", async () => {
    await bootWithTab(ACCOUNT);
    const mic = () => lastOptionsState().link.microphone;
    const status = (microphone: string, extra: Record<string, unknown> = {}) => {
      const m = offscreenStatus(extra) as unknown as { status: { link: Record<string, string> } };
      m.status.link.microphone = microphone;
      fake.runtime.onMessage.fire(m, {}, () => {});
    };

    status("ok");
    await new Promise((r) => setTimeout(r, 10));
    expect(mic()).toBe("ok");

    fake._closeTab(1); // no call: torn down, offscreenStatus becomes null
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(false));
    expect(mic()).toBe("ok");

    // A fresh runtime that has not measured yet does not erase it either...
    fake._openTab(1, "https://crm.example.com/app");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    status("unknown", { phase: "connecting" });
    await new Promise((r) => setTimeout(r, 10));
    expect(mic()).toBe("ok");

    // ...but a new measurement wins immediately.
    status("blocked", { errors: ["MICROPHONE_BLOCKED"] });
    await new Promise((r) => setTimeout(r, 10));
    expect(mic()).toBe("blocked");
  });

  it("8. a manual edit made while provisioned is deferred, not applied", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentRuntimeMessages.length = 0;

    seedConfig({ account: { ...ACCOUNT, password: "new-pw" }, allowSites: [SITE] });
    fire({ type: "config/changed" }, {});
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]); // the provisioned registration is untouched

    deprovision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    expect(lastStart().config.password).toBe("new-pw");
  });

  it("9. page/hello answers an allowed sender with the current tab state, and nobody else", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));

    let reply: unknown = "unset";
    fire({ type: "page/hello" }, SITE_SENDER, (r) => (reply = r));
    await vi.waitFor(() => expect(reply).not.toBe("unset"));
    const state = (reply as { state: DisplayState }).state;
    expect(state.details.credentialSource).toBe("PROVISIONED");
    expect(state.details.provisionedBy).toBe("https://crm.example.com");
    expect(state.details.account).toBe("2001");
    expect(state.details.domain).toBe("voice.example.com");

    let denied: unknown = "unset";
    fire({ type: "page/hello" }, { tab: { id: 2, url: "https://evil.example/" } }, (r) => (denied = r));
    await vi.waitFor(() => expect(denied).not.toBe("unset"));
    expect(denied).toEqual({ declined: true });
  });

  it("9b. a hello that wakes a cold worker waits for the config and is answered, never declined", async () => {
    seedConfig({ account: null, allowSites: [SITE] });
    let release!: () => void;
    fake._storageGate = new Promise<void>((resolve) => (release = resolve));
    const mod = await import("../../src/background/service-worker.js");
    const init = mod.initServiceWorker();
    // Registered in the first turn, before any storage read has resolved.
    expect(fake.runtime.onMessage.listeners).toHaveLength(1);
    expect(fake.tabs.onRemoved.listeners).toHaveLength(1);

    // Kept apart: the allowed hello also waits on the grant check, so the two may finish in
    // either order.
    const siteReplies: unknown[] = [];
    const evilReplies: unknown[] = [];
    fire({ type: "page/hello" }, SITE_SENDER, (r) => siteReplies.push(r));
    fire({ type: "page/hello" }, { tab: { id: 2, url: "https://evil.example/" } }, (r) => evilReplies.push(r));
    await settle();
    expect([...siteReplies, ...evilReplies]).toEqual([]); // held, not declined

    fake._storageGate = null;
    release();
    await init;
    await vi.waitFor(() => expect([...siteReplies, ...evilReplies]).toHaveLength(2));
    expect((siteReplies[0] as { state: DisplayState }).state).toBeDefined();
    expect(evilReplies[0]).toEqual({ declined: true });
  });

  it("9c. a site not in Allow Sites and a sub-frame are declined", async () => {
    await bootWithTab();
    const replies: unknown[] = [];
    const respond = (r: unknown) => replies.push(r);
    fire({ type: "page/hello" }, { tab: { id: 3, url: "https://other.example/" }, frameId: 0 }, respond);
    fire({ type: "page/hello" }, { ...SITE_SENDER, frameId: 3 }, respond);
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies).toEqual([{ declined: true }, { declined: true }]);
  });

  it("9d. a prerendered document gets no decision: not a decline, no grace window, no provision", async () => {
    await bootWithTab();
    const replies: unknown[] = [];
    const sender = { ...SITE_SENDER, documentLifecycle: "prerender" };
    vi.useFakeTimers();
    try {
      fire({ type: "page/hello" }, sender, (r) => replies.push(r));
      await vi.advanceTimersByTimeAsync(0);
      expect(replies).toEqual([undefined]);
      // No grace window was armed for it, so no NOT_RECEIVED fault however long it waits.
      await vi.advanceTimersByTimeAsync(60_000);
      const faults = fake.sentRuntimeMessages
        .filter((m) => (m as { target?: string }).target === "options")
        .map((m) => (m as { state: DisplayState }).state.details.provisionFault);
      expect(faults).not.toContain("NOT_RECEIVED");
    } finally {
      vi.useRealTimers();
    }
    provision(PROV, sender);
    await settle();
    expect(starts().length).toBe(0);
  });

  it("10. the a1Hash never reaches a broadcast", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.runtime.onMessage.fire(offscreenStatus(), {}, () => {});
    await vi.waitFor(() => expect(fake.sentTabMessages.length).toBeGreaterThan(0));
    expect(JSON.stringify(fake.sentTabMessages)).not.toContain(PROV.a1Hash);
  });

  it("11. a restarted worker comes back with the provisioned credential", async () => {
    // The worker is killed and revived under a tab that never went away, so the tab is already
    // there when init runs — exactly the case where the credential must survive.
    fake._openTab(1, "https://crm.example.com/app");
    fake._sessionData["websipphone.provisioned"] = { ...PROV, origin: "https://crm.example.com" };
    await boot({ account: ACCOUNT, allowSites: [SITE] });
    await vi.waitFor(() => expect(starts().length).toBe(1));
    expect(lastStart().config).toMatchObject({
      sipUri: "sip:2001@voice.example.com",
      credentialSource: "provisioned",
      a1Hash: PROV.a1Hash
    });
  });

  /** The most recent state broadcast to tab 1 — what a page would actually be looking at. */
  const lastTabState = () =>
    (fake.sentTabMessages.filter((m) => m.tabId === 1).pop()!.message as { state: DisplayState }).state;

  /** The most recent state broadcast to the Options page — what the provisioning banner reads. */
  const optionsStates = () =>
    fake.sentRuntimeMessages.filter(
      (m) => (m as { target?: string; type?: string }).target === "options" && (m as { type?: string }).type === "state/update"
    ) as Array<{ state: DisplayState }>;
  const lastOptionsState = () => optionsStates()[optionsStates().length - 1].state;

  it("12. identity describes the running registration, not the credential waiting behind it", async () => {
    await bootWithTab(ACCOUNT);
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: true }), {}, () => {});
    await new Promise((r) => setTimeout(r, 10));
    fake.sentTabMessages.length = 0;
    fake.sentRuntimeMessages.length = 0;

    provision();
    await vi.waitFor(() => expect(fake.sentTabMessages.length).toBeGreaterThan(0));
    // The swap is deferred for the length of the call, so the UA is still registered as 1001.
    // Reporting the provisioned identity here would name a registration that does not exist.
    expect(runtimeTypes()).toEqual([]);
    const during = lastTabState();
    expect(during.details.credentialSource).toBe("MANUAL");
    expect(during.details.account).toBe("1001");
    // The provision-status fields answer the other question — what is *held* — so they name the
    // credential whose swap is still waiting on the call, while account/credentialSource above
    // keep describing the registration that actually exists.
    expect(during.details.provisionedBy).toBe("https://crm.example.com");
    expect(during.details.provisionStatus).toBe("ACTIVE");
    expect(during.details.provisionedAccount).toBe("2001");

    fake.sentTabMessages.length = 0;
    fake.runtime.onMessage.fire(offscreenStatus({ callInProgress: false }), {}, () => {});
    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    await vi.waitFor(() => expect(lastTabState().details.credentialSource).toBe("PROVISIONED"));
    expect(lastTabState().details.account).toBe("2001");
    expect(lastTabState().details.provisionedBy).toBe("https://crm.example.com");
  });

  it("13. removing the provisioning site from Allow Sites revokes its credential", async () => {
    await boot({ account: ACCOUNT, allowSites: [SITE, "portal.example.com"] });
    fake._openTab(1, "https://crm.example.com/app");
    fake._openTab(2, "https://portal.example.com/");
    await vi.waitFor(() => expect(fake._offscreenOpen).toBe(true));
    provision();
    await vi.waitFor(() => expect(fake._sessionData["websipphone.provisioned"]).toBeDefined());
    fake.sentRuntimeMessages.length = 0;

    // Another Allow Site tab stays open, so the last-tab rule in evaluate() does not fire:
    // only the withdrawn permission can account for the credential going away.
    seedConfig({ account: ACCOUNT, allowSites: ["portal.example.com"] });
    fire({ type: "config/changed" }, {});
    await vi.waitFor(() => {
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
      expect(lastStart()?.config).toMatchObject({ sipUri: "sip:1001@voice.example.com", credentialSource: "manual" });
    });
  });

  it("14. the sender gate takes the sending document's URL and a strict frame 0", async () => {
    await bootWithTab();
    provision(PROV, { tab: { id: 1, url: "https://crm.example.com/app" } }); // no frameId at all
    provision(PROV, { ...SITE_SENDER, url: "https://evil.example/embed" }); // document ≠ tab URL
    provision(PROV, { ...SITE_SENDER, documentLifecycle: "prerender" }); // never shown to anybody
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
    expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();

    // The same message from a real main-frame document on an Allow Site is taken, and the
    // origin recorded is the document's own.
    provision(PROV, { frameId: 0, tab: { id: 1 }, url: "https://crm.example.com/other" });
    await vi.waitFor(() => expect(starts().length).toBe(1));
    expect(fake._sessionData["websipphone.provisioned"]).toMatchObject({ origin: "https://crm.example.com" });
  });

  it("14b. a listed site whose host permission was revoked can neither read state nor provision", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentRuntimeMessages.length = 0;

    // Revoked in chrome://extensions: the site is still in Allow Sites, its content script still
    // running until the re-check reaches it.
    fake._grantedOrigins = [];
    const replies: unknown[] = [];
    fire({ type: "page/hello" }, SITE_SENDER, (r) => replies.push(r));
    await vi.waitFor(() => expect(replies).toEqual([{ declined: true }]));
    provision({ ...PROV, account: "2002" });
    deprovision();
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
    expect(fake._sessionData["websipphone.provisioned"]).toMatchObject({ account: "2001" });

    // A grant Chrome cannot answer counts as not granted.
    fake._grantedOrigins = null;
    fake.permissions.contains = async () => {
      throw new Error("simulated contains failure");
    };
    replies.length = 0;
    fire({ type: "page/hello" }, SITE_SENDER, (r) => replies.push(r));
    await vi.waitFor(() => expect(replies).toEqual([{ declined: true }]));
  });

  it("15. a provision and a deprovision fired back-to-back settle consistently", async () => {
    await bootWithTab(ACCOUNT);
    fake.sentRuntimeMessages.length = 0;

    // Neither is awaited: without serialization the deprovision's clear and the provision's
    // write race, and memory and session storage can end up disagreeing.
    provision();
    deprovision();
    await new Promise((r) => setTimeout(r, 30));

    expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
    expect(runtimeTypes()[runtimeTypes().length - 1]).toBe("runtime/start");
    expect(lastStart().config).toMatchObject({ sipUri: "sip:1001@voice.example.com", credentialSource: "manual" });
    expect(JSON.stringify(lastStart().config)).not.toContain(PROV.a1Hash);
  });

  it("16. a malformed account or realm is ignored even from an allowed sender", async () => {
    await bootWithTab();
    provision({ ...PROV, sipDomain: "bad host" });
    provision({ ...PROV, account: "20 01" });
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
    expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
  });

  it("17. a mic-blocked provisioned runtime reports MIC_UNAVAILABLE, and deprovision restores MANUAL", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentTabMessages.length = 0;

    fake.runtime.onMessage.fire(
      offscreenStatus({
        phase: "stopped",
        errors: ["MICROPHONE_BLOCKED"],
        link: { registration: "down", websocket: "down", microphone: "blocked", media: "idle" },
        lastError: { code: "MICROPHONE_BLOCKED", reasonPhrase: "microphone unavailable" }
      }),
      {},
      () => {}
    );
    await vi.waitFor(() => expect(fake.sentTabMessages.length).toBeGreaterThan(0));
    expect(toPageState(lastTabState())).toMatchObject({
      registration: "UNREGISTERED",
      microphone: "DENIED",
      error: "MIC_UNAVAILABLE",
      credentialSource: "PROVISIONED",
      account: "2001"
    });

    fake.sentRuntimeMessages.length = 0;
    deprovision();
    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    expect(lastStart().config).toMatchObject({ sipUri: "sip:1001@voice.example.com", credentialSource: "manual" });

    // The bookkeeping survived the mic-blocked stop: the next status is attributed to the
    // manual runtime that is now actually running.
    fake.sentTabMessages.length = 0;
    fake.runtime.onMessage.fire(offscreenStatus(), {}, () => {});
    await vi.waitFor(() => expect(fake.sentTabMessages.length).toBeGreaterThan(0));
    expect(toPageState(lastTabState())).toMatchObject({
      registration: "REGISTERED",
      credentialSource: "MANUAL",
      account: "1001"
    });
  });

  it("18. a far-future expiry re-arms the clamped timer instead of dropping the credential", async () => {
    await bootWithTab(ACCOUNT);
    vi.useFakeTimers();
    try {
      // setTimeout's delay is a signed 32-bit int, so this expiry cannot be armed in one go.
      provision({ ...PROV, expiresAt: Date.now() + 2 ** 31 + 60_000 });
      await settle();
      expect(fake._sessionData["websipphone.provisioned"]).toBeDefined();

      await vi.advanceTimersByTimeAsync(2 ** 31 - 1);
      await settle();
      expect(fake._sessionData["websipphone.provisioned"]).toBeDefined(); // re-armed, not expired

      await vi.advanceTimersByTimeAsync(61_000);
      await settle();
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
      expect(lastStart().config).toMatchObject({ sipUri: "sip:1001@voice.example.com", credentialSource: "manual" });
    } finally {
      vi.useRealTimers();
    }
  });
  it("19. a manual override holds the provisioned credential without applying it", async () => {
    await bootWithTab(ACCOUNT, { manualOverride: true });
    fake.sentRuntimeMessages.length = 0;

    provision();
    await vi.waitFor(() => expect(fake._sessionData["websipphone.provisioned"]).toBeDefined());
    await new Promise((r) => setTimeout(r, 20));

    // Validated and stored, but the manual registration is left exactly as it was: the
    // fingerprint the runtime was started with has not changed.
    expect(runtimeTypes()).toEqual([]);
    const held = fake._sessionData["websipphone.provisioned"] as Record<string, unknown>;
    expect(held).toMatchObject({ ...PROV, origin: "https://crm.example.com" });
    expect(typeof held.receivedAt).toBe("number");
    expect(held.receivedAt as number).toBeGreaterThan(0);

    expect(lastOptionsState().details).toMatchObject({
      account: "1001",
      credentialSource: "MANUAL",
      provisionStatus: "OVERRIDDEN",
      provisionedAccount: "2001",
      provisionedDomain: "voice.example.com",
      provisionedBy: "https://crm.example.com",
      provisionLastSyncAt: held.receivedAt,
      provisionFault: null,
      manualOverride: true
    });
  });

  it("20. clearing the override swaps the registration to the credential already held", async () => {
    await bootWithTab(ACCOUNT, { manualOverride: true });
    provision();
    await vi.waitFor(() => expect(fake._sessionData["websipphone.provisioned"]).toBeDefined());
    fake.sentRuntimeMessages.length = 0;

    // "Clear override" is an ordinary config write plus config/changed — no provisioning
    // message of its own; the held credential simply wins the next fingerprint comparison.
    seedConfig({ account: ACCOUNT, allowSites: [SITE], manualOverride: false });
    fire({ type: "config/changed" }, {});

    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    expect(lastStart().config).toMatchObject({ sipUri: "sip:2001@voice.example.com", credentialSource: "provisioned" });
    expect(lastOptionsState().details).toMatchObject({
      account: "2001",
      credentialSource: "PROVISIONED",
      provisionStatus: "ACTIVE",
      manualOverride: false
    });
  });

  it("21. saving a manual account while provisioned establishes the override", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentRuntimeMessages.length = 0;

    seedConfig({ account: { ...ACCOUNT, username: "1002" }, allowSites: [SITE], manualOverride: true });
    fire({ type: "config/changed" }, {});

    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/stop", "runtime/start"]));
    expect(lastStart().config).toMatchObject({ sipUri: "sip:1002@voice.example.com", credentialSource: "manual" });
    // The credential is not revoked by being overridden — it is still held, and still shown.
    expect(fake._sessionData["websipphone.provisioned"]).toBeDefined();
    expect(lastOptionsState().details).toMatchObject({
      account: "1002",
      credentialSource: "MANUAL",
      provisionStatus: "OVERRIDDEN",
      provisionedAccount: "2001",
      manualOverride: true
    });
  });

  it("22. a hello with nothing held faults once the grace window runs out", async () => {
    await bootWithTab();
    vi.useFakeTimers();
    try {
      fire({ type: "page/hello" });
      await settle();
      await vi.advanceTimersByTimeAsync(9_000);
      await settle();
      expect(optionsStates().every((m) => m.state.details.provisionFault === null)).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(lastOptionsState().details.provisionFault).toBe("NOT_RECEIVED");
      expect(lastOptionsState().details.provisionStatus).toBe("NONE");
    } finally {
      vi.useRealTimers();
    }
  });

  it("23. a provision inside the grace window faults not at all and records its sync time", async () => {
    await bootWithTab();
    vi.useFakeTimers();
    try {
      fire({ type: "page/hello" });
      await settle();
      await vi.advanceTimersByTimeAsync(5_000);
      const at = Date.now();
      provision({ ...PROV, expiresAt: at + 3_600_000 });
      await settle();
      expect(lastOptionsState().details).toMatchObject({
        provisionFault: null,
        provisionStatus: "ACTIVE",
        provisionLastSyncAt: at
      });

      // The window is closed, not merely satisfied: its deadline passing reports nothing.
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();
      expect(lastOptionsState().details.provisionFault).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("24. a rejected provision faults as INVALID at once, and the next valid one clears it", async () => {
    await bootWithTab();
    provision({ ...PROV, a1Hash: "not-a-hash" });
    await vi.waitFor(() => expect(lastOptionsState().details.provisionFault).toBe("INVALID"));
    expect(runtimeTypes()).toEqual([]);
    expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();

    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    expect(lastOptionsState().details).toMatchObject({ provisionFault: null, provisionStatus: "ACTIVE" });
  });

  it("25. ui/resync clears the fault, tells every surface, and reopens the window", async () => {
    await bootWithTab();
    vi.useFakeTimers();
    try {
      fire({ type: "page/hello" });
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();
      expect(lastOptionsState().details.provisionFault).toBe("NOT_RECEIVED");

      fake.sentTabMessages.length = 0;
      fake.sentRuntimeMessages.length = 0;
      fire({ type: "ui/resync" }, {});
      await settle();

      // Every Allow Site tab is told, so the content script republishes to its page, and the
      // Options page is told too — that is where the banner reads the fault from.
      expect(fake.sentTabMessages.filter((m) => m.tabId === 1).length).toBeGreaterThan(0);
      expect(lastTabState().details.provisionFault).toBeNull();
      expect(lastOptionsState().details.provisionFault).toBeNull();

      // A fresh window, judged from the re-sync: nothing arrives, so the fault comes back.
      await vi.advanceTimersByTimeAsync(9_999);
      await settle();
      expect(lastOptionsState().details.provisionFault).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(lastOptionsState().details.provisionFault).toBe("NOT_RECEIVED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("26. Sign Out drops the held credential along with the manual account", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentRuntimeMessages.length = 0;

    // What clearAccount() writes, followed by the sign-out notice Options sends. The Allow
    // Site tab stays open, so the last-tab rule cannot account for the credential going away.
    seedConfig({ account: null, allowSites: [SITE], manualOverride: false });
    fire({ type: "config/changed", signOut: true }, {});

    await vi.waitFor(() => {
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
      expect(runtimeTypes()).toEqual(["runtime/stop"]);
      expect(fake._offscreenOpen).toBe(false);
    });
    expect(lastOptionsState().details).toMatchObject({
      credentialSource: "NONE",
      provisionStatus: "NONE",
      provisionedAccount: null,
      provisionFault: null,
      manualOverride: false
    });
  });

  it("26a. Sign Out drops a provisioned credential when there was no manual account (#13)", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentRuntimeMessages.length = 0;

    // clearAccount() on an already-empty config: account stays null, nothing else changes.
    seedConfig({ account: null, allowSites: [SITE], manualOverride: false });
    fire({ type: "config/changed", signOut: true }, {});

    await vi.waitFor(() => {
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
      expect(runtimeTypes()).toEqual(["runtime/stop"]);
      expect(fake._offscreenOpen).toBe(false);
    });
    expect(lastOptionsState().details).toMatchObject({
      credentialSource: "NONE",
      provisionStatus: "NONE",
      provisionedAccount: null,
      manualOverride: false
    });
    expect(lastTabState().details).toMatchObject({ credentialSource: "NONE", provisionStatus: "NONE" });
  });

  it("26b. Sign Out with a manual account, a held credential and manualOverride leaves nothing registered", async () => {
    await bootWithTab(ACCOUNT, { manualOverride: true });
    provision();
    await vi.waitFor(() => expect(fake._sessionData["websipphone.provisioned"]).toBeDefined());
    fake.sentRuntimeMessages.length = 0;

    seedConfig({ account: null, allowSites: [SITE], manualOverride: false });
    fire({ type: "config/changed", signOut: true }, {});

    await vi.waitFor(() => {
      expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined();
      expect(fake._offscreenOpen).toBe(false);
    });
    expect(lastOptionsState().details).toMatchObject({ credentialSource: "NONE", provisionStatus: "NONE", manualOverride: false });
  });

  it("26c. an unrelated config save while provisioned does not drop the credential", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.sentRuntimeMessages.length = 0;

    // No signOut flag: an incidental write (here, TURN cleared and the dot moved) is not a sign-out,
    // even though the manual account was already null.
    seedConfig({ account: null, allowSites: [SITE], turn: null, dotPosition: { x: 5, y: 5 } });
    fire({ type: "config/changed" }, {});
    await new Promise((r) => setTimeout(r, 30));

    expect(fake._sessionData["websipphone.provisioned"]).toBeDefined();
    expect(runtimeTypes()).toEqual([]);
    expect(lastOptionsState().details).toMatchObject({ credentialSource: "PROVISIONED", provisionStatus: "ACTIVE" });
  });

  it("26d. after Sign Out the next provision is accepted", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    seedConfig({ account: null, allowSites: [SITE], manualOverride: false });
    fire({ type: "config/changed", signOut: true }, {});
    await vi.waitFor(() => expect(fake._sessionData["websipphone.provisioned"]).toBeUndefined());
    fake.sentRuntimeMessages.length = 0;

    provision({ ...PROV, account: "2002" });
    await vi.waitFor(() => expect(starts().length).toBe(1));
    expect(lastOptionsState().details).toMatchObject({
      credentialSource: "PROVISIONED",
      provisionStatus: "ACTIVE",
      provisionedAccount: "2002"
    });
  });

  it("27. no broadcast carries the a1Hash, held or applied", async () => {
    await bootWithTab(ACCOUNT, { manualOverride: true });
    provision();
    await vi.waitFor(() => expect(fake._sessionData["websipphone.provisioned"]).toBeDefined());
    fake.runtime.onMessage.fire(offscreenStatus(), {}, () => {});
    await vi.waitFor(() => expect(fake.sentTabMessages.length).toBeGreaterThan(0));

    // The overridden credential is reported in full detail except the one field that matters.
    expect(lastOptionsState().details.provisionedAccount).toBe("2001");
    const broadcasts = [...fake.sentTabMessages.map((m) => m.message), ...optionsStates()];
    expect(broadcasts.length).toBeGreaterThan(0);
    expect(JSON.stringify(broadcasts)).not.toContain(PROV.a1Hash);
  });

  it("28. page/hello and ui/retry forward a mic recheck to an existing offscreen document", async () => {
    await bootWithTab();
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    expect(fake._offscreenOpen).toBe(true);
    fake.sentRuntimeMessages.length = 0;

    fire({ type: "page/hello" });
    await vi.waitFor(() => expect(runtimeTypes()).toEqual(["runtime/recheckMic"]));

    fake.sentRuntimeMessages.length = 0;
    fire({ type: "ui/retry" }, {});
    await vi.waitFor(() => expect([...runtimeTypes()].sort()).toEqual(["runtime/recheckMic", "runtime/retry"]));
  });

  it("29. the mic recheck never creates an offscreen document, and hello does not wait on it", async () => {
    await bootWithTab(); // no credential at all: no runtime, no offscreen document
    expect(fake._offscreenOpen).toBe(false);

    let reply: unknown = "unset";
    fire({ type: "page/hello" }, SITE_SENDER, (r) => (reply = r));
    fire({ type: "ui/retry" }, {});
    await vi.waitFor(() => expect(reply).not.toBe("unset"));
    await new Promise((r) => setTimeout(r, 20));
    expect(fake._offscreenOpen).toBe(false);
    expect(runtimeTypes()).not.toContain("runtime/recheckMic");

    // A hello from a site that is not allowed is declined and triggers nothing either.
    fake.sentRuntimeMessages.length = 0;
    fire({ type: "page/hello" }, { tab: { id: 2, url: "https://evil.example/" }, frameId: 0 });
    await new Promise((r) => setTimeout(r, 20));
    expect(runtimeTypes()).toEqual([]);
  });

  it("30. a revoked-while-registered status reaches the page as DENIED / MIC_UNAVAILABLE", async () => {
    await bootWithTab(ACCOUNT);
    provision();
    await vi.waitFor(() => expect(starts().length).toBe(1));
    fake.runtime.onMessage.fire(offscreenStatus(), {}, () => {});
    fake.sentTabMessages.length = 0;

    // First report of a revoke: still registered (a call may be live), already blocked.
    fake.runtime.onMessage.fire(
      offscreenStatus({
        errors: ["MICROPHONE_BLOCKED"],
        link: { registration: "up", websocket: "up", microphone: "blocked", media: "idle" },
        lastError: { code: "MICROPHONE_BLOCKED", reasonPhrase: "permission revoked" }
      }),
      {},
      () => {}
    );
    await vi.waitFor(() => expect(fake.sentTabMessages.length).toBeGreaterThan(0));
    expect(toPageState(lastTabState())).toMatchObject({ microphone: "DENIED", error: "MIC_UNAVAILABLE" });

    // The parked stop that follows keeps the blocker, so the worker keeps its bookkeeping.
    fake.sentRuntimeMessages.length = 0;
    fake.runtime.onMessage.fire(
      offscreenStatus({
        phase: "stopped",
        errors: ["MICROPHONE_BLOCKED"],
        link: { registration: "down", websocket: "down", microphone: "blocked", media: "idle" },
        lastError: { code: "MICROPHONE_BLOCKED", reasonPhrase: "permission revoked" }
      }),
      {},
      () => {}
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(runtimeTypes()).not.toContain("runtime/start");
    expect(toPageState(lastTabState())).toMatchObject({ microphone: "DENIED", error: "MIC_UNAVAILABLE" });
  });
});
