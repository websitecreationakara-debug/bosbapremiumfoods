export type Product = {
  id: string;
  // Admin-facing reference code, e.g. "BPF000001" — independent of id.
  product_code: string | null;
  title: string;
  description: string | null;
  price: number;
  sale_price: number | null;
  category_id: string | null;
  stock: number | null;
  status: string;
  image_url: string | null;
  // Landscape letterboxed version of image_url for og:image/social previews.
  social_image_url: string | null;
  badge: string | null;
  rating: number | null;
  weight: string | null;
  pcs: number | null;
  type: string;
  sort_order: number;
  featured: boolean;
  pre_order: boolean;
  promotion_id: string | null;
  // Optional YouTube link shown as an autoplaying clip in the product gallery.
  video_url: string | null;
  // Product page views, incremented once per real visit (see incrementProductView).
  view_count: number;
  created_at: string;
  updated_at: string;
};

export type PromotionKind = "limited" | "seasonal" | "special";

export type Promotion = {
  id: string;
  name: string;
  kind: PromotionKind;
  description: string | null;
  discount_type: string;
  discount_pct: number | null;
  discount_amount: number | null;
  starts_at: string | null;
  ends_at: string | null;
  active: boolean;
  sort_order: number;
  created_at: string;
};

export type ProductImage = {
  id: string;
  product_id: string;
  url: string;
  sort_order: number;
  created_at: string;
};

export type ProductVariation = {
  id: string;
  product_id: string;
  weight: string;
  price: number;
  sale_price: number | null;
  stock: number | null;
  pcs: number | null;
  sort_order: number;
  image_url: string | null;
  created_at: string;
};

export type Category = {
  // Switched off in admin: not shown to customers or on the POS sales screen.
  hidden: boolean;
  id: string;
  name: string;
  slug: string;
  image_url: string | null;
  parent_id: string | null;
  sort_order: number;
  created_at: string;
};

export type Collection = {
  id: string;
  slug: string;
  title: string;
  sub_label: string | null;
  description: string | null;
  image_url: string | null;
  sort_order: number;
  active: boolean;
  created_at: string;
};

export type ProductCollection = {
  id: string;
  product_id: string;
  collection_id: string;
  sort_order: number;
};

export type Addon = {
  id: string;
  title: string;
  description: string | null;
  price: number;
  image_url: string | null;
  stock: number | null;
  status: string;
  sort_order: number;
  created_at: string;
};

export type AddonCollection = {
  id: string;
  title: string;
  active: boolean;
  sort_order: number;
  created_at: string;
};

export type AddonCollectionItem = {
  id: string;
  addon_collection_id: string;
  addon_id: string;
  sort_order: number;
};

export type ProductAddonCollection = {
  id: string;
  product_id: string;
  addon_collection_id: string;
  sort_order: number;
};

export type NavMenuItem = {
  id: string;
  label: string;
  type: string; // "mega" | "link"
  direct_url: string | null;
  accent: boolean;
  sort_order: number;
  active: boolean;
  created_at: string;
};

export type NavMenuSection = {
  id: string;
  nav_item_id: string;
  title: string | null;
  image_url: string | null;
  cta_label: string | null;
  cta_link: string | null;
  sort_order: number;
  active: boolean;
  created_at: string;
};

export type NavMenuLink = {
  id: string;
  nav_section_id: string;
  label: string;
  sub_label: string | null;
  collection_id: string | null;
  custom_url: string | null;
  sort_order: number;
  active: boolean;
  created_at: string;
};

export type HeroSlide = {
  id: string;
  eyebrow: string | null;
  title_top: string | null;
  title_accent: string | null;
  title_bottom: string | null;
  body: string | null;
  image_url: string | null;
  image_url_mobile: string | null;
  cta_label: string | null;
  cta_link: string;
  sort_order: number;
  active: boolean;
  created_at: string;
};

export type PromoCode = {
  id: string;
  code: string;
  type: string;
  value: number;
  active: boolean;
  created_at: string;
};

export type Media = {
  id: string;
  key: string;
  url: string;
  filename: string;
  content_type: string | null;
  size: number;
  created_at: string;
};

export type CartItem = {
  product: Product;
  variation: ProductVariation | null;
  qty: number;
};

export type OrderItem = { id: string; title: string; qty: number; price: number };

export type Order = {
  id: string;
  user_id: string | null;
  customer_name: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  location_lat: number | null;
  location_lng: number | null;
  address: string | null;
  city: string | null;
  postal_code: string | null;
  items: OrderItem[];
  status: string;
  tracking_url: string | null;
  promo_code: string | null;
  discount: number;
  scheduled_at: string | null;
  delivery_method: string;
  payment_method: string;
  payment_status: string;
  payment_ref: string | null;
  paid_at: string | null;
  total: number;
  created_at: string;
};

export type Address = {
  id: string;
  user_id: string;
  label: string | null;
  recipient_name: string | null;
  phone: string | null;
  address: string;
  city: string | null;
  location_lat: number | null;
  location_lng: number | null;
  is_default: boolean;
  created_at: string;
};

export type StoreSettings = {
  id: string;
  banner_text: string | null;
  global_discount_pct: number | null;
  free_shipping_threshold: number | null;
  updated_at: string;
};
