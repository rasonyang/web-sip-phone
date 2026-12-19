/**
 * The manifest for the Edge Add-ons package. Partner Center rejects a manifest with a `key` (it
 * assigns the extension id itself); the Web Store package and unpacked builds keep it.
 */
export function edgeManifest(manifest) {
  const { key, ...rest } = manifest;
  return rest;
}
