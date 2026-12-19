import { describe, expect, it } from "vitest";
import { deriveEndpoints, iceServers, isAccountComplete } from "../../src/shared/config.js";

describe("deriveEndpoints", () => {
  it("derives SIP URI and the default wss server URL from hostname + account", () => {
    expect(deriveEndpoints({ domain: "voice.example.com", username: "1001", password: "x" })).toEqual({
      sipUri: "sip:1001@voice.example.com",
      serverUrl: "wss://voice.example.com/"
    });
  });

  it("an explicit serverUrl overrides the derived one, scheme, port and path included", () => {
    expect(
      deriveEndpoints({
        domain: "voice.example.com",
        username: "1001",
        password: "x",
        serverUrl: "ws://192.168.1.10:5066/sip"
      })
    ).toEqual({
      sipUri: "sip:1001@voice.example.com",
      serverUrl: "ws://192.168.1.10:5066/sip"
    });
  });

  it("falls back to wss://<domain>/ when serverUrl is unset, empty or blank", () => {
    const account = { domain: "voice.example.com", username: "1001", password: "x" };
    expect(deriveEndpoints(account).serverUrl).toBe("wss://voice.example.com/");
    expect(deriveEndpoints({ ...account, serverUrl: "" }).serverUrl).toBe("wss://voice.example.com/");
    expect(deriveEndpoints({ ...account, serverUrl: "   " }).serverUrl).toBe("wss://voice.example.com/");
  });
});

describe("isAccountComplete", () => {
  it("requires all three fields", () => {
    expect(isAccountComplete(null)).toBe(false);
    expect(isAccountComplete({ domain: "d", username: "", password: "p" })).toBe(false);
    expect(isAccountComplete({ domain: "", username: "u", password: "p" })).toBe(false);
    expect(isAccountComplete({ domain: "d", username: "u", password: "" })).toBe(false);
    expect(isAccountComplete({ domain: "d", username: "u", password: "p" })).toBe(true);
  });
});

describe("iceServers", () => {
  const STUN = "stun:stun.example.com:3478";
  const turn = { enabled: true, url: "turn:turn.example.com:3478", username: "u", credential: "c" };
  const TURN_SERVER = { urls: "turn:turn.example.com:3478", username: "u", credential: "c" };

  it("is empty when nothing is configured", () => {
    expect(iceServers("", null)).toEqual([]);
  });
  it("returns STUN only", () => {
    expect(iceServers(STUN, null)).toEqual([{ urls: STUN }]);
  });
  it("returns TURN only", () => {
    expect(iceServers("", turn)).toEqual([TURN_SERVER]);
  });
  it("puts STUN before TURN when both are configured", () => {
    expect(iceServers(STUN, turn)).toEqual([{ urls: STUN }, TURN_SERVER]);
  });
  it("leaves out TURN when it is disabled", () => {
    expect(iceServers("", { ...turn, enabled: false })).toEqual([]);
    expect(iceServers(STUN, { ...turn, enabled: false })).toEqual([{ urls: STUN }]);
  });
  it("leaves out TURN when it is enabled but its url is empty", () => {
    expect(iceServers("", { ...turn, url: "" })).toEqual([]);
    expect(iceServers(STUN, { ...turn, url: "" })).toEqual([{ urls: STUN }]);
  });
});
