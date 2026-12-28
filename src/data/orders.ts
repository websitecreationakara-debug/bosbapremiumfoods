import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { count, desc, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import {
  orders,
  products,
  product_variations,
  addons,
  promotions,
  promo_codes,
  store_settings,
  user as userTable,
} from "@/db/schema";
import { applyPromo } from "@/lib/promotions";
import { promoCodeDiscount } from "@/lib/promo-code";
import { notifyNewOrder, notifyOrderShipped } from "@/lib/notify";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import {
  notifyPosOfOrder,
  notifyPosOfOrderStatus,
  notifyPosOfStockEdit,
  notifyPosOfVariationEdit,
} from "@/lib/pos-sync";
import { getSessionUser, requireOrderViewer, requireStaff, requireUser } from "./_auth";
import { validateCheckoutCustomer } from "@/lib/customer-validation";
import { deriveFbc } from "./meta-capi";
import { withoutHiddenCategories } from "@/db/hidden-categories";

type OrderItem = { id: string; title: string; qty: number; price: number };

// listOrders decorates each stored line item with the product's thumbnail and
// canonical product id (variation lines resolve to their parent product), so
// the admin table can show a clickable image without denormalizing images
// into the order JSON.
type OrderItemWithImage = OrderItem & { product_id: string; image_url: string | null };

// Order line ids are either a simple product id or a product_variation id.
type CreateOrderInput = {
  items: { id: string; title: string; qty: number }[];
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  address: string;
  city: string;
  location_lat?: number | null;
  location_lng?: number | null;
  promo_code?: string | null;
  scheduled_at?: string | null;
  delivery_method?: string | null;
  payment_method?: string | null;
  note?: string | null;
};

// Flat-rate shipping below the free-delivery threshold (kept in sync with the
// store-front summary in checkout.tsx).
const SHIPPING_FEE = 2.5;

// scheduled_at is stored as a bare "YYYY-MM-DDTHH:mm" local wall-clock string
// (see schedMode/schedDate/schedTime in checkout.tsx) -- no timezone info,
// and every other place in this app that displays it (admin/orders.tsx,
// notify.ts's formatSchedule) treats it as literal Cambodia local time.
// Appending the fixed +07:00 offset (Cambodia has no DST) turns it into an
// unambiguous instant before handing it to POS, which would otherwise parse
// the bare string as UTC and silently shift it off by 7 hours.
function scheduledAtToIso(scheduledAt: string | null): string | null {
  if (!scheduledAt) return null;
  const d = new Date(`${scheduledAt}:00+07:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// ASAP delivery isn't offered after store close — mirrors the UI guard in
// checkout.tsx, re-checked here since a scripted request would skip it
// entirely. The Worker runtime clock is UTC regardless of visitor location,
// so convert to Cambodia's fixed +7h offset (no DST) before comparing.
const STORE_CLOSE_MINUTES = 21 * 60; // 9:00 PM, Cambodia time
function cambodiaMinutesNow(): number {
  const d = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

const parseItems = (row: typeof orders.$inferSelect) => ({
  ...row,
  items: JSON.parse(row.items || "[]") as OrderItem[],
});

// Alert the store (Telegram + email) that a confirmed order is ready to fulfil.
// Called immediately for COD, but deferred to the payment-confirmed path for
// KHQR so the store is never pinged for an order that was never paid.
async function notifyOrderPlaced(row: typeof orders.$inferSelect, items: OrderItem[]) {
  await notifyNewOrder({
    id: row.id,
    total: row.total,
    items,
    customer_name: row.customer_name,
    customer_email: row.customer_email,
    customer_phone: row.customer_phone,
    address: row.address,
    city: row.city,
    postal_code: row.postal_code,
    location_lat: row.location_lat,
    location_lng: row.location_lng,
    scheduled_at: row.scheduled_at,
    delivery_method: row.delivery_method,
    note: row.note,
  });
}

// Flip a KHQR order to paid and notify the store. Idempotent — a duplicate
// webhook (or the mock confirm firing twice) is a no-op. Server-only; called
// from the payment callback (src/start.ts) and the mock confirm (src/data/payments.ts).
export async function markOrderPaid(orderId: string, ref?: string | null) {
  const db = getDb();
  const [row] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!row) throw new Error("Order not found");
  if (row.payment_status === "paid") return { ok: true, alreadyPaid: true };

  await db
    .update(orders)
    .set({
      payment_status: "paid",
      paid_at: new Date().toISOString(),
      payment_ref: ref ?? row.payment_ref,
      // Awaiting-payment orders join the normal queue once paid.
      status: row.status === "awaiting_payment" ? "pending" : row.status,
    })
    .where(eq(orders.id, orderId));

  await notifyOrderPlaced(row, JSON.parse(row.items || "[]") as OrderItem[]);
  return { ok: true, alreadyPaid: false };
}

export const listOrders = createServerFn({ method: "GET" }).handler(async () => {
  await requireOrderViewer();
  const db = getDb();
  const rows = await db.select().from(orders).orderBy(desc(orders.created_at));
  const parsed = rows.map(parseItems);

  // Full catalog scans (small tables) rather than inArray over every item id
  // accumulated across all orders — D1 caps bound parameters per query.
  const [prods, vars] = await Promise.all([
    db.select({ id: products.id, image_url: products.image_url }).from(products),
    db
      .select({ id: product_variations.id, product_id: product_variations.product_id })
      .from(product_variations),
  ]);
  const imageByProduct = new Map(prods.map((p) => [p.id, p.image_url]));
  const parentByVariation = new Map(vars.map((v) => [v.id, v.product_id]));

  return parsed.map((o) => ({
    ...o,
    items: o.items.map((it): OrderItemWithImage => {
      const product_id = parentByVariation.get(it.id) ?? it.id;
      return { ...it, product_id, image_url: imageByProduct.get(product_id) ?? null };
    }),
  }));
});

export const createOrder = createServerFn({ method: "POST" })
  .inputValidator((d: CreateOrderInput) => {
    // The real guard against fake/gibberish contact info — never trust that
    // the client already checked this (a scripted request skips it entirely).
    const err = validateCheckoutCustomer({
      customer_name: d.customer_name,
      customer_phone: d.customer_phone,
      address: d.address,
      city: d.city,
      delivery_method: d.delivery_method,
    });
    if (err) throw new Error(err.message);
    const deliveryMethod = d.delivery_method === "pickup" ? "pickup" : "delivery";
    if (
      deliveryMethod === "delivery" &&
      !d.scheduled_at &&
      cambodiaMinutesNow() >= STORE_CLOSE_MINUTES
    ) {
      throw new Error("We're closed for ASAP delivery right now — please choose a pre-order time.");
    }
    return d;
  })
  .handler(async ({ data }) => {
    // Unauthenticated (guest checkout is allowed) and otherwise unthrottled —
    // without this, a script can spam order creation to spam notifications/
    // inventory or probe exact live stock counts via the error messages below.
    // 8 orders/10min per IP comfortably covers a real shopper retrying checkout.
    await enforceRateLimit(`order:${clientIp(getRequest())}`, 8, 10 * 60_000);

    // Guest checkout: a session is optional. Logged-in orders are stamped with
    // the user id; guest orders carry null and rely on the typed contact fields.
    const user = await getSessionUser();
    const db = getDb();

    const rawItems = Array.isArray(data.items) ? data.items : [];
    if (rawItems.length === 0) throw new Error("Your cart is empty");

    // SECURITY: never trust client-sent prices or totals. Re-price every line
    // from the DB (matching either a simple product or a variation id) and
    // recompute the total + shipping server-side.
    const ids = rawItems.map((i) => i.id).filter(Boolean);
    const [prodRows, varRows, addonRows, settingsRows] = await Promise.all([
      db
        .select({
          id: products.id,
          price: products.price,
          sale_price: products.sale_price,
          stock: products.stock,
          promotion_id: products.promotion_id,
          category_id: products.category_id,
        })
        .from(products)
        .where(inArray(products.id, ids)),
      db
        .select({
          id: product_variations.id,
          price: product_variations.price,
          sale_price: product_variations.sale_price,
          stock: product_variations.stock,
          product_id: product_variations.product_id,
        })
        .from(product_variations)
        .where(inArray(product_variations.id, ids)),
      // Addons: a separate, always-simple catalog (no promotion pricing, no
      // parent to resolve) — never valid as an order's only content, see the
      // addon-only guard below.
      db
        .select({ id: addons.id, price: addons.price, stock: addons.stock, status: addons.status })
        .from(addons)
        .where(inArray(addons.id, ids)),
      db.select().from(store_settings).limit(1),
    ]);

    // A variation's discount comes from its parent product's promotion, so fetch
    // those parents, then load every referenced promotion once.
    const parentIds = [...new Set(varRows.map((v) => v.product_id))];
    const parents = parentIds.length
      ? await db
          .select({
            id: products.id,
            promotion_id: products.promotion_id,
            category_id: products.category_id,
          })
          .from(products)
          .where(inArray(products.id, parentIds))
      : [];
    const promoIdByParent = new Map(parents.map((p) => [p.id, p.promotion_id]));
    const promoIds = [
      ...new Set(
        [...prodRows.map((p) => p.promotion_id), ...parents.map((p) => p.promotion_id)].filter(
          (id): id is string => !!id,
        ),
      ),
    ];
    const promoRows = promoIds.length
      ? await db.select().from(promotions).where(inArray(promotions.id, promoIds))
      : [];
    const promoById = new Map(promoRows.map((p) => [p.id, p]));
    const now = Date.now();

    // SECURITY: re-price from the DB and apply any live promotion discount here
    // — the server is the single source of truth for what the customer is
    // charged, regardless of what the client showed. applyPromo never raises the
    // price (an expired offer simply falls back to sale_price/price).
    const priceById = new Map<string, number>();
    const sellable = new Set(
      (await withoutHiddenCategories([...prodRows, ...parents])).map((p) => p.id),
    );
    for (const p of prodRows) {
      if (!sellable.has(p.id)) continue;
      const promo = p.promotion_id ? promoById.get(p.promotion_id) : undefined;
      priceById.set(p.id, applyPromo(p.sale_price ?? p.price, promo, now));
    }
    for (const v of varRows) {
      if (!sellable.has(v.product_id)) continue;
      const pid = promoIdByParent.get(v.product_id);
      const promo = pid ? promoById.get(pid) : undefined;
      priceById.set(v.id, applyPromo(v.sale_price ?? v.price, promo, now));
    }
    // Addons have no promotion of their own, and a draft one isn't orderable
    // (same as how a deleted product simply won't appear in prodRows).
    for (const a of addonRows) if (a.status === "published") priceById.set(a.id, a.price);

    const items: OrderItem[] = rawItems.map((i) => {
      const price = priceById.get(i.id);
      if (price == null) throw new Error("One or more items are no longer available");
      const qty = Math.floor(Number(i.qty));
      if (!Number.isFinite(qty) || qty < 1 || qty > 999) throw new Error("Invalid quantity");
      return { id: i.id, title: String(i.title ?? "").slice(0, 200), qty, price };
    });

    // An addon can never be the entire order — it only makes sense attached to
    // a real product/variation purchase. Structurally addons also never show up
    // in the shop grid/search, but this closes the direct-checkout path too.
    const addonIdSet = new Set(addonRows.filter((a) => a.status === "published").map((a) => a.id));
    if (items.every((i) => addonIdSet.has(i.id))) {
      throw new Error("Add a product to your cart before checking out with addons.");
    }

    // Inventory guard. null stock = untracked (always available); a number is a
    // tracked count. Block the order if any tracked line is short — checked
    // against the summed quantity per id, before anything is written.
    const stockById = new Map<string, number | null>();
    for (const p of prodRows) stockById.set(p.id, p.stock);
    for (const v of varRows) stockById.set(v.id, v.stock);
    for (const a of addonRows) stockById.set(a.id, a.stock);
    const neededById = new Map<string, number>();
    for (const i of items) neededById.set(i.id, (neededById.get(i.id) ?? 0) + i.qty);
    for (const [id, need] of neededById) {
      const stock = stockById.get(id);
      if (stock != null && need > stock) {
        const title = items.find((i) => i.id === id)?.title ?? "An item";
        throw new Error(
          stock <= 0 ? `${title} is out of stock.` : `Only ${stock} of "${title}" left in stock.`,
        );
      }
    }

    const subtotal = items.reduce((sum, i) => sum + i.price * i.qty, 0);

    // Apply a promo code if one was entered and is still active. Recomputed
    // server-side from the DB — the client's quoted discount is never trusted.
    let discount = 0;
    let appliedCode: string | null = null;
    const codeInput = data.promo_code?.trim().toUpperCase();
    if (codeInput) {
      const [pc] = await db.select().from(promo_codes).where(eq(promo_codes.code, codeInput));
      if (pc && pc.active) {
        discount = promoCodeDiscount(pc.type, pc.value, subtotal);
        if (discount > 0) appliedCode = pc.code;
      }
    }
    const discountedSubtotal = Math.max(0, Math.round((subtotal - discount) * 100) / 100);

    // Pickup skips delivery entirely — no fee regardless of order size.
    const deliveryMethod = data.delivery_method === "pickup" ? "pickup" : "delivery";
    const threshold = Number(settingsRows[0]?.free_shipping_threshold ?? 50);
    const shipping =
      deliveryMethod === "pickup" || discountedSubtotal >= threshold || discountedSubtotal === 0
        ? 0
        : SHIPPING_FEE;
    const total = Math.round((discountedSubtotal + shipping) * 100) / 100;

    // KHQR orders wait in "awaiting_payment" until the gateway confirms; COD
    // orders go straight into the fulfilment queue as "pending".
    const method = data.payment_method === "khqr" ? "khqr" : "cod";

    const [row] = await db
      .insert(orders)
      .values({
        user_id: user?.id ?? null,
        total,
        discount,
        promo_code: appliedCode,
        status: method === "khqr" ? "awaiting_payment" : "pending",
        payment_method: method,
        payment_status: "unpaid",
        items: JSON.stringify(items),
        customer_name: data.customer_name?.trim() || user?.name || null,
        customer_email: data.customer_email?.trim() || user?.email || null,
        customer_phone: data.customer_phone?.trim() || null,
        address: deliveryMethod === "pickup" ? null : data.address?.trim() || null,
        city: deliveryMethod === "pickup" ? null : data.city?.trim() || null,
        location_lat: deliveryMethod === "pickup" ? null : (data.location_lat ?? null),
        location_lng: deliveryMethod === "pickup" ? null : (data.location_lng ?? null),
        scheduled_at: data.scheduled_at?.trim() || null,
        delivery_method: deliveryMethod,
        note: data.note?.trim() || null,
      })
      .returning();

    // Keep the account's phone in sync with what the customer types at
    // checkout, so it ends up on the user record even without a profile edit.
    const phone = data.customer_phone?.trim();
    if (user?.id && phone) {
      await db.update(userTable).set({ phone }).where(eq(userTable.id, user.id));
    }

    // Deduct tracked inventory now that the order is committed. Untracked
    // (null) lines are skipped; counts are clamped at 0 as a belt-and-braces
    // guard even though the check above already prevents oversell.
    const productIdSet = new Set(prodRows.map((p) => p.id));
    await Promise.all(
      [...neededById].map(([id, need]) => {
        const stock = stockById.get(id);
        if (stock == null) return null;
        const next = Math.max(0, stock - need);
        if (addonIdSet.has(id))
          return db.update(addons).set({ stock: next }).where(eq(addons.id, id));
        return productIdSet.has(id)
          ? db.update(products).set({ stock: next }).where(eq(products.id, id))
          : db.update(product_variations).set({ stock: next }).where(eq(product_variations.id, id));
      }),
    );

    // Phase 8: give this order a matching order + invoice in POS too. This is
    // now the only path that pushes an online sale's stock to POS -- it used
    // to run alongside a separate "Phase 7" notifyPosOfSale nudge for every
    // tracked, non-addon line, which double-decremented POS's stock for
    // every linked product sold online (create_online_order's own deduct,
    // called below via notifyPosOfOrder, plus the Phase 7 nudge, both firing
    // for the same unit -- Phase 7's condition was a subset of Phase 8's, so
    // removing it changes nothing else about what gets sent to POS). Every
    // line (plain product or variant) can be
    // linked in POS here -- same as the stock-sync loop just above -- so all
    // of them go, not just top-level products. Addons go too, as plain lines
    // under their own id (POS links them that way, and creates any it doesn't
    // have yet), so they print on the invoice and count in its total.
    //
    // POS links a variable product's sizes under one shared siteProductId
    // (one product_site_link per size), so a variant line has to send the
    // *parent* product's id as siteProductId plus its own id as variationId
    // -- sending only the variation's own id (as this used to) never matches
    // any linked product there at all, silently dropping the line.
    const parentByVariation = new Map(varRows.map((v) => [v.id, v.product_id]));
    const posOrderItems = items.map((i) => {
      const parentId = parentByVariation.get(i.id);
      return parentId
        ? {
            siteProductId: parentId,
            quantity: i.qty,
            unitPrice: i.price,
            variationId: i.id,
            title: i.title,
          }
        : { siteProductId: i.id, quantity: i.qty, unitPrice: i.price, title: i.title };
    });
    if (posOrderItems.length > 0) {
      // Best-effort: a missing/malformed cookie header must never block the order
      // itself from reaching POS, so this is read defensively rather than thrown.
      let fbc: string | undefined;
      try {
        const request = getRequest();
        fbc = deriveFbc(request.headers.get("cookie") ?? "", request.url);
      } catch {
        fbc = undefined;
      }

      await notifyPosOfOrder({
        siteOrderId: row.id,
        items: posOrderItems,
        customerName: row.customer_name,
        customerPhone: row.customer_phone,
        customerEmail: row.customer_email,
        customerAddress: row.address,
        subtotal,
        discount,
        deliveryFee: shipping,
        total,
        paymentMethod: method === "khqr" ? "bank_qr" : "cash",
        deliveryAt: scheduledAtToIso(row.scheduled_at),
        fbc,
      });
    }

    // COD: notify the store now. KHQR: hold the notification until payment is
    // confirmed (markOrderPaid), so an unpaid online order never alerts the store.
    if (method === "cod") await notifyOrderPlaced(row, items);

    return { ok: true, id: row.id, total, payment_method: method };
  });

export const listMyOrders = createServerFn({ method: "GET" }).handler(async () => {
  const user = await requireUser();
  const rows = await getDb()
    .select()
    .from(orders)
    .where(eq(orders.user_id, user.id))
    .orderBy(desc(orders.created_at));
  return rows.map(parseItems);
});

export const countPendingOrders = createServerFn({ method: "GET" }).handler(async () => {
  await requireStaff();
  const [r] = await getDb().select({ n: count() }).from(orders).where(eq(orders.status, "pending"));
  return r?.n ?? 0;
});

// Shared by cancelling (direction=1, releases reserved stock back) and
// un-cancelling (direction=-1, re-reserves it) an order. Untracked (null-stock)
// lines are skipped and counts are clamped at 0, matching createOrder's own
// deduction guard. Missing rows (e.g. the product was since deleted) are
// naturally skipped since they just won't come back from the select.
async function adjustStockForOrderItems(
  db: ReturnType<typeof getDb>,
  items: OrderItem[],
  direction: 1 | -1,
) {
  const neededById = new Map<string, number>();
  for (const i of items) neededById.set(i.id, (neededById.get(i.id) ?? 0) + i.qty);
  if (neededById.size === 0) return;
  const ids = [...neededById.keys()];

  const [prodRows, varRows, addonRows] = await Promise.all([
    db.select().from(products).where(inArray(products.id, ids)),
    db.select().from(product_variations).where(inArray(product_variations.id, ids)),
    db.select().from(addons).where(inArray(addons.id, ids)),
  ]);

  await Promise.all([
    ...prodRows.map(async (p) => {
      if (p.stock == null) return;
      const next = Math.max(0, p.stock + direction * (neededById.get(p.id) ?? 0));
      await db.update(products).set({ stock: next }).where(eq(products.id, p.id));
      await notifyPosOfStockEdit(p.id, next);
    }),
    ...varRows.map(async (v) => {
      if (v.stock == null) return;
      const next = Math.max(0, v.stock + direction * (neededById.get(v.id) ?? 0));
      await db
        .update(product_variations)
        .set({ stock: next })
        .where(eq(product_variations.id, v.id));
      await notifyPosOfVariationEdit(v.product_id, v.id, { stock: next });
    }),
    // No stock push for addons (POS's /api/stock-sync hook back here can't
    // write them), so this is a plain DB-only adjustment.
    ...addonRows.map(async (a) => {
      if (a.stock == null) return;
      const next = Math.max(0, a.stock + direction * (neededById.get(a.id) ?? 0));
      await db.update(addons).set({ stock: next }).where(eq(addons.id, a.id));
    }),
  ]);
}

export const updateOrderStatus = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; status: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    const db = getDb();
    const [before] = await db.select().from(orders).where(eq(orders.id, data.id));
    if (!before) throw new Error("Order not found");
    await db.update(orders).set({ status: data.status }).where(eq(orders.id, data.id));

    // Cancelling releases the order's reserved inventory back to sellable stock;
    // un-cancelling (moving back out of "cancelled") re-reserves it. Guarded by
    // the actual before/after transition so repeated no-op status writes (e.g.
    // cancelling an already-cancelled order) can't double-adjust stock.
    const wasCancelled = before.status === "cancelled";
    const isCancelled = data.status === "cancelled";
    if (isCancelled !== wasCancelled) {
      const items = JSON.parse(before.items || "[]") as OrderItem[];
      await adjustStockForOrderItems(db, items, isCancelled ? 1 : -1);
    }

    // Phase 8: keep POS's copy of this order (if it has one -- see
    // notifyPosOfOrder) in step with whatever staff set it to here.
    if (data.status !== before.status) {
      await notifyPosOfOrderStatus(before.id, data.status);
    }

    // Notify on the transition into "shipped" — but only if a tracking link is
    // already set. Normally the link is added after shipping (the admin input
    // only appears once shipped), so the email is sent from updateOrderTracking
    // instead. This branch covers the rare case the link was set beforehand.
    if (data.status === "shipped" && before.status !== "shipped" && before.tracking_url) {
      await notifyOrderShipped({
        id: before.id,
        items: JSON.parse(before.items || "[]") as OrderItem[],
        total: before.total,
        customer_name: before.customer_name,
        customer_email: before.customer_email,
        tracking_url: before.tracking_url,
      });
    }
    return { ok: true };
  });

export const updateOrderTracking = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string; tracking_url: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    const db = getDb();
    const [before] = await db.select().from(orders).where(eq(orders.id, data.id));
    if (!before) throw new Error("Order not found");
    const url = data.tracking_url.trim() || null;
    await db.update(orders).set({ tracking_url: url }).where(eq(orders.id, data.id));

    // First time a link is added to an already-shipped order → notify the
    // customer with the track button. Editing an existing link won't re-send.
    if (url && before.status === "shipped" && !before.tracking_url) {
      await notifyOrderShipped({
        id: before.id,
        items: JSON.parse(before.items || "[]") as OrderItem[],
        total: before.total,
        customer_name: before.customer_name,
        customer_email: before.customer_email,
        tracking_url: url,
      });
    }
    return { ok: true };
  });

export const deleteOrder = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    const db = getDb();
    const [before] = await db.select().from(orders).where(eq(orders.id, data.id));
    if (!before) throw new Error("Order not found");

    // Deleting a still-active order releases its reserved stock, same as cancelling
    // one. Skip this for an already-cancelled order — its stock was already restored
    // when it was cancelled (see updateOrderStatus above), so restocking again here
    // would double-count it.
    if (before.status !== "cancelled") {
      const items = JSON.parse(before.items || "[]") as OrderItem[];
      await adjustStockForOrderItems(db, items, 1);
    }

    await db.delete(orders).where(eq(orders.id, data.id));
    return { ok: true };
  });

// Manual override for online orders — staff checks the receiving bank app
// themselves and confirms here. Same effect as automated confirmation
// (markOrderPaid): flips payment_status, stamps paid_at, notifies the store.
export const markOrderPaidByStaff = createServerFn({ method: "POST" })
  .inputValidator((d: { id: string }) => d)
  .handler(async ({ data }) => {
    await requireStaff();
    return markOrderPaid(data.id);
  });
