/** Vite's `import.meta.glob`, declared here for the same reason as test/options/raw-html.d.ts. */
interface ImportMeta {
  glob(pattern: string[], options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
}
