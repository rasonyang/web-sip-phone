import { DEFAULT_CONFIG, type WebSipPhoneConfig } from "../shared/config.js";

/**
 * Per-field storage keys. Writers (options page, service worker) live in different JS
 * contexts, so a single-key read-merge-write would let one context's save clobber another's
 * concurrent save of an unrelated field. Splitting into per-field keys means a patch only
 * ever touches the keys it actually changes.
 */
const KEYS = {
  account: "websipphone.account",
  allowSites: "websipphone.allowSites",
  stunUrl: "websipphone.stun",
  turn: "websipphone.turn",
  dotPosition: "websipphone.dotPosition",
  manualOverride: "websipphone.manualOverride"
} as const;

const ALL_KEYS = Object.values(KEYS);

export async function loadConfig(): Promise<WebSipPhoneConfig> {
  const items = await chrome.storage.local.get(ALL_KEYS);
  return {
    account: (items[KEYS.account] as WebSipPhoneConfig["account"] | undefined) ?? DEFAULT_CONFIG.account,
    allowSites: (items[KEYS.allowSites] as WebSipPhoneConfig["allowSites"] | undefined) ?? DEFAULT_CONFIG.allowSites,
    stunUrl: (items[KEYS.stunUrl] as string | undefined) ?? DEFAULT_CONFIG.stunUrl,
    turn: (items[KEYS.turn] as WebSipPhoneConfig["turn"] | undefined) ?? DEFAULT_CONFIG.turn,
    dotPosition: (items[KEYS.dotPosition] as WebSipPhoneConfig["dotPosition"] | undefined) ?? DEFAULT_CONFIG.dotPosition,
    manualOverride: (items[KEYS.manualOverride] as boolean | undefined) ?? DEFAULT_CONFIG.manualOverride
  };
}

export async function saveConfig(patch: Partial<WebSipPhoneConfig>): Promise<WebSipPhoneConfig> {
  const toWrite: Record<string, unknown> = {};
  if ("account" in patch) toWrite[KEYS.account] = patch.account;
  if ("allowSites" in patch) toWrite[KEYS.allowSites] = patch.allowSites;
  if ("stunUrl" in patch) toWrite[KEYS.stunUrl] = patch.stunUrl;
  if ("turn" in patch) toWrite[KEYS.turn] = patch.turn;
  if ("dotPosition" in patch) toWrite[KEYS.dotPosition] = patch.dotPosition;
  if ("manualOverride" in patch) toWrite[KEYS.manualOverride] = patch.manualOverride;
  if (Object.keys(toWrite).length > 0) {
    await chrome.storage.local.set(toWrite);
  }
  return loadConfig();
}

/** Sign out: clearing the account also clears the STUN and TURN settings (design.md §19) and any manual override. */
export async function clearAccount(): Promise<WebSipPhoneConfig> {
  return saveConfig({ account: null, stunUrl: "", turn: null, manualOverride: false });
}
