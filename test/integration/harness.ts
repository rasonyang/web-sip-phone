import { expect, vi } from "vitest";
import type { OffscreenStatus, RuntimeConfig } from "../../src/shared/messages.js";
import { SipRuntime, type UaDelegate, type UaFactory } from "../../src/offscreen/sip-runtime.js";
import { UserAgent } from "sip.js";
import { DelegatingRegisterer } from "../../src/offscreen/sipjs-adapter.js";
import { MockTransport } from "./mock-transport.js";
import { fakeSdhFactory } from "./fake-sdh.js";
import { header, isRequest, replyTo } from "./sip-fixtures.js";

export const CONFIG: RuntimeConfig = {
  sipUri: "sip:1001@voice.example.com",
  serverUrl: "wss://voice.example.com/",
  username: "1001",
  password: "pw",
  credentialSource: "manual",
  iceServers: []
};

/** UaFactory using the real sip.js with mock transport + fake SDH. */
export function testUaFactory(): UaFactory {
  return {
    create(config: RuntimeConfig, delegate: UaDelegate) {
      const uri = UserAgent.makeURI(config.sipUri)!;
      const ua = new UserAgent({
        uri,
        transportConstructor: MockTransport as never,
        transportOptions: { server: config.serverUrl },
        authorizationUsername: config.username,
        authorizationPassword: config.password,
        authorizationHa1: config.a1Hash,
        sessionDescriptionHandlerFactory: fakeSdhFactory,
        logBuiltinEnabled: false,
        delegate: {
          onConnect: () => delegate.onConnect(),
          onDisconnect: (error?: Error) => delegate.onDisconnect(error),
          onInvite: (invitation) => delegate.onInvite(invitation)
        }
      });
      return { ua, registerer: new DelegatingRegisterer(ua) };
    }
  };
}

export function makeHarness(factory: UaFactory = testUaFactory()) {
  const statuses: OffscreenStatus[] = [];
  // Records the ringtone calls the runtime makes, in order, so inbound tests can assert the
  // §9.4 behavior end to end without a DOM audio element.
  const ringtoneCalls: Array<"start" | "stop"> = [];
  const runtime = new SipRuntime({
    factory,
    audio: {} as HTMLAudioElement,
    ringtone: {
      start: () => void ringtoneCalls.push("start"),
      stop: () => void ringtoneCalls.push("stop")
    },
    onStatus: (s) => statuses.push(s)
  });
  return {
    runtime,
    statuses,
    ringtoneCalls,
    /** True once start() has been called and not (yet) followed by a stop(). */
    ringing: (): boolean => ringtoneCalls[ringtoneCalls.length - 1] === "start",
    last: () => statuses[statuses.length - 1],
    transport: () => MockTransport.latest(),
    /** Wait until the client has sent a request of the given method, then return it. */
    async sentRequest(method: string, minIndex = 0): Promise<string> {
      let found: string | undefined;
      await vi.waitFor(() => {
        found = MockTransport.latest().sent.slice(minIndex).find((m) => isRequest(m, method));
        expect(found).toBeDefined();
      });
      return found!;
    }
  };
}

/** Bring a harness up through REGISTER success into "ready", for outbound/inbound scenarios. */
export async function readyHarness() {
  const h = makeHarness();
  const startP = h.runtime.start(CONFIG);
  const reg = await h.sentRequest("REGISTER");
  h.transport().deliver(replyTo(reg, 200, "OK", { extraHeaders: [`Contact: ${header(reg, "Contact")};expires=600`] }));
  await startP;
  await vi.waitFor(() => expect(h.last().phase).toBe("ready"));
  return h;
}
