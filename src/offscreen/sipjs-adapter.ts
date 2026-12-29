import { Registerer, RequestPendingError, UserAgent, type RegistererRegisterOptions } from "sip.js";
import type { RuntimeConfig } from "../shared/messages.js";
import type { UaDelegate, UaFactory } from "./sip-runtime.js";

type RegisterResult = Awaited<ReturnType<Registerer["register"]>>;

/**
 * SIP.js re-registers by itself at 99 % of the granted expiry (and again after a 423) by calling
 * `this.register()` with no options, so the outcome of that REGISTER would reach nobody. This
 * subclass overrides `register` itself, which those internal calls dispatch to, and re-applies
 * the last request delegate when none is given: every REGISTER outcome, refreshes included,
 * reaches the runtime's accept/reject handling.
 */
export class DelegatingRegisterer extends Registerer {
  private lastDelegate: RegistererRegisterOptions["requestDelegate"];

  override register(options: RegistererRegisterOptions = {}): Promise<RegisterResult> {
    if (options.requestDelegate) {
      this.lastDelegate = options.requestDelegate;
    } else if (this.lastDelegate) {
      options = { ...options, requestDelegate: this.lastDelegate };
    }
    // A caller that collides with a request still in flight is not a failure: the in-flight
    // one will answer through its own delegate.
    return super.register(options).catch((e: unknown) => {
      if (e instanceof RequestPendingError) {
        return undefined as unknown as RegisterResult;
      }
      throw e;
    });
  }
}

export const realUaFactory: UaFactory = {
  create(config: RuntimeConfig, delegate: UaDelegate) {
    const uri = UserAgent.makeURI(config.sipUri);
    if (!uri) {
      throw new Error("Invalid SIP URI derived from configuration");
    }
    const ua = new UserAgent({
      uri,
      // CRLF keepalive, sent every 16 to 20 s. A send on a dead socket does not fail; what tells
      // is the answer. If none (nor any other message) arrives within `keepAliveDebounce`, 10 s by
      // default, the transport disconnects with an error, and the runtime reconnects. That needs a
      // server that has answered one on this connection. One that never does (FreeSWITCH on its own
      // ws port) is never taken for lost. There the liveness watchdog in sip-runtime.ts covers it,
      // but only once the server has sent an OPTIONS; without any, a dead connection is noticed at
      // the next REGISTER refresh.
      transportOptions: { server: config.serverUrl, keepAliveInterval: 20 },
      authorizationUsername: config.username,
      authorizationPassword: config.password,
      authorizationHa1: config.a1Hash,
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: { iceServers: config.iceServers },
        // SIP.js defaults to 5000ms, and it waits out the full timeout whenever any candidate
        // source never settles — a pseudo-interface from a VPN, an unreachable IPv6 route —
        // which is the common case. Since the answer SDP is only sent once this wait ends,
        // that default put ~5s of ringback between "answer" and the call going active.
        // 1000ms suits the LAN-first deployments this targets: host candidates are immediate
        // and, when a STUN server is configured (none is by default), its srflx candidates
        // typically arrive well inside it. The cost is real but bounded: SIP signaling here is
        // non-trickle, so any candidate gathered after the cap never reaches the peer.
        // Deployments that depend on TURN relay candidates across heavy NAT may need this raised.
        iceGatheringTimeout: 1000
      },
      logBuiltinEnabled: false,
      delegate: {
        onConnect: () => delegate.onConnect(),
        onDisconnect: (error?: Error) => delegate.onDisconnect(error),
        onInvite: (invitation) => delegate.onInvite(invitation)
      }
    });
    // Tee raw inbound SIP messages to the runtime's liveness watchdog. Safe to wrap here:
    // UserAgent wires transport.onMessage exactly once, in its constructor.
    const upstream = ua.transport.onMessage;
    ua.transport.onMessage = (message: string): void => {
      delegate.onTransportMessage(message);
      upstream?.(message);
    };

    const registerer = new DelegatingRegisterer(ua);
    return { ua, registerer };
  }
};
