const DOWNLOADS = "https://github.com/jamalavedra/savvy/releases/download/";

// The files release.yml builds, and the updater platforms each one serves.
const UPDATES = [
  {
    suffix: "_aarch64.app.tar.gz",
    platforms: ["darwin-aarch64", "darwin-aarch64-app"],
  },
  {
    suffix: "_x64-setup.exe",
    platforms: ["windows-x86_64", "windows-x86_64-nsis"],
  },
];

/**
 * Builds the updater manifest for a release once every platform has uploaded.
 *
 * `signatures` maps each `.sig` asset's name to its content. URLs are public
 * downloads under the final tag, because API URLs consume anonymous GitHub rate
 * limits and a draft's own URLs stop working when it is published.
 */
export function updaterManifest({ tag_name: tag, assets }, signatures, date) {
  if (!tag) throw new Error("Release tag is required");
  const platforms = {};
  for (const update of UPDATES) {
    const asset = assets.find((item) => item.name.endsWith(update.suffix));
    if (!asset)
      throw new Error(`Release ${tag} has no asset ending in ${update.suffix}`);
    const signature = signatures[`${asset.name}.sig`];
    if (!signature)
      throw new Error(`Release ${tag} has unsigned ${asset.name}`);
    const url = `${DOWNLOADS}${encodeURIComponent(tag)}/${asset.name}`;
    for (const platform of update.platforms)
      platforms[platform] = { signature, url };
  }
  return {
    version: tag.replace(/^v/, ""),
    notes: "",
    pub_date: date.toISOString(),
    platforms,
  };
}
