import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session, UserAgent } from "sip.js";
import { realUaFactory } from "../../src/offscreen/sipjs-adapter.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The configuration SIP.js hands to `new RTCPeerConnection` for a call. */
function peerConnectionConfig(iceServers: RTCIceServer[]): RTCConfiguration {
  const seen: RTCConfiguration[] = [];
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal(
    "RTCPeerConnection",
    class {
      constructor(configuration: RTCConfiguration) {
        seen.push(configuration);
      }
    }
  );
  const { ua } = realUaFactory.create(
    {
      sipUri: "sip:1001@voice.example.com",
      serverUrl: "wss://voice.example.com/",
      username: "1001",
      password: "pw",
      credentialSource: "manual",
      iceServers
    },
    { onConnect: () => {}, onDisconnect: () => {}, onInvite: () => {}, onTransportMessage: () => {} }
  );
  const userAgent = ua as unknown as UserAgent;
  const { sessionDescriptionHandlerFactory, sessionDescriptionHandlerFactoryOptions } = userAgent.configuration;
  sessionDescriptionHandlerFactory({ userAgent } as Session, sessionDescriptionHandlerFactoryOptions);
  return seen[0];
}

describe("ICE servers handed to RTCPeerConnection", () => {
  it("stay empty when none is configured: SIP.js does not add its own default STUN server", () => {
    expect(peerConnectionConfig([]).iceServers).toEqual([]);
  });

  it("are exactly the configured ones", () => {
    const servers = [{ urls: "stun:stun.example.com:3478" }];
    expect(peerConnectionConfig(servers).iceServers).toEqual(servers);
  });
});
