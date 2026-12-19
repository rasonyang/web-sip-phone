// `new RTCPeerConnection` throws on a malformed ICE server URL, which would fail every call, so
// Options refuses to save one. The grammar is RFC 7064: `stun:` or `stuns:`, a host and an
// optional port, with no `//`, path, query or credentials.

import { normalizeHostname, parseIpv4 } from "./allow-sites.js";

export type ParsedStunUrl = { ok: true; stunUrl: string } | { ok: false; error: string };

function fail(error: string): ParsedStunUrl {
  return { ok: false, error };
}

/** The host in canonical form (IPv6 keeps its brackets), or null when it is not a valid one. */
function normalizeHost(host: string): string | null {
  if (host.startsWith("[")) {
    try {
      return new URL(`ws://${host}/`).hostname;
    } catch {
      return null;
    }
  }
  // A last label of digits only is an IPv4 address or a typo ("stun:3478"), never a name.
  if (/(^|\.)\d+$/.test(host)) {
    return parseIpv4(host) ? host : null;
  }
  return normalizeHostname(host);
}

/** Parse what the user typed in the STUN URL field. An empty value is valid: no STUN server. */
export function parseStunUrl(input: string): ParsedStunUrl {
  const text = input.trim();
  if (!text) {
    return { ok: true, stunUrl: "" };
  }
  const scheme = /^stuns?:/i.exec(text)?.[0];
  if (!scheme) {
    return fail("The STUN URL must start with stun: or stuns:, for example stun:stun.example.com:3478.");
  }
  const rest = text.slice(scheme.length);
  if (/[/?#@]/.test(rest)) {
    return fail("Enter stun:, a host and an optional port only — no //, path, query, or username");
  }
  const match = /^(\[[^[\]]*\]|[^:[\]]+)(?::(.*))?$/.exec(rest);
  const host = match && normalizeHost(match[1]);
  if (!match || !host) {
    return fail("Enter a valid STUN URL, for example stun:stun.example.com:3478.");
  }
  let port = "";
  if (match[2] !== undefined) {
    const value = /^\d{1,5}$/.test(match[2]) ? Number(match[2]) : 0;
    if (value < 1 || value > 65535) {
      return fail("The STUN port must be a number from 1 to 65535.");
    }
    port = `:${value}`;
  }
  return { ok: true, stunUrl: `${scheme.toLowerCase()}${host}${port}` };
}
