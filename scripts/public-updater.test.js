import { expect, test } from "vitest";
import { updaterManifest } from "./public-updater.mjs";

const DATE = new Date("2026-10-29T15:49:03.916Z");
const MAC = "Savvy_0.1.5_aarch64.app.tar.gz";
const WINDOWS = "Savvy_0.1.5_x64-setup.exe";
const release = {
  tag_name: "v0.1.5",
  assets: [
    "Savvy_0.1.5_aarch64.dmg",
    MAC,
    `${MAC}.sig`,
    WINDOWS,
    `${WINDOWS}.sig`,
  ].map((name) => ({
    name,
    // A draft's own links, which stop working once it is published.
    browser_download_url: `https://github.com/jamalavedra/savvy/releases/download/untagged-abc/${name}`,
  })),
};
const signatures = {
  [`${MAC}.sig`]: "signed-archive",
  [`${WINDOWS}.sig`]: "signed-installer",
};
const without = (name) => ({
  ...release,
  assets: release.assets.filter((asset) => asset.name !== name),
});

test("both platforms get public downloads under the final tag", () => {
  const url = "https://github.com/jamalavedra/savvy/releases/download/v0.1.5/";
  const mac = { signature: "signed-archive", url: url + MAC };
  const windows = { signature: "signed-installer", url: url + WINDOWS };
  expect(updaterManifest(release, signatures, DATE)).toEqual({
    version: "0.1.5",
    notes: "",
    pub_date: "2026-10-29T15:49:03.916Z",
    platforms: {
      "darwin-aarch64": mac,
      "darwin-aarch64-app": mac,
      "windows-x86_64": windows,
      "windows-x86_64-nsis": windows,
    },
  });
});

test("a release missing a platform is refused", () => {
  for (const name of [MAC, WINDOWS])
    expect(() => updaterManifest(without(name), signatures, DATE)).toThrow(
      "has no asset ending in",
    );
});

test("an unsigned update is refused", () => {
  for (const name of [MAC, WINDOWS]) {
    const unsigned = { ...signatures, [`${name}.sig`]: undefined };
    expect(() => updaterManifest(release, unsigned, DATE)).toThrow(
      `unsigned ${name}`,
    );
  }
});

test("a release tag is required", () => {
  const untagged = { ...release, tag_name: "" };
  expect(() => updaterManifest(untagged, signatures, DATE)).toThrow(
    "Release tag is required",
  );
});
