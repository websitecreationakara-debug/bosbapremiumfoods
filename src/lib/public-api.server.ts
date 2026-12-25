import { env } from "cloudflare:workers";
import { eq, and, or, asc, desc, inArray, isNull, notInArray } from "drizzle-orm";
import { getDb } from "@/db";
import { withoutHiddenCategories } from "@/db/hidden-categories";
import { hiddenCategoryIds } from "@/lib/hidden-categories";
import {
  products,
  product_variations,
  product_images,
  promotions,
  addons,
  categories,
} from "@/db/schema";
import { applyPromo } from "@/lib/promotions";
import { slugify, isUuid } from "@/lib/utils";
import { timingSafeEqual } from "@/lib/timing-safe-equal";
import {
  notifyPosOfNewProduct,
  notifyPosOfStockEdit,
  notifyPosOfVariationEdit,
} from "@/lib/pos-sync";

// Public catalog API for consumption by other websites — same D1 database,
// reached over HTTP.
//
//   GET    /api/v1/products                -> list (published only by default;
//                                             `?status=all|draft|<status>` needs
//                                             a write key). Supports `?limit` &
//                                             `?offset`.
//   GET    /api/v1/products/{idOrSlug}      -> one product (UUID or title slug)
//   POST   /api/v1/products                 -> create; body = product fields,
//                                             optional `images[]` / `variations[]`
//   PATCH  /api/v1/products/{id}            -> partial update (same body shape)
//   DELETE /api/v1/products/{id}            -> delete (cascades variations+images)
//   PATCH  /api/v1/products/{id}/variations/{variationId}  -> update one size row
//   DELETE /api/v1/products/{id}/variations/{variationId}  -> remove one size row
//
// Every product payload carries its `variations[]` and `images[]`. GET prices
// reflect any live promotion discount, matching the storefront.
//
//   GET    /api/v1/addons        -> list (published only by default; same
//                                   `?status=all` + write-key rule as products).
//                                   Supports `?limit` & `?offset`.
//   GET    /api/v1/addons/{id}   -> one addon
//   POST   /api/v1/addons        -> create; body = addon fields, title required
//                                   (write key required)
//   PATCH  /api/v1/addons/{id}   -> partial update (write key required)
//   DELETE /api/v1/addons/{id}   -> delete (write key required)
//
// Addons are also managed from this site's own admin (src/data/addons.ts) --
// this API exists so POS can create/edit/delete one of its own accord without
// a trip to this site's admin. See the `addons` table comment in
// src/db/schema.ts for what an addon is (a small separate catalog attached to
// a product's checkout, never sold standalone on this site).
//
//   GET    /api/v1/categories        -> list, ordered by sort_order (every row
//                                       is returned; `hidden` is true for one
//                                       switched off in admin or under one that
//                                       is). Supports `?limit` & `?offset`.
//   GET    /api/v1/categories/{id}   -> one category
//   POST   /api/v1/categories        -> create; body = { name, slug,
//                                       image_url?, parent_id? } (write key
//                                       required)
//   PATCH  /api/v1/categories/{id}   -> partial update (write key required)
//   DELETE /api/v1/categories/{id}   -> delete; children are detached
//                                       (parent_id set to null), same as the
//                                       admin UI's delete (write key required)
//
// Categories are this site's internal/back-office classification (see the
// `categories` table comment in src/db/schema.ts) -- this API exists for
// other systems (e.g. NOVA POS) to read or manage the same taxonomy without
// a trip to this site's admin.
//
// Auth: send the key as `x-api-key: <key>` or `Authorization: Bearer <key>`.
//   PUBLIC_API_KEY        — read access (GET). If PUBLIC_API_WRITE_KEY is unset,
//                           this key also grants writes.
//   PUBLIC_API_WRITE_KEY  — write access (POST/PATCH/DELETE). Optional; set it
//                           to keep the read key read-only.
// With neither secret set the API is disabled (503) rather than open.
//
// CORS defaults to `*`; set PUBLIC_API_ALLOWED_ORIGINS (comma-separated) to lock
// it to specific sites.

type ProductRow = typeof products.$inferSelect;
type VariationRow = typeof product_variations.$inferSelect;
type AddonRow = typeof addons.$inferSelect;
type CategoryRow = typeof categories.$inferSelect;

type ApiEnv = {
  PUBLIC_API_KEY?: string;
  PUBLIC_API_WRITE_KEY?: string;
  PUBLIC_API_ALLOWED_ORIGINS?: string;
};

const apiEnv = () => env as ApiEnv;

// ---------- CORS + response helpers ----------

function allowedOrigin(request: Request): string {
  const configured = apiEnv().PUBLIC_API_ALLOWED_ORIGINS;
  if (!configured) return "*";
  const list = configured
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  const origin = request.headers.get("origin");
  if (origin && list.includes(origin)) return origin;
  return list[0] ?? "*";
}

function corsHeaders(request: Request): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": allowedOrigin(request),
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(
  request: Request,
  body: unknown,
  status = 200,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request),
      ...extra,
    },
  });
}

// ---------- auth ----------

type AuthLevel = "none" | "read" | "write";

function presentedKey(request: Request): string | null {
  const header = request.headers.get("x-api-key");
  if (header) return header;
  const auth = request.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  return null;
}

function authLevel(request: Request): AuthLevel {
  const { PUBLIC_API_KEY: readKey, PUBLIC_API_WRITE_KEY: writeKey } = apiEnv();
  const key = presentedKey(request);
  if (!key) return "none";
  if (writeKey && timingSafeEqual(key, writeKey)) return "write";
  if (readKey && timingSafeEqual(key, readKey)) return writeKey ? "read" : "write";
  return "none";
}

// ---------- promotion pricing (mirrors src/data/products.ts) ----------

async function withPromoPrices(rows: ProductRow[]): Promise<ProductRow[]> {
  const ids = [...new Set(rows.map((r) => r.promotion_id).filter((id): id is string => !!id))];
  if (ids.length === 0) return rows;
  const promos = await getDb().select().from(promotions).where(inArray(promotions.id, ids));
  const map = new Map(promos.map((p) => [p.id, p]));
  const now = Date.now();
  return rows.map((r) => {
    const promo = r.promotion_id ? map.get(r.promotion_id) : undefined;
    if (!promo) return r;
    const base = r.sale_price ?? r.price;
    const discounted = applyPromo(base, promo, now);
    return discounted < base ? { ...r, sale_price: discounted } : r;
  });
}

async function variationsWithPromoPrices(
  rows: VariationRow[],
  parents: ProductRow[],
): Promise<VariationRow[]> {
  const promoIdByProduct = new Map(parents.map((p) => [p.id, p.promotion_id]));
  const promoIds = [
    ...new Set(parents.map((p) => p.promotion_id).filter((id): id is string => !!id)),
  ];
  if (promoIds.length === 0) return rows;
  const promos = await getDb().select().from(promotions).where(inArray(promotions.id, promoIds));
  const map = new Map(promos.map((p) => [p.id, p]));
  const now = Date.now();
  return rows.map((v) => {
    const pid = promoIdByProduct.get(v.product_id);
    const promo = pid ? map.get(pid) : undefined;
    if (!promo) return v;
    const base = v.sale_price ?? v.price;
    const discounted = applyPromo(base, promo, now);
    return discounted < base ? { ...v, sale_price: discounted } : v;
  });
}

export type ProductPayload = ProductRow & {
  variations: VariationRow[];
  images: { url: string; sort_order: number }[];
};

// D1 caps bound parameters per statement well below catalog size (the Google
// Shopping feed calls assemble() with every published product at once,
// unbounded by the pagination handleList applies). Each product's own id
// lands in exactly one chunk, so per-product ordering below is unaffected.
const D1_MAX_IDS_PER_QUERY = 90;

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function queryInChunks<Row>(
  ids: string[],
  runQuery: (idsChunk: string[]) => Promise<Row[]>,
): Promise<Row[]> {
  const results = await Promise.all(chunk(ids, D1_MAX_IDS_PER_QUERY).map(runQuery));
  return results.flat();
}

// `promoPrices` is off for write responses (POST/PATCH echo back the stored
// values, not offer-adjusted ones — same reason the admin editor reads raw).
// Exported for the Google Shopping feed (google-shopping-feed.server.ts), which
// needs the same promo-adjusted prices and variations/images shape.
export async function assemble(rows: ProductRow[], promoPrices = true): Promise<ProductPayload[]> {
  if (rows.length === 0) return [];
  const priced = promoPrices ? await withPromoPrices(rows) : rows;
  const ids = priced.map((p) => p.id);
  const db = getDb();

  const [allVariations, allImages] = await Promise.all([
    queryInChunks(ids, (idsChunk) =>
      db
        .select()
        .from(product_variations)
        .where(inArray(product_variations.product_id, idsChunk))
        .orderBy(asc(product_variations.sort_order), asc(product_variations.price)),
    ),
    queryInChunks(ids, (idsChunk) =>
      db
        .select()
        .from(product_images)
        .where(inArray(product_images.product_id, idsChunk))
        .orderBy(asc(product_images.sort_order), asc(product_images.created_at)),
    ),
  ]);

  const vars = promoPrices ? await variationsWithPromoPrices(allVariations, priced) : allVariations;

  const varsByProduct = new Map<string, VariationRow[]>();
  for (const v of vars) {
    const list = varsByProduct.get(v.product_id) ?? [];
    list.push(v);
    varsByProduct.set(v.product_id, list);
  }
  const imgsByProduct = new Map<string, { url: string; sort_order: number }[]>();
  for (const img of allImages) {
    const list = imgsByProduct.get(img.product_id) ?? [];
    list.push({ url: img.url, sort_order: img.sort_order });
    imgsByProduct.set(img.product_id, list);
  }

  return priced.map((p) => ({
    ...p,
    variations: varsByProduct.get(p.id) ?? [],
    images: imgsByProduct.get(p.id) ?? [],
  }));
}

async function fetchProduct(id: string): Promise<ProductRow | undefined> {
  const [row] = await getDb().select().from(products).where(eq(products.id, id));
  return row;
}

// ---------- input parsing ----------

// Columns a client may set. Everything else on `products` is server-managed
// (id, created_at, updated_at).
const WRITABLE = [
  "title",
  "description",
  "price",
  "sale_price",
  "category_id",
  "stock",
  "status",
  "image_url",
  "badge",
  "rating",
  "weight",
  "pcs",
  "type",
  "sort_order",
  "featured",
  "pre_order",
  "promotion_id",
  "video_url",
] as const;

const NUMERIC = new Set(["price", "sale_price", "stock", "rating", "pcs", "sort_order"]);
const NULLABLE_NUMERIC = new Set(["sale_price", "stock", "rating", "pcs"]);
const INTEGER = new Set(["stock", "pcs", "sort_order"]);
const BOOL = new Set(["featured", "pre_order"]);

function toNum(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

type FieldResult = { fields: Record<string, unknown> } | { error: string };

function buildProductFields(body: Record<string, unknown>, partial: boolean): FieldResult {
  const fields: Record<string, unknown> = {};
  for (const key of WRITABLE) {
    if (!(key in body)) continue;
    const v = body[key];

    if (key === "title") {
      if (typeof v !== "string" || v.trim() === "")
        return { error: "title must be a non-empty string" };
      fields.title = v.trim();
    } else if (key === "status" || key === "type") {
      if (typeof v !== "string" || v.trim() === "")
        return { error: `${key} must be a non-empty string` };
      fields[key] = v.trim();
    } else if (BOOL.has(key)) {
      if (typeof v === "boolean") fields[key] = v;
      else if (v === 0 || v === 1) fields[key] = v === 1;
      else return { error: `${key} must be a boolean` };
    } else if (NUMERIC.has(key)) {
      if (v === null) {
        if (!NULLABLE_NUMERIC.has(key)) return { error: `${key} cannot be null` };
        fields[key] = null;
      } else {
        const n = toNum(v);
        if (n === undefined) return { error: `${key} must be a number` };
        fields[key] = INTEGER.has(key) ? Math.trunc(n) : n;
      }
    } else {
      // nullable text columns
      if (v === null) fields[key] = null;
      else if (typeof v === "string") fields[key] = v;
      else return { error: `${key} must be a string or null` };
    }
  }

  if (!partial && typeof fields.title !== "string") {
    return { error: "title is required" };
  }
  return { fields };
}

async function replaceImages(productId: string, raw: unknown): Promise<string | null> {
  if (!Array.isArray(raw)) return "images must be an array of URL strings";
  const urls: string[] = [];
  for (const u of raw) {
    if (typeof u !== "string") return "images must be an array of URL strings";
    if (u.trim() !== "") urls.push(u.trim());
  }
  const db = getDb();
  await db.delete(product_images).where(eq(product_images.product_id, productId));
  if (urls.length) {
    await db
      .insert(product_images)
      .values(urls.map((url, i) => ({ product_id: productId, url, sort_order: i })));
  }
  return null;
}

// Mirrors saveVariations in src/data/products.ts: update rows carrying an `id`,
// insert new ones, delete any the client dropped. Preserving ids keeps existing
// POS links intact.
async function replaceVariations(productId: string, raw: unknown): Promise<string | null> {
  if (!Array.isArray(raw)) return "variations must be an array";

  type V = {
    id?: string;
    weight: string;
    price: number;
    sale_price: number | null;
    stock: number | null;
    pcs: number | null;
    sort_order: number;
    image_url: string | null;
  };
  const list: V[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object") return "each variation must be an object";
    const v = item as Record<string, unknown>;
    if (typeof v.weight !== "string" || v.weight.trim() === "")
      return "each variation needs a non-empty weight";

    const price = v.price === undefined ? 0 : toNum(v.price);
    if (price === undefined) return "variation price must be a number";

    const nullableNum = (val: unknown, name: string): number | null | undefined => {
      if (val === undefined || val === null) return null;
      const n = toNum(val);
      if (n === undefined) return undefined;
      return name === "sale_price" ? n : Math.trunc(n);
    };
    const sale_price = nullableNum(v.sale_price, "sale_price");
    if (sale_price === undefined) return "variation sale_price must be a number or null";
    const stock = nullableNum(v.stock, "stock");
    if (stock === undefined) return "variation stock must be a number or null";
    const pcs = nullableNum(v.pcs, "pcs");
    if (pcs === undefined) return "variation pcs must be a number or null";

    if (v.id !== undefined && typeof v.id !== "string")
      return "variation id must be a string when provided";
    if (v.image_url !== undefined && v.image_url !== null && typeof v.image_url !== "string")
      return "variation image_url must be a string or null";

    list.push({
      id: typeof v.id === "string" ? v.id : undefined,
      weight: v.weight.trim(),
      price,
      sale_price,
      stock,
      pcs,
      sort_order: v.sort_order === undefined ? 0 : Math.trunc(toNum(v.sort_order) ?? 0),
      image_url: typeof v.image_url === "string" ? v.image_url : null,
    });
  }

  const db = getDb();
  const existing = await db
    .select()
    .from(product_variations)
    .where(eq(product_variations.product_id, productId));
  const existingById = new Map(existing.map((e) => [e.id, e]));

  const keepIds = list.map((v) => v.id).filter((id): id is string => !!id);
  const toDelete = existing.filter((e) => !keepIds.includes(e.id)).map((e) => e.id);
  if (toDelete.length)
    await db.delete(product_variations).where(inArray(product_variations.id, toDelete));

  for (const v of list) {
    const row = {
      weight: v.weight,
      price: v.price,
      sale_price: v.sale_price,
      stock: v.stock,
      pcs: v.pcs,
      sort_order: v.sort_order,
      image_url: v.image_url,
    };
    if (v.id) {
      await db.update(product_variations).set(row).where(eq(product_variations.id, v.id));
      // Tell POS about this size directly (by productId + variationId, not
      // the variation's own id as if it were a product id -- the old call
      // here never matched any POS link since siteProductId is always the
      // parent product's id). Only for fields that actually changed.
      const before = existingById.get(v.id);
      if (before) {
        const changes: { price?: number; stock?: number | null } = {};
        if (before.price !== v.price) changes.price = v.price;
        if (before.stock !== v.stock) changes.stock = v.stock;
        if (Object.keys(changes).length > 0) {
          await notifyPosOfVariationEdit(productId, v.id, changes);
        }
      }
    } else {
      await db.insert(product_variations).values({ product_id: productId, ...row });
    }
  }
  return null;
}

// ---------- route handlers ----------

async function handleList(request: Request, url: URL, level: AuthLevel): Promise<Response> {
  const statusParam = url.searchParams.get("status");
  const wantsNonPublished = statusParam && statusParam !== "published";
  if (wantsNonPublished && level !== "write") {
    return json(request, { error: "Write access required to list non-published products" }, 403);
  }

  const limit = Math.min(Math.max(toNum(url.searchParams.get("limit")) ?? 200, 1), 500);
  const offset = Math.max(Math.trunc(toNum(url.searchParams.get("offset")) ?? 0), 0);

  const q = getDb()
    .select()
    .from(products)
    .$dynamic()
    .orderBy(asc(products.sort_order), desc(products.created_at))
    .limit(limit)
    .offset(offset);

  // Other websites (the published list) never get hidden products; `status=all` is
  // the POS's stock view and keeps them. Filtered in SQL so paging stays correct.
  if (!statusParam || statusParam === "published") {
    const hidden = [...hiddenCategoryIds(await getDb().select().from(categories))];
    q.where(
      and(
        eq(products.status, "published"),
        hidden.length
          ? or(isNull(products.category_id), notInArray(products.category_id, hidden))
          : undefined,
      ),
    );
  } else if (statusParam !== "all") q.where(eq(products.status, statusParam));

  const rows = await q;
  const data = await assemble(rows);
  return json(request, { data, count: data.length, limit, offset });
}

async function handleGetOne(
  request: Request,
  idOrSlug: string,
  level: AuthLevel,
): Promise<Response> {
  const db = getDb();
  let row: ProductRow | undefined;
  if (isUuid(idOrSlug)) {
    [row] = await db.select().from(products).where(eq(products.id, idOrSlug));
  } else {
    const all = await db.select().from(products);
    row = all.find((p) => slugify(p.title) === idOrSlug);
  }
  if (!row) return json(request, { error: "Not found" }, 404);
  if (
    level !== "write" &&
    (row.status !== "published" || (await withoutHiddenCategories([row])).length === 0)
  ) {
    return json(request, { error: "Not found" }, 404);
  }
  const [data] = await assemble([row]);
  return json(request, { data });
}

// ---------- addons ----------

async function handleAddonList(request: Request, url: URL, level: AuthLevel): Promise<Response> {
  const statusParam = url.searchParams.get("status");
  const wantsNonPublished = statusParam && statusParam !== "published";
  if (wantsNonPublished && level !== "write") {
    return json(request, { error: "Write access required to list non-published addons" }, 403);
  }

  const limit = Math.min(Math.max(toNum(url.searchParams.get("limit")) ?? 200, 1), 500);
  const offset = Math.max(Math.trunc(toNum(url.searchParams.get("offset")) ?? 0), 0);

  const q = getDb()
    .select()
    .from(addons)
    .$dynamic()
    .orderBy(asc(addons.sort_order), desc(addons.created_at))
    .limit(limit)
    .offset(offset);

  if (!statusParam || statusParam === "published") q.where(eq(addons.status, "published"));
  else if (statusParam !== "all") q.where(eq(addons.status, statusParam));

  const data: AddonRow[] = await q;
  return json(request, { data, count: data.length, limit, offset });
}

async function handleAddonGetOne(
  request: Request,
  id: string,
  level: AuthLevel,
): Promise<Response> {
  const [row] = await getDb().select().from(addons).where(eq(addons.id, id));
  if (!row) return json(request, { error: "Not found" }, 404);
  if (row.status !== "published" && level !== "write") {
    return json(request, { error: "Not found" }, 404);
  }
  return json(request, { data: row });
}

// Columns a client may PATCH. `id`/`created_at` are server-managed.
const ADDON_WRITABLE = [
  "title",
  "description",
  "price",
  "image_url",
  "stock",
  "status",
  "sort_order",
] as const;

const ADDON_NUMERIC = new Set(["price", "stock", "sort_order"]);
const ADDON_NULLABLE_NUMERIC = new Set(["stock"]);
const ADDON_INTEGER = new Set(["stock", "sort_order"]);

function buildAddonFields(body: Record<string, unknown>): FieldResult {
  const fields: Record<string, unknown> = {};
  for (const key of ADDON_WRITABLE) {
    if (!(key in body)) continue;
    const v = body[key];

    if (key === "title") {
      if (typeof v !== "string" || v.trim() === "")
        return { error: "title must be a non-empty string" };
      fields.title = v.trim();
    } else if (key === "status") {
      if (typeof v !== "string" || v.trim() === "")
        return { error: "status must be a non-empty string" };
      fields.status = v.trim();
    } else if (ADDON_NUMERIC.has(key)) {
      if (v === null) {
        if (!ADDON_NULLABLE_NUMERIC.has(key)) return { error: `${key} cannot be null` };
        fields[key] = null;
      } else {
        const n = toNum(v);
        if (n === undefined) return { error: `${key} must be a number` };
        fields[key] = ADDON_INTEGER.has(key) ? Math.trunc(n) : n;
      }
    } else {
      // nullable text columns (description, image_url)
      if (v === null) fields[key] = null;
      else if (typeof v === "string") fields[key] = v;
      else return { error: `${key} must be a string or null` };
    }
  }
  return { fields };
}

async function handleAddonCreate(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return json(request, { error: "Body must be a JSON object" }, 400);
  if (typeof body.title !== "string" || body.title.trim() === "") {
    return json(request, { error: "title is required" }, 400);
  }

  const built = buildAddonFields(body);
  if ("error" in built) return json(request, { error: built.error }, 400);

  const [created] = await getDb()
    .insert(addons)
    .values(built.fields as typeof addons.$inferInsert)
    .returning();
  return json(request, { data: created }, 201);
}

async function handleAddonPatch(request: Request, id: string): Promise<Response> {
  const [existing] = await getDb().select().from(addons).where(eq(addons.id, id));
  if (!existing) return json(request, { error: "Not found" }, 404);

  const body = await readJsonBody(request);
  if (!body) return json(request, { error: "Body must be a JSON object" }, 400);

  const built = buildAddonFields(body);
  if ("error" in built) return json(request, { error: built.error }, 400);
  if (Object.keys(built.fields).length === 0) {
    return json(request, { error: "No writable fields in body" }, 422);
  }

  await getDb().update(addons).set(built.fields).where(eq(addons.id, id));
  const [row] = await getDb().select().from(addons).where(eq(addons.id, id));
  return json(request, { data: row });
}

async function handleAddonDelete(request: Request, id: string): Promise<Response> {
  const deleted = await getDb()
    .delete(addons)
    .where(eq(addons.id, id))
    .returning({ id: addons.id });
  if (deleted.length === 0) return json(request, { error: "Not found" }, 404);
  return json(request, { data: { id, deleted: true } });
}

// ---------- categories ----------

async function handleCategoryList(request: Request, url: URL): Promise<Response> {
  const limit = Math.min(Math.max(toNum(url.searchParams.get("limit")) ?? 500, 1), 1000);
  const offset = Math.max(Math.trunc(toNum(url.searchParams.get("offset")) ?? 0), 0);

  // `hidden` is reported as effective (own switch or a parent's), so callers
  // needn't walk the tree.
  const rows: CategoryRow[] = await getDb()
    .select()
    .from(categories)
    .orderBy(asc(categories.sort_order), asc(categories.created_at));
  const hidden = hiddenCategoryIds(rows);
  const data = rows.slice(offset, offset + limit).map((c) => ({ ...c, hidden: hidden.has(c.id) }));

  return json(request, { data, count: data.length, limit, offset });
}

async function handleCategoryGetOne(request: Request, id: string): Promise<Response> {
  const [row] = await getDb().select().from(categories).where(eq(categories.id, id));
  if (!row) return json(request, { error: "Not found" }, 404);
  return json(request, { data: row });
}

// Columns a client may set. `id`/`created_at` are server-managed.
const CATEGORY_WRITABLE = ["name", "slug", "image_url", "parent_id", "sort_order"] as const;

function buildCategoryFields(body: Record<string, unknown>, partial: boolean): FieldResult {
  const fields: Record<string, unknown> = {};
  for (const key of CATEGORY_WRITABLE) {
    if (!(key in body)) continue;
    const v = body[key];

    if (key === "name" || key === "slug") {
      if (typeof v !== "string" || v.trim() === "")
        return { error: `${key} must be a non-empty string` };
      fields[key] = v.trim();
    } else if (key === "sort_order") {
      if (v === null) return { error: "sort_order cannot be null" };
      const n = toNum(v);
      if (n === undefined) return { error: "sort_order must be a number" };
      fields.sort_order = Math.trunc(n);
    } else {
      // nullable text columns (image_url, parent_id)
      if (v === null) fields[key] = null;
      else if (typeof v === "string") fields[key] = v;
      else return { error: `${key} must be a string or null` };
    }
  }

  if (!partial && (typeof fields.name !== "string" || typeof fields.slug !== "string")) {
    return { error: "name and slug are required" };
  }
  return { fields };
}

async function handleCategoryCreate(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return json(request, { error: "Body must be a JSON object" }, 400);

  const built = buildCategoryFields(body, false);
  if ("error" in built) return json(request, { error: built.error }, 400);

  const [created] = await getDb()
    .insert(categories)
    .values(built.fields as typeof categories.$inferInsert)
    .returning();
  return json(request, { data: created }, 201);
}

async function handleCategoryPatch(request: Request, id: string): Promise<Response> {
  const [existing] = await getDb().select().from(categories).where(eq(categories.id, id));
  if (!existing) return json(request, { error: "Not found" }, 404);

  const body = await readJsonBody(request);
  if (!body) return json(request, { error: "Body must be a JSON object" }, 400);

  const built = buildCategoryFields(body, true);
  if ("error" in built) return json(request, { error: built.error }, 400);
  if (Object.keys(built.fields).length === 0) {
    return json(request, { error: "No writable fields in body" }, 422);
  }

  await getDb().update(categories).set(built.fields).where(eq(categories.id, id));
  const [row] = await getDb().select().from(categories).where(eq(categories.id, id));
  return json(request, { data: row });
}

// Mirrors src/data/categories.ts's deleteCategory: detach children (set their
// parent_id to null) rather than cascading, so a parent delete can't silently
// wipe out its whole subtree.
async function handleCategoryDelete(request: Request, id: string): Promise<Response> {
  const db = getDb();
  await db.update(categories).set({ parent_id: null }).where(eq(categories.parent_id, id));
  const deleted = await db
    .delete(categories)
    .where(eq(categories.id, id))
    .returning({ id: categories.id });
  if (deleted.length === 0) return json(request, { error: "Not found" }, 404);
  return json(request, { data: { id, deleted: true } });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function handleCreate(request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return json(request, { error: "Body must be a JSON object" }, 400);

  const built = buildProductFields(body, false);
  if ("error" in built) return json(request, { error: built.error }, 400);

  const db = getDb();
  const [created] = await db
    .insert(products)
    .values(built.fields as typeof products.$inferInsert)
    .returning({ id: products.id });

  if ("images" in body) {
    const err = await replaceImages(created.id, body.images);
    if (err) return json(request, { error: err }, 400);
  }
  if ("variations" in body) {
    const err = await replaceVariations(created.id, body.variations);
    if (err) return json(request, { error: err }, 400);
  }

  const row = await fetchProduct(created.id);
  if (row && row.type !== "variable") {
    await notifyPosOfNewProduct(row.id, row.title, row.price, row.stock);
  }

  const [data] = await assemble(row ? [row] : [], false);
  return json(request, { data }, 201);
}

async function handlePatch(request: Request, id: string): Promise<Response> {
  if (!isUuid(id)) return json(request, { error: "PATCH requires a product id (UUID)" }, 400);
  const existing = await fetchProduct(id);
  if (!existing) return json(request, { error: "Not found" }, 404);

  const body = await readJsonBody(request);
  if (!body) return json(request, { error: "Body must be a JSON object" }, 400);

  const built = buildProductFields(body, true);
  if ("error" in built) return json(request, { error: built.error }, 400);

  const db = getDb();
  if (Object.keys(built.fields).length > 0) {
    await db
      .update(products)
      .set({ ...built.fields, updated_at: new Date().toISOString() })
      .where(eq(products.id, id));
  }

  if ("images" in body) {
    const err = await replaceImages(id, body.images);
    if (err) return json(request, { error: err }, 400);
  }
  if ("variations" in body) {
    const err = await replaceVariations(id, body.variations);
    if (err) return json(request, { error: err }, 400);
  }

  const row = await fetchProduct(id);
  if (row && row.type !== "variable" && "stock" in built.fields && row.stock != null) {
    await notifyPosOfStockEdit(row.id, row.stock);
  }

  const [data] = await assemble(row ? [row] : [], false);
  return json(request, { data });
}

// Coerce a partial patch for one variation row. Separate from
// buildProductFields/replaceVariations -- this only ever touches the one
// named variation, so it can't accidentally drop sibling variations the way
// sending a partial `variations[]` array to the whole-product PATCH would
// (replaceVariations deletes any existing row whose id isn't present).
const VARIATION_FIELDS: Record<string, FieldSpec2> = {
  weight: { kind: "string", nullable: false },
  price: { kind: "number", nullable: false },
  sale_price: { kind: "number", nullable: true },
  stock: { kind: "int", nullable: true },
  pcs: { kind: "int", nullable: true },
  image_url: { kind: "string", nullable: true },
};
type FieldSpec2 = { kind: "string" | "number" | "int"; nullable: boolean };

function coerceVariationField(key: string, value: unknown, spec: FieldSpec2): unknown {
  if (value === null) {
    if (spec.nullable) return null;
    throw new Error(`\`${key}\` cannot be null`);
  }
  if (spec.kind === "string") {
    if (typeof value !== "string") throw new Error(`\`${key}\` must be a string`);
    return value;
  }
  const n = toNum(value);
  if (n === undefined) throw new Error(`\`${key}\` must be a number`);
  return spec.kind === "int" ? Math.trunc(n) : n;
}

function buildVariationFields(body: Record<string, unknown>): FieldResult {
  const fields: Record<string, unknown> = {};
  try {
    for (const [key, spec] of Object.entries(VARIATION_FIELDS)) {
      if (!(key in body)) continue;
      fields[key] = coerceVariationField(key, body[key], spec);
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Invalid field" };
  }
  if ("weight" in fields && (fields.weight as string).trim() === "") {
    return { error: "weight cannot be empty" };
  }
  return { fields };
}

// PATCH /api/v1/products/:productId/variations/:variationId -- the one write
// path for a single size/flavor row. The whole-product PATCH's `variations[]`
// only works as a full replace (see replaceVariations); this is the safe way
// for a caller (POS) to change just one variation's price/stock.
async function handleVariationPatch(
  request: Request,
  productId: string,
  variationId: string,
): Promise<Response> {
  const db = getDb();
  const [variation] = await db
    .select()
    .from(product_variations)
    .where(
      and(eq(product_variations.id, variationId), eq(product_variations.product_id, productId)),
    );
  if (!variation) return json(request, { error: "Variation not found on this product" }, 404);

  const body = await readJsonBody(request);
  if (!body) return json(request, { error: "Body must be a JSON object" }, 400);

  const built = buildVariationFields(body);
  if ("error" in built) return json(request, { error: built.error }, 400);
  if (Object.keys(built.fields).length === 0) {
    return json(request, { error: "No writable fields in body" }, 422);
  }

  await db
    .update(product_variations)
    .set(built.fields)
    .where(eq(product_variations.id, variationId));
  await db
    .update(products)
    .set({ updated_at: new Date().toISOString() })
    .where(eq(products.id, productId));

  const row = await fetchProduct(productId);
  const [data] = await assemble(row ? [row] : [], false);
  return json(request, { data });
}

// DELETE /api/v1/products/:productId/variations/:variationId -- remove one
// size/flavor row, leaving the parent product and its other variations in
// place. (Deleting the whole product is DELETE /api/v1/products/:id.)
async function handleVariationDelete(
  request: Request,
  productId: string,
  variationId: string,
): Promise<Response> {
  const db = getDb();
  const [variation] = await db
    .select()
    .from(product_variations)
    .where(
      and(eq(product_variations.id, variationId), eq(product_variations.product_id, productId)),
    );
  if (!variation) return json(request, { error: "Variation not found on this product" }, 404);

  await db.delete(product_variations).where(eq(product_variations.id, variationId));
  await db
    .update(products)
    .set({ updated_at: new Date().toISOString() })
    .where(eq(products.id, productId));

  return json(request, { data: { id: variationId, deleted: true } });
}

async function handleDelete(request: Request, id: string): Promise<Response> {
  if (!isUuid(id)) return json(request, { error: "DELETE requires a product id (UUID)" }, 400);
  const db = getDb();
  await db.delete(product_variations).where(eq(product_variations.product_id, id));
  await db.delete(product_images).where(eq(product_images.product_id, id));
  const deleted = await db
    .delete(products)
    .where(eq(products.id, id))
    .returning({ id: products.id });
  if (deleted.length === 0) return json(request, { error: "Not found" }, 404);
  return json(request, { data: { id, deleted: true } });
}

// Returns null when the path isn't a public-API route (so the caller can fall
// through to normal app routing).
export async function handlePublicApi(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/v1/")) return null;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  const { PUBLIC_API_KEY: readKey, PUBLIC_API_WRITE_KEY: writeKey } = apiEnv();
  if (!readKey && !writeKey) {
    return json(request, { error: "API not configured" }, 503);
  }

  const level = authLevel(request);
  if (level === "none") return json(request, { error: "Unauthorized" }, 401);

  const isAddonCollection = url.pathname === "/api/v1/addons";
  const addonIdMatch = url.pathname.match(/^\/api\/v1\/addons\/([^/]+)$/);
  if (isAddonCollection || addonIdMatch) {
    const isAddonWrite = ["POST", "PATCH", "DELETE"].includes(request.method);
    if (isAddonWrite && level !== "write") {
      return json(request, { error: "Write access required" }, 403);
    }
    if (isAddonCollection && !["GET", "POST"].includes(request.method)) {
      return json(request, { error: "Method not allowed" }, 405);
    }
    if (addonIdMatch && !["GET", "PATCH", "DELETE"].includes(request.method)) {
      return json(request, { error: "Method not allowed" }, 405);
    }
    try {
      if (isAddonCollection && request.method === "GET")
        return await handleAddonList(request, url, level);
      if (isAddonCollection && request.method === "POST") return await handleAddonCreate(request);
      const addonId = decodeURIComponent(addonIdMatch![1]);
      if (request.method === "PATCH") return await handleAddonPatch(request, addonId);
      if (request.method === "DELETE") return await handleAddonDelete(request, addonId);
      return await handleAddonGetOne(request, addonId, level);
    } catch (error) {
      console.error("public-api error", error);
      return json(request, { error: "Internal error" }, 500);
    }
  }

  const isCategoryCollection = url.pathname === "/api/v1/categories";
  const categoryIdMatch = url.pathname.match(/^\/api\/v1\/categories\/([^/]+)$/);
  if (isCategoryCollection || categoryIdMatch) {
    const isCategoryWrite = ["POST", "PATCH", "DELETE"].includes(request.method);
    if (isCategoryWrite && level !== "write") {
      return json(request, { error: "Write access required" }, 403);
    }
    if (isCategoryCollection && !["GET", "POST"].includes(request.method)) {
      return json(request, { error: "Method not allowed" }, 405);
    }
    if (categoryIdMatch && !["GET", "PATCH", "DELETE"].includes(request.method)) {
      return json(request, { error: "Method not allowed" }, 405);
    }
    try {
      if (isCategoryCollection && request.method === "GET")
        return await handleCategoryList(request, url);
      if (isCategoryCollection && request.method === "POST")
        return await handleCategoryCreate(request);
      const categoryId = decodeURIComponent(categoryIdMatch![1]);
      if (request.method === "PATCH") return await handleCategoryPatch(request, categoryId);
      if (request.method === "DELETE") return await handleCategoryDelete(request, categoryId);
      return await handleCategoryGetOne(request, categoryId);
    } catch (error) {
      console.error("public-api error", error);
      return json(request, { error: "Internal error" }, 500);
    }
  }

  const isCollection = url.pathname === "/api/v1/products";
  const idMatch = url.pathname.match(/^\/api\/v1\/products\/([^/]+)$/);
  const variationMatch = url.pathname.match(/^\/api\/v1\/products\/([^/]+)\/variations\/([^/]+)$/);
  if (!isCollection && !idMatch && !variationMatch)
    return json(request, { error: "Not found" }, 404);

  const isWrite = ["POST", "PATCH", "DELETE"].includes(request.method);
  if (isWrite && level !== "write") {
    return json(request, { error: "Write access required" }, 403);
  }

  try {
    if (isCollection && request.method === "GET") return await handleList(request, url, level);
    if (isCollection && request.method === "POST") return await handleCreate(request);
    if (variationMatch && request.method === "PATCH")
      return await handleVariationPatch(
        request,
        decodeURIComponent(variationMatch[1]),
        decodeURIComponent(variationMatch[2]),
      );
    if (variationMatch && request.method === "DELETE")
      return await handleVariationDelete(
        request,
        decodeURIComponent(variationMatch[1]),
        decodeURIComponent(variationMatch[2]),
      );
    if (idMatch && request.method === "GET")
      return await handleGetOne(request, decodeURIComponent(idMatch[1]), level);
    if (idMatch && request.method === "PATCH")
      return await handlePatch(request, decodeURIComponent(idMatch[1]));
    if (idMatch && request.method === "DELETE")
      return await handleDelete(request, decodeURIComponent(idMatch[1]));
    return json(request, { error: "Method not allowed" }, 405);
  } catch (error) {
    console.error("public-api error", error);
    return json(request, { error: "Internal error" }, 500);
  }
}
