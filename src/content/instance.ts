import type { DotPosition, StoredDotPosition } from "../shared/config.js";
import { isHelloDeclined, isMsg, type Msg, type TabState } from "../shared/messages.js";
import { RuntimeState, type DisplayState } from "../shared/state.js";
import { applyPosition, clampPixels, positionFromPixels } from "./drag.js";
import { PageBridge } from "./page-bridge.js";
import { readWidgetMode } from "./page-declaration.js";
import { createRuntimeGuard } from "./runtime-guard.js";
import { WebSipPhoneView, type UiIntent } from "./view.js";

function isTabState(reply: unknown): reply is TabState {
  return typeof reply === "object" && reply !== null && "state" in reply;
}

export const HOST_ID = "web-sip-phone-host";
/**
 * Dispatched on `document` by a starting instance before it builds anything. Every instance
 * already on the page — an orphan left behind by an extension reload or update, or a live one
 * when the same script is injected twice — tears itself down on it, synchronously, so exactly
 * one instance is left. A DOM event rather than a shared variable because an orphaned script
 * and its replacement do not share a JavaScript world; they share only the DOM.
 */
export const REPLACE_EVENT = "web-sip-phone:replace";

function isPrerendering(): boolean {
  return (document as Document & { prerendering?: boolean }).prerendering === true;
}

export interface WebSipPhoneInstance {
  /** Remove every trace of this instance from the page. Idempotent. */
  teardown(): void;
  /** True once teardown has run, for whatever reason. */
  readonly disposed: boolean;
}

/**
 * Mount the widget and the page bridge on the current page, replacing any earlier instance.
 * Returns null when the extension context is already gone at startup.
 */
export function mountWebSipPhone(): WebSipPhoneInstance | null {
  // Replace before building: the old instance removes its host and the presence marker, and
  // this one then sets them again. A host still present afterwards belongs to a script that
  // predates the replace event (1.0.5 and earlier) and cannot be told to go; its element is
  // removed here, although its listeners stay behind in its own world.
  //
  // What the old instance knew about this page is read off its host first, since the page is
  // not expected to say hello again after an update (README, "Already-open tabs"): a host that
  // carries the hello mark keeps it. A host with no `data-mode` was built by 1.1.0 or earlier,
  // which always showed the widget, so it counts as helloed too — a working agent's phone must
  // not vanish on the update.
  const previous = document.getElementById(HOST_ID);
  const inheritedHello = previous !== null && (previous.dataset.hello === "1" || previous.dataset.mode === undefined);
  document.dispatchEvent(new Event(REPLACE_EVENT));
  document.getElementById(HOST_ID)?.remove();

  let disposed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number): void => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };

  // Every teardown step that touches something only this instance created is safe to run
  // before it exists: teardown can fire from inside construction (the guard's first check).
  let host: HTMLElement | null = null;
  let view: WebSipPhoneView | null = null;
  let bridge: PageBridge | null = null;
  let onRuntimeMessage: ((raw: unknown, sender?: unknown, sendResponse?: (response: unknown) => void) => boolean) | null = null;
  let onResize: (() => void) | null = null;
  let onReplace: (() => void) | null = null;
  let contextCheck: ReturnType<typeof setInterval> | undefined;

  const guard = createRuntimeGuard(() => teardown());
  if (!guard.alive()) {
    return null;
  }
  const version = guard.call(() => chrome.runtime.getManifest().version, "");
  const extensionId = guard.call(() => chrome.runtime.id, "");
  if (disposed) {
    return null;
  }
  const send = (msg: Msg): void => guard.send(msg);

  // Read once, here. A page that declares `widget=page` owns the widget's visibility.
  const mode = readWidgetMode(document);
  let helloSeen = inheritedHello;
  // Latest display state, for the call override and the maybeNudgeRecovery health check.
  let lastState: DisplayState | null = null;

  host = document.createElement("div");
  host.id = HOST_ID;
  host.dataset.mode = mode;
  const hostEl = host;
  // Display is set inline and important: the view's `:host { all: initial }` would otherwise
  // beat the `hidden` attribute. Applied before the host is appended, so a page-controlled
  // widget is never on screen for even one frame before it is hidden.
  function syncVisibility(): void {
    const visible = mode === "always" || helloSeen || lastState?.busy === true;
    if (visible) {
      hostEl.style.removeProperty("display");
    } else {
      hostEl.style.setProperty("display", "none", "important");
      // A hidden widget must not keep an invisible panel open (and the mic meter running).
      view?.closePanel();
    }
    if (helloSeen) {
      hostEl.dataset.hello = "1";
    } else {
      delete hostEl.dataset.hello;
    }
  }
  syncVisibility();
  document.documentElement.appendChild(host);

  view = new WebSipPhoneView(
    hostEl,
    (intent: UiIntent) => {
      switch (intent.kind) {
        case "retry":
          send({ target: "background", type: "ui/retry" });
          break;
        case "panelState":
          // Drives microphone metering in the offscreen document — the content script must
          // never touch the microphone itself.
          send({ target: "background", type: "ui/panelState", open: intent.open });
          break;
        case "testMic":
          // The outcome arrives with the next status broadcast, not as a reply (see the
          // service worker's ui/testMic handler); the view resolves its own pending state.
          send({ target: "background", type: "ui/testMic" });
          break;
        case "micBlocked":
          // An offscreen document cannot show a permission prompt; only the Options page can,
          // so a failed test hands the user straight to it.
          send({ target: "background", type: "ui/openOptions", section: "advanced" });
          break;
        default:
          send({ target: "background", type: "ui/openOptions", section: intent.section });
      }
    },
    { version }
  );
  const viewRef = view;

  // The page-facing provisioning bridge. Attached before the first state fetch so the presence
  // marker on <html> is in place synchronously on injection, whatever the service worker is doing.
  bridge = new PageBridge({
    win: window,
    version,
    extensionId,
    send,
    // Only the worker's explicit `{ declined: true }` is a decline and tears the bridge down. An
    // empty reply, a failed sendMessage, or anything else unrecognised is "no answer" (`null`):
    // a worker that is asleep, or just woke without a listener yet, says nothing about the site.
    request: async (m) => {
      const answer = await guard.request(m);
      if (answer === null || answer.reply === undefined || answer.reply === null) {
        return null;
      }
      if (isHelloDeclined(answer.reply)) {
        return "declined";
      }
      return isTabState(answer.reply) ? answer.reply : null;
    },
    alive: () => guard.alive(),
    // Declined means this site was removed from Allow Sites: the widget goes with the marker.
    onDeclined: () => teardown(),
    onHello: () => {
      helloSeen = true;
      syncVisibility();
    },
    onDeprovision: () => {
      helloSeen = false;
      syncVisibility();
    }
  });
  const bridgeRef = bridge;
  bridgeRef.attach();

  // No unload guard: a reload or navigation of this page does not own the call. The SIP session,
  // the WebRTC peer connection and the audio all live in the offscreen document, which the
  // service worker keeps alive while a call is in progress (design.md §6.5). A fresh content
  // script simply asks for the current state below and renders it.

  // Set once any TabState (initial fetch or broadcast) has been applied; gates the initial-fetch retry loop.
  let gotState = false;
  let lastPos: StoredDotPosition | null = null;
  function applyTabState(ts: TabState): void {
    if (disposed) {
      return;
    }
    const firstState = !gotState;
    gotState = true;
    lastPos = ts.pos;
    lastState = ts.state;
    // Whatever arrives while the document is still speculative may go stale unseen: broadcasts
    // appear to target the tab's visible document, so a prerendered one is not updated again.
    stateFromPrerender = isPrerendering();
    viewRef.update(ts.state);
    syncVisibility();
    bridgeRef.publish(ts.state);
    applyPosition(hostEl, ts.pos);
    if (firstState) {
      // Opening the page while the voice link is in a failed state should recover it
      // without requiring the user to find the Retry button.
      maybeNudgeRecovery();
    }
  }

  // Coming back to the page is the user's natural "make it work" gesture: if the voice
  // link is unhealthy when this tab is (re)opened or refocused, nudge the runtime to retry
  // immediately instead of waiting for its own timers. Throttled so tab-flipping cannot
  // spam the runtime, and a no-op whenever the link is healthy.
  const NUDGE_MIN_INTERVAL_MS = 10000;
  let lastNudgeAt = 0;
  // True while lastState was cached during prerender and nothing newer has landed since.
  let stateFromPrerender = false;
  function maybeNudgeRecovery(): void {
    // Also the moment an orphan notices it is one: a returning user must not keep looking at a
    // widget frozen at whatever it showed when the extension went away.
    if (!guard.alive()) {
      return;
    }
    if (document.visibilityState !== "visible" || !lastState) {
      return;
    }
    // A state cached during prerender says nothing about the link now: the worker may have been
    // mid-REGISTER when the speculative document woke it. Judging it would send a needless retry
    // right after activation; the fresh fetch below nudges instead, if the fresh state needs it.
    if (stateFromPrerender) {
      return;
    }
    const s = lastState;
    const unhealthy =
      s.error !== null ||
      s.reconnecting ||
      s.runtime === RuntimeState.Connecting ||
      s.runtime === RuntimeState.Registering;
    if (!unhealthy) {
      return;
    }
    const now = Date.now();
    if (now - lastNudgeAt < NUDGE_MIN_INTERVAL_MS) {
      return;
    }
    lastNudgeAt = now;
    send({ target: "background", type: "ui/retry" });
  }
  document.addEventListener("visibilitychange", maybeNudgeRecovery);
  window.addEventListener("focus", maybeNudgeRecovery);

  // Disabling the extension injects no replacement and sends no event, so a tab that stays in
  // front has to look for itself. Reading the id is local: it never wakes the service worker.
  // A hidden document needs no timer, since maybeNudgeRecovery checks when it is shown again.
  // Only the second miss in a row ends the instance: a replacement reads what this one knew off
  // its host, so an update must find the host still there. Two intervals stay within 2 s.
  function watchContext(): void {
    clearInterval(contextCheck);
    if (document.visibilityState === "visible") {
      let missed = false;
      contextCheck = setInterval(() => {
        if (missed) {
          guard.alive();
        }
        // Not through the guard, which tears down on the first miss.
        missed = !chrome.runtime?.id;
      }, 900);
    }
  }
  document.addEventListener("visibilitychange", watchContext);
  watchContext();

  /**
   * Tell the worker this document is live, so it can judge whether the site still is. The worker
   * cannot find us itself: without the `tabs` permission a tab's URL is hidden from it once the
   * host permission is gone — exactly when it needs it. The message's `sender` is not hidden, so
   * the worker judges that and answers `site/revoked` if the site is gone. The answer goes through
   * the same handler as a pushed message, so there is one way out. Anything else (a still-allowed
   * site, a sleeping worker) is no verdict and changes nothing.
   */
  function checkIn(): void {
    void guard.request({ target: "background", type: "site/checkIn" } satisfies Msg).then((answer) => {
      if (!disposed && isMsg(answer?.reply)) {
        onRuntimeMessage?.(answer.reply);
      }
    });
  }

  // On activation the cached state is replaced by a fresh one before any nudge is judged. No
  // answer (worker asleep) leaves the stale flag set: the next real state update, or the next
  // visibility change after one, takes over rather than acting on a state known to be old.
  //
  // It is also a check-in. A re-check sent while this document was still prerendering appears not
  // to reach it (tab messages, like broadcasts, target the tab's visible document), so a site
  // removed in the meantime would otherwise keep its widget here until the page happened to say
  // hello and be declined.
  function onActivated(): void {
    checkIn();
    void guard.request({ target: "background", type: "ui/getState" } satisfies Msg).then((answer) => {
      if (disposed || !isTabState(answer?.reply)) {
        return;
      }
      applyTabState(answer.reply);
      maybeNudgeRecovery();
    });
  }
  document.addEventListener("prerenderingchange", onActivated);

  onRuntimeMessage = (raw: unknown, _sender?: unknown, sendResponse?: (response: unknown) => void): boolean => {
    if (isMsg(raw) && raw.target === "content") {
      if (raw.type === "state/update") {
        applyTabState({ state: raw.state, pos: raw.pos });
      } else if (raw.type === "mic/level") {
        // Arrives at 10 Hz while the panel is open; updates the meter bar only.
        viewRef.setMicLevel(raw.level);
      } else if (raw.type === "site/recheck") {
        // An Allow Site or a host permission just went away somewhere; the worker asks every
        // open tab, since it cannot tell which ones are on that site.
        checkIn();
      } else if (raw.type === "site/revoked") {
        // The site was removed from Allow Sites (or its host permission revoked) while this tab
        // was open. Withdraw at once rather than wait for the page's next hello to be declined.
        teardown();
      } else if (raw.type === "script/ping") {
        // The worker asks before injecting, so a tab that already has a live instance is left
        // alone. Answered synchronously; a torn-down instance has removed this listener and, like
        // an orphaned one, stays silent — which is how the worker knows to inject again.
        sendResponse?.(true);
      }
    }
    return false;
  };
  const listener = onRuntimeMessage;
  guard.call(() => chrome.runtime.onMessage.addListener(listener), undefined);

  // Drag with click suppression: a pointer travel > 4px is a drag, not a click.
  let dragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let offsetX = 0;
  let offsetY = 0;
  // Reference to the one-shot click-swallow listener so a fresh interaction can clear a stale one
  // (e.g. a drag that ended in pointercancel, leaving no click for it to swallow).
  let swallowClick: ((ce: MouseEvent) => void) | null = null;

  viewRef.dot.addEventListener("pointerdown", (e) => {
    if (swallowClick) {
      viewRef.dot.removeEventListener("click", swallowClick, true);
      swallowClick = null;
    }
    dragging = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    const rect = hostEl.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    viewRef.dot.setPointerCapture(e.pointerId);
  });
  viewRef.dot.addEventListener("pointermove", (e) => {
    if (!dragging) {
      return;
    }
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 4) {
      moved = true;
      // Free movement on both axes, clamped so the widget can never be dragged off screen.
      const { left, top } = clampPixels(
        e.clientX - offsetX,
        e.clientY - offsetY,
        window.innerWidth,
        window.innerHeight
      );
      hostEl.style.top = `${top}px`;
      hostEl.style.left = `${left}px`;
      hostEl.style.right = "auto";
      hostEl.style.bottom = "auto";
    }
  });
  viewRef.dot.addEventListener("pointerup", () => {
    if (!dragging) {
      return;
    }
    dragging = false;
    if (moved) {
      const r = hostEl.getBoundingClientRect();
      const pos: DotPosition = positionFromPixels(r.left, r.top, window.innerWidth, window.innerHeight);
      applyPosition(hostEl, pos);
      lastPos = pos;
      send({ target: "background", type: "ui/savePosition", pos });
      // Swallow the click that follows a drag.
      swallowClick = (ce: MouseEvent) => {
        ce.stopImmediatePropagation();
        swallowClick = null;
      };
      viewRef.dot.addEventListener("click", swallowClick, { capture: true, once: true });
    }
  });
  // Positions are stored as fractions of the free space, so re-applying on resize keeps a
  // corner-parked widget in its corner and never strands it outside a shrunken viewport.
  onResize = (): void => {
    if (!dragging) {
      applyPosition(hostEl, lastPos);
    }
  };
  window.addEventListener("resize", onResize);

  viewRef.dot.addEventListener("pointercancel", () => {
    if (!dragging) {
      return;
    }
    dragging = false;
    moved = false;
    // No save on cancel; restore whatever position was in effect before the drag.
    applyPosition(hostEl, lastPos);
  });

  onReplace = (): void => teardown();
  document.addEventListener(REPLACE_EVENT, onReplace);

  function teardown(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    cleanup();
  }

  /**
   * Safe to run more than once, and before construction has finished: the guard can declare the
   * context gone from inside any `chrome.*` call made while mounting.
   */
  function cleanup(): void {
    bridge?.detach();
    view?.destroy();
    for (const t of timers) {
      clearTimeout(t);
    }
    timers.clear();
    clearInterval(contextCheck);
    document.removeEventListener("visibilitychange", watchContext);
    document.removeEventListener("visibilitychange", maybeNudgeRecovery);
    window.removeEventListener("focus", maybeNudgeRecovery);
    document.removeEventListener("prerenderingchange", onActivated);
    if (onResize) {
      window.removeEventListener("resize", onResize);
    }
    if (onReplace) {
      document.removeEventListener(REPLACE_EVENT, onReplace);
    }
    if (onRuntimeMessage) {
      const l = onRuntimeMessage;
      // Not through the guard: this runs precisely when the guard has declared the context gone.
      try {
        chrome.runtime?.onMessage?.removeListener(l);
      } catch {
        // An orphaned context may refuse even this; the listener can never fire again anyway.
      }
    }
    host?.remove();
    // The marker says "a live instance is here". Only withdrawn when no other instance has put
    // its own host on the page in the meantime.
    if (!document.getElementById(HOST_ID)) {
      delete document.documentElement.dataset.webSipPhone;
    }
  }

  // Initial state pull (broadcasts only reach us after the next change otherwise). MV3 service
  // workers can be asleep when this fires, so retry with backoff until state lands or we give up.
  // It is also what announces a replacement instance to an already-open page: the first state
  // is published unsolicited, so the page updates without having to say hello again.
  const INITIAL_STATE_RETRY_DELAYS_MS = [500, 1500, 4000];
  function fetchInitialState(attempt: number): void {
    if (gotState || disposed) {
      return;
    }
    void guard.request({ target: "background", type: "ui/getState" } satisfies Msg).then((answer) => {
      if (gotState || disposed) {
        return;
      }
      if (isTabState(answer?.reply)) {
        applyTabState(answer.reply);
      } else {
        scheduleInitialStateRetry(attempt);
      }
    });
  }
  function scheduleInitialStateRetry(attempt: number): void {
    if (gotState || disposed || attempt >= INITIAL_STATE_RETRY_DELAYS_MS.length) {
      if (!gotState && !disposed) {
        console.debug("[WebSipPhone] initial state fetch gave up after retries");
      }
      return;
    }
    later(() => fetchInitialState(attempt + 1), INITIAL_STATE_RETRY_DELAYS_MS[attempt]);
  }
  if (disposed) {
    // Invalidated part-way through mounting: listeners attached after that point are still up.
    cleanup();
    return null;
  }
  fetchInitialState(0);

  return {
    teardown,
    get disposed() {
      return disposed;
    }
  };
}
