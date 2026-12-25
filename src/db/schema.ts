import { sqliteTable, text, integer, real, blob, primaryKey } from "drizzle-orm/sqlite-core";

const uuid = () => crypto.randomUUID();
const nowIso = () => new Date().toISOString();

// ---------- Application tables ----------
// Column names are snake_case to match the frontend types in src/lib/types.ts,
// so query results can flow straight to the UI without remapping.

export const categories = sqliteTable("categories", {
  id: text("id").primaryKey().$defaultFn(uuid),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  image_url: text("image_url"),
  // Self-reference for parent/child hierarchy; null = top-level category.
  parent_id: text("parent_id"),
  // Scoped to siblings (same parent_id), drag-reordered from /admin/categories.
  sort_order: integer("sort_order").notNull().default(0),
  // Hidden from the shop and the POS sales screen, along with its subcategories
  // and their products (see lib/hidden-categories.ts).
  hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// Storefront marketing taxonomy (Wagyu & Meats, Seafood & Sashimi, etc.).
// Separate from `categories`, which stays as the internal/back-office
// classification used by /shop's filter sidebar. Whether/where a collection
// shows up in the mega-menu is decided by `nav_links` below, not by this table.
export const collections = sqliteTable("collections", {
  id: text("id").primaryKey().$defaultFn(uuid),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  sub_label: text("sub_label"),
  description: text("description"),
  image_url: text("image_url"),
  sort_order: integer("sort_order").notNull().default(0),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// Top-level mega-menu buttons (All Products, Wagyu & Meats, Promotions, ...),
// fully admin-managed from /admin/main-navigator.
export const nav_items = sqliteTable("nav_items", {
  id: text("id").primaryKey().$defaultFn(uuid),
  label: text("label").notNull(),
  // "mega" = dropdown built from nav_sections; "link" = plain link (direct_url).
  type: text("type").notNull().default("mega"),
  direct_url: text("direct_url"),
  // Highlight styling (e.g. gold "Promotions" button).
  accent: integer("accent", { mode: "boolean" }).notNull().default(false),
  sort_order: integer("sort_order").notNull().default(0),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// A column inside a mega-menu dropdown. A section with no links and an
// image_url renders as a visual promo card instead of a link list.
export const nav_sections = sqliteTable("nav_sections", {
  id: text("id").primaryKey().$defaultFn(uuid),
  nav_item_id: text("nav_item_id")
    .notNull()
    .references(() => nav_items.id, { onDelete: "cascade" }),
  // null = flat list, no column heading (e.g. Shop by Occasion).
  title: text("title"),
  image_url: text("image_url"),
  cta_label: text("cta_label"),
  cta_link: text("cta_link"),
  sort_order: integer("sort_order").notNull().default(0),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// A single link inside a section — either an existing collection (resolves to
// /collections/$slug) or a custom URL (e.g. the Sora Sake sister-site link).
export const nav_links = sqliteTable("nav_links", {
  id: text("id").primaryKey().$defaultFn(uuid),
  nav_section_id: text("nav_section_id")
    .notNull()
    .references(() => nav_sections.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  sub_label: text("sub_label"),
  collection_id: text("collection_id").references(() => collections.id, { onDelete: "set null" }),
  // Used when collection_id is null.
  custom_url: text("custom_url"),
  sort_order: integer("sort_order").notNull().default(0),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// Many-to-many: a product can belong to several collections at once (e.g. a
// Wagyu cut under both "By Cut & Preparation Style" and a "Shop by Occasion" set).
export const product_collections = sqliteTable("product_collections", {
  id: text("id").primaryKey().$defaultFn(uuid),
  product_id: text("product_id")
    .notNull()
    .references(() => products.id, { onDelete: "cascade" }),
  collection_id: text("collection_id")
    .notNull()
    .references(() => collections.id, { onDelete: "cascade" }),
  sort_order: integer("sort_order").notNull().default(0),
});

// Add-ons: a small separate catalog (rice, sauce, ikura, ...) that is never
// shown in the shop grid/search/sitemap and can never be bought on its own —
// only attached to a real product's order via the picker on its product page.
export const addons = sqliteTable("addons", {
  id: text("id").primaryKey().$defaultFn(uuid),
  title: text("title").notNull(),
  description: text("description"),
  price: real("price").notNull().default(0),
  image_url: text("image_url"),
  // null = stock untracked (always available); a number = tracked count (0 = out of stock).
  stock: integer("stock"),
  status: text("status").notNull().default("published"),
  sort_order: integer("sort_order").notNull().default(0),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// A named group of addons (e.g. "Rice & Sauce") that gets attached to products
// as a unit instead of picking individual addons per product every time.
export const addon_collections = sqliteTable("addon_collections", {
  id: text("id").primaryKey().$defaultFn(uuid),
  title: text("title").notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  sort_order: integer("sort_order").notNull().default(0),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// Many-to-many: which addons belong to an addon collection.
export const addon_collection_items = sqliteTable("addon_collection_items", {
  id: text("id").primaryKey().$defaultFn(uuid),
  addon_collection_id: text("addon_collection_id")
    .notNull()
    .references(() => addon_collections.id, { onDelete: "cascade" }),
  addon_id: text("addon_id")
    .notNull()
    .references(() => addons.id, { onDelete: "cascade" }),
  sort_order: integer("sort_order").notNull().default(0),
});

// Many-to-many: which addon collections are offered on a product's page.
// Mirrors product_collections above, one table over.
export const product_addon_collections = sqliteTable("product_addon_collections", {
  id: text("id").primaryKey().$defaultFn(uuid),
  product_id: text("product_id")
    .notNull()
    .references(() => products.id, { onDelete: "cascade" }),
  addon_collection_id: text("addon_collection_id")
    .notNull()
    .references(() => addon_collections.id, { onDelete: "cascade" }),
  sort_order: integer("sort_order").notNull().default(0),
});

export const hero_slides = sqliteTable("hero_slides", {
  id: text("id").primaryKey().$defaultFn(uuid),
  eyebrow: text("eyebrow"),
  title_top: text("title_top"),
  title_accent: text("title_accent"),
  title_bottom: text("title_bottom"),
  body: text("body"),
  image_url: text("image_url"),
  image_url_mobile: text("image_url_mobile"),
  cta_label: text("cta_label"),
  cta_link: text("cta_link").notNull().default("/shop"),
  sort_order: integer("sort_order").notNull().default(0),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// Marketing campaigns / offers. A product points at one promotion; while the
// promotion is active and within its date window, the product is featured in
// that offer's storefront section and (if a discount is set) sells at a
// discount. Dates are ISO YYYY-MM-DD; null bound = open-ended on that side.
export const promotions = sqliteTable("promotions", {
  id: text("id").primaryKey().$defaultFn(uuid),
  name: text("name").notNull(),
  // "limited" | "seasonal" | "special" — drives the badge label/styling.
  kind: text("kind").notNull().default("special"),
  description: text("description"),
  // "percent" | "fixed" — mirrors promo_codes. Picks which of the two columns below applies.
  discount_type: text("discount_type").notNull().default("percent"),
  // Percent off assigned products while live, when discount_type = "percent". Null/0 = featured grouping only.
  discount_pct: real("discount_pct"),
  // Dollar amount off assigned products while live, when discount_type = "fixed".
  discount_amount: real("discount_amount"),
  starts_at: text("starts_at"),
  ends_at: text("ends_at"),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  sort_order: integer("sort_order").notNull().default(0),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

export const products = sqliteTable("products", {
  id: text("id").primaryKey().$defaultFn(uuid),
  // Human-readable reference shown in the admin/invoice, e.g. "BPF000001".
  // Independent of id (the real POS-linked key) -- display-only, sequential.
  product_code: text("product_code").unique(),
  title: text("title").notNull(),
  description: text("description"),
  price: real("price").notNull().default(0),
  sale_price: real("sale_price"),
  category_id: text("category_id").references(() => categories.id, { onDelete: "set null" }),
  // null = stock untracked (always available); a number = tracked count (0 = out of stock).
  stock: integer("stock"),
  status: text("status").notNull().default("published"),
  image_url: text("image_url"),
  // Landscape (1200x630) letterboxed version of image_url, auto-generated at
  // save time in the admin — used for og:image/social link previews instead
  // of the square storefront photo, which Facebook's card crops awkwardly.
  social_image_url: text("social_image_url"),
  badge: text("badge"),
  rating: real("rating").default(4.5),
  weight: text("weight"),
  // Pieces per box/package, when the product is sold by count. Null = N/A.
  pcs: integer("pcs"),
  // "simple" | "variable". A variable product is a container: its own price and
  // stock are ignored and the purchasable options live in product_variations.
  type: text("type").notNull().default("simple"),
  // Manual display order (admin drag-to-reorder). Lower = earlier. Ties break by created_at.
  sort_order: integer("sort_order").notNull().default(0),
  // Shown in the homepage "Featured" section when true. Admin-set, not inferred from title/category.
  featured: integer("featured", { mode: "boolean" }).notNull().default(false),
  // Purchasable ahead of availability. Independent of stock — admin-set, not inferred from stock = 0.
  pre_order: integer("pre_order", { mode: "boolean" }).notNull().default(false),
  // Optional marketing offer this product belongs to. Cleared if the promotion is deleted.
  promotion_id: text("promotion_id").references(() => promotions.id, { onDelete: "set null" }),
  // Optional YouTube link shown as an autoplaying clip in the product gallery.
  video_url: text("video_url"),
  // Product page views, incremented once per real visit (see incrementProductView) --
  // the same trigger point as the Meta Pixel/CAPI ViewContent event in product.$id.tsx,
  // so this count and Meta's ViewContent count represent the same real visits.
  view_count: integer("view_count").notNull().default(0),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
  updated_at: text("updated_at").notNull().$defaultFn(nowIso),
});

// Extra gallery photos shown under the main image on the product page. The
// cover image stays on products.image_url; these are the additional angles.
export const product_images = sqliteTable("product_images", {
  id: text("id").primaryKey().$defaultFn(uuid),
  product_id: text("product_id")
    .notNull()
    .references(() => products.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  sort_order: integer("sort_order").notNull().default(0),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

export const product_variations = sqliteTable("product_variations", {
  id: text("id").primaryKey().$defaultFn(uuid),
  product_id: text("product_id")
    .notNull()
    .references(() => products.id, { onDelete: "cascade" }),
  // Variation label — the weight, e.g. "250g", "1kg".
  weight: text("weight").notNull(),
  price: real("price").notNull().default(0),
  sale_price: real("sale_price"),
  // Optional per-variation photo (sizes often look visibly different, e.g. a
  // 1.8L vs 720ml bottle). Null = fall back to the parent product's image_url.
  image_url: text("image_url"),
  // null = stock untracked (always available); a number = tracked count (0 = out of stock).
  stock: integer("stock"),
  // Pieces per box for this weight, when sold by count. Null = N/A.
  pcs: integer("pcs"),
  sort_order: integer("sort_order").notNull().default(0),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// Checkout discount codes (managed under Marketing). A code is either a percent
// or a fixed-amount discount, toggled on/off via `active`.
export const promo_codes = sqliteTable("promo_codes", {
  id: text("id").primaryKey().$defaultFn(uuid),
  code: text("code").notNull().unique(),
  // "percent" | "fixed"
  type: text("type").notNull().default("percent"),
  value: real("value").notNull().default(0),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

export const media = sqliteTable("media", {
  id: text("id").primaryKey().$defaultFn(uuid),
  key: text("key").notNull().unique(),
  url: text("url").notNull(),
  filename: text("filename").notNull(),
  content_type: text("content_type"),
  size: integer("size").notNull().default(0),
  // Image bytes live in D1 (no R2). Kept nullable so the column adds cleanly via ALTER.
  data: blob("data", { mode: "buffer" }),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// Scheduled social-media posts, managed from /admin/social-posts. The hourly
// cron trigger (src/server.ts `scheduled`) publishes due rows: Claude writes
// per-platform captions from the brief, then each selected platform is posted
// via src/lib/social/. JSON-in-text columns keep the row shape simple in SQLite.
export const social_posts = sqliteTable("social_posts", {
  id: text("id").primaryKey().$defaultFn(uuid),
  // The post is always tied to a real catalog product — topic/brief are
  // auto-filled from it (title/description/price) at schedule time, not
  // typed by hand. Null if the product was later deleted.
  product_id: text("product_id").references(() => products.id, { onDelete: "set null" }),
  topic: text("topic").notNull(),
  // Auto-filled from the product's description + price; admin may add notes.
  brief: text("brief"),
  image_urls: text("image_urls").notNull().default("[]"), // JSON string[]
  platforms: text("platforms").notNull().default("[]"), // JSON subset of facebook|instagram|telegram|tiktok|threads
  scheduled_at: text("scheduled_at").notNull(), // ISO datetime (UTC)
  status: text("status").notNull().default("scheduled"), // scheduled | published | failed
  captions: text("captions"), // JSON per-platform captions, filled at publish time
  results: text("results"), // JSON per-platform outcome, filled at publish time
  published_at: text("published_at"),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

export const orders = sqliteTable("orders", {
  id: text("id").primaryKey().$defaultFn(uuid),
  // Nullable: guest checkout creates orders with no associated account.
  user_id: text("user_id"),
  // Customer contact + delivery captured at checkout. Nullable so the columns
  // add cleanly via ALTER to pre-existing rows.
  customer_name: text("customer_name"),
  customer_email: text("customer_email"),
  customer_phone: text("customer_phone"),
  location_lat: real("location_lat"),
  location_lng: real("location_lng"),
  address: text("address"),
  city: text("city"),
  postal_code: text("postal_code"),
  // JSON array of line items, stored as text (parsed/stringified in the app layer).
  items: text("items").notNull().default("[]"),
  status: text("status").notNull().default("pending"),
  // Courier tracking link (e.g. a Grab delivery URL), set by staff when shipping.
  tracking_url: text("tracking_url"),
  // Promo code applied at checkout and the dollar amount it took off, if any.
  promo_code: text("promo_code"),
  discount: real("discount").notNull().default(0),
  // Optional customer-chosen delivery/pre-order time (datetime-local string). Null = ASAP.
  scheduled_at: text("scheduled_at"),
  // "delivery" | "pickup" (customer collects in-store — no delivery fee, no address needed).
  delivery_method: text("delivery_method").notNull().default("delivery"),
  // Optional free-text note the customer left at checkout (e.g. delivery instructions).
  note: text("note"),
  // "cod" (cash on delivery) | "khqr" (pay online via the KHQR gateway).
  payment_method: text("payment_method").notNull().default("cod"),
  // "unpaid" | "paid". COD orders stay unpaid until delivery; KHQR orders flip to
  // paid only once the gateway confirms (webhook), which is when the store is notified.
  payment_status: text("payment_status").notNull().default("unpaid"),
  // Gateway transaction reference, used to match a payment callback to its order.
  payment_ref: text("payment_ref"),
  // The generated KHQR string itself. Cached and re-served as-is on every /pay
  // load instead of regenerating — a fresh Bakong QR has a new expiration
  // baked in, which changes its content-hash (payment_ref), which would
  // silently orphan a QR the customer already scanned/paid against.
  payment_qr: text("payment_qr"),
  // When the cached payment_qr above stops being valid — once past, /pay
  // regenerates a fresh charge instead of re-serving the expired one.
  payment_qr_expires_at: text("payment_qr_expires_at"),
  paid_at: text("paid_at"),
  total: real("total").notNull(),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

// Saved delivery addresses for logged-in customers (address book), so repeat
// buyers don't re-type at checkout. Fields mirror the delivery block captured on
// orders. Every row belongs to a user — guests never create these. Exactly one
// address per user is the default (invariant maintained in src/data/addresses.ts).
export const addresses = sqliteTable("addresses", {
  id: text("id").primaryKey().$defaultFn(uuid),
  user_id: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  // Optional short name for the address, e.g. "Home", "Office".
  label: text("label"),
  recipient_name: text("recipient_name"),
  phone: text("phone"),
  address: text("address").notNull(),
  city: text("city"),
  location_lat: real("location_lat"),
  location_lng: real("location_lng"),
  is_default: integer("is_default", { mode: "boolean" }).notNull().default(false),
  created_at: text("created_at").notNull().$defaultFn(nowIso),
});

export const store_settings = sqliteTable("store_settings", {
  id: text("id").primaryKey().$defaultFn(uuid),
  banner_text: text("banner_text"),
  global_discount_pct: real("global_discount_pct").default(0),
  free_shipping_threshold: real("free_shipping_threshold").default(30),
  updated_at: text("updated_at").notNull().$defaultFn(nowIso),
});

// Social auto-posting credentials, self-service from /admin/social-connections
// (admin-only) instead of a developer running `wrangler secret put`. Fixed
// singleton id so the admin page can always upsert without a prior read.
export const social_connections = sqliteTable("social_connections", {
  id: text("id").primaryKey().default("default"),
  fb_page_id: text("fb_page_id"),
  fb_page_access_token: text("fb_page_access_token"),
  ig_user_id: text("ig_user_id"),
  telegram_bot_token: text("telegram_bot_token"),
  telegram_channel_id: text("telegram_channel_id"),
  tiktok_access_token: text("tiktok_access_token"),
  // Threads (Meta) has its own Graph API (graph.threads.net) and its own OAuth
  // token — it does NOT reuse fb_page_access_token, even though it's a Meta
  // product like Facebook/Instagram.
  threads_user_id: text("threads_user_id"),
  threads_access_token: text("threads_access_token"),
  // "SELF_ONLY" until the TikTok app passes Content Posting API audit.
  tiktok_privacy: text("tiktok_privacy").notNull().default("SELF_ONLY"),
  updated_at: text("updated_at").notNull().$defaultFn(nowIso),
});

// All user-facing UI wording, editable from /admin/translations instead of
// hardcoded in src/lib/i18n.tsx. `locale` is normally "en" | "km" | "ja", but
// two sentinel locales reuse this same table for related site-wide config
// rather than adding separate tables:
//   "_default"  key "locale"           -> the storefront's default language
//   "_accept_km"/"_accept_ja"  key <i18n key> -> value "1" means this key is
//     intentionally left the same as English (not a missing translation).
export const translations = sqliteTable(
  "translations",
  {
    locale: text("locale").notNull(),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updated_at: text("updated_at").notNull().$defaultFn(nowIso),
  },
  (table) => [primaryKey({ columns: [table.locale, table.key] })],
);

// ---------- better-auth tables ----------
// Shapes follow better-auth's drizzle (sqlite) conventions, including the
// `admin` plugin fields (user.role/banned/..., session.impersonatedBy).

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  phone: text("phone"),
  role: text("role"),
  banned: integer("banned", { mode: "boolean" }),
  banReason: text("ban_reason"),
  banExpires: integer("ban_expires", { mode: "timestamp" }),
  // Set once a user has completed TOTP two-factor setup (better-auth twoFactor
  // plugin). When true, sign-in requires an authenticator code.
  twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" }),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

// Rate-limit counters for better-auth's database-backed limiter. Property names
// (key/count/lastRequest) must match better-auth's model fields; rows are
// keyed per client IP + path and auto-pruned by better-auth once stale.
export const rateLimit = sqliteTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").unique(),
  count: integer("count"),
  lastRequest: integer("last_request"),
});

// Fixed-window rate limiting for public server functions that sit outside
// better-auth's own limiter above (checkout, promo-code lookups — anything
// unauthenticated and abuse-able). See src/lib/rate-limit.ts.
export const app_rate_limit = sqliteTable("app_rate_limit", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  window_start: integer("window_start").notNull(),
});

// Durable record of sensitive admin actions (database restore, role changes,
// bans, deletes) — mirrored to the central cross-site security dashboard via
// src/lib/audit.ts. Nothing wrote to this before; the destructive endpoints
// had zero audit trail.
export const adminAuditLog = sqliteTable("admin_audit_log", {
  id: text("id").primaryKey(),
  userId: text("user_id"),
  userEmail: text("user_email"),
  role: text("role"),
  type: text("type").notNull().default("action"),
  action: text("action"),
  detail: text("detail"),
  ipAddress: text("ip_address"),
  city: text("city"),
  country: text("country"),
  createdAt: integer("created_at"),
});

// TOTP secret + backup codes for the better-auth twoFactor plugin. One row per
// user with 2FA enabled. Secret/backupCodes are never returned to the client.
export const twoFactor = sqliteTable("two_factor", {
  id: text("id").primaryKey(),
  secret: text("secret").notNull(),
  backupCodes: text("backup_codes").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  verified: integer("verified", { mode: "boolean" }),
  failedVerificationCount: integer("failed_verification_count"),
  lockedUntil: integer("locked_until", { mode: "timestamp" }),
});

export const session = sqliteTable("session", {
  id: text("id").primaryKey(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  impersonatedBy: text("impersonated_by"),
});

export const account = sqliteTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp" }),
  refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp" }),
  scope: text("scope"),
  password: text("password"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
});
