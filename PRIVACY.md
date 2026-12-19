# Web SIP Phone — Privacy Policy

_Last updated: December 19, 2026_

Web SIP Phone is a browser extension for Microsoft Edge and Google Chrome that maintains a WebRTC SIP
registration in your browser and shows its connection status on websites you explicitly allow.

## What data the extension handles

- **SIP account settings** (domain, account name, password), the **allowed-sites list**, optional
  **STUN/TURN settings**, and the widget's last dragged position. These are stored locally on your
  device in the browser's extension storage and are never transmitted to the developer.
- **Microphone audio** is captured only to carry the audio of your own SIP calls. Audio and SIP
  signaling are transmitted exclusively to the servers **you configure** — never to the
  developer or any third party.
- **STUN/TURN servers** are contacted only if you set them, and only the ones you set. A STUN server
  sees your network address; a TURN server also relays your encrypted call audio. None is set by
  default.
- A **diagnostic log** of connection events is kept in memory only (passwords and credentials are
  redacted), is discarded when the browser closes, and never leaves your device.

## What the extension does NOT do

- No data is sent to the developer. There are no analytics, telemetry, or tracking of any kind.
- No data is sold or shared with third parties.
- No browsing history is read. The extension runs only on the sites you add to the Allow Sites
  list (HTTPS, plus `localhost`/`127.0.0.1` for testing against a development SIP server), and
  its content script only renders the status widget.

## Permissions

- `storage` — save your settings locally.
- `offscreen` — host the SIP/WebRTC engine required by Manifest V3.
- `scripting` — inject the status widget only into your allowed sites.
- Per-site host access is requested at the moment you add a site, never at install time. It is
  also what lets the extension tell whether one of your allowed sites is open in a tab, so that it
  registers only while one is. The extension cannot see the address of any other tab.

## Contact

Questions about this policy: open an issue at
<https://github.com/rasonyang/web-sip-phone/issues> or email <rason.yang@gmail.com>.
