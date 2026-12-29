import type { MicTestResult, OffscreenStatus, Phase, RuntimeConfig } from "../shared/messages.js";
import type { ErrorCode, FaultDetail, LinkStatus, ReconnectProgress, RegistrationFailure } from "../shared/state.js";
import { CallState, selectDisplayError } from "../shared/state.js";
import { CallSessionManager, type InvitationLike } from "./call-session.js";
import { diag } from "./diag-log.js";
import {
  acquireMicOnce,
  MIC_CONSTRAINTS,
  probeMicPermission,
  queryMicPermission,
  readMicLabel,
  watchMicPermission
} from "./media.js";
import type { RingtonePlayer } from "./ringtone.js";

export interface UaLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  reconnect(): Promise<void>;
}

/** The parts of a SIP.js `IncomingResponse` this runtime reads. */
export interface ResponseLike {
  message: {
    statusCode?: number;
    reasonPhrase?: string;
    getHeader?(name: string): string | undefined;
  };
}

/**
 * `onAccept`/`onReject` fire for EVERY REGISTER the registerer sends, including the refresh
 * SIP.js sends by itself near expiry (which calls `register()` with no options at all). The
 * real adapter guarantees that by re-applying the last request delegate; a fake must do the
 * same, or a rejected refresh would go unseen.
 */
export interface RegistererLike {
  register(opts?: {
    requestDelegate?: { onAccept?: (response?: ResponseLike) => void; onReject?: (response?: ResponseLike) => void };
  }): Promise<unknown>;
  unregister(): Promise<unknown>;
  /**
   * Backstop for registration state the request delegate cannot see (a registration that
   * lapses without a refresh answer). Optional: fakes may omit it.
   */
  stateChange?: { addListener(listener: (state: string) => void): unknown };
}

export interface UaDelegate {
  onConnect(): void;
  onDisconnect(error?: Error): void;
  onInvite(invitation: unknown): void;
  /** Raw inbound SIP message from the transport; feeds the liveness watchdog. */
  onTransportMessage(message: string): void;
}

export interface UaFactory {
  create(config: RuntimeConfig, delegate: UaDelegate): { ua: UaLike; registerer: RegistererLike };
}

const MAX_BACKOFF_MS = 30000;
const PERSISTENT_FAILURE_ATTEMPTS = 5;
// Random jitter (0..30% on top of the base delay) spreads reconnect storms: after a server
// restart or network blip every client's backoff ladder starts at the same instant, and
// without jitter they all hammer the server in lockstep at 1s, 2s, 4s…
const BACKOFF_JITTER_FACTOR = 0.3;

/** 1s → 2s → 4s → 8s → 16s → 30s (cap), plus 0..30% random jitter. */
function backoffDelayMs(attempts: number): number {
  const base = Math.min(1000 * 2 ** attempts, MAX_BACKOFF_MS);
  return base + Math.random() * base * BACKOFF_JITTER_FACTOR;
}
// A reconnect attempt that neither resolves nor rejects within this window is treated as
// wedged. This happens after system sleep: SIP.js's own connectionTimeout is a setTimeout
// that gets suspended with the machine, and its transport returns the same never-settling
// connect promise to every subsequent connect() call, so without an external timeout one
// zombie attempt would block reconnection forever.
const RECONNECT_ATTEMPT_TIMEOUT_MS = 15000;
// Liveness watchdog. FreeSWITCH pings every registered contact with OPTIONS on a fixed
// cadence (~30s with nat-options-ping / all-reg-options-ping); once those pings have been
// observed, prolonged silence proves the socket is dead even though the browser cannot see
// it (send() on a half-open TCP connection never fails, and no close event ever fires for a
// connection orphaned by system sleep). Three missed cadences — never less than 90s so a
// single delayed ping can't trip it — triggers a full resync. Deployments that never send
// OPTIONS never arm the watchdog, so registration-refresh-only silence stays legal.
const LIVENESS_FLOOR_MS = 90000;
const LIVENESS_GAP_MULTIPLIER = 3;
// A failed REGISTER is never terminal (the cause is often transient: a server restart, a
// post-sleep flap, a stale nonce, a 403 that a registrar answers while it reloads), but it must
// not be retried at a fixed pace either: servers and SBCs in front of them count failed
// credentials and ban the source address, so a credential the server will not accept has to be
// retried ever more rarely. Delays are measured from the rejection (jitter on top); the last
// entry repeats. See design.md §6.6.
/** Final 401/403/407: the credential itself was refused. 30 s, 2 min, 5 min, then 10 min. */
const CREDENTIAL_REJECTED_LADDER_MS = [30_000, 120_000, 300_000, 600_000];
/** Any other final response, or none: 30 s, 60 s, 2 min, then 5 min. */
const SERVER_LADDER_MS = [30_000, 60_000, 120_000, 300_000];
/** An explicit retry (Retry now, focus, resync, reconnect) may pull a rejected credential's next attempt this close, never closer. */
const CREDENTIAL_GATE_CAP_MS = 120_000;
/** A server's Retry-After is honoured as a floor, but a bad value must not park the phone for good. */
const MAX_RETRY_AFTER_S = 3600;

/** What the server (or the lack of one) said to a failed REGISTER. */
interface RegisterFailure {
  cause: RegistrationFailure;
  /** SIP status of the final response, null when there was none. */
  status: number | null;
  reason: string;
  /** Retry-After in whole seconds, null when absent or not an integer. */
  retryAfterS: number | null;
}

/**
 * Classifies a REGISTER that SIP.js reported as rejected. SIP.js answers the first 401/407
 * challenge itself and resends with credentials (UserAgentClient.authenticationGuard), so a
 * 401/407 that reaches `onReject` is the answer to a REGISTER that carried them: the
 * credential is refused. (The rare exception, a 401 with no usable challenge, is the same
 * dead end for a phone that cannot authenticate.) 403 is a refusal of the credential by
 * definition. Everything else, including SIP.js's locally generated 408 and 503, is the
 * server's or the network's state, not the credential's.
 */
export function classifyRegisterRejection(response?: ResponseLike): RegisterFailure {
  const status = response?.message?.statusCode ?? null;
  const cause: RegistrationFailure =
    status === null
      ? "NOT_SENT"
      : status === 401 || status === 403 || status === 407
        ? "CREDENTIAL_REJECTED"
        : "SERVER_REFUSED";
  const header = response?.message?.getHeader?.("retry-after");
  const parsed = header !== undefined ? Number.parseInt(header, 10) : NaN;
  return {
    cause,
    status,
    reason: describeResponse(response),
    retryAfterS: Number.isFinite(parsed) && parsed >= 0 ? parsed : null
  };
}

/** RFC 3261 default when a 200 OK names no expiry of its own. */
const DEFAULT_REGISTRATION_EXPIRES_S = 600;

/**
 * Seconds the server granted the registration, read from the 200 OK: the Expires header, or
 * failing that the `expires` parameter on the returned Contact. Servers routinely shorten
 * what the client asked for, so the panel must count down the server's number, not ours.
 */
export function parseExpiresSeconds(response?: ResponseLike): number {
  const header = response?.message?.getHeader?.("expires");
  const fromHeader = header !== undefined ? Number.parseInt(header, 10) : NaN;
  if (Number.isFinite(fromHeader) && fromHeader > 0) {
    return fromHeader;
  }
  const contact = response?.message?.getHeader?.("contact");
  const match = contact?.match(/;\s*expires\s*=\s*(\d+)/i);
  const fromContact = match ? Number.parseInt(match[1], 10) : NaN;
  return Number.isFinite(fromContact) && fromContact > 0 ? fromContact : DEFAULT_REGISTRATION_EXPIRES_S;
}

/** "403 Forbidden" — the server's own words, for copy the user can act on. */
function describeResponse(response?: ResponseLike): string {
  const code = response?.message?.statusCode;
  const phrase = response?.message?.reasonPhrase;
  return [code, phrase].filter(Boolean).join(" ") || "no response from the server";
}

class ReconnectTimeoutError extends Error {
  constructor() {
    super(`reconnect attempt exceeded ${RECONNECT_ATTEMPT_TIMEOUT_MS}ms`);
  }
}

function withAttemptTimeout(op: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ReconnectTimeoutError()), RECONNECT_ATTEMPT_TIMEOUT_MS);
    op.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

export class SipRuntime {
  private ua: UaLike | null = null;
  private registerer: RegistererLike | null = null;
  private sessions: CallSessionManager;
  private phase: Phase = "stopped";
  private errors = new Set<ErrorCode>();
  private reconnecting = false;
  /** The connection was lost, and the phone has not registered since. */
  private connectionWasLost = false;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private registerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private callInProgress = false;
  private micOk = false;
  private micLabel: string | null = null;
  /** Epoch ms the server's 200 OK said this registration lasts until. */
  private registrationExpiresAt: number | null = null;
  /** The pending reconnect or re-register attempt the panel counts down to. */
  private reconnectProgress: ReconnectProgress | null = null;
  /**
   * Consecutive failed REGISTERs since the last accepted one (or the last start with a
   * different config). One counter for every cause: it only ever rises, so a change of cause
   * can never speed attempts up. Survives stop()/start() of the same config.
   */
  private registerFailures = 0;
  /** No REGISTER may be sent before this epoch ms, whoever asks. 0 = open. */
  private registerNotBefore = 0;
  /** The failure behind the current ladder position, re-raised while a gated start waits. */
  private lastFailure: { cause: RegistrationFailure; status: number | null; reason: string } | null = null;
  /** Config (JSON) the ladder and gate belong to; a start with another one clears them. */
  private ladderConfigKey: string | null = null;
  /**
   * Why each currently-raised error happened, in the server's or the browser's words. Keyed by
   * code so the reported detail always belongs to the error the UI actually displays (which
   * error that is, is decided by priority, not by which one happened last).
   */
  private errorReasons = new Map<ErrorCode, string>();
  /** Config the runtime was started with; needed to rebuild the UA after a wedged transport. */
  private config: RuntimeConfig | null = null;
  /** True while the current UA instance has never been start()ed — reconnect() on a fresh UA rejects. */
  private uaNeedsStart = false;
  // Liveness watchdog state, reset with every new transport (createUa).
  private lastInboundMs = 0;
  private lastOptionsMs: number | null = null;
  private optionsGapMs: number | null = null;
  // Guards against races between start()/stop()/attemptReconnect(): each async continuation
  // captures the generation it began under and bails out if a later start()/stop() call has
  // since superseded it (bumped this.generation), rather than mutating stale/torn-down state.
  private generation = 0;
  // Ensures at most one reconnect() call is ever in flight at a time (retry()/a fresh
  // onDisconnect while an attempt is already running queue a single follow-up instead of
  // racing a second reconnect()/register() pair against the first).
  private attemptInFlight = false;
  private attemptQueued = false;
  /**
   * Config held back because the microphone gate failed at start, or because the permission
   * was revoked under a running registration (which is then dropped). A provisioned credential
   * arrives from a host page that has no settings UI of its own, and a manual one should not
   * need a trip to Options just to undo a Block, so the runtime restarts by itself the moment
   * the grant appears.
   */
  private micPendingConfig: RuntimeConfig | null = null;
  /**
   * Permission watcher, subscribed once on first start and kept for the life of the runtime:
   * it has to see a revoke while registered as well as a grant while parked. Never re-armed
   * per start, so there is nothing to leak or stack.
   */
  private micWatchUnsub: (() => void) | null = null;
  /**
   * The permission was revoked during a live call. DENIED is already reported, but the
   * registration is only dropped when the call ends — a revoke must never cut a call. Set and
   * consumed by state transitions (call end, grant), never by a timer: offscreen timers are
   * throttled and must not decide anything about a call.
   */
  private micStopDeferred = false;

  constructor(
    private deps: {
      factory: UaFactory;
      audio: HTMLAudioElement;
      ringtone: RingtonePlayer;
      onStatus(s: OffscreenStatus): void;
      /** Current microphone level, when a panel is expanded and metering is on. */
      micLevel?(): number | null;
    }
  ) {
    this.sessions = new CallSessionManager({
      audio: deps.audio,
      ringtone: deps.ringtone,
      onChange: (state, inProgress) => {
        this.callInProgress = inProgress;
        if (state === CallState.Dialing || state === CallState.Ringing) {
          this.clearError("MEDIA_FAILED"); // new call: previous media failure no longer current
        }
        this.report();
        if (!inProgress && this.micStopDeferred) {
          // The call that held back a revoke-stop is over; the call-end transition itself is
          // the trigger, not a timer.
          this.micStopDeferred = false;
          this.dropForMic();
        }
      },
      onMediaFailed: (reason) => {
        this.raiseError("MEDIA_FAILED", reason);
        this.report();
      }
    });
  }

  /** Records an error together with why it happened, for the panel's fault copy. */
  private raiseError(code: ErrorCode, reason: string): void {
    this.errors.add(code);
    this.errorReasons.set(code, reason);
  }

  private clearError(code: ErrorCode): void {
    this.errors.delete(code);
    this.errorReasons.delete(code);
  }

  /** The fault the UI will display (highest priority), with its reason attached. */
  private lastError(): FaultDetail | null {
    const code = selectDisplayError([...this.errors]);
    if (!code) {
      return null;
    }
    const failure = code === "REGISTRATION_FAILED" ? this.lastFailure : null;
    return {
      code,
      reasonPhrase: this.errorReasons.get(code) ?? "",
      failure: failure?.cause ?? null,
      sipStatus: failure?.status ?? null
    };
  }

  /** Forget a held-back config: a grant arriving later no longer restarts anything. */
  private clearMicPending(): void {
    this.micPendingConfig = null;
  }

  private ensureMicWatch(): void {
    this.micWatchUnsub ??= watchMicPermission((state) => this.onMicPermission(state));
  }

  /**
   * Permission moved, by a `change` event or by the worker's recheck. Idempotent by design: a
   * recheck may report a state the runtime already acted on, and each branch ignores that.
   */
  private onMicPermission(state: "granted" | "blocked"): void {
    if (state === "granted") {
      if (this.micStopDeferred) {
        // Restored before the call that deferred the stop ended: nothing was dropped, so
        // there is nothing to restart. Just stop saying the microphone is blocked.
        this.micStopDeferred = false;
        this.micOk = true;
        this.clearError("MICROPHONE_BLOCKED");
        this.report();
        return;
      }
      this.retryAfterMicGrant();
      return;
    }
    // Only a start that got past the gate holds a config and a UA; anything else is already
    // blocked or parked.
    if (!this.running || !this.config || !this.micOk) {
      return;
    }
    this.micOk = false;
    this.raiseError("MICROPHONE_BLOCKED", "permission revoked");
    this.report(); // the page learns at once, even when the registration has to outlive a call
    if (this.callInProgress) {
      this.micStopDeferred = true;
      return;
    }
    this.dropForMic();
  }

  /** Unregister and park the running config until the permission comes back. */
  private dropForMic(): void {
    const cfg = this.config;
    if (!cfg) {
      return;
    }
    this.stopInternal(cfg).catch((e) => diag("sip", "mic-revoked stop failed", { error: String(e) }));
  }

  /**
   * Worker-triggered backstop for a missed `change` event (page hello, Retry, visibility
   * nudge). A cheap permission read, never a capture; a failed read changes nothing.
   */
  async recheckMic(): Promise<void> {
    const state = await queryMicPermission();
    if (state !== null) {
      this.onMicPermission(state);
    }
  }

  /**
   * The microphone became available while a start was gated on it. Retry that start
   * with the config it was gated on — unless something has started the runtime since, in which
   * case the held config is stale and the live one wins.
   */
  private retryAfterMicGrant(): void {
    const cfg = this.micPendingConfig;
    if (!cfg || this.running) {
      return;
    }
    this.clearMicPending();
    // Nothing awaits this restart, so a rejection here has no caller to surface it: log it
    // rather than let it become an unhandled rejection.
    this.start(cfg).catch((e) => diag("sip", "mic-gated restart failed", { error: String(e) }));
  }

  /** The microphone track a live call already captured, for the offscreen level meter. */
  localAudioTrack(): MediaStreamTrack | null {
    return this.sessions.localAudioTrack();
  }

  async start(config: RuntimeConfig): Promise<void> {
    if (this.running) {
      // A redundant start arrives whenever the MV3 service worker is killed and restarted:
      // its in-memory status copy is gone (it renders "Connecting…" until told otherwise)
      // and a steady runtime reports nothing on its own. Replay the current status so the
      // restarted worker resynchronizes instead of displaying a stale connecting state.
      //
      // Unless the config differs: a restarted worker also forgets which config the runtime
      // was started with, so its own restart-on-change check cannot fire and a credential
      // edit would be silently ignored while this runtime kept using the old password. The
      // runtime is the only context that reliably knows what it is actually running.
      const changed = JSON.stringify(this.config) !== JSON.stringify(config);
      if (!changed || this.callInProgress) {
        this.report(); // a settings edit must never drop a live call; it applies at the next start
        return;
      }
      diag("sip", "runtime config changed under a running UA; restarting");
      await this.stop();
    }
    this.running = true;
    // A restart inherits whatever the previous run left behind. stop() clears the reset
    // timer without running the RESET, so a runtime stopped inside a FAILED/ENDED window
    // would come back parked there; nothing about the old run survives into this one.
    this.sessions.forceIdle();
    this.errors.clear();
    this.errorReasons.clear();
    this.attemptQueued = false;
    // The ladder and gate belong to the credential: the same config restarting (a page reload
    // re-sending what the server already refused) keeps them, a different one starts clean so
    // a fresh provision registers on its first attempt.
    if (JSON.stringify(config) !== this.ladderConfigKey) {
      this.resetRegisterLadder();
    }
    const gen = ++this.generation;
    this.micStopDeferred = false;
    this.ensureMicWatch();

    // A provisioned credential is verified with a real capture, not a permission probe: the
    // host page that pushed it cannot open the Options page to fix a device that is missing or
    // already in use, and "granted" alone does not prove the microphone works.
    const provisionedSource = config.credentialSource === "provisioned";
    const micOk = provisionedSource ? await acquireMicOnce() : (await probeMicPermission()) === "granted";
    if (gen !== this.generation) {
      return; // superseded by a subsequent stop()/start() while the mic probe was pending
    }
    this.micOk = micOk;
    if (!this.micOk) {
      // Design §6.1: the SIP runtime starts only when the microphone is available.
      this.raiseError("MICROPHONE_BLOCKED", provisionedSource ? "microphone unavailable" : "permission not granted");
      this.phase = "stopped";
      this.running = false;
      // Nothing else will re-start this: hold the config and come back on the grant. The gate
      // differs by source (real capture vs permission probe) but the way out is the same.
      this.micPendingConfig = config;
      this.report();
      return;
    }
    this.clearMicPending();
    this.micLabel = await readMicLabel();

    this.phase = "connecting";
    this.report();

    this.config = config;
    try {
      this.createUa(config);
    } catch (e) {
      // A config the UA constructor refuses (a SIP URI it cannot parse, a transport URL it
      // rejects) would otherwise throw out of start() into a void-ed caller, leaving `running`
      // true and the runtime wedged with no status to explain it. Report it as what it is.
      diag("sip", "UA construction failed", { error: String(e) });
      this.recordFailure({ cause: "NOT_SENT", status: null, reason: String(e) });
      this.phase = "stopped";
      this.running = false;
      this.report();
      return;
    }
    const ua = this.ua!;

    try {
      await ua.start();
      this.uaNeedsStart = false;
    } catch (e) {
      if (gen !== this.generation) {
        return;
      }
      diag("sip", "transport connect failed", { error: String(e) });
      this.handleDisconnect(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    if (gen !== this.generation) {
      return; // stop()/a newer start() ran while ua.start() was pending; don't resurrect state
    }
    this.phase = "registering";
    this.report();
    await this.register(gen);
  }

  private resetRegisterLadder(): void {
    this.registerFailures = 0;
    this.registerNotBefore = 0;
    this.lastFailure = null;
    this.ladderConfigKey = null;
    this.clearRegisterTimer();
  }

  private clearRegisterTimer(): void {
    if (this.registerRetryTimer) {
      clearTimeout(this.registerRetryTimer);
      this.registerRetryTimer = null;
    }
  }

  private recordFailure(failure: { cause: RegistrationFailure; status: number | null; reason: string }): void {
    this.lastFailure = failure;
    this.raiseError("REGISTRATION_FAILED", failure.reason);
  }

  /**
   * The single way a REGISTER leaves this runtime (start, reconnect, retry timer, Retry now,
   * focus nudge, resync all land here), so the gate cannot be bypassed. While the gate is
   * closed the request is not dropped: it is scheduled for the moment the gate opens. The
   * gate only ever exists while registration is already failed; it never delays anything on
   * a registered phone, and no timer here decides whether an INVITE is answerable.
   *
   * `gen` is the generation captured by the caller (start()/attemptReconnect()) before this
   * REGISTER was sent. A stop() (or a newer start()) can bump this.generation while the
   * REGISTER is still in flight; when its callbacks/rejection finally arrive, they must not
   * resurrect phase/errors for a runtime instance that has since been torn down or restarted.
   */
  private async register(gen: number): Promise<void> {
    if (!this.registerer) {
      return;
    }
    const wait = this.registerNotBefore - Date.now();
    if (wait > 0 && this.lastFailure) {
      // Still failed from the user's point of view, even when a restart cleared the error.
      this.recordFailure(this.lastFailure);
      this.phase = "registering";
      this.registrationExpiresAt = null;
      this.armRegisterTimer(gen, wait);
      this.report();
      return;
    }
    // Sending now: this attempt replaces whatever was scheduled, so a manual retry consumes
    // the ladder step instead of adding an attempt next to the pending one.
    this.clearRegisterTimer();
    // Every outcome of this REGISTER, and of the refreshes SIP.js sends later by itself
    // (the adapter re-applies this delegate to them), comes back through these two callbacks.
    await this.registerer
      .register({
        requestDelegate: {
          onAccept: (response) => {
            if (gen !== this.generation) {
              return; // stale: superseded by stop()/a newer start() while REGISTER was pending
            }
            this.phase = "ready";
            this.clearError("REGISTRATION_FAILED");
            this.clearError("CONNECTION_LOST");
            this.reconnecting = false;
            this.attempts = 0;
            this.resetRegisterLadder();
            this.reconnectProgress = null;
            this.registrationExpiresAt = Date.now() + parseExpiresSeconds(response) * 1000;
            this.report();
            // Only now: an SBC knows the new connection as this phone's once it has registered.
            if (this.connectionWasLost) {
              this.connectionWasLost = false;
              this.sessions.connectionRestored();
            }
          },
          onReject: (response) => {
            if (gen !== this.generation) {
              return;
            }
            const failure = classifyRegisterRejection(response);
            diag("sip", "REGISTER rejected", { reason: failure.reason, cause: failure.cause });
            this.onRegisterFailed(gen, failure);
          }
        }
      })
      .catch((e) => {
        if (gen !== this.generation) {
          return;
        }
        diag("sip", "REGISTER send failed", { error: String(e) });
        this.onRegisterFailed(gen, {
          cause: "NOT_SENT",
          status: null,
          reason: "the REGISTER request could not be sent",
          retryAfterS: null
        });
      });
  }

  private onRegisterFailed(gen: number, failure: RegisterFailure): void {
    this.recordFailure(failure);
    this.registrationExpiresAt = null;
    // Never leave a stale "ready" behind a rejected re-register or refresh.
    this.phase = "registering";
    // Schedule before reporting so the status already carries the retry countdown.
    this.scheduleRegisterRetry(gen, failure);
    this.report();
  }

  /** Next attempt after a failure: the cause's ladder step, never sooner than Retry-After. */
  private scheduleRegisterRetry(gen: number, failure: RegisterFailure): void {
    const ladder = failure.cause === "CREDENTIAL_REJECTED" ? CREDENTIAL_REJECTED_LADDER_MS : SERVER_LADDER_MS;
    const base = ladder[Math.min(this.registerFailures, ladder.length - 1)];
    this.registerFailures++;
    // Same jitter rationale as the reconnect ladder: after a server restart, every client's
    // failed registration would otherwise retry on the same beat. Upward only, so the
    // documented minimum intervals hold.
    const jittered = base + Math.random() * base * BACKOFF_JITTER_FACTOR;
    const retryAfterMs = failure.retryAfterS === null ? 0 : Math.min(failure.retryAfterS, MAX_RETRY_AFTER_S) * 1000;
    // The gate is the earliest an explicit request may pull the attempt to. A rejected
    // credential's is the ladder step capped at two minutes; a server that refused or was
    // unreachable can be asked again at once, unless it said when to come back.
    const credentialGate = failure.cause === "CREDENTIAL_REJECTED" ? Math.min(base, CREDENTIAL_GATE_CAP_MS) : 0;
    this.registerNotBefore = Date.now() + Math.max(credentialGate, retryAfterMs);
    this.ladderConfigKey = this.config ? JSON.stringify(this.config) : this.ladderConfigKey;
    this.armRegisterTimer(gen, Math.max(jittered, retryAfterMs));
  }

  /** The one pending register timer; arming replaces it. */
  private armRegisterTimer(gen: number, delay: number): void {
    this.clearRegisterTimer();
    this.reconnectProgress = { attempt: this.registerFailures, nextAttemptAt: Date.now() + delay };
    this.registerRetryTimer = setTimeout(() => {
      this.registerRetryTimer = null;
      if (!this.running || gen !== this.generation || this.phase === "ready") {
        return;
      }
      diag("sip", "retrying REGISTER after failure");
      void this.register(gen);
    }, delay);
  }

  private createUa(config: RuntimeConfig): void {
    const { ua, registerer } = this.deps.factory.create(config, {
      onConnect: () => {},
      onDisconnect: (error) => {
        // A UA that rebuildUa() has replaced stops in the background, and its transport can
        // still report its own end; that says nothing about the current connection.
        if (this.ua === ua) {
          this.handleDisconnect(error);
        }
      },
      onInvite: (invitation) => this.sessions.handleInvite(invitation as InvitationLike),
      onTransportMessage: (message) => this.noteInboundMessage(message)
    });
    this.ua = ua;
    this.registerer = registerer;
    this.uaNeedsStart = true;
    // Backstop: the registration lapsed without a REGISTER answer reaching the delegate
    // (SIP.js's own "Registration expired" timer). A rejection also moves the state to
    // Unregistered, just before it calls onReject, so judge it only after that has run.
    const gen = this.generation;
    registerer.stateChange?.addListener((state) => {
      if (state !== "Unregistered") {
        return;
      }
      queueMicrotask(() => {
        if (!this.running || gen !== this.generation || this.registerer !== registerer || this.phase !== "ready") {
          return;
        }
        diag("sip", "registration lapsed without a response");
        this.onRegisterFailed(gen, { cause: "NOT_SENT", status: null, reason: "the registration expired", retryAfterS: null });
      });
    });
    // Fresh transport: restart the liveness clock and re-learn the server's ping cadence
    // (a gap measured across the rebuild would span the dead period and inflate the threshold).
    this.lastInboundMs = Date.now();
    this.lastOptionsMs = null;
    this.optionsGapMs = null;
  }

  private noteInboundMessage(message: string): void {
    const now = Date.now();
    this.lastInboundMs = now;
    if (message.startsWith("OPTIONS ")) {
      if (this.lastOptionsMs !== null) {
        this.optionsGapMs = now - this.lastOptionsMs;
      }
      this.lastOptionsMs = now;
    }
  }

  /**
   * Called on the offscreen heartbeat. When the server's OPTIONS pings have been observed
   * on this transport and then go silent for several cadences, the socket is dead no matter
   * what the runtime believes — force a resync.
   */
  checkLiveness(now = Date.now()): void {
    // Armed in "registering" too: a registration stuck failing because the socket died
    // (the server only pings registered contacts, so the silence is real) must also resync.
    const connectedPhase = this.phase === "ready" || this.phase === "registering";
    if (!this.running || !connectedPhase || this.reconnecting || this.lastOptionsMs === null) {
      return;
    }
    const threshold = Math.max(LIVENESS_FLOOR_MS, (this.optionsGapMs ?? 0) * LIVENESS_GAP_MULTIPLIER);
    const silence = now - this.lastInboundMs;
    if (silence > threshold) {
      diag("sip", "liveness watchdog: server ping silence, transport presumed dead", {
        silenceMs: silence,
        thresholdMs: threshold
      });
      this.resync();
    }
  }

  /** Called on the offscreen heartbeat, see CallSessionManager.connectionRestored(). */
  checkCall(): void {
    this.sessions.checkDialog();
  }

  /**
   * Replace a wedged UA with a fresh one. SIP.js's transport hands the same never-settling
   * connect promise to every connect() call once an attempt is stuck (e.g. a socket orphaned
   * by system sleep), so a new UA/Transport — and with it a new WebSocket — is the only way
   * out. The old UA is stopped best-effort in the background.
   */
  private rebuildUa(): void {
    const old = this.ua;
    this.ua = null;
    this.registerer = null;
    void old?.stop().catch(() => {});
    // Any session belongs to the old transport (FreeSWITCH routes its dialogs via the dead
    // connection's fs_path), so it is unrecoverable: discard it without signaling so the
    // manager can accept the next INVITE arriving on the new transport.
    this.sessions.forceIdle();
    if (this.running && this.config) {
      this.createUa(this.config);
    }
  }

  private handleDisconnect(error?: Error): void {
    if (!this.running || !error) {
      return; // graceful disconnect during stop()
    }
    diag("sip", "WSS disconnected", { error: String(error) });
    this.reconnecting = true;
    this.connectionWasLost = true;
    this.sessions.connectionLost();
    this.registrationExpiresAt = null;
    this.scheduleReconnect(); // before reporting, so the status carries the countdown
    this.report();
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    // Explicit delays (retry()/resync()/queued follow-ups pass 0) stay exact; only the
    // automatic backoff ladder gets jitter.
    const delay = delayMs ?? backoffDelayMs(this.attempts);
    this.reconnectProgress = { attempt: this.attempts + 1, nextAttemptAt: Date.now() + delay };
    this.reconnectTimer = setTimeout(() => void this.attemptReconnect(), delay);
  }

  private async attemptReconnect(): Promise<void> {
    if (!this.running || !this.ua) {
      return;
    }
    if (this.attemptInFlight) {
      // Another attempt (from a fresh onDisconnect or retry()) is already running; fold this
      // request into a single follow-up run once the in-flight one settles instead of racing
      // a second reconnect()/register() pair against it.
      this.attemptQueued = true;
      return;
    }
    this.attemptInFlight = true;
    const gen = this.generation;
    try {
      // A rebuilt UA has never been started; reconnect() on it would reject immediately.
      await withAttemptTimeout(this.uaNeedsStart ? this.ua.start() : this.ua.reconnect());
      if (gen !== this.generation) {
        return; // stop()/a newer start() ran while reconnect() was pending; ua is already torn down
      }
      this.uaNeedsStart = false;
      this.phase = "registering";
      this.report();
      await this.register(gen);
      if (gen === this.generation) {
        // Only "reconnecting" while the WSS transport itself is being re-established; once
        // ua.reconnect() succeeded and register() has settled (accepted or rejected) the
        // transport-level reconnect is over, independent of the registration outcome.
        this.reconnecting = false;
        this.report();
      }
    } catch (e) {
      if (gen !== this.generation) {
        return;
      }
      this.attempts++;
      diag("sip", "reconnect attempt failed", { attempt: this.attempts, error: String(e) });
      if (e instanceof ReconnectTimeoutError) {
        // The transport is wedged; retrying on it would await the same dead promise forever.
        this.rebuildUa();
      }
      if (this.attempts >= PERSISTENT_FAILURE_ATTEMPTS) {
        this.raiseError("CONNECTION_LOST", e instanceof Error ? e.message : String(e));
      }
      this.scheduleReconnect(); // keep trying while an allow site exists (SW stops us otherwise)
      this.report();
    } finally {
      this.attemptInFlight = false;
      if (this.attemptQueued && this.running) {
        this.attemptQueued = false;
        this.scheduleReconnect(0);
      }
    }
  }

  retry(): void {
    if (!this.running) {
      // A provisioned start parked on the microphone gate is not "running", but it is exactly
      // what the panel's Retry (and the content script's visibility nudge) is asking about:
      // re-run the real capture gate. Without this, the only way out of the gate would be a
      // permission *change* event, which never arrives when permission was granted all along
      // and it was the device that was unusable.
      if (this.micPendingConfig) {
        this.retryAfterMicGrant();
      }
      return;
    }
    this.attempts = 0;
    this.scheduleReconnect(0);
  }

  /**
   * Verify the microphone from the offscreen document — the one context that both holds the
   * runtime's mic state and can open a capture without a user gesture. The panel's "Test
   * microphone" action routes here rather than duplicating the check, so a pass immediately
   * clears MICROPHONE_BLOCKED for every surface. An offscreen document cannot show a
   * permission prompt, so a fail is reported for the caller to escalate to the Options page.
   */
  async testMic(): Promise<MicTestResult> {
    let ok = (await probeMicPermission()) === "granted";
    if (ok) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
        stream.getTracks().forEach((t) => t.stop());
      } catch (e) {
        diag("media", "microphone test failed", { error: String(e) });
        ok = false;
      }
    }
    this.micOk = ok;
    if (ok) {
      this.clearError("MICROPHONE_BLOCKED");
      this.micStopDeferred = false;
      this.micLabel = await readMicLabel();
    } else {
      this.raiseError("MICROPHONE_BLOCKED", "permission denied or device unavailable");
    }
    this.report();
    if (ok) {
      // The panel's "Test microphone" is the other way the gate clears, and it must unblock a
      // provisioned start exactly as the permission watcher does.
      this.retryAfterMicGrant();
    }
    return { ok, label: this.micLabel };
  }

  /**
   * Force a full transport rebuild and re-registration, regardless of what state the runtime
   * believes it is in. Used after suspected system sleep or a network change: the socket may
   * be a zombie the browser cannot detect (send() on a half-open TCP connection does not
   * fail), the server may have expired the registration while we were suspended, and any
   * in-flight connect promise may be permanently wedged. None of that state can be trusted,
   * so it is all discarded.
   */
  resync(): void {
    if (!this.running) {
      return;
    }
    diag("sip", "resync: rebuilding transport after suspend/network change");
    // Invalidate any in-flight attempt/register continuation before tearing the UA down,
    // exactly like stop()/start() do, so a wedged attempt's late timeout cannot double-rebuild.
    this.generation++;
    this.clearRegisterTimer(); // the reconnect that follows registers again, through the gate
    this.reconnecting = true;
    this.attempts = 0;
    this.report();
    this.rebuildUa();
    this.scheduleReconnect(0);
  }

  stop(): Promise<void> {
    return this.stopInternal(null);
  }

  /**
   * `parkFor` is the config to hold for an automatic restart when the stop is the runtime's own
   * (permission revoked); a stop requested from outside passes null and retires it.
   */
  private async stopInternal(parkFor: RuntimeConfig | null): Promise<void> {
    this.running = false;
    const gen = ++this.generation;
    this.attemptQueued = false;
    this.config = null;
    this.micStopDeferred = false;
    // A stop while the mic gate is pending is a decision not to run: a grant arriving later
    // must not resurrect a credential the worker has since dropped. A revoke-stop is the
    // opposite, and parks before the first await so a grant landing mid-teardown already
    // finds the config (its start() bumps the generation and this teardown then yields).
    this.micPendingConfig = parkFor;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.registerRetryTimer) {
      clearTimeout(this.registerRetryTimer);
      this.registerRetryTimer = null;
    }
    // Capture and detach the current UA/registerer synchronously (before any await) so a
    // fresh start() that races this stop() gets its own instances immediately and can never
    // have them yanked out from under it by this call's teardown finishing later.
    const ua = this.ua;
    const registerer = this.registerer;
    this.ua = null;
    this.registerer = null;

    // Order per design §6.4: end call → unregister (Expires 0) → close WSS.
    await this.sessions.terminate();
    try {
      await registerer?.unregister();
    } catch (e) {
      diag("sip", "unregister failed", { error: String(e) });
    }
    try {
      await ua?.stop();
    } catch (e) {
      diag("sip", "UA stop failed", { error: String(e) });
    }

    if (gen !== this.generation) {
      return; // a newer start()/stop() has since run; don't clobber its state with ours
    }
    this.phase = "stopped";
    this.errors.clear();
    this.errorReasons.clear();
    if (parkFor) {
      // Never report "stopped" without MICROPHONE_BLOCKED: the worker reads that as the blocker
      // clearing and would reset its runtime bookkeeping, then restart the runtime itself.
      this.micOk = false;
      this.raiseError("MICROPHONE_BLOCKED", "permission revoked");
    }
    this.reconnecting = false;
    this.callInProgress = false;
    this.registrationExpiresAt = null;
    this.reconnectProgress = null;
    this.report();
  }

  private link(): LinkStatus {
    const regFailed = this.errors.has("REGISTRATION_FAILED");
    const up = this.phase === "ready" && !this.reconnecting && !regFailed;
    return {
      registration: regFailed ? "down" : up ? "up" : this.phase === "registering" ? "connecting" : "down",
      websocket: this.reconnecting ? "connecting" : this.phase === "stopped" ? "down" : "up",
      microphone: this.micOk ? "ok" : this.errors.has("MICROPHONE_BLOCKED") ? "blocked" : "unknown",
      media: this.errors.has("MEDIA_FAILED") ? "failed" : this.callInProgress ? "ok" : "idle"
    };
  }

  private report(): void {
    this.deps.onStatus(this.status());
  }

  /** The status as of now: what the last report said, or would say. */
  status(): OffscreenStatus {
    return {
      phase: this.phase,
      errors: [...this.errors],
      reconnecting: this.reconnecting,
      link: this.link(),
      callInProgress: this.callInProgress,
      registrationExpiresAt: this.registrationExpiresAt,
      reconnect: this.reconnectProgress,
      micDeviceLabel: this.micLabel,
      micLevel: this.deps.micLevel?.() ?? null,
      lastError: this.lastError()
    };
  }
}
