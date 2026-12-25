import assert from "node:assert/strict";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { test } from "node:test";
import { faqItems } from "./src/content/faq.ts";
import { getAllPosts } from "./src/lib/blog.ts";
import { CONSENT_YEAR, readConsent } from "./src/lib/consent.ts";
import { SITE_URL } from "./src/lib/constants.ts";
import worker from "./worker.js";

test("static export has metadata, FAQ answers and referenced assets", async () => {
  const html = await readFile("out/index.html", "utf8");
  assert.match(html, /rel="canonical" href="https:\/\/www\.savvycopilot\.com\/"/);
  assert.equal([...html.matchAll(/<details[ >]/g)].length, faqItems.length);
  assert.match(html, /href="https:\/\/github\.com\/jamalavedra\/savvy\/releases\/latest"/);
  for (const app of ["google-meet", "microsoft-teams", "zoom"]) {
    assert.match(html, new RegExp(`/images/logos/${app}\\.svg`));
  }
  assert.match(html, /<summary[^>]*>Where does my data go\?/);
  for (const [, asset] of html.matchAll(/(?:src|poster)="(\/[^"?]+)"/g)) {
    await access(`out${asset}`);
  }
  for (const file of ["robots.txt", "sitemap.xml"]) {
    assert.match(await readFile(`out/${file}`, "utf8"), /https:\/\/www\.savvycopilot\.com/);
  }
  await access("out/404.html");
});

test("every exported page has a keyboard skip link and focusable main content", async () => {
  const pages = (await readdir("out", { recursive: true })).filter((file) =>
    file.endsWith(".html"),
  );
  assert.ok(pages.length > 0);
  for (const page of pages) {
    const html = await readFile(`out/${page}`, "utf8");
    assert.match(html, /<a[^>]*href="#main"[^>]*>Skip to content<\/a>/, page);
    assert.match(html, /<main[^>]*id="main"[^>]*tabindex="-1"/, page);
  }
});

test("every page with a preview card names the site and an image that exists", async () => {
  const pages = (await readdir("out", { recursive: true })).filter((file) =>
    file.endsWith(".html"),
  );
  for (const page of pages) {
    const html = await readFile(`out/${page}`, "utf8");
    assert.match(html, /<meta name="twitter:card" content="summary_large_image"/, page);
    assert.match(html, /<meta property="og:site_name" content="Savvy"/, page);
    const [, image] = /<meta property="og:image" content="([^"?]+)/.exec(html) ?? [];
    assert.ok(image?.startsWith(`${SITE_URL}/`), `${page} has no preview image`);
    await access(`out${new URL(image).pathname}`);
  }
});

test("analytics requires a valid unexpired explicit choice", () => {
  const now = 1000;
  for (const raw of [
    null,
    "bad json",
    "null",
    "true",
    "{}",
    '{"allowed":"true","expires":2000}',
    '{"allowed":true,"expires":1000}',
    JSON.stringify({ allowed: true, expires: now + CONSENT_YEAR + 1 }),
  ]) {
    assert.equal(readConsent(raw, now), null);
  }
  for (const allowed of [true, false]) {
    assert.deepEqual(readConsent(JSON.stringify({ allowed, expires: 2000 }), now), {
      allowed,
      expires: 2000,
    });
  }
});

test("privacy notice is linked and analytics is absent from initial HTML", async () => {
  const home = await readFile("out/index.html", "utf8");
  const privacy = await readFile("out/privacy/index.html", "utf8");
  assert.match(home, /href="\/privacy\/"/);
  assert.doesNotMatch(home, /<script[^>]+src="https:\/\/analytics\.jamalavedra\.com/);
  assert.match(privacy, /rel="canonical" href="https:\/\/www\.savvycopilot\.com\/privacy\/"/);
  assert.match(privacy, /Alamas Labs, Inc\./);
  assert.match(privacy, /mailto:hello@savvycopilot\.com/);
  for (const processing of [
    "Managed accounts and payments",
    "Managed meeting processing",
    "Deepgram",
    "Fireworks",
    "Stripe",
    "no automatic expiry",
  ])
    assert.ok(privacy.includes(processing), `Missing managed processing disclosure: ${processing}`);
});

test("static export includes the blog and generated llms.txt", async () => {
  const posts = getAllPosts();
  assert.equal(posts.length, 13);
  const llms = await readFile("out/llms.txt", "utf8");
  const sitemap = await readFile("out/sitemap.xml", "utf8");
  await access("out/blog/index.html");
  for (const post of posts) {
    await access(`out/blog/${post.slug}/index.html`);
    const url = `${SITE_URL}/blog/${post.slug}/`;
    assert.ok(llms.includes(`[${post.title}](${url})`));
    assert.ok(sitemap.includes(url));
  }
  for (const caveat of [
    "macOS 13+",
    "Apple Silicon",
    "no hidden mode",
    "no offline transcription",
    "30 days",
    "startup",
    "whole brief",
    "recent relevant transcript turns",
    "mip_opt_out=true",
  ]) {
    assert.ok(llms.includes(caveat), `Missing caveat: ${caveat}`);
  }
});

test("managed pricing uses the shared catalog and return page only requests refresh", async () => {
  const catalog = JSON.parse(await readFile("../config/managed-catalog.json", "utf8"));
  const pricing = await readFile("out/pricing/index.html", "utf8");
  const returned = await readFile("out/checkout-complete/index.html", "utf8");
  const text = pricing.replace(/<[^>]*>/g, "");
  for (const offer of Object.values(catalog)) {
    assert.ok(text.includes(String(offer.amountCents / 100)));
    assert.ok(text.includes(`${offer.hours} meeting hours and ${offer.briefs} briefs`));
  }
  assert.match(pricing, /Your own providers/);
  assert.match(pricing, /nothing to Savvy/);
  assert.match(pricing, /No scheduled expiry/);
  assert.match(pricing, /end of the paid period/);
  assert.match(returned, /This page does not confirm payment/);
  assert.match(returned, /Refresh account/);
  assert.doesNotMatch(returned, /Payment successful|purchase complete|checkout\.stripe\.com/);
});

test("worker redirects the apex domain to www with a 308", async () => {
  const env = { ASSETS: { fetch: () => new Response("asset") } };
  const apex = await worker.fetch(new Request("https://savvycopilot.com/blog/?x=1"), env);
  assert.equal(apex.status, 308);
  assert.equal(apex.headers.get("location"), `${SITE_URL}/blog/?x=1`);
  assert.equal(apex.headers.get("strict-transport-security"), "max-age=31536000");
  const www = await worker.fetch(new Request(`${SITE_URL}/`), env);
  assert.equal(await www.text(), "asset");
  assert.equal(www.headers.get("strict-transport-security"), "max-age=31536000");
});

test("worker caches hashed files for good but never an error or a page", async () => {
  const cacheControl = async (path, status) => {
    const env = {
      ASSETS: {
        fetch: () =>
          new Response(status === 304 ? null : "asset", {
            status,
            headers: { "cache-control": "public, max-age=0, must-revalidate" },
          }),
      },
    };
    const response = await worker.fetch(new Request(`${SITE_URL}${path}`), env);
    assert.equal(response.status, status);
    return response.headers.get("cache-control");
  };
  const hashed = "/_next/static/chunks/abc.js";
  assert.match(await cacheControl(hashed, 200), /immutable/);
  assert.match(await cacheControl(hashed, 304), /immutable/);
  for (const [path, status] of [
    [hashed, 404],
    ["/", 200],
    ["/images/mascot/savvy-muted.png", 200],
  ]) {
    assert.match(await cacheControl(path, status), /must-revalidate/, `${status} ${path}`);
  }
});

test("worker names exactly the styles and fonts each page uses in a Link header", async () => {
  const send = async (body, type = "text/html; charset=utf-8", status = 200) => {
    const asset = new Response(body, { status, headers: { "content-type": type } });
    return worker.fetch(new Request(`${SITE_URL}/`), { ASSETS: { fetch: () => asset } });
  };
  const pages = (await readdir("out", { recursive: true })).filter((file) =>
    file.endsWith(".html"),
  );
  assert.ok(pages.length > 0);
  for (const file of pages) {
    const page = await readFile(`out/${file}`);
    const expected = page
      .toString()
      .match(/<link\b[^>]*>/g)
      .filter((tag) => /rel="stylesheet"|as="font"/.test(tag))
      .map((tag) => {
        const kind = tag.includes('as="font"') ? "as=font; crossorigin" : "as=style";
        return `<${/href="([^"]+)"/.exec(tag)[1]}>; rel=preload; ${kind}`;
      });
    assert.ok(expected.length > 0, file);
    const response = await send(page);
    assert.deepEqual(response.headers.get("link")?.split(", ").sort(), expected.sort(), file);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), page, file);
  }
  const page = '<link rel="stylesheet" href="/a.css"/>';
  for (const response of [
    await send("<p>No styles or fonts</p>"),
    await send(page, "text/plain"),
    await send(null, "text/html", 304),
  ]) {
    assert.equal(response.headers.get("link"), null);
  }
});

test("no page preloads more than the site's own fonts, and the tab icon stays small", async () => {
  for (const page of [
    "index.html",
    "pricing/index.html",
    `blog/${getAllPosts()[0].slug}/index.html`,
  ]) {
    const html = await readFile(`out/${page}`, "utf8");
    // Nunito and two weights of Plex Mono: every visitor downloads these.
    assert.equal([...html.matchAll(/<link rel="preload" href="[^"]+\.woff2"/g)].length, 3, page);
  }
  assert.ok((await stat("out/icon.png")).size < 40_000);
});
