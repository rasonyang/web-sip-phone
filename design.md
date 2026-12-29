# Implementation Task: Web SIP Phone — Chrome Extension WebRTC Voice Link, Version 1

## 1. Goal

Build **Web SIP Phone**, a Chrome Extension WebRTC voice link that is as simple as possible.

Core positioning:

* Based on SIP.js and the BroadSoft SIP Remote Control Extension.
* Reference SIP.js PR: `https://github.com/onsip/SIP.js/pull/1118`
* Calls are controlled centrally by FreeSWITCH.
* The Chrome Extension is responsible for SIP registration, WebRTC audio, and call state execution.
* The user cannot initiate a call, answer, hang up, hold, resume, or mute from the Extension.
* Runs only on configured Allow Site pages.
* Shows a small draggable **voice connection status dot** (Web SIP Phone) on Allow Site pages.
* Web SIP Phone is a status indicator and fault entry point for the browser-side voice link (SIP, WSS, microphone, WebRTC media). It is **not** another agent softphone; the existing agent softphone bar on the business page owns all call-facing UI.
* Version 1 supports both FreeSWITCH-controlled outbound calls and normal inbound calls.

Do not expand this into a full softphone. Do not add a dial pad, contacts, call history, a CTI API, or any other extra features.

Do not duplicate anything the existing agent softphone bar already displays, including:

* Caller or callee numbers
* Inbound/outbound business information
* Call duration
* Agent status
* Answer, hangup, hold, resume, or mute controls

Call states such as `DIALING`, `RINGING`, `ACTIVE`, and `HELD` are still maintained in the internal state machine so that FreeSWITCH SIP control signaling executes correctly, but they are never expanded into a second softphone UI. The one thing a call state does produce for the user is sound: a normal inbound call plays a local ringtone while `RINGING` (§9.4). That is audio, not UI — no panel opens, no button appears, and nothing about the call is rendered.

---

# 2. Development Principles

1. Prioritize simple, stable, verifiable functionality.
2. FreeSWITCH is the authoritative source of call control.
3. The Extension only executes the SIP control signaling emitted by FreeSWITCH.
4. The UI only displays voice-link (connection) state; it shows no call information and provides no call control buttons.
5. Use standard SIP, WebSocket, and WebRTC capabilities.
6. The BroadSoft Remote Control portion is based on SIP.js PR #1118.
7. If PR #1118 does not fully implement `Event: hold`, complete it within this project.
8. Do not depend on the moving HEAD of a SIP.js branch; pin to the package of a release.
9. Do not remotely load JavaScript, WebAssembly, or any other executable code.
10. All dependencies and icons are bundled into the Extension.

---

# 3. Tech Stack and Chrome Architecture

## 3.1 Base Technology

Use:

* TypeScript
* Chrome Extension Manifest V3
* SIP.js
* WebRTC
* WebSocket Secure
* Plain HTML/CSS, or a very lightweight UI implementation

Do not pull in a large UI framework for this small UI, unless the current repository already uses that framework.

Target browsers:

* Chrome 116 or later
* Desktop Chrome, and desktop Microsoft Edge of the same Chromium version
* Firefox, Safari, and mobile browsers are out of scope

## 3.2 Extension Component Breakdown

Use the following architecture:

### Service Worker

Responsibilities:

* Extension lifecycle coordination
* Allow Site tab management
* Options configuration management
* Message routing between Content Scripts and the Offscreen Document
* Determining whether at least one Allow Site tab exists
* Applying the runtime lifetime rule (§6.5) — the runtime outlives the pages, never the reverse
* Managing dynamic site permissions
* Creating and destroying the Offscreen Document

Do not run SIP.js long-term or hold a live WebRTC session in the Service Worker.

### Offscreen Document

Responsibilities:

* Runs the single global SIP.js User Agent
* Establishes SIP over WSS
* REGISTER / unregister
* Manages the single SIP Session
* Acquires the microphone
* Plays remote audio
* Handles INVITE, CANCEL, BYE, NOTIFY
* Handles `Event: talk`
* Handles `Event: hold`
* Maintains the global Runtime State and Call State
* Measures the microphone input level (AnalyserNode, 10 Hz) while a panel is expanded
* Runs the microphone test on request — the one context that both owns the runtime's
  microphone state and can open a capture without a user gesture
* Broadcasts state to the Service Worker: phase, errors, links, registration expiry, reconnect
  backoff progress, microphone device label and level, and the active fault's reason phrase

Globally, only the following are allowed:

* One SIP User Agent
* One SIP WebSocket
* One SIP registration
* One active SIP Session

### Content Script

Responsibilities:

* Injected only into the top-level page of an Allow Site
* Renders the Web SIP Phone button, its status badge, and the `Voice connection` panel using Shadow DOM
* Displays the global voice-link state — identity (account, domain), signaling health and
  registration expiry, microphone device and level, TURN risk, and the active fault — never call details
* Receives Service Worker broadcasts
* Handles expand (error/status panel), collapse, free dragging, and opening settings
* Shows the widget on every page of an Allow Site, unless the page declares `<meta name="web-sip-phone" content="widget=page">` (read once at injection). Then the widget is hidden until the page sends `hello` (and again after `deprovision`), except while a call is in progress, which always shows it (README, "Host-page provisioning")
* Is a pure view of the runtime: it is created and destroyed by page lifecycle and owns no part of the call (§6.5)

The Content Script must not:

* Hold the SIP password
* Run SIP.js
* Open a WebSocket
* Access the microphone directly
* Expose a SIP control API to the web page
* Listen for dial or control commands from the web page

### Options Page

Provides the configuration UI:

* Account
* Allow Sites
* Advanced
* About

---

# 4. Chrome Permission Requirements

Follow the principle of least privilege.

Expected requirements:

* `storage`
* `offscreen`
* `scripting`
* Any other minimal permissions required

Not `tabs`: it adds the install warning "Read your browsing history", and nothing needs it. The
per-site host permission already shows the extension the URL of every tab on an Allow Site, which
is all the tab tracking and injection read. A tab whose permission is gone hides its URL, so
withdrawing from it cannot look for it by URL: every open tab is asked to check in, and the
service worker judges the check-in by its sender, which Chrome never hides.

Allow Sites use dynamically requested `optional_host_permissions`.

Requesting the following by default is prohibited:

```text
<all_urls>
```

Request site permissions only for Allow Sites the user has explicitly added.

Inject the UI only into top-level pages, never into iframes.

---

# 5. Configuration UI

## 5.1 Account

An ordinary user only needs to see three account fields:

* Domain
* Account
* Password

Field definitions:

### Domain

Enter the hostname only, for example:

```text
voice.example.com
```

Do not require the user to enter:

* `sip:`
* `https://`
* `wss://`
* A port
* A path

Derived automatically:

```text
SIP URI = sip:<account>@<domain>
WSS URL = wss://<domain>/
WSS Port = 443
WSS Path = /
WebSocket Subprotocol = sip
```

The SIP WebSocket subprotocol must be used in the WebSocket handshake:

```text
Sec-WebSocket-Protocol: sip
```

### Account

The SIP username, for example:

```text
1001
```

### Password

The SIP Digest Authentication password.

The password field is masked by default, with an eye icon to reveal it temporarily.

The Account page provides:

* Save
* Sign Out / Clear Account
* A brief registration status indicator

Saving the configuration must not trigger registration immediately.

Registration is allowed only when at least one Allow Site tab exists.

### Account section states

The Account section has two credential sources. **Manual** credentials are typed into Options and
stored in `chrome.storage.local`. **Provisioned** credentials are pushed by an Allow Site page over
the host-page provisioning protocol, held in `chrome.storage.session` only, never persisted beyond
the browser session, and dropped when `expiresAt` passes or when no Allow Site tab is open and no call
is in progress (§6.5). Which source is *applied* follows the
precedence rules below; what is *held* is always shown.

| State | Condition | Banner | Credential inputs | Always visible |
|---|---|---|---|---|
| Manual only | no provisioned credential held | none | Server / Account / Password + Save rendered directly (today's layout) | registration status line; Sign Out / Clear Account |
| Provisioned, active | credential held, `manualOverride` false | "Provisioned by &lt;origin&gt; · account &lt;account&gt; · last sync &lt;time&gt;" with a **Re-sync** action | NOT rendered (no Server/Account/Password inputs, no Save, no masked password field exists in the DOM); a collapsed disclosure "Configure a SIP account manually" renders them only when opened | registration status line; Sign Out / Clear Account; the disclosure |
| Provisioned, overridden | credential held, `manualOverride` true | "Provisioning disabled by manual account" (warning); held provisioned account/realm/origin shown read-only next to it | disclosure expanded by default with the manual form + Save + **Clear override** | same |

#### Disclosure auto-expand (warning)

The disclosure opens by default and is styled as a warning when:

* Provisioning fault `NOT_RECEIVED`: an Allow Site page said `hello`, or the user pressed Re-sync,
  and no valid provision arrived within the grace window (10 s).
* Provisioning fault `INVALID`: a provision arrived without a usable account/realm, or otherwise
  failed validation.
* Registration with the provisioned credential failed (`REGISTRATION_FAILED`, any cause; the
  warning names the cause, see §6.6 and §14.4).
* `manualOverride` is set.

The disclosure collapses only credential *inputs*. The registration status line and the four
connection-level faults — registration failed, WSS lost, microphone unavailable, media failed —
stay at the top level and are never hidden by it.

#### Precedence

* A pre-existing manual account — typed before any provisioning, for example during development —
  does **not** block provisioning. A provisioned credential replaces the manual registration; the
  manual values stay stored, unapplied.
* Saving a manual account while a provisioned credential is held sets `manualOverride`. From then on
  the manual account is applied and the held provisioned credential is displayed read-only and not
  applied. Options shows a one-line notice at save time that this establishes an override.
* Clear override unsets `manualOverride`; the manual account stays stored and the provisioned
  credential is applied again.
* Sign Out / Clear Account clears the manual account, STUN, TURN, `manualOverride`, **and** the held
  provisioned credential. The extension unregisters until a page provisions again. The provisioned
  credential lives in session storage, not in the manual account, so no config diff can reveal a
  sign-out: Options sends `config/changed` with `signOut: true`, and only that flag drops the
  credential (an ordinary save never does), whether or not a manual account existed. The drop is
  immediate like deprovision and Allow Sites removal, including mid-call; the runtime teardown
  still waits for hang-up (§6.5), so a live call is not cut. Allow Site pages then see
  `credentialSource: NONE` and may provision again.
* Re-sync re-broadcasts the current state to every Allow Site tab so the host page can decide to
  provision again, and restarts the grace window. It does not pull anything itself.
* Provisioned values are never written into an editable input: they are shown read-only or not at
  all.

#### Presentation

The banner and the disclosure adopt the shadcn/ui neutral tokens already required for the in-page
widget (§14.1) and use lucide-style inline SVG — chevron-right / chevron-down for the disclosure,
triangle-alert for the warning variant, refresh-cw on Re-sync. The rest of the Options form keeps
its existing styling.

## 5.2 Allow Sites

Allow Sites use exact hostname matching.

Example:

```text
crm.example.com
```

Matches:

```text
https://crm.example.com/*
```

Does not match:

```text
https://sub.crm.example.com/*
https://www.crm.example.com/*
https://example.com/*
```

Requirements:

* No wildcard support
* Subdomains are not included automatically
* No path-level matching
* One configuration entry per hostname
* Multiple hostnames can be configured
* Only HTTPS is supported by default
* Request the corresponding Chrome host permission when a site is added
* Stop injecting Web SIP Phone into a site when it is removed
* Revoke the corresponding permission where possible after a site is removed

The Allow Sites page provides:

* A hostname input field
* Add
* A list of configured sites
* Remove

Page copy (verbatim):

* Body: "Enter the exact hostname of an HTTPS site. One entry covers every port and path on that
  host; subdomains must be added separately."
* Secondary hint below the input, small muted type: "Private-network hosts (localhost, 127.x, 10.x,
  172.16–31.x, 192.168.x) are also accepted over HTTP."
* The copy does not enumerate what is rejected (wildcards, scheme, port, path) and carries no example
  domain; the placeholder is `crm.example.com` and validation reports the specific problem, e.g.
  "Enter a hostname only — no https://, port, or path" when the input carries any of those.

## 5.3 Advanced

No STUN or TURN server is configured by default, and the phone contacts none unless the user sets one.

The Advanced page provides optional STUN and TURN configuration, saved together by one button:

* STUN URL (empty means no STUN server)
* Enable TURN
* TURN URL
* TURN Username
* TURN Credential

Examples:

```text
stun:stun.example.com:3478
turn:turn.example.com:3478
turns:turn.example.com:5349
```

The STUN URL is `stun:` or `stuns:`, a host (name, IPv4 address or bracketed IPv6 address) and an
optional port. An invalid one is refused with an error and nothing is saved, TURN included: a
malformed ICE server URL makes `new RTCPeerConnection` throw, which would fail every call.

Saving STUN/TURN settings affects subsequent calls only; it does not recover calls that have already failed.

A lightweight media connectivity test may be provided, but do not build a complex diagnostics platform.

## 5.4 About

Displays:

* Extension name
* Current version
* A short product description
* A Privacy Policy link
* The pinned SIP.js release

---

# 6. Allow Site and SIP Registration Lifecycle

## 6.1 Registration Conditions

The SIP Runtime starts only when all of the following hold:

1. The Account configuration is complete.
2. At least one Allow Site tab is open.
3. Microphone permission is available.

It is destroyed under the separate lifetime rule of §6.5 — condition 2 falling away is not on its
own enough while a call is in progress.

Condition 3 holds for the whole life of the runtime, not only at start. The offscreen runtime
subscribes once to the microphone `PermissionStatus` `change` event and keeps that watcher for as
long as it lives (only a `change` acts, never the initial read, so a granted-but-unusable device
cannot loop `getUserMedia`). Both credential sources share one rule:

* **Start gate failed** (provisioned: real capture; manual: permission probe) — the runtime does not
  start, reports `MICROPHONE_BLOCKED`, and *parks* the config. The next grant restarts it.
* **Permission leaves `granted` while running** (Block, or back to Ask) — the runtime immediately
  reports `microphone: blocked` and `MICROPHONE_BLOCKED` (a host page sees `DENIED` /
  `MIC_UNAVAILABLE` while the registration is still up), then unregisters, closes the WSS and
  parks the config. The final status is `stopped` with `MICROPHONE_BLOCKED` still raised; a
  status that was stopped *without* that error would read as the blocker clearing and make the
  worker restart the runtime. A later grant restarts the parked config exactly like a gated start.
* **A live call is never dropped for this.** If a call is ringing or active, `DENIED` is reported
  at once but the unregister/park is deferred to the call-end transition itself (no timer decides
  it). A grant before the call ends cancels the deferred stop and clears the error.
* **Backstop for a missed `change` event.** On `page/hello` and `ui/retry` (the panel's Retry and
  the content script's visibility nudge) the worker asks an *already existing* offscreen document
  to re-read the permission (`runtime/recheckMic`: a `permissions.query`, never a capture). The
  worker never creates the document for this and the hello reply does not wait on it. The runtime
  applies the same transitions when the read disagrees with what it believes; a failed read
  changes nothing.

Flow:

```text
INACTIVE_NO_ALLOWED_SITE
→ CONNECTING
→ REGISTERING
→ READY
```

## 6.2 Opening the First Allow Site

When the first Allow Site tab opens:

1. Create the Offscreen Document.
2. Start the SIP.js User Agent.
3. Establish WSS.
4. REGISTER to FreeSWITCH.
5. Enter READY on successful registration.
6. Show the Web SIP Phone status dot on all Allow Site pages.

## 6.3 Multiple Tabs

All Allow Site tabs show and synchronize the same Web SIP Phone state.

Multiple tabs share:

* One SIP User Agent
* One registration state
* One Call State (internal)
* One error state

Closing some Allow Site tabs:

* Does not affect registration
* Does not affect the current call
* Does not create a new SIP Session

## 6.4 Closing the Last Allow Site

When there is no call:

1. Send unregister with REGISTER Expires set to 0.
2. Close the SIP WebSocket.
3. Destroy the SIP Runtime.
4. Enter `INACTIVE_NO_ALLOWED_SITE`.

When any of the following states is active:

* DIALING
* RINGING
* ACTIVE
* HELD

the teardown is **deferred, not performed**. It runs the moment the call ends — see §6.5.

There is no `beforeunload` leave confirmation. The page is not asked to protect the call,
because the page does not hold it.

## 6.5 Runtime Lifetime Rule

**Page reload and navigation do not own the active call lifecycle.**

Everything that carries a call — the SIP.js `UserAgent`, the WSS transport, the registration, the
SIP session, the `RTCPeerConnection`, the microphone capture and the remote audio element — lives
in the Offscreen Document. A Content Script is a *view* of that runtime. Reloading, navigating, or
closing an Allow Site page destroys the view; it must never destroy or restart the runtime.

The Service Worker keeps exactly one rule:

```text
keep runtime alive if:
  allowedTabCount > 0 OR activeCall == true
```

The runtime is destroyed (unregister, close WSS, stop media, close the Offscreen Document) only
when **both** are false: no Allow Site tab is open **and** no call is in progress. `activeCall` is
the `callInProgress` flag on the Offscreen Document's status broadcast — true in DIALING, RINGING,
ACTIVE and HELD.

Consequences that are deliberate:

* A refresh (F5) of an Allow Site page changes nothing at the SIP layer. The tab keeps its URL, so
  `allowedTabCount` never drops; even if it did, `activeCall` would hold the runtime. Audio does
  not break, the Call-ID does not change, and no new INVITE or WebRTC negotiation is created.
* Losing the last Allow Site tab during a call — a refresh window, a closed tab, or an in-tab
  navigation to a route outside the Allow Site (an SPA `pushState`, which fires no page-unload
  event at all) — leaves the call up. Teardown is deferred, not cancelled: every call-state change
  broadcasts a status, and that broadcast re-evaluates the rule, so the runtime is destroyed as
  soon as the call ends.
* The rule also holds across a Service Worker restart. The worker is killed when idle while the
  Offscreen Document lives on, so a new worker that finds a document first asks it for its status
  (`runtime/getStatus`) and applies the rule to the answer. If there is no answer, a call may be in
  progress: nothing is stopped and no credential is dropped, and the worker asks again at its next
  evaluation; any status the document reports (a call ending, a registration refresh) settles it
  too. No timer is involved, and a document is never created only to ask. The config the runtime
  was started with stays unknown to the new worker, so it sends `runtime/start` again, after any
  call in progress, and the runtime restarts itself only if the config differs.
* A provisioned credential follows the same clock: it is dropped when no Allow Site tab is open
  **and** no call is in progress, not the instant the last tab closes. A tab that reopens before
  hang-up therefore keeps the credential and the runtime, and the phone is not recycled at the
  end of the call. (Expiry, `deprovision` and removing the site from Allow Sites stay immediate.)
* The link's `microphone` survives a teardown: the worker remembers the last measured value
  ("ok"/"blocked") and reports it whenever no runtime reports one, until a new measurement. It only
  fills in "unknown"; a live revoke reaches it through `offscreen/status` and overwrites it.
* A call can therefore be in progress with no visible Web SIP Phone UI anywhere. This is accepted:
  call control belongs to FreeSWITCH, not to the browser, so an invisible call is still a
  correctly controlled one.
* A new Content Script does not restore or resume anything. It asks the Service Worker for the
  current state (`ui/getState`) and renders it, including `busy` for a call it never saw start.
  There is no session serialization, no `RTCPeerConnection` restore, and no Verto-style resume.

## 6.6 REGISTER Failure, Backoff and the Retry Gate

A failed REGISTER is never terminal (the cause is often transient), but it is also never retried at
a fixed pace: servers and SBCs in front of them count failed credentials and ban the source
address, and a phone holding a credential the server no longer accepts would otherwise walk
straight into that ban. (The incident that shaped this section: a provisioned credential rejected
with 403 was retried every 30 s, "Retry now" and tab focus added more, and an SBC banned the
browser's address for an hour after about eleven attempts in three minutes.)

**Classification.** Every failed REGISTER carries a cause, the numeric SIP status (or none) and the
server's reason phrase, from the runtime to the panel (`FaultDetail.failure` / `sipStatus`):

| Cause | When | Credential at fault? |
| ----- | ---- | -------------------- |
| `CREDENTIAL_REJECTED` | final response 401, 403 or 407 | yes |
| `SERVER_REFUSED` | any other final response: other 4xx, 5xx, 6xx, including SIP.js's own 408 and 503 | no |
| `NOT_SENT` | no response at all: the request could not be sent, or the UA could not be built | no |

SIP.js answers the first 401/407 challenge itself and resends with credentials, so a 401/407 that
reaches the runtime already followed a credential. The runtime never sees the challenge.

**Schedule.** Delays are measured from the rejection, with upward-only 0 to 30 % jitter on top. One
counter of consecutive failures indexes a per-cause table (the last entry repeats), so a change of
cause can never speed attempts up. The counter resets only on an accepted REGISTER or on a start with
a different config.

| Cause | 1st retry | 2nd | 3rd | every later one |
| ----- | --------- | --- | --- | --------------- |
| `CREDENTIAL_REJECTED` | 30 s | 2 min | 5 min | 10 min |
| `SERVER_REFUSED`, `NOT_SENT` | 30 s | 60 s | 2 min | 5 min |

For a rejected credential that is at most **4 REGISTER attempts in the first ten minutes** (at 0,
30 s, 2 min 30 s, 7 min 30 s) and at most **one per ten minutes after that** (the 5th is at about
17 min 30 s). It never stops completely, so a transient 403 still heals; manual and provisioned
credentials follow the same ladder. `Retry-After` (integer seconds, read from the rejected
response, capped at 1 hour) is a floor on any rejection: the delay is `max(ladder step,
Retry-After)`.

**One gate for every path.** The retry timer, the panel's "Retry now", the tab-focus nudge, Options
Re-sync, a WSS flap or a UA rebuild all end in the same `register()`, and that function holds a
"not before" time, so no caller can bypass it:

* After `CREDENTIAL_REJECTED` nothing is sent sooner than `min(ladder step, 2 min)` after the
  rejection: an explicit request can pull the next attempt forward to two minutes after the last
  rejection, never closer, and never before the first 30 s. Worst case under continuous clicking:
  **6 attempts in ten minutes** (at 0, 30 s, 2 min 30 s, 4 min 30 s, 6 min 30 s, 8 min 30 s).
* After any rejection carrying `Retry-After`, nothing is sent sooner than that time, whoever asks.
* After `SERVER_REFUSED` / `NOT_SENT` without `Retry-After` an explicit retry is immediate.
* A request that arrives early is not dropped: it re-arms the single register timer for the gate
  time, and the panel's countdown shows that time. There is never more than one pending register
  timer; a REGISTER that goes out cancels it, so a manual retry consumes the ladder step instead of
  adding an attempt next to the scheduled one.
* The gate belongs to the credential. A stop/start with an identical config (the worker restarting
  the runtime after a reload) keeps ladder and gate, and the failure stays on show with the
  registration reported down and the WebSocket up. A start with a different config clears both, so a
  fresh `provision` registers on its first attempt immediately.
* The WSS reconnect ladder (§16.2) is unchanged; only the REGISTER after it is gated. The gate only
  exists while registration is already failed and delays nothing on a registered phone; no timer
  here decides whether an INVITE is answerable.

**Refreshes.** SIP.js re-registers by itself at 99 % of the granted expiry, calling `register()`
with no options. The adapter's `Registerer` subclass re-applies the last request delegate to such
calls, so the outcome of every REGISTER, refreshes included, reaches the same accept/reject
handling: a refresh answered 403 takes the phone out of READY at once (registration down, error
raised, `registrationExpiresAt` cleared) and into the ladder above, and an accepted one moves
`registrationExpiresAt`. As a backstop the runtime also listens to the Registerer's state: a
registration that lapses to `Unregistered` without a delegate callback while the phone believes
it is READY is treated as a `NOT_SENT` failure.

**Known limitation.** The ladder and gate live in the offscreen document's memory. When the last
Allow Site tab closes with no call in progress, the worker destroys the runtime and closes the
offscreen document (§6.5), so a later start begins at step 0 with the gate open. A provisioned
credential is dropped at that same moment, so the page must provision again anyway; a manual
credential that the server keeps rejecting is, however, retried from the start each time the user
closes and reopens an Allow Site page. This is not persisted. A reload of a tab that stays open does
not destroy the runtime and does not reset anything.

---

# 7. SIP Call Model

Version 1 supports:

1. FreeSWITCH-controlled Agent First outbound calls.
2. Normal inbound calls.

The two are distinguished by whether the initial INVITE contains a valid `Answer-After` parameter.

---

# 8. FreeSWITCH-Controlled Outbound Calls

## 8.1 Call Flow

FreeSWITCH uses Agent First:

1. FreeSWITCH originates a call to the browser SIP account.
2. The INVITE carries the BroadSoft `Answer-After`.
3. The Extension recognizes it as a controlled outbound call.
4. The Extension enters DIALING (internal state only; not shown in the Web SIP Phone UI).
5. The Extension auto-answers the browser leg.
6. FreeSWITCH then calls the external destination number.
7. FreeSWITCH bridges the two call legs.
8. Once the destination answers, FreeSWITCH sends `Event: talk` within the browser dialog.
9. The Extension enters ACTIVE.

Typical header:

```text
Call-Info: <sip:...>;answer-after=0
```

Requirements:

* Header names and parameter names must be handled case-insensitively per SIP rules.
* `answer-after=0` means answer automatically and immediately.
* If a valid non-negative value is present, auto-answer after that number of seconds.
* If the `Answer-After` parameter is present but cannot be parsed, do not auto-answer; treat it as a normal inbound call and record a diagnostic log entry.
* A controlled outbound call never rings. `Answer-After` (including `answer-after=0`) enters DIALING, and the ringtone of §9.4 is bound to RINGING only, so the agent hears nothing before the leg is answered.

## 8.2 Outbound Call States

```text
READY
→ DIALING
→ ACTIVE
→ HELD
→ ACTIVE
→ ENDED
→ READY
```

Failure flow:

```text
READY
→ DIALING
→ FAILED
→ READY
```

## 8.3 DIALING to ACTIVE

Once the destination leg answers and the bridge completes, FreeSWITCH sends:

```text
NOTIFY
Event: talk
```

When the current state is DIALING, the Extension interprets this as:

```text
DIALING → ACTIVE
```

No additional custom state protocol is needed.

## 8.4 Outbound Call Failure

When the destination number is unreachable, busy, rejected, times out, or fails for any other reason:

* FreeSWITCH ends the browser leg.
* The Extension moves from DIALING to FAILED (internal state only).
* Web SIP Phone displays nothing for a call failure — call outcomes are the business softphone bar's responsibility.

Do not map any of the following into the UI:

* SIP response code
* Q.850 cause
* Busy
* No Answer
* Carrier failure
* Invalid number

Detailed reasons may only be written to the diagnostic log.

FAILED transitions back to READY after about 3 seconds (internal state machine only; no UI display).

---

# 9. Normal Inbound Calls

## 9.1 Inbound Detection

A normal inbound INVITE does not contain `Answer-After`.

On receipt:

```text
READY → RINGING
```

The Extension:

* Does not auto-answer
* Provides no local answer button
* Provides no reject button
* Maintains RINGING internally only; Web SIP Phone displays no ringing UI
* Plays the local ringtone described in §9.4 for as long as the call stays in RINGING

## 9.2 FreeSWITCH Remote Answer

When FreeSWITCH decides to answer, it sends within the corresponding SIP dialog:

```text
NOTIFY
Event: talk
```

When the Extension receives this event in the RINGING state:

1. Answer the SIP INVITE.
2. Establish WebRTC audio.
3. Enter ACTIVE.

State:

```text
RINGING → ACTIVE
```

## 9.3 Inbound Call Cancellation

If a SIP CANCEL arrives before answering:

```text
RINGING → ENDED → READY
```

This is an internal transition only; Web SIP Phone displays nothing.

Version 1 does not provide:

* Missed Call
* Inbound call records
* Call back
* Local reject
* Local answer

Inbound call timeout is controlled entirely by FreeSWITCH.

## 9.4 Inbound Ringtone

A normal inbound call is the only call the agent has to be told about: nothing on screen changes,
and FreeSWITCH answers it remotely, so without a sound the agent would never know to speak. The
Extension therefore plays a ringtone while the call state is RINGING.

Requirements:

* One ringtone asset is bundled with the Extension. It is never fetched from the network.
* Playback loops for as long as the state is RINGING.
* Playback starts on entering RINGING and stops immediately on leaving it, whatever the reason:
  answered (Talk), cancelled (CANCEL), failed, or the session being discarded during a transport
  rebuild. Answering stops the ringtone at the moment the answer is issued, not when the media
  finally comes up.
* Answering is the case that matters most: the ringtone must not still be playing when the caller's
  audio arrives.
* The ringtone plays in the Offscreen Document, on its own reusable `HTMLAudioElement`, separate
  from the element carrying the remote call audio.
* Only RINGING rings. DIALING (§8.1), ACTIVE, HELD, ENDED, and FAILED are silent.
* Playback is best-effort. A browser that refuses to start the sound must not fail the call, break
  the state machine, or raise a user-facing error; the refusal is recorded as a diagnostic log entry
  and the call proceeds normally.

---

# 10. BroadSoft Remote Control

## 10.1 Talk

Uses:

```text
NOTIFY
Event: talk
```

Behavior depends on the current state:

| Current state    | Behavior                                    |
| ---------------- | ------------------------------------------- |
| DIALING          | Mark the destination as answered, go ACTIVE |
| RINGING          | Answer the inbound call, go ACTIVE          |
| HELD             | Resume the call, go ACTIVE once the re-INVITE is accepted |
| ACTIVE           | Idempotent success; do not re-execute       |
| ACTIVE or HELD, during the phone's own re-INVITE | Wait for its end (§13.3) |
| ENDED            | Ignore                                      |
| No matching dialog | Reject or ignore and log                  |

FreeSWITCH is responsible for sending valid Talk events under normal conditions.

The client performs only basic defensive validation.

## 10.2 Hold

Uses the BroadSoft Access-Side Extension:

```text
NOTIFY
Event: hold
```

Behavior:

```text
ACTIVE → HELD    once the re-INVITE is accepted
```

The re-INVITE offers `sendonly`, and the phone sends no audio while the call is held.

Requirements:

* It must belong to the current SIP dialog.
* If already HELD, treat a repeated Hold as idempotent success.
* A Hold received during the phone's own re-INVITE waits for its end (§13.3).
* Hold received in the RINGING, DIALING, or ENDED state is not executed.
* `ACTIVE` can precede the end of the phone's own answer (Talk while DIALING). A Hold before the
  SIP session is established is not executed either, and a repeat works once it is.
* A Hold with no matching dialog must not affect the existing session.
* Handle the NOTIFY response according to the BroadSoft specification.
* If SIP.js PR #1118 does not implement Hold completely, add the missing types, parsing, state handling, and tests.

## 10.3 Resume

Resume uniformly uses:

```text
NOTIFY
Event: talk
```

State:

```text
HELD → ACTIVE    once the re-INVITE is accepted
```

Do not add an extra `Event: resume`.

---

# 11. Hangup

Do not design a custom Hangup NOTIFY.

Use standard SIP:

### Before answering

FreeSWITCH sends:

```text
CANCEL
```

### After answering

FreeSWITCH sends:

```text
BYE
```

The Extension:

* Responds correctly to the SIP messages
* Stops media
* Cleans up the session
* Updates the internal Call State
* Keeps the SIP registration, unless the last Allow Site has been closed — in which case the deferred teardown of §6.5 runs now that the call has ended

The UI provides no local hangup button.

---

# 12. Multiple Call Handling

The server is responsible for ensuring that multiple calls are never sent to the same account simultaneously.

Version 1 does not implement:

* Call Waiting
* Multiple calls
* Queuing
* Session switching
* User-selected answering

The client must still keep the most basic defensive handling:

If already in one of:

* RINGING
* DIALING
* ACTIVE
* HELD

and a second independent INVITE unexpectedly arrives:

```text
486 Busy Here
```

Do not disrupt the current session.

486 asserts that this user is on a call, so it is used only when that is true — i.e. exactly for
the four states above. A session object that is still occupying the slot after its call already
reached a terminal state (an `accept()` that failed, before SIP.js delivers `Terminated`) is a
sub-second race in which the agent is talking to no one; that returns:

```text
480 Temporarily Unavailable
```

The distinction is not cosmetic. A queue such as FreeSWITCH `mod_callcenter` meters busy replies
and rejections on separate timers (`busy_delay_time` vs `reject_delay_time`), and reports the
agent's state to operations from the code it received.

The list above is exhaustive: FAILED and ENDED are not busy states. Their reset window exists
only to hold the ended call on screen for a moment, so an INVITE arriving inside it applies the
RESET immediately and is accepted. Nothing about answering an INVITE may depend on a background
timer having fired — see §13.3.

The phone places no calls of its own, so a REFER in an established call is refused with
`603 Decline`, whatever its target. Before that, and for a REFER without a `Refer-To`, SIP.js itself
answers 480. Neither changes anything in the call.

---

# 13. State Model

Keep Runtime State and Call State separate.

## 13.1 Runtime State

```text
UNCONFIGURED
INACTIVE_NO_ALLOWED_SITE
CONNECTING
REGISTERING
READY
REGISTRATION_FAILED
CONNECTION_LOST
MICROPHONE_BLOCKED
MEDIA_FAILED
```

## 13.2 Call State

```text
IDLE
DIALING
RINGING
ACTIVE
HELD
FAILED
ENDED
```

## 13.3 State Authority

* Runtime State is managed by the Extension.
* Call control is driven by FreeSWITCH SIP signaling.
* Call State is internal-only: it drives SIP execution and the runtime lifetime rule (§6.5), never Web SIP Phone UI rendering.
* Web pages must not be able to modify Call State directly.
* UI clicks must not modify Call State directly.
* All state transitions are implemented in one place, not scattered across UI components.
* An occupied session slot is not proof of a live call. `Terminated` is delivered by SIP.js's
  own transaction timers, in the same hidden document, so a slot can outlive its call. A slot
  held for longer than a short threshold while the Call State is not DIALING/RINGING/ACTIVE/HELD
  is a zombie and is discarded on the next INVITE. Listeners on a discarded session must check
  that the manager still owns it before acting, or a late `Terminated` tears down a later call.
* An answer still in flight when its session terminates must not complete. Since
  rasonyang/SIP.js#1 `accept()` rejects with `SessionTerminatedError` when a CANCEL wins the race
  (earlier versions resolved it), and either way every continuation after an
  `await` on an invitation — the RINGING+talk answer and the auto-answer timer alike — rechecks
  that the manager still owns that invitation before changing state, and a timer is bound to the
  invitation it was armed for. As a backstop, a DIALING/RINGING/ACTIVE/HELD state with an empty
  session slot cannot be a live call; the next INVITE resets it instead of answering 486.
* ACTIVE and HELD follow the call, not the NOTIFY: a hold or resume changes the state when its
  re-INVITE has been accepted. The NOTIFY itself is answered 200 at once, or 481 if the caller has
  already cancelled the call.
* The last Talk or Hold counts. One that arrives during the phone's own re-INVITE waits for its
  end, accepted or refused. The phone then compares the last event with what the call is, and sends
  one re-INVITE only if they differ.
* A refused re-INVITE, or one that could not be sent, leaves the call as it was: the state, the
  audio, and the direction given to the other side's re-INVITE. SIP.js restores all of its part
  before it reports the refusal, so the phone repairs nothing. It does not repeat the re-INVITE
  either: one event causes at most one, and a retry would need a timer, which this document cannot
  rely on. The next Talk or Hold is carried out as usual.
* The outcome of a re-INVITE can come after its call was dropped, up to 32 s later when there is no
  response at all. It is ignored unless the manager still owns that session.
* No transition that gates SIP behavior may depend on a background timer having fired. The
  offscreen document runs hidden, where Chrome throttles timers to the one-minute grid and can
  drop them across a freeze; a timer is allowed to drive when the UI *notices* a change, never
  whether the next INVITE is answerable. The FAILED/ENDED → IDLE reset is therefore also applied
  on demand by `handleInvite`, with its timer kept only as the cosmetic fast path.

---

# 14. Web SIP Phone UI

Web SIP Phone appears on business pages as a draggable **WebRTC voice connection status widget** — a headset button carrying a health badge (see 14.3) — that reflects the health of the browser-side SIP, WSS, microphone, and WebRTC media links.

> Core principle: Web SIP Phone is a status indicator and fault entry point for the browser WebRTC voice link — not another agent softphone.

## 14.1 Overall Style

UI requirements:

* Minimal
* Small
* Lightweight
* Non-intrusive to the host page
* White or light-colored card
* Rounded corners
* Subtle shadow
* `Inter` where the host application already provides it, falling back to system fonts — the
  widget adopts the shadcn/ui neutral tokens (colors, radii, shadow) of the host shell rather than
  introducing a look of its own
* Bundled SVG icons (lucide `headset` on the button, lucide check / triangle-alert / x in the panel)
* Not polluted by host page CSS
* Style isolation via Shadow DOM
* State is not conveyed by color alone: the panel pairs every signal with a check / warning-triangle
  / cross shape, and the collapsed badge pairs color with a pulse and states its meaning in the
  button's tooltip and `aria-label`
* Supports keyboard focus and basic accessibility attributes

UI copy is in English for version 1.

## 14.2 Position and Dragging

* Default dock: the page's top-right corner, matching where the host application puts its own
  floating voice button.
* Supports free dragging on both axes; the widget is clamped to stay fully on screen, and no edge
  snapping is applied on release.
* The position is stored as a fraction of the free viewport space, so a widget parked in a corner
  stays in that corner when the window is resized.
* The last dragged position is saved globally and restored; per-site positions are not needed.
* The status panel opens toward the middle of the viewport (below the widget in the top half of the
  page, above it in the bottom half) so it is never clipped by an edge.
* Web SIP Phone needs a sufficiently high z-index, but must not interfere with Chrome's own UI.

## 14.3 Normal State (Collapsed)

Under normal conditions Web SIP Phone always stays collapsed: a 36px round button carrying a headset
icon, with a small connection-health badge on its top-right corner.

| Badge | Runtime state |
| ----- | ------------- |
| Green | `READY` |
| Amber, pulsing | `CONNECTING`, `REGISTERING`, or reconnecting after a drop |
| Red | any of the four faults, or no runtime at all (`UNCONFIGURED`, `INACTIVE_NO_ALLOWED_SITE`) |

The pulse is reserved for transitional states so a blink is never read as "failed". The badge's
meaning is repeated in words in the button's tooltip and `aria-label` (`Voice ready`,
`Connecting…`, `Reconnecting…`, `Registration failed`, `Not connected`).

The badge reports connection health only. A call in progress tints the *button* instead, in the
host design system's on-call hue, with `On a call` in the tooltip. This is the single exception to
"call state never renders UI", and it is deliberately narrow: the content script is sent one
`busy` boolean, never the call state, so the UI can show *that* a call is happening but has no way
to show which call, for how long, or with whom.

It must not duplicate anything the existing agent softphone bar already shows:

* Caller or callee numbers
* Inbound/outbound business information
* Call duration
* Agent status
* Answer, hangup, hold, resume, or mute controls

`DIALING`, `RINGING`, `ACTIVE`, and `HELD` remain internal state-machine states used to execute FreeSWITCH SIP control signaling correctly; they are never expanded into a second softphone UI. The inbound ringtone (§9.4) is the sole exception to call states being invisible, and it is an audible one: RINGING makes a sound, it still renders nothing.

## 14.4 Error State (Auto-Expand)

Web SIP Phone auto-expands only when one of the following faults occurs:

* SIP registration failure
* WSS connection lost or reconnect failure
* Microphone permission denied or device unavailable
* ICE, STUN, TURN, or WebRTC media connection failure

Auto-expand opens the same `Voice connection` panel described in 14.5 — there is no separate
error card. The fault replaces the row of the signal it belongs to, in place: that row is banded
red, carries a check/warning/x shape as well as colour, and states the failure imperatively. The
rest of the panel (extension identity, the healthy signals) stays on screen, because "which
extension is this?" is exactly the question a fault raises.

A fault expands the panel once. The user can collapse it again from the button, by clicking
elsewhere on the page, or with Escape; the fault then goes on being reported by the red dot on the
button. The panel also closes by itself once the fault clears. The same fault never forces itself
back on screen — its later retry attempts are the same news, not new news. Only a change of fault
identity (a different error, a different cause, or a different reason phrase from the server) or the same fault
recurring after it cleared earns another auto-expand.

Fault copy is one line, in the form *what failed (why) — what to do*:

| Error | Row | Copy | Emphasised action |
| ----- | --- | ---- | ----------------- |
| Registration failure, manual credential rejected | `Signaling` | `Registration failed (403 Forbidden) — check account and password in Settings` | `Retry now` |
| Registration failure, provisioned credential rejected | `Signaling` | `The server rejected the sign-in (403 Forbidden) — waiting for a new credential from the page; reload the page if it does not arrive` | `Retry now` |
| Registration failure, server refusing | `Signaling` | `The server is refusing registrations (503 Service Unavailable) — retrying automatically` | `Retry now` |
| Registration failure, server unreachable | `Signaling` | `Could not reach the server to register — check the network connection` | `Retry now` |
| WSS connection lost | `Signaling` | `Voice server unreachable — check the network connection` | `Retry now` |
| Microphone denied | `Microphone` | `Microphone blocked — allow access in Settings` | `Enable microphone` |
| Media failure | `Call audio` | `Call audio failed (ICE connection failed) — configure a TURN server` | `Configure TURN` |

While the runtime is backing off, the faulted row also counts down to the next attempt
(`Retrying in 0:08 · attempt 3`; the longer delays of §6.6 read `Retrying in 10:00`, and a
`Retry-After` of an hour reads `60:00`). A provisioned credential is one the user never typed and
cannot see in Settings, so a rejected one never sends them there for a password; only the host page
can mint a new one. Neither a refusing nor an unreachable server is a Settings problem, so those
carry no Settings hint either (the footer's `Settings` link stays). Options words the same causes in
its status line and its provisioned-credential warning.

Exactly one action is emphasised at a time: the recovery step for the current fault, rendered as
the first, bold entry in the panel footer. The faulted row itself carries no button.

The reason phrase — the SIP status code and reason from the server's own response, or the
browser's error — is shown. This is a deliberate narrowing of the older "no protocol details"
rule: `403` versus `404` is the difference between a wrong password and an unknown extension, and
without it the user cannot act. Everything else stays hidden: no Q.850 causes, no stack traces, no
transport internals.

## 14.5 Voice Connection Panel

Clicking the collapsed button opens a concise `Voice connection` status panel. It answers
*who am I on this system, and what is likely to break a call* — not *what are the four raw signal
values*, which is a question users do not have.

The panel header states the overall status in words and colour (`Voice ready`, `Connecting…`,
`Registration failed`). Below it, one row per fact, with a fixed label column and a fixed status
column so every shape lands on the same vertical line:

| Row | Content |
| --- | ------- |
| `Extension` | `1001 @ voice.example.com` — the account and domain from Settings, never the password |
| `Signaling` | `WSS · expires in 4:12` — SIP registration and WebSocket merged, with the registration expiry counting down |
| `Microphone` | The device label, with a live input-level meter |
| `TURN` | `Configured` / `Not configured` — a standing deployment risk, one word |

SIP registration and WebSocket are one row because in SIP-over-WSS their disagreement is
unreachable: a registration cannot be up while its only transport is down. The `Media` row is not
in the headline view at all — outside a call it is a constant `Idle`.

The four raw signals (`SIP registration`, `WebSocket`, `Microphone`, `Media`) plus TURN's full
consequence remain available behind a chevron on the `Signaling` row, collapsed by default.

The footer always offers `Test microphone`, `Copy diagnostics`, `Settings`, and the extension
version. Its first entry is the one emphasised action: `Reconnect` when nothing is broken, and
while a fault is up the recovery step for that fault instead (`Retry now`, `Enable microphone`,
`Configure TURN` — see 14.4). `Test microphone` runs the offscreen
document's own microphone check rather than duplicating it; a failure hands the user to the
Options page, the only context that can prompt for permission. `Copy diagnostics` copies the
extension version, account and domain, every signal state, the last error and the relevant
timestamps to the clipboard, with credentials excluded.

The microphone level is sampled in the offscreen document (an `AnalyserNode` over the stream the
call already acquired, or a capture the meter opens itself), throttled to 10 Hz, and broadcast
only while at least one panel is expanded. The content script never touches the microphone.

The panel must not provide any call control buttons, and must not display:

* Answer
* Reject
* Hangup
* Hold
* Resume
* Mute
* DTMF
* Dial Pad
* Numbers, call duration, or any call business information

A settings entry point and a collapse/close control are allowed.

## 14.6 Multi-Tab Consistency

All Allow Site tabs show and synchronize the same Web SIP Phone state.

---

# 15. Remote Party Identity

Web SIP Phone does not display remote party identity (display name, SIP URI user, or number) — the business softphone bar owns that.

Remote party information may appear masked in the diagnostic log only, and is never used as a basis for call control.

Do not implement number formatting, contact matching, or CRM lookups in version 1.

---

# 16. Error UX

Errors are the only condition under which Web SIP Phone auto-expands (see 14.4).

Error display principles:

* Short copy
* Show only the single most important error at a time
* One line, in the form *what failed (why) — what to do*, shown in the row of the signal that
  failed, with exactly one emphasised recovery action in the panel footer
* The failure's reason phrase is included: the server's SIP status code and reason, or the
  browser's error. It is the difference between an actionable message and a shrug
* No technical stack traces, Q.850 causes, transport internals, or protocol dumps

## 16.1 Registration Failure

Display, in the `Signaling` row:

```text
Registration failed (403 Forbidden) — check account and password in Settings
Retrying in 0:08 · attempt 3
```

This is the copy for a rejected *manual* credential. The copy depends on the cause (§6.6) and, for a
rejected credential, on whose it is; the full table is in 14.4.

Emphasised action:

```text
Retry now
```

`Settings` sits next to it in the footer and opens the Account page. A failed REGISTER is never
terminal: the runtime keeps retrying on its own, on the schedule and behind the gate of §6.6, and
the countdown says when. "Retry now" and the focus nudge can pull the next attempt forward, but
never inside that gate.

## 16.2 WSS Disconnection

While reconnecting automatically, the panel headline reads `Reconnecting…` and the `Signaling` row
stays amber rather than turning into a fault:

```text
Signaling  ⚠ WSS · reconnecting · retrying in 0:04 · attempt 2
```

On persistent failure, in the `Signaling` row:

```text
Voice server unreachable — check the network connection
Retrying in 0:12 · attempt 6
```

Emphasised action:

```text
Retry now
```

Keep reconnecting with a backoff strategy as long as an Allow Site still exists.

Stop reconnecting when there is no Allow Site.

A call goes on while the connection is re-established, since its audio does not run over it. But a
`BYE` sent meanwhile is lost, and a later one can still be sent to the old connection. So once the
phone has registered again it asks the other side with an in-dialog `UPDATE` without SDP whether it
still has the call (FreeSWITCH answers an `INFO` with 200 also after the call has ended), and again on every heartbeat (10 s) until the call is over. A `481` or `408` (also SIP.js's own
timeout) ends the call on the phone's side; any other answer leaves it alone. A call whose
connection was never lost is not checked. An `INVITE` that arrives while the phone still holds such a
call does not wait for the heartbeat: the phone asks at once, and then rings, or answers `486` if the
call goes on.

## 16.3 Media Failure

Display, in a `Call audio` row added for the duration of the fault:

```text
Call audio failed (ICE connection failed) — configure a TURN server
```

Emphasised action:

```text
Configure TURN
```

Clicking opens:

```text
Options → Advanced → STUN and TURN
```

## 16.4 Microphone Failure

Display, in the `Microphone` row:

```text
Microphone blocked — allow access in Settings
```

Emphasised action:

```text
Enable microphone
```

Opens the microphone settings or the permission guidance in the options page.

## 16.5 Error Priority

When multiple errors occur at once, display them in this priority order:

```text
MICROPHONE_BLOCKED
MEDIA_FAILED
REGISTRATION_FAILED
CONNECTION_LOST
```

Keep all errors in the diagnostic log.

---

# 17. Microphone and Audio

Open the Options page at Allow Sites after first install and guide the user to:

1. Configure an Allow Site (nothing registers until one is allowed; the account may be provisioned by the host page).
2. Enter the account, unless it is provisioned.
3. Grant microphone permission.
4. Complete a simple microphone test.
5. Save.

Requirements:

* FreeSWITCH must not be allowed to bypass Chrome's microphone permission.
* Never fake a successful answer when the user has not granted microphone permission.
* Show a clear error when the microphone is unavailable.
* Audio uses standard WebRTC capabilities.
* Enable the browser-provided features by default:

  * Echo Cancellation
  * Noise Suppression
  * Auto Gain Control

Version 1 does not provide:

* Microphone selection
* Speaker selection
* A local mute button
* Input volume control
* Output volume control
* Ringtone selection or ringtone volume control (the §9.4 ringtone is a single bundled asset played at the system volume)

---

# 18. STUN/TURN and ICE

The ICE server list is empty by default: no STUN and no TURN server. A configured STUN server comes
first in the list, followed by the TURN server when it is enabled. See §5.3.

With an empty list the phone usually offers only private addresses, so the switch must accept them:
FreeSWITCH needs `apply-candidate-acl` on the sofia profile (docs/FREESWITCH.md §1). An agent behind NAT
then needs no STUN server, because the switch learns its public address from the connectivity checks.

When ICE fails or no media path is available:

1. Enter MEDIA_FAILED.
2. The panel adds a `Call audio` row reading `Call audio failed (ICE connection failed) —
   configure a TURN server` (see 16.3).
3. Offer `Configure TURN` as the emphasised footer action.
4. Do not redial automatically.
5. Do not recover the failed call.

ICE gathering is capped at 1 second rather than SIP.js's 5000ms default, because the answer SDP is
only sent once gathering ends and any candidate found after the cap never reaches the peer in
non-trickle signaling. See docs/KNOWN-LIMITATIONS.md — deployments that depend on TURN relay
candidates across heavy NAT may need it raised.

TURN credentials are stored only locally in the Extension.

---

# 19. Local Configuration and Security

There are no additional enterprise encryption or compliance requirements, but general security rules must be followed.

Requirements:

* Use WSS/TLS.
* Store the SIP password in `chrome.storage.local`.
* Store the TURN credential in `chrome.storage.local`.
* Do not use `chrome.storage.sync` for passwords.
* Do not invent weak encryption or obfuscation schemes.
* Do not send the password to the Content Script.
* Do not put the password in the DOM.
* Do not expose the password to web pages.
* Do not log the SIP Authorization header.
* Do not log the Proxy-Authorization header.
* Do not log the SIP password.
* Do not log the TURN credential.
* Logs may contain the Call-ID, state, timestamps, and masked numbers.
* Clearing the account also clears both the SIP and TURN credentials, and the STUN URL.
* The store packages (Chrome Web Store and Microsoft Edge Add-ons) must not hard-code customer accounts, passwords, or server configuration.
* Provisioned credentials carry `a1Hash = md5(account:realm:password)`, never a plaintext password; they live in `chrome.storage.session` only and are never written to `chrome.storage.local`, the DOM, diagnostics, or any page-facing message.
* `manualOverride` is a boolean in `chrome.storage.local`; it is set only by an explicit save while provisioned, and cleared by Clear override / Sign Out.

---

# 20. Content Script Security Boundary

The following must not be implemented:

* Dialing via `window.postMessage`
* Call control from page JavaScript
* Dialing by clicking a number in the DOM
* An externally connectable call interface
* Web pages reading full SIP messages
* Web pages reading the Call-ID
* Web pages reading the account configuration
* Web pages triggering Answer, Hold, or Hangup

The Content Script receives only masked display state.

One page-to-extension channel is sanctioned: the host-page provisioning protocol (README,
"Host-page provisioning"). It is a same-window, same-origin `window.postMessage` exchange —
`hello` / `provision` / `deprovision` inbound, `hello` / `state` outbound — carrying state only,
never credentials, and no call control in either direction. "Dialing via `window.postMessage`" and
"Web pages reading the account configuration" remain prohibited: the page learns only the
registered account and realm and the status enums.

**Why a registration failed (additive, still `protocolVersion` 1).** The `state` message carries
`registrationFailure: null | "CREDENTIAL_REJECTED" | "SERVER_REFUSED" | "NOT_SENT"` (non-null only
while `error` is `"REGISTRATION_FAILED"`) and `sipStatus: number | null` (the status of the rejected
REGISTER), with the causes defined in §6.6. `error` itself is unchanged, and `credentialSource`
already says whose credential it is. A hosting page should **re-provision** on
`registrationFailure: "CREDENTIAL_REJECTED"` with `credentialSource: "PROVISIONED"` (the server
refused what it minted, so only a new one helps) and **leave `SERVER_REFUSED` and `NOT_SENT`
alone**: a new credential would fail the same way, and each attempt counts toward a lockout. The
reason phrase never leaves the extension. The page-facing state is de-duplicated on its serialised
form, which now includes both fields; a failure that follows a new credential is still heard
because the restart passes through `registration: "REGISTERING"` first. The same state is the
phone's only way to ask for a new credential: the protocol has no phone-to-page request message.

---

# 21. Out of Scope for Version 1

Explicitly do not implement:

* Dial pad
* User-initiated Make Call
* Local Answer
* Local Reject
* Local Hangup
* Local Hold
* Local Resume
* Local Mute
* DTMF
* Contacts
* Call history
* Missed Call
* Call back
* Transfer
* Three-way conferencing
* Multiple accounts
* Concurrent calls
* Video
* Call recording
* CRM API
* Click to Call
* Number detection in pages
* Device switching
* Custom ringtone configuration
* Session resume across a page reload (Verto-style): SIP sessions and `RTCPeerConnection`s are never serialized or restored — the runtime simply outlives the page (§6.5)
* Firefox or Safari support

Do not add these features on your own initiative.

---

# 22. Testing Requirements

## 22.1 Unit Tests

Cover at least:

### Header parsing

* INVITE with `answer-after=0`
* INVITE with another non-negative value
* Parameter case variations
* Header name case variations
* Parameter absent
* Malformed parameter
* Negative parameter value

### State machine

* READY → DIALING
* READY → RINGING
* DIALING → ACTIVE
* RINGING → ACTIVE
* ACTIVE → HELD
* HELD → ACTIVE
* DIALING → FAILED
* RINGING → ENDED
* ACTIVE → ENDED
* HELD → ENDED
* Repeated Talk
* Repeated Hold
* Talk in an invalid state
* Hold in an invalid state
* The ringtone starts on READY → RINGING and on no other transition
* Every transition out of RINGING stops the ringtone
* A refused ringtone playback leaves the call state untouched

### Allow Site

* Exact hostname match
* Subdomain does not match
* Similar domain does not match
* Multiple Allow Sites
* First tab opened
* An intermediate tab closed
* The last tab closed
* Multiple Chrome windows scenario

### STUN and TURN

* ICE server list: nothing configured, STUN only, TURN only, both, TURN disabled, TURN enabled but empty
* An empty list reaches `RTCPeerConnection` as it is; SIP.js does not add its own default server
* STUN URL validation; a refused save writes nothing
* A STUN change restarts the runtime, deferred until a call in progress ends
* No file under `src/` or `static/` names a Google service

### Multiple calls

* A second INVITE arrives while a session exists
* 486 is returned
* The current session is unaffected

### Error priority

* Microphone error overrides media error
* Media error overrides registration error
* Registration error overrides connection error
* The reported fault reason belongs to the error that wins the priority, not the most recent one

### REGISTER failure handling (§6.6)

* Classification of 401/403/407, other 4xx/5xx/6xx, a synthesised 408, and no response; Retry-After
  parsing (integer, ignored when malformed or negative)
* Ladders with fake timers: 30 s, 2 min, 5 min, 10 min, 10 min for a rejected credential; 30 s, 60 s,
  2 min, 5 min, 5 min otherwise; jitter only adds; a change of cause never speeds it up; an
  accepted REGISTER resets it
* At most 4 attempts in the first ten minutes and 1 per ten minutes after, for a registrar that
  answers every credentialed REGISTER with 403
* Retry now / focus / resync / WSS flap in a loop: at most 6 attempts in ten minutes; an early
  request is scheduled for the gate time and shown in the countdown; one register timer only; a
  manual retry that fires consumes the ladder step
* Retry-After is a floor (and capped at one hour) whoever asks; an explicit retry after a refusal
  without Retry-After is immediate
* An identical config restarting keeps ladder and gate; a different one clears them and registers at
  once; link reporting stays truthful while gated
* A rejected refresh leaves READY at once and joins the ladder; an accepted one moves the expiry;
  the state-change backstop does not double-count a rejection
* Page state: `registrationFailure` and `sipStatus` mapped for each cause, null otherwise, no reason
  phrase; a failure after a new credential is posted again
* Panel and Options copy per cause and per credential source (no Settings hint for a provisioned
  rejection, a refusing server or an unreachable one); the countdown at 10:00 and 60:00

### Status panel

* Identity, registration expiry, backoff progress, microphone device/level and fault reason
  survive the offscreen → service worker → content relay, identically in every tab
* Healthy-collapsed versus fault-expanded rendering, including the retry countdown
* The raw signals stay behind their collapsed disclosure
* The microphone level is not broadcast while every panel is collapsed
* Copied diagnostics contain no credential

## 22.2 Integration Tests

Using a mock SIP transport or a controllable SIP test environment, cover:

1. REGISTER success.
2. REGISTER failure (against a registrar that answers every credentialed REGISTER with 403: count
   REGISTERs over ten minutes and over the following twenty; then a new credential the registrar
   accepts registers on its first attempt; a 503 with `Retry-After: 120` gets nothing for 120 s even
   with `retry()` and `resync()` in between; a registration accepted once whose refresh is answered
   403 leaves READY at once).
3. WSS disconnect and reconnect.
4. INVITE + Answer-After auto-answer.
5. A normal INVITE showing RINGING and starting the ringtone.
6. Answering after Talk is received while RINGING, stopping the ringtone.
7. Entering ACTIVE after Talk is received while DIALING.
8. Hold received while ACTIVE.
9. Talk received while HELD.
10. CANCEL received while RINGING, stopping the ringtone.
11. BYE received while ACTIVE.
12. BYE received while HELD.
13. ICE failure.
14. Subsequent calls working after TURN is configured.
15. Multi-tab state synchronization.

### Account section (Options) acceptance

Automated acceptance for the Account section:

* Manual only: credential inputs are rendered, no banner is present, no disclosure is present.
* Provisioned active: the banner text includes the origin, the account and the last sync time;
  Re-sync is present; `#acc-server`, `#acc-username`, `#acc-password` and `#acc-save` are absent
  from the DOM; the disclosure is present and collapsed; the status line and Sign Out are present.
* Opening the disclosure renders the manual form; saving a complete manual account writes
  `websipphone.account`, sets `websipphone.manualOverride = true`, shows the override notice, and
  sends `config/changed`.
* Provisioned overridden: the banner reads "Provisioning disabled by manual account", the held
  provisioned values are shown read-only, the disclosure is expanded, and Clear override is
  present; Clear override writes `manualOverride = false` and sends `config/changed`.
* The disclosure auto-expands with the warning style for each of: `provisionFault = NOT_RECEIVED`;
  `provisionFault = INVALID`; `credentialSource = PROVISIONED` with `error = REGISTRATION_FAILED`;
  `manualOverride = true`.
* Collapsing the disclosure never hides the registration status line or any of the four
  connection-level faults.
* Provisioned values never appear as the `value` of an editable input.
* Service worker: `manualOverride` true with a provision held makes `runtime/start` use the manual
  config, and state reports `credentialSource MANUAL`, `provisionStatus OVERRIDDEN`; clearing the
  flag swaps to the provisioned config; a pre-existing manual account without the flag is overridden
  by an incoming provision; `page/hello` with no provision within 10 s yields
  `provisionFault NOT_RECEIVED`; an invalid provision yields `INVALID`; an accepted provision clears
  the fault and sets `provisionLastSyncAt`; `ui/resync` re-broadcasts state to every Allow Site tab
  and restarts the grace window; Sign Out (account cleared + `config/changed` with `signOut`) drops the held
  provision even with no manual account, while a plain `config/changed` never does.

## 22.3 FreeSWITCH Live Acceptance

Verify in a real FreeSWITCH environment:

* SIP over WSS
* Two-way WebRTC audio
* REGISTER / unregister
* Agent First outbound calls
* Normal inbound calls
* The inbound ringtone: audible while RINGING, silent on Agent First outbound calls
* BroadSoft `Event: talk`
* BroadSoft `Event: hold`
* CANCEL
* BYE
* Default config, no STUN server
* Configured STUN server
* Custom TURN
* Multiple tabs
* Closing the last Allow Site during a call
* Refreshing an Allow Site page during a call
* Configuration restored after a Chrome restart

---

# 23. Version 1 Acceptance Criteria

All of the following must be satisfied:

1. The user only needs to configure Domain, Account, and Password to complete account setup.
2. WSS defaults to `wss://<domain>/`, port 443, subprotocol `sip`.
3. No registration occurs when there is no Allow Site page.
4. Registration happens automatically once the first Allow Site is opened.
5. Multiple Allow Site tabs produce only one REGISTER.
6. All Allow Site tabs show and synchronize the same Web SIP Phone state.
7. When the INVITE contains Answer-After, the internal state enters DIALING and the call is auto-answered.
8. When the INVITE does not contain Answer-After, the internal state enters RINGING, the bundled ringtone loops, and no auto-answer occurs.
9. Talk received while RINGING stops the ringtone, answers the call, and enters ACTIVE.
10. Talk received while DIALING enters ACTIVE.
11. Hold received while ACTIVE enters HELD.
12. Talk received while HELD returns to ACTIVE.
13. CANCEL received while RINGING stops the ringtone and ends the call.
14. BYE received while ACTIVE or HELD ends the call.
15. A DIALING failure produces no Web SIP Phone UI; the detailed reason goes to the diagnostic log only.
16. An unexpected second INVITE returns 486 Busy Here.
17. Web SIP Phone stays collapsed in all normal states, including during calls — a call only tints the button and its tooltip, and only a RINGING call makes a sound — and never shows numbers, call duration, or call controls.
18. Web SIP Phone auto-expands only on registration failure, WSS loss, microphone failure, or media failure, replacing the affected panel row in place with one imperative line (including the failure's reason phrase), a retry countdown while backing off, and exactly one emphasised recovery action.
19. Web SIP Phone docks at the top-right corner by default.
20. Web SIP Phone supports free dragging on both axes (clamped to the viewport), persists the last position, and clicking it opens the `Voice connection` panel: extension identity, merged Signaling (with the registration expiry counting down), microphone device and live level, and TURN — with the four raw signals behind a collapsed chevron, and never any call information.
21. The UI contains no call control buttons.
22. Registration failure, connection loss, media failure, and microphone failure all have concise, actionable messages naming their reason.
23. The panel footer always offers Test microphone, Copy diagnostics, Settings and the extension version, led by exactly one emphasised action — Reconnect when healthy, the current fault's recovery step otherwise; copied diagnostics never contain a credential.
24. The microphone level is measured in the offscreen document and broadcast only while a panel is expanded; the content script never touches the microphone.
25. Media failure offers a Configure TURN entry point.
26. Refreshing or navigating an Allow Site page during a call does not interrupt audio, change the SIP Call-ID, or create a new INVITE or WebRTC negotiation; the reloaded page reconnects to the running runtime and shows the call already in progress.
27. Losing the last Allow Site tab during a call keeps the runtime alive; the call is hung up, SIP is unregistered, and WSS is closed only once the call has ended (§6.5).
28. Passwords and authentication headers never appear in logs.
29. The Extension does not request `<all_urls>`.
30. The Extension does not remotely load executable code.
31. It can be packaged as a publicly published build for the Chrome Web Store and for Microsoft Edge Add-ons.
32. All automated tests pass.

---

# 24. Deliverables

On completion, deliver:

1. Runnable Chrome Extension source code.
2. Manifest V3 configuration.
3. A SIP.js fork pinned to the package of a release.
4. The BroadSoft Talk/Hold implementation.
5. The Options page.
6. Allow Site management.
7. The Offscreen SIP Runtime.
8. The multi-tab Web SIP Phone status dot and `Voice connection` panel.
9. Unit and integration tests.
10. A README.
11. FreeSWITCH integration notes.
12. Packaging instructions for the Chrome Web Store and Microsoft Edge Add-ons.
13. A statement of known limitations.
14. A loadable unpacked Extension build directory.
15. A command that generates one store-submittable zip package per store; the Edge one has no `key` in its manifest.

The README must contain at least:

* Install and build commands
* Steps to load an unpacked Extension in Chrome and in Edge
* FreeSWITCH WSS/WebRTC prerequisites
* SIP account configuration
* Allow Site configuration
* Microphone authorization
* STUN/TURN configuration
* How to test Talk/Hold
* Common error troubleshooting
* Test commands

---

# 25. Execution Approach

Before writing code:

1. Inspect the current repository structure and existing tech stack.
2. Check whether Chrome Extension, SIP.js, or WebRTC code already exists.
3. Review the actual implementation in SIP.js PR #1118.
4. Identify which BroadSoft capabilities the PR already supports and which are missing.
5. Present a brief implementation plan.
6. Do not repeatedly ask about questions already answered in these requirements.

During implementation:

1. Build the base Extension architecture first.
2. Then configuration and Allow Sites.
3. Then SIP registration.
4. Then DIALING/RINGING.
5. Then Talk/Hold.
6. Then the UI and error states.
7. Finally tests and documentation.
8. Run the relevant tests after each stage.
9. Do not introduce complex abstractions beyond version 1's scope for the sake of "architectural completeness".
10. Do not add any call feature that was not explicitly requested.

After completion, output:

* An implementation summary
* A list of modified files
* An architecture description
* A description of the SIP state machine
* Test commands and results
* FreeSWITCH live test steps
* Known limitations
* Outstanding items

If any requirement turns out to be constrained by Chrome or SIP.js capabilities, state the limitation explicitly and implement the closest verifiable alternative — do not silently change the requirement.
