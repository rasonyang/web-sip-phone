import { describe, expect, it } from "vitest";
import { parseStunUrl } from "../../src/shared/stun-url.js";

function ok(input: string): string {
  const parsed = parseStunUrl(input);
  if (!parsed.ok) {
    throw new Error(`expected ${input} to parse, got: ${parsed.error}`);
  }
  return parsed.stunUrl;
}

function err(input: string): string {
  const parsed = parseStunUrl(input);
  if (parsed.ok) {
    throw new Error(`expected ${input} to be rejected, got: ${parsed.stunUrl}`);
  }
  return parsed.error;
}

const SCHEME = "The STUN URL must start with stun: or stuns:, for example stun:stun.example.com:3478.";
const EXTRA = "Enter stun:, a host and an optional port only — no //, path, query, or username";
const INVALID = "Enter a valid STUN URL, for example stun:stun.example.com:3478.";
const PORT = "The STUN port must be a number from 1 to 65535.";

describe("parseStunUrl", () => {
  it("takes an empty or blank value as no STUN server", () => {
    expect(ok("")).toBe("");
    expect(ok("   ")).toBe("");
  });

  it("accepts stun: and stuns: with a host name, with or without a port", () => {
    expect(ok("stun:stun.example.com")).toBe("stun:stun.example.com");
    expect(ok("stun:stun.example.com:3478")).toBe("stun:stun.example.com:3478");
    expect(ok("stuns:stun.example.com:5349")).toBe("stuns:stun.example.com:5349");
    expect(ok("stun:pbx")).toBe("stun:pbx");
  });

  it("accepts IPv4 and bracketed IPv6 addresses", () => {
    expect(ok("stun:192.168.1.10:3478")).toBe("stun:192.168.1.10:3478");
    expect(ok("stun:[2001:db8::1]")).toBe("stun:[2001:db8::1]");
    expect(ok("stun:[2001:db8::1]:3478")).toBe("stun:[2001:db8::1]:3478");
  });

  it("trims, and lowercases the scheme and host", () => {
    expect(ok("  STUN:Stun.Example.COM:3478 ")).toBe("stun:stun.example.com:3478");
  });

  it("accepts the whole port range and nothing outside it", () => {
    expect(ok("stun:stun.example.com:1")).toBe("stun:stun.example.com:1");
    expect(ok("stun:stun.example.com:65535")).toBe("stun:stun.example.com:65535");
    for (const port of ["0", "65536", "123456", "", "abc", "-1", "34 78", "3478:1"]) {
      expect(err(`stun:stun.example.com:${port}`)).toBe(PORT);
    }
  });

  it("rejects a missing or different scheme", () => {
    expect(err("stun.example.com:3478")).toBe(SCHEME);
    expect(err("turn:turn.example.com:3478")).toBe(SCHEME);
    expect(err("https://stun.example.com")).toBe(SCHEME);
  });

  it("rejects //, a path, a query, a fragment and credentials", () => {
    expect(err("stun://stun.example.com")).toBe(EXTRA);
    expect(err("stun:stun.example.com/x")).toBe(EXTRA);
    expect(err("stun:stun.example.com?transport=udp")).toBe(EXTRA);
    expect(err("stun:stun.example.com#x")).toBe(EXTRA);
    expect(err("stun:user@stun.example.com")).toBe(EXTRA);
  });

  it("rejects a missing or malformed host", () => {
    for (const host of [
      "",
      ":3478",
      "3478",
      "stun example.com",
      "-stun.example.com",
      "stun..example.com",
      "256.1.1.1",
      "1.2.3",
      "2001:db8::1",
      "[2001:db8::1",
      "[stun.example.com]",
      "[]",
      "[::1]x"
    ]) {
      expect(parseStunUrl(`stun:${host}`).ok, host).toBe(false);
    }
    expect(err("stun:")).toBe(INVALID);
    expect(err("stun:256.1.1.1")).toBe(INVALID);
  });
});
