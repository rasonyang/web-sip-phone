# Store listings — Web SIP Phone (Chrome Web Store and Microsoft Edge Add-ons)

The source of truth for the listing copy in both stores. One text serves both, so it names no
browser: Edge Add-ons policy 1.1.2 forbids references to other browsers. What only Partner Center
asks for is under [Microsoft Edge Add-ons](#microsoft-edge-add-ons). Every state word below is read off
`src/content/view.ts` (`dotFor()`, `labelFor()`, `FAULT_TITLE`, `FAULT_COPY`) — if the UI copy
changes, change it here in the same commit.

- **Category (Chrome Web Store):** Workflow & Planning
- **Language:** English
- **Version:** 1.2.1
- **Privacy policy URL:** https://github.com/rasonyang/web-sip-phone/blob/main/PRIVACY.md
- **Support URL:** https://github.com/rasonyang/web-sip-phone/issues

## Short description (130 / 132 chars — mirrors `manifest.json`)

```
Keeps a WebRTC SIP extension registered over WS/WSS and shows a headset button with live connection status on the pages you allow.
```

## Detailed description

```
Web SIP Phone keeps a WebRTC SIP connection alive in your browser and shows a small
draggable headset button — with a status badge on its corner — on the business pages
you allow.

STATUS AT A GLANCE
• Green badge — registered and ready
• Amber badge, pulsing — connecting, registering, or reconnecting after a drop
• Red badge — a fault, or nothing running (not configured, or no allowed page open)
• The button itself tinted — a call is in progress; the badge keeps reporting
  connection health, so a call never hides a connection problem

Status is never carried by colour alone: the same wording is in the button's tooltip
and its accessible label, and the panel repeats every signal as a check, warning or
cross shape.

HOW IT WORKS
• Registers a single SIP extension over secure WebSocket (WSS), or plain ws:// when the
  server is a private-network address you are developing against
• Auto-answers server-initiated calls (Call-Info answer-after)
• Supports remote talk/hold control (BroadSoft Event: talk/hold)
• Rings on a normal inbound call — one bundled ringtone, played by the extension itself
  until the call is answered or cancelled; server-initiated calls stay silent
• Click the button for the Voice connection panel: which extension you are on which
  server, signalling health with the registration expiry counting down, your
  microphone with its device name and a live input level, and TURN readiness
• A fault opens the panel on its own, names the server's own reason — "Registration
  failed (403 Forbidden) — check account and password in Settings" — counts down to the next
  retry, and offers the one action that fixes it. Put it away with the button, a
  click elsewhere, or Escape — the red badge keeps reporting the fault, and the
  same fault will not push the panel back open
• Copy diagnostics puts the whole picture on your clipboard for a support ticket.
  Your SIP password is never included — it never leaves Settings
• An allowed page can hand the extension its SIP credential, so a user signed in to your
  own system never types one. The credential is pre-hashed by the page; the extension
  answers with registration state only, never with call information. Save your own
  credential in Settings and yours takes over until you clear it again

Web SIP Phone is a connection indicator, not a softphone: your business page keeps
full control of dialing, answering and call information. Call state never reaches the
page — no numbers, no timers, no call controls. It only runs on the sites you explicitly
allow in Settings — HTTPS, or HTTP for a private-network address — and only while one of
those tabs is open.

REQUIREMENTS
• A SIP server reachable over WSS — or over ws:// if it is on your private network
  (e.g. FreeSWITCH with wss-binding)
• Microphone access, granted once from Settings → Advanced → Test microphone
• Browser version 116 or newer
```

## Single purpose

Maintain one SIP-over-WebSocket registration for the user's own extension and show its
connection health on the sites the user allows.

## Permission justifications (review form)

| Permission | Justification |
| --- | --- |
| `storage` | Stores the user's SIP account settings, allowed-sites list, optional STUN/TURN settings and the widget's dragged position locally in the browser's extension storage. Nothing is sent anywhere. |
| `offscreen` | Manifest V3 service workers cannot hold a WebRTC peer connection, a WebSocket or a media stream. The SIP.js user agent, the SIP-over-WSS link, the microphone and remote audio playback all live in a single offscreen document. |
| `scripting` | Registers the content script dynamically for exactly the hostnames the user added to Allow Sites, so the status widget appears only there — not on every page. |
| `optional_host_permissions` (`https://*/*`, `http://*/*`) | Requested at the moment the user adds a site in Settings, one hostname at a time, and revoked when the site is removed. Never requested at install time. HTTP is only ever requested for private-network addresses (`localhost` and any `.localhost` name, `127.x`, `10.x`, `172.16.x`-`172.31.x`, `192.168.x`) so a user can test against a development or on-premise SIP server; every public host is requested over HTTPS only. The broad `http://*/*` pattern is needed because extension match patterns cannot express an IP range. The granted sites are also the only tabs whose address the extension can see: it uses them to tell whether an allowed-site tab is open, holding the registration only while one is and unregistering when the last one closes. No `tabs` permission is requested. |

## Remote code

None. The extension bundles all of its JavaScript (esbuild → `dist/`), including the SIP.js fork.
Nothing is fetched and executed at runtime.

## Data usage disclosures

- Personally identifiable information: **no**
- Health, financial, authentication, personal communications, location, web history, user
  activity: **no**
- Website content: **no**
- The SIP password is stored locally and sent only to the SIP server the user configured, over
  WSS, as SIP digest authentication — never to the developer.
- Certify: data is not sold, not used for unrelated purposes, not used for creditworthiness.

## Screenshots (1280×800)

| File | Shows |
| --- | --- |
| `1-ready-green.png` | The collapsed headset button docked top-right on a business page, green badge |
| `2-status-panel.png` | The Voice connection panel: extension identity, signaling with expiry countdown, microphone with level meter, TURN |
| `3-on-a-call.png` | A call in progress — the button tinted, the badge still green |
| `4-options.png` | The options page at Allow Sites, with one site added |

`demo.mp4` is the reviewer walkthrough: register → panel → auto-answered call → hangup.

### Re-shooting them

Shots 1-3: `npm run shoot`. It bundles `scripts/screenshot-preview.ts` — which mounts the real
`WebSipPhoneView` on `store-assets/demo-page/` with a frozen `DisplayState` — serves the page on
loopback, and drives headless Chrome over CDP to capture it at exactly 1280x800. Everything
visible is the shipped component; only the values (extension, expiry, mic level) are scripted,
and they are frozen so a re-shoot produces the same countdown rather than a fresh diff.

Shot 4 is the options page at Allow Sites with `crm.example.com` added, taken by hand at 1280x800 from a
fresh profile. Nothing personal in it: no real host, account or password.

A live shoot is still the authenticity check before a submission that changes the widget: load
the unpacked build, register against a real server, and confirm the page matches these three.

## Microsoft Edge Add-ons

What Partner Center asks for beyond the text above, in the order of its pages
([how to publish](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension),
[developer policies](https://learn.microsoft.com/en-us/legal/microsoft-edge/extensions/developer-policies)).

| Page | Field | Value |
| --- | --- | --- |
| Packages | Package | `web-sip-phone-<version>-edge.zip` from `npm run package`. The other zip is rejected: its manifest has a `key` |
| Availability | Visibility | Public |
| Availability | Markets | All markets, future ones included (the default) |
| Properties | Category | Communication; if the dropdown has no such entry, Productivity |
| Properties | Website | https://github.com/rasonyang/web-sip-phone |
| Properties | Support contact | https://github.com/rasonyang/web-sip-phone/issues |
| Properties | Mature content | No |
| Privacy | Single purpose | [Single purpose](#single-purpose) |
| Privacy | Permission justification | [Permission justifications](#permission-justifications-review-form) |
| Privacy | Remote code | No, I am not using remote code |
| Privacy | Data usage | [Data usage disclosures](#data-usage-disclosures) |
| Privacy | Privacy policy URL | https://github.com/rasonyang/web-sip-phone/blob/main/PRIVACY.md |
| Store listing | Extension name, short description | Read from the manifest; not editable in the form |
| Store listing | Description | [Detailed description](#detailed-description): 2,894 characters (250 to 10,000 allowed) |
| Store listing | Extension logo | `edge-logo-300.png` (300×300), from `npm run gen-icons` |
| Store listing | Screenshots | `1-ready-green.png`, `2-status-panel.png`, `3-on-a-call.png`, `4-options.png` (1280×800; at most 6) |
| Store listing | Promotional tiles, video | Optional, left empty. A video must be on YouTube, so `demo.mp4` cannot be uploaded |

### Search terms

At most 7 terms, 30 characters each and 21 words in total. These are 7 terms, 12 words:

```
SIP phone
WebRTC
VoIP
SIP registration
call center
FreeSWITCH
headset status button
```

### Notes for certification

**OWNER TODO before submitting:** the extension needs a SIP server to connect to. Policies 1.3.1 and
1.3.2 ask for a test account and a server that works during the whole certification (up to seven
business days). Fill in the three `<...>` values in the form only, never in this file, and say how
the reviewer can receive a test call.

```
Web SIP Phone shows the state of a connection to a SIP server. It has no dial pad and no
call buttons: calls are started and answered by the server.

Without a server:
1. Installing the extension opens its Settings page at Allow Sites. Enter example.com, click
   Add, and accept the site permission prompt.
2. Open https://example.com. A headset button appears at the top right with a red badge and
   the tooltip "Not connected", because no account is set yet.
3. In Settings, open Advanced and click Test microphone. Allow the microphone. The page
   shows "Microphone OK."

With the test account:
4. In Settings, open Account, enter these values and click Save:
   Server: <test server>
   Account: <test account>
   Password: <test password>
5. Return to the https://example.com tab. The badge turns amber, then green ("Voice ready").
   Click the headset button to see the Voice connection panel: the account, the signaling
   state with the registration expiry counting down, and the microphone level.
6. Test call: <how the reviewer can receive a call from the test server>. During a call the
   headset button is tinted and the tooltip reads "On a call".
7. Close the tab. With no allowed site open and no call in progress, the extension ends its
   registration.
```
