/**
 * stw-enthea-8b · edge worker (Cloudflare Pages advanced mode → _worker.js)
 *
 * build.mjs rewrites the placeholders below and writes _site/_worker.js:
 *   __CSP__     content-security-policy with sha256 hashes of every inline
 *               <script>/<style> in the *minified* output
 *   __PERM__    permissions-policy
 *   __PROXY__   JSON map of same-origin path → upstream (CORS elimination)
 *   __VERSION__ build stamp
 *   __HOST__    canonical origin (used for ACAO + Referrer-Policy echoes)
 */

const VERSION = "__VERSION__";
const HOST = "__HOST__";
const PROXY = __PROXY__;

const BASE = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "__PERM__",
  "Content-Security-Policy": "__CSP__",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Robots-Tag": "noai, noimageai",
  "X-ENTHEA-Build": VERSION,
};

const IMMUTABLE = /\.(png|jpe?g|webp|avif|svg|ico|woff2?)$/i;
const HTML = /(\.html?|\/)$/i;

function harden(res, pathname) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(BASE)) out.headers.set(k, v);

  // images/fonts may be hot-linked from the rest of the constellation
  if (IMMUTABLE.test(pathname)) {
    out.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
    out.headers.set("Access-Control-Allow-Origin", "*");
    out.headers.set("Cache-Control", "public, max-age=600, must-revalidate");
  } else if (HTML.test(pathname)) {
    out.headers.set("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0");
  } else {
    out.headers.set("Cache-Control", "public, max-age=300, must-revalidate");
  }
  return out;
}

/** Same-origin telemetry proxy: the browser only ever talks to its own origin,
 *  so there is no cross-origin preflight, no CORS header to get wrong, and no
 *  challenge page can be mistaken for JSON (we check content-type both ways). */
async function proxy(upstream) {
  const init = {
    method: "GET",
    redirect: "manual",
    headers: { Accept: "application/json", "User-Agent": `stw-enthea-8b/${VERSION}` },
  };
  let r;
  try {
    r = await fetch(upstream, init);
  } catch {
    return json(502, { ok: false, reason: "upstream_unreachable" });
  }
  const ct = r.headers.get("content-type") || "";
  if (r.ok && ct.includes("json")) {
    return new Response(await r.text(), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": HOST,
        "Vary": "Origin",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  return json(r.status === 403 ? 502 : 502, {
    ok: false,
    reason: "upstream_unavailable",
    upstream_status: r.status,
    upstream_type: ct.slice(0, 40),
  });
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (Object.prototype.hasOwnProperty.call(PROXY, url.pathname)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return json(405, { ok: false, reason: "method_not_allowed" });
      }
      return proxy(PROXY[url.pathname]);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return json(405, { ok: false, reason: "method_not_allowed" });
    }

    const res = await env.ASSETS.fetch(request);
    return harden(res, url.pathname);
  },
};
