// One zip per store, both from the same dist/. dist/ itself is left as built, so an unpacked
// build keeps the Web Store key and id.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { edgeManifest } from "./edge-manifest.mjs";

function zip(dir, out) {
  // `zip -r` adds to an existing archive, which would keep files the build no longer has.
  rmSync(out, { force: true });
  execFileSync("zip", ["-qr", resolve(out), "."], { cwd: dir, stdio: "inherit" });
  console.log(`Wrote ${out}`);
}

const version = JSON.parse(readFileSync("package.json", "utf8")).version;
zip("dist", `web-sip-phone-${version}.zip`);

const work = mkdtempSync(join(tmpdir(), "wsp-package-"));
try {
  cpSync("dist", work, { recursive: true });
  const path = join(work, "manifest.json");
  const manifest = edgeManifest(JSON.parse(readFileSync(path, "utf8")));
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  zip(work, `web-sip-phone-${version}-edge.zip`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
