import { describe, expect, it } from "vitest";

const FILES = import.meta.glob(["../../src/**/*", "../../static/**/*"], {
  query: "?raw",
  import: "default",
  eager: true
});

// The phone must work where Google is unreachable, so nothing it ships may point at a Google service.
describe("shipped sources", () => {
  it("never mention Google", () => {
    expect(Object.keys(FILES)).toContain("../../src/shared/config.ts");
    expect(Object.keys(FILES)).toContain("../../static/options.html");
    expect(Object.keys(FILES).filter((path) => /google/i.test(FILES[path]))).toEqual([]);
  });
});
