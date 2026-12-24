export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let response;
    if (url.hostname === "savvycopilot.com") {
      url.hostname = "www.savvycopilot.com";
      response = Response.redirect(url.toString(), 308);
    } else {
      response = await env.ASSETS.fetch(request);
    }
    const headers = new Headers(response.headers);
    headers.set("Strict-Transport-Security", "max-age=31536000");
    // These names carry a content hash. A 304 extends a copy cached before this rule.
    if (url.pathname.startsWith("/_next/static/") && [200, 304].includes(response.status))
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
