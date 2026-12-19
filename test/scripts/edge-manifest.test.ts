import { describe, expect, it } from "vitest";
import MANIFEST from "../../static/manifest.json";
import { edgeManifest } from "../../scripts/edge-manifest.mjs";

describe("edgeManifest", () => {
  it("drops the Web Store key and nothing else", () => {
    const before = structuredClone(MANIFEST);
    const edge = edgeManifest(MANIFEST);

    expect(MANIFEST.key).toBeTruthy();
    expect(edge).not.toHaveProperty("key");
    expect({ ...edge, key: MANIFEST.key }).toEqual(MANIFEST);
    expect(MANIFEST).toEqual(before);
  });
});
