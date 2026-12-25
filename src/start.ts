import { createStart, createMiddleware, createCsrfMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";

import { renderErrorPage } from "./lib/error-page";
import { getAuth } from "./lib/auth";
import { getDb } from "./db";
import { media, products, product_variations, categories } from "./db/schema";
import { slugify } from "./lib/utils";
import { productFromPrice, groupVariations } from "./lib/variants";
import { metaDescription, metaAvailability, metaRetailerId } from "./lib/meta-catalog";
import { productUrl, absoluteImageUrl } from "./lib/social/env.server";
import { withoutHiddenCategories } from "@/db/hidden-categories";
import { hiddenCategoryIds } from "@/lib/hidden-categories";

const SITE = "https://bosbapremiumfoods.com";

// Security response headers on every response. Outermost in the chain so it
// stamps SSR pages, API, media, sitemap — whatever flows back through next().
//   HSTS         — force HTTPS for a year (Cloudflare already serves HTTPS).
//   nosniff      — stop browsers MIME-sniffing responses into executable types.
//   frame SAMEORIGIN — block other sites from iframing us (clickjacking).
//   Referrer-Policy — don't leak full URLs to other origins.
const securityHeadersMiddleware = createMiddleware().server(async ({ next }) => {
  const result = await next();
  try {
    const h = result.response.headers;
    h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    h.set("X-Content-Type-Options", "nosniff");
    h.set("X-Frame-Options", "SAMEORIGIN");
    h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  } catch {
    // A few responses carry immutable headers — skip them rather than 500.
  }
  return result;
});

const errorMiddleware = createMiddleware().server(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

// better-auth owns every /api/auth/* route; short-circuit those to its handler.
const authMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname.startsWith("/api/auth")) {
    return getAuth().handler(request);
  }
  return next();
});

// Serve uploaded media stored as BLOBs in D1, same-origin under /media/<key>.
const mediaMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/media/")) return next();

  const key = decodeURIComponent(pathname.slice("/media/".length));
  const [row] = await getDb().select().from(media).where(eq(media.key, key));
  if (!row?.data) return new Response("Not found", { status: 404 });

  return new Response(new Uint8Array(row.data), {
    headers: {
      "content-type": row.content_type ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable",
      // Belt-and-suspenders beyond upload-time validation: even if a scripted
      // file somehow ended up stored (e.g. from data uploaded before this
      // check existed), `sandbox` strips script execution/forms/popups from
      // the response if it's ever opened directly or framed. <img> rendering
      // elsewhere on the site is unaffected — this only governs responses
      // loaded as their own browsing context.
      "content-security-policy": "sandbox",
    },
  });
});

// Digital Asset Links — proves the Play Store TWA app owns this domain so the
// app runs fullscreen with no browser URL bar. The app's signing-key SHA-256
// fingerprint(s) come from Play App Signing; set them as the comma-separated
// ANDROID_CERT_SHA256 Worker var (no code change needed). Until set, this serves
// an empty list, which is harmless.
const ANDROID_PACKAGE = "com.bosbapremiumfoods.twa";
const assetlinksMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname !== "/.well-known/assetlinks.json") return next();

  const fingerprints = (env.ANDROID_CERT_SHA256 ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const body = fingerprints.length
    ? [
        {
          relation: ["delegate_permission/common.handle_all_urls"],
          target: {
            namespace: "android_app",
            package_name: ANDROID_PACKAGE,
            sha256_cert_fingerprints: fingerprints,
          },
        },
      ]
    : [];

  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
      "cache-control": "public, max-age=3600",
    },
  });
});

// Dynamic sitemap built from published products + categories so search engines
// always see current URLs. Cached for an hour at the edge.
const sitemapMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname !== "/sitemap.xml") return next();

  const db = getDb();
  const [prods, cats] = await Promise.all([
    db
      .select({
        id: products.id,
        title: products.title,
        updated_at: products.updated_at,
        category_id: products.category_id,
      })
      .from(products)
      .where(eq(products.status, "published"))
      .then(withoutHiddenCategories),
    db.select().from(categories),
  ]);
  const hidden = hiddenCategoryIds(cats);

  const staticUrls = [
    { loc: `${SITE}/`, priority: "1.0" },
    { loc: `${SITE}/shop`, priority: "0.9" },
  ];
  const catUrls = cats
    .filter((c) => !hidden.has(c.id))
    .map((c) => ({
      loc: `${SITE}/shop?category=${encodeURIComponent(c.slug)}`,
      priority: "0.7",
    }));
  const prodUrls = prods.map((p) => ({
    loc: `${SITE}/product/${slugify(p.title) || p.id}`,
    lastmod: p.updated_at ? new Date(p.updated_at).toISOString().slice(0, 10) : undefined,
    priority: "0.8",
  }));

  const body = [...staticUrls, ...catUrls, ...prodUrls]
    .map(
      (u) =>
        `  <url><loc>${u.loc}</loc>${
          "lastmod" in u && u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ""
        }<priority>${u.priority}</priority></url>`,
    )
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>`;
  return new Response(xml, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
});

// Scheduled product feed for Meta/Google Commerce Manager — lists every
// published product directly from the DB so the whole catalog shows up as
// soon as the feed is fetched, instead of depending on the Pixel ever
// seeing a page view for each individual product (see lib/meta-pixel.ts).
// Columns follow Meta's catalog feed spec: https://www.facebook.com/business/help/120325381656392
const csvField = (v: string) => `"${v.replace(/"/g, '""')}"`;
const FEED_HEADER = [
  "id",
  "title",
  "description",
  "availability",
  "condition",
  "price",
  "link",
  "image_link",
  "brand",
];

const productFeedMiddleware = createMiddleware().server(async ({ next }) => {
  const request = getRequest();
  if (new URL(request.url).pathname !== "/product-feed.csv") return next();

  const db = getDb();
  const [prods, variations] = await Promise.all([
    db
      .select()
      .from(products)
      .where(eq(products.status, "published"))
      .then(withoutHiddenCategories),
    db.select().from(product_variations),
  ]);
  const variationsByProduct = groupVariations(variations);

  const rows = prods.flatMap((p) => {
    const price = productFromPrice(p, variationsByProduct.get(p.id) ?? []);
    // No valid price yet (e.g. a variable product with no priced variations)
    // — Meta requires a real price on every row, so skip it rather than
    // submit a false $0.00.
    if (price <= 0) return [];
    if (!p.image_url) return []; // image_link is also required
    return [
      [
        metaRetailerId(p),
        p.title,
        metaDescription(p),
        metaAvailability(p),
        "new",
        `${price.toFixed(2)} USD`,
        productUrl(p.title, p.id),
        absoluteImageUrl(p.image_url),
        "BOSBA Premium Foods",
      ],
    ];
  });

  const csv = [FEED_HEADER, ...rows].map((row) => row.map(csvField).join(",")).join("\n");

  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "cache-control": "public, max-age=1800",
    },
  });
});

// Server functions are same-origin RPC endpoints; reject cross-site requests.
const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

export const startInstance = createStart(() => ({
  requestMiddleware: [
    securityHeadersMiddleware,
    errorMiddleware,
    csrfMiddleware,
    authMiddleware,
    mediaMiddleware,
    assetlinksMiddleware,
    sitemapMiddleware,
    productFeedMiddleware,
  ],
}));
