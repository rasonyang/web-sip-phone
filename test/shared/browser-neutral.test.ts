import { describe, expect, it } from "vitest";

const PAGES = import.meta.glob(["../../static/**/*.html"], { query: "?raw", import: "default", eager: true });

// The same files ship to both stores, and Edge Add-ons policy 1.1.2 forbids naming other browsers.
describe("static pages", () => {
  it("name no browser", () => {
    expect(Object.keys(PAGES)).toContain("../../static/options.html");
    expect(Object.keys(PAGES).filter((path) => /\b(chrome|edge)\b/i.test(PAGES[path]))).toEqual([]);
  });
});
