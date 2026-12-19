// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeChrome, type FakeChrome } from "../fakes/chrome.js";

let fake: FakeChrome;
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers(); // the module starts a heartbeat interval at load
  fake = installFakeChrome();
  document.body.innerHTML = '<audio id="remote-audio"></audio><audio id="ringtone"></audio>';
});
afterEach(() => {
  vi.useRealTimers();
});

describe("runtime/getStatus", () => {
  it("is answered at once with the current status, and reports nothing by itself", async () => {
    await import("../../src/offscreen/offscreen.js");
    const replies: unknown[] = [];
    fake.runtime.onMessage.fire({ target: "offscreen", type: "runtime/getStatus" }, {}, (r) => replies.push(r));

    expect(replies).toEqual([
      expect.objectContaining({ phase: "stopped", callInProgress: false, errors: [], registrationExpiresAt: null })
    ]);
    expect(fake.sentRuntimeMessages).toEqual([]);
  });
});
