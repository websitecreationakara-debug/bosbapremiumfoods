import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  useAddons,
  useAddonCollections,
  useAddonCollectionItems,
  useProductAddonCollections,
} from "@/hooks/use-products";
import { useAuth } from "@/hooks/use-auth";
import { useCart, itemKey, lineKey } from "@/hooks/use-cart";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FreeDeliveryProgress } from "@/components/free-delivery-progress";
import { Minus, Plus, ImageIcon, Truck, ArrowRight, Download } from "lucide-react";
import type { Addon, Product } from "@/lib/types";

// Addons live in their own table/catalog (never the shop grid, never buyable
// on their own), but the cart only knows how to hold `{ product, variation,
// qty }` lines. Rather than widen the cart's type everywhere it's read
// (drawer, checkout, header count), an addon is added as a synthetic
// Product-shaped cart line — its own id/title/price/image carry straight
// through to checkout's order-item mapping unchanged, and `type: "addon"`
// keeps it self-describing for anyone reading cart state.
function addonToProduct(a: Addon): Product {
  return {
    id: a.id,
    product_code: null,
    title: a.title,
    description: a.description,
    price: a.price,
    sale_price: null,
    category_id: null,
    stock: a.stock,
    status: a.status,
    image_url: a.image_url,
    social_image_url: null,
    badge: null,
    rating: null,
    weight: null,
    pcs: null,
    type: "addon",
    sort_order: a.sort_order,
    featured: false,
    pre_order: false,
    promotion_id: null,
    video_url: null,
    view_count: 0,
    created_at: a.created_at,
    updated_at: a.created_at,
  };
}

// The stepper shows and changes how many are in the cart, so totals and the
// free-delivery bar follow every click.
function AddonRow({ addon }: { addon: Addon }) {
  const { items, add, setQty } = useCart();
  const key = lineKey(addon.id);
  const qty = items.find((i) => itemKey(i) === key)?.qty ?? 0;
  const soldOut = addon.stock === 0;

  return (
    <div className="flex items-center gap-3 py-1.5">
      {addon.image_url ? (
        // Nested in the add-on popup, so closing the photo returns to the list.
        <Dialog>
          <DialogTrigger asChild>
            <button
              type="button"
              className="size-14 md:size-20 rounded-2xl bg-muted overflow-hidden shrink-0 cursor-zoom-in"
              aria-label={`View ${addon.title} photo`}
            >
              <img
                src={addon.image_url}
                alt=""
                loading="lazy"
                className="w-full h-full object-cover"
              />
            </button>
          </DialogTrigger>
          <DialogContent
            aria-describedby={undefined}
            className="w-[calc(100%-2rem)] max-w-lg rounded-3xl p-5 sm:rounded-3xl"
          >
            <DialogHeader className="pr-8 text-left">
              <DialogTitle className="font-display text-lg">{addon.title}</DialogTitle>
            </DialogHeader>
            <img
              src={addon.image_url}
              alt={addon.title}
              className="max-h-[70vh] w-full rounded-2xl object-contain"
            />
          </DialogContent>
        </Dialog>
      ) : (
        <div className="size-14 md:size-20 rounded-2xl bg-muted shrink-0 grid place-items-center text-muted-foreground">
          <ImageIcon className="size-5" />
        </div>
      )}
      <div className="flex-1 min-w-0">
        <p className="font-medium text-sm leading-tight line-clamp-2">{addon.title}</p>
        <p className="text-xs text-muted-foreground mt-0.5">
          {soldOut ? "Out of stock" : `$${addon.price.toFixed(2)}`}
        </p>
      </div>
      {!soldOut && (
        <div className="flex items-center gap-1 border border-brand/50 rounded-full shrink-0">
          <button
            type="button"
            onClick={() => setQty(key, qty - 1)}
            disabled={qty === 0}
            className="size-7 grid place-items-center hover:bg-muted rounded-full disabled:opacity-40"
            aria-label={`Decrease ${addon.title} quantity`}
          >
            <Minus className="size-3" />
          </button>
          <span className="text-xs font-semibold w-5 text-center">{qty}</span>
          <button
            type="button"
            onClick={() => add(addonToProduct(addon), null, 1, { openDrawer: false })}
            disabled={addon.stock != null && qty >= addon.stock}
            className="size-7 grid place-items-center hover:bg-muted rounded-full disabled:opacity-40"
            aria-label={`Increase ${addon.title} quantity`}
          >
            <Plus className="size-3" />
          </button>
        </div>
      )}
    </div>
  );
}

// One add-on in the downloaded image. There is nothing to tap in a picture, so it
// is only the photo, name and price, with the photo as large as the column allows.
function AddonCard({ addon }: { addon: Addon }) {
  return (
    <div>
      {addon.image_url ? (
        <img
          src={addon.image_url}
          alt=""
          className="aspect-square w-full rounded-2xl bg-muted object-cover"
        />
      ) : (
        <div className="aspect-square w-full rounded-2xl bg-muted grid place-items-center text-muted-foreground">
          <ImageIcon className="size-6" />
        </div>
      )}
      <p className="mt-1.5 text-[13px] font-medium leading-tight">{addon.title}</p>
      <p className="mt-0.5 text-sm font-bold text-brand">
        {addon.stock === 0 ? "Out of stock" : `$${addon.price.toFixed(2)}`}
      </p>
    </div>
  );
}

// The add-on collections linked to the basket's products, titled and ordered as
// set up under Admin > Addons, each with its published add-ons. An add-on in
// several collections is listed once, under the first.
function useAddonGroups(productIds: string[]) {
  const { data: addonsList = [] } = useAddons();
  const { data: collections = [] } = useAddonCollections();
  const { data: members = [] } = useAddonCollectionItems();
  const { data: links = [] } = useProductAddonCollections();

  const linked = new Set(
    links.filter((l) => productIds.includes(l.product_id)).map((l) => l.addon_collection_id),
  );
  const listed = new Set<string>();
  return collections
    .filter((c) => c.active && linked.has(c.id))
    .map((c) => {
      const ids = new Set(
        members.filter((m) => m.addon_collection_id === c.id).map((m) => m.addon_id),
      );
      const addons = addonsList.filter(
        (a) => a.status === "published" && ids.has(a.id) && !listed.has(a.id),
      );
      addons.forEach((a) => listed.add(a.id));
      return { id: c.id, title: c.title, addons };
    })
    .filter((g) => g.addons.length > 0);
}

// Width of the downloaded image in CSS pixels; saved at 3x for phone screens.
const PHONE_WIDTH = 390;

// Saves the node it is attached to as a PNG. The node is only mounted while
// saving, so `render` must be true for `ref` to be set.
function useImageDownload(filename: string) {
  const ref = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);

  async function download() {
    setSaving(true);
    try {
      // Loaded on demand: only admins ever need it.
      const { domToPng } = await import("modern-screenshot");
      await new Promise((done) => requestAnimationFrame(done));
      const node = ref.current;
      if (!node) throw new Error("Nothing to capture");
      await Promise.all(Array.from(node.querySelectorAll("img"), (img) => img.decode()));
      const link = document.createElement("a");
      link.href = await domToPng(node, { scale: 3 });
      link.download = filename;
      link.click();
    } catch (error) {
      console.error(error);
      toast.error("Could not create the image. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return { ref, saving, download };
}

// Pops up when the customer lands on checkout, if anything in the basket has
// add-ons to offer. Once closed it stays closed unless they reopen it with the
// button this renders in place.
export function CheckoutAddonPopup({
  productIds,
  freeDelivery,
}: {
  productIds: string[];
  // Set only while the order is still short of free delivery.
  freeDelivery: { subtotal: number; threshold: number } | null;
}) {
  const groups = useAddonGroups(productIds);
  const [dismissed, setDismissed] = useState(false);
  const { isAdmin } = useAuth();
  const shot = useImageDownload("recommend-add-on.png");

  if (groups.length === 0) return null;

  return (
    <Dialog open={!dismissed} onOpenChange={(open) => setDismissed(!open)}>
      <DialogTrigger className="flex items-center gap-2 text-sm font-semibold hover:text-brand transition-colors">
        <Plus className="size-4" />
        Add more add-ons
      </DialogTrigger>
      {/* Bottom sheet on phones, centred card from `sm` up, three columns from `lg` up. */}
      <DialogContent className="flex max-h-[95dvh] flex-col gap-0 overflow-hidden p-0 top-auto bottom-0 translate-y-0 rounded-t-3xl sm:top-[50%] sm:bottom-auto sm:translate-y-[-50%] sm:w-[calc(100%-4rem)] sm:max-w-md md:max-w-xl lg:max-w-5xl xl:max-w-6xl sm:rounded-3xl border-brand/60">
        <DialogHeader className="flex-row items-center justify-between gap-3 space-y-0 text-left pl-5 pr-12 pt-4 pb-2">
          <div className="space-y-1.5">
            <DialogTitle className="font-display text-xl">Recommend Add-on</DialogTitle>
            <DialogDescription>Add extras to go with your order.</DialogDescription>
          </div>
          {isAdmin && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 rounded-full"
              onClick={shot.download}
              disabled={shot.saving}
            >
              <Download />
              {shot.saving ? "Preparing..." : "Download"}
            </Button>
          )}
        </DialogHeader>
        {freeDelivery && (
          <div className="mx-5 mb-2 flex items-center gap-3 rounded-2xl border border-brand/25 bg-brand/10 p-2">
            <div className="size-10 shrink-0 grid place-items-center rounded-full bg-brand text-brand-foreground">
              <Truck className="size-5" />
            </div>
            <div className="flex-1 min-w-0">
              <FreeDeliveryProgress {...freeDelivery} />
            </div>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-2">
          {groups.map((g) => (
            <section key={g.id}>
              <h3 className="sticky -top-px z-10 bg-background py-1.5 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                {g.title}
              </h3>
              {/* The last two selectors drop the lines under every item of the last row. */}
              <div className="divide-y divide-brand/25 lg:grid lg:grid-cols-3 lg:gap-x-6 lg:[&>*:nth-child(3n+1):nth-last-child(-n+3)]:border-b-0 lg:[&>*:nth-child(3n+1):nth-last-child(-n+3)~*]:border-b-0">
                {g.addons.map((a) => (
                  <AddonRow key={a.id} addon={a} />
                ))}
              </div>
            </section>
          ))}
        </div>
        <div className="border-t border-brand/25 px-5 py-3">
          <Button
            type="button"
            size="lg"
            className="h-10 w-full rounded-full text-base font-semibold"
            onClick={() => setDismissed(true)}
          >
            Continue to checkout
            <ArrowRight />
          </Button>
        </div>
        {shot.saving && (
          <div aria-hidden inert className="pointer-events-none fixed left-[-9999px] top-0">
            <div
              ref={shot.ref}
              className="bg-background text-foreground px-3 pt-5 pb-4"
              style={{ width: PHONE_WIDTH }}
            >
              <p className="font-display text-2xl font-bold leading-none tracking-tight">
                Recommend Add-on
              </p>
              <p className="mt-2 text-sm text-muted-foreground">
                Add extras to go with your order.
              </p>
              {groups.map((g) => (
                <section key={g.id} className="mt-4">
                  <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    {g.title}
                  </h3>
                  <div className="grid grid-cols-3 gap-x-2 gap-y-3">
                    {g.addons.map((a) => (
                      <AddonCard key={a.id} addon={a} />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
