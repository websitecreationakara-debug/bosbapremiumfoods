import { useEffect, useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  createRootRouteWithContext,
  useRouter,
  useRouterState,
  HeadContent,
  Scripts,
  Link,
} from "@tanstack/react-router";

import appCss from "../styles.css?url";
import { AuthProvider } from "@/hooks/use-auth";
import { CartProvider } from "@/hooks/use-cart";
import { WishlistProvider } from "@/hooks/use-wishlist";
import { ThemeProvider } from "@/hooks/use-theme";
import { LanguageProvider } from "@/lib/i18n";
import { getTranslations, getSiteLocale } from "@/data/translations";
import { CartDrawer } from "@/components/cart-drawer";
import { InstallPrompt } from "@/components/install-prompt";
import { Toaster } from "@/components/ui/sonner";
import { META_PIXEL_ID, RETURNING_GUEST_COOKIE, waitForPixelCookies } from "@/lib/meta-pixel";
import { sendCapiEvent } from "@/data/meta-capi";

// Web Analytics is auto-injected by Cloudflare for this proxied domain (site tag
// 392fa229…), so no manual beacon is needed. Left empty intentionally.
const CF_ANALYTICS_TOKEN = "";

const ORG_JSON_LD = {
  "@context": "https://schema.org",
  "@type": "GroceryStore",
  name: "BOSBA Premium Foods",
  url: "https://bosbapremiumfoods.com",
  logo: "https://bosbapremiumfoods.com/logo.png",
  image: "https://bosbapremiumfoods.com/logo.png",
  telephone: "+855 99 361 350",
  email: "support@bosbapremiumfoods.com",
  address: {
    "@type": "PostalAddress",
    streetAddress: "St 388, Sangkat Tuol Svay Prey Ti Muoy",
    addressLocality: "Phnom Penh",
    addressRegion: "Phnom Penh",
    postalCode: "120106",
    addressCountry: "KH",
  },
  geo: {
    "@type": "GeoCoordinates",
    latitude: 11.548438,
    longitude: 104.907529,
  },
  sameAs: [
    "https://www.facebook.com/bosbapremiumfoods",
    "https://www.instagram.com/bosbapremiumfoods/",
    "https://www.tiktok.com/@bosbapremiumfoods",
    "https://www.google.com/maps/place/BOSBA+Premium+Foods/@11.548438,104.907529,17z/data=!3m1!4b1!4m6!3m5!1s0x3109516e2bd36141:0xbe1921100ab98275!8m2!3d11.548438!4d104.907529!16s%2Fg%2F11rnm7p528?hl=en",
  ],
};

const WEBSITE_JSON_LD = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: "BOSBA Premium Foods",
  url: "https://bosbapremiumfoods.com",
};

// Meta Pixel — official base snippet (replaced the @adkit/meta-pixel-react wrapper
// 2026-10-05 so the raw fbq script is what's actually in the page source, per
// Meta's own install instructions). Initial PageView fires here; subsequent
// client-side route changes are tracked via the fbq() call in RootComponent below.
// META_PIXEL_ID itself lives in lib/meta-pixel.ts, shared with data/meta-capi.ts.
// The event ID is stashed on window so RootComponent's effect can send the
// matching server-side CAPI mirror for this same first PageView (see the
// isFirstPageview branch below) -- Events Manager flagged server-side PageView
// coverage as well below pixel-side, and this was the gap: the client pixel
// fired every PageView but nothing mirrored it server-side at all.
//
// _banon is a long-lived first-party cookie holding a random id for visitors
// who've never logged in — email/phone/name genuinely don't exist for them,
// but Meta's external_id match key doesn't need real PII, just a stable
// per-visitor identifier. Minting one here (and echoing it into both the
// client Pixel's advanced matching and the CAPI payload in data/meta-capi.ts)
// is what actually moves external_id coverage beyond the ~6% of sessions that
// happen to be logged in, which is what Events Manager's Event Match Quality
// page was flagging for PageView.
const META_PIXEL = `!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'https://connect.facebook.net/en_US/fbevents.js');
var __banonMatch = document.cookie.match(/(?:^|; )_banon=([^;]+)/);
var __banonId = __banonMatch ? __banonMatch[1] : crypto.randomUUID();
if (!__banonMatch) document.cookie = '_banon=' + __banonId + '; path=/; max-age=63072000; samesite=lax';
var __bidMatch = document.cookie.match(/(?:^|; )${RETURNING_GUEST_COOKIE}=([^;]+)/);
var __bidFields = {};
if (__bidMatch) { try { __bidFields = JSON.parse(decodeURIComponent(__bidMatch[1])); } catch (e) {} }
fbq('init', '${META_PIXEL_ID}', Object.assign({external_id: __banonId}, __bidFields));
window.__fbInitialPageviewEventId = crypto.randomUUID();
fbq('track', 'PageView', {}, {eventID: window.__fbInitialPageviewEventId});`;

// TikTok Pixel — fires a PageView on every page. Official base snippet (the
// pasted copy had its `||` operators stripped, which is a syntax error).
const TIKTOK_PIXEL_ID = "D8UBJ53C77UD829ULDCG";
const TIKTOK_PIXEL = `!function (w, d, t) {
  w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie","holdConsent","revokeConsent","grantConsent"],ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e},ttq.load=function(e,n){var r="https://analytics.tiktok.com/i18n/pixel/events.js",o=n&&n.partner;ttq._i=ttq._i||{},ttq._i[e]=[],ttq._i[e]._u=r,ttq._t=ttq._t||{},ttq._t[e]=+new Date,ttq._o=ttq._o||{},ttq._o[e]=n||{};n=document.createElement("script");n.type="text/javascript",n.async=!0,n.src=r+"?sdkid="+e+"&lib="+t;e=document.getElementsByTagName("script")[0];e.parentNode.insertBefore(n,e)};
  ttq.load('${TIKTOK_PIXEL_ID}');
  ttq.page();
}(window, document, 'ttq');`;

// The browser fires `beforeinstallprompt` very early — often before React
// hydrates and our InstallPrompt listener attaches, so the event is lost and no
// banner shows. Capture it here (runs in <head>, before hydration) and stash it
// on window for the component to pick up.
const BIP_CAPTURE = `
(function(){
  window.addEventListener('beforeinstallprompt', function(e){
    e.preventDefault();
    window.__bipEvent = e;
    window.dispatchEvent(new Event('bip-available'));
  });
  window.addEventListener('appinstalled', function(){
    window.__bipEvent = null;
    window.dispatchEvent(new Event('bip-installed'));
  });
})();
`;

function NotFoundComponent() {
  return (
    <div className="min-h-screen grid place-items-center p-6">
      <div className="text-center max-w-md">
        <h1 className="font-display text-8xl font-bold text-brand">404</h1>
        <h2 className="mt-4 font-display text-xl font-bold">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          This net came up empty. Let's get you back to the catch.
        </p>
        <Link
          to="/"
          className="inline-flex mt-6 items-center justify-center rounded-full bg-primary text-primary-foreground px-6 py-2.5 text-sm font-bold hover:opacity-90"
        >
          Back to shop
        </Link>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: Error; reset: () => void }) {
  console.error(error);
  const router = useRouter();
  return (
    <div className="min-h-screen grid place-items-center p-6">
      <div className="text-center max-w-md">
        <h1 className="font-display text-xl font-bold">Something went wrong</h1>
        <p className="mt-2 text-sm text-muted-foreground">{error.message}</p>
        <button
          onClick={() => {
            router.invalidate();
            reset();
          }}
          className="mt-6 rounded-full bg-primary text-primary-foreground px-6 py-2.5 text-sm font-bold"
        >
          Try again
        </button>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  loader: async () => {
    const [strings, siteLocale] = await Promise.all([getTranslations(), getSiteLocale()]);
    return { strings, siteLocale };
  },
  // Translations rarely change mid-session — avoid refetching this on every
  // client-side navigation. LanguageProvider's own query still refetches on
  // window focus and cross-tab admin saves independently of this.
  staleTime: 5 * 60 * 1000,
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, viewport-fit=cover",
      },
      { title: "BOSBA Premium Foods" },
      { name: "description", content: "Provides High Premium Quality Foods From Japan" },
      { name: "theme-color", content: "#28457a" },
      { name: "mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-status-bar-style", content: "default" },
      { name: "apple-mobile-web-app-title", content: "BOSBA" },
      { property: "og:title", content: "BOSBA Premium Foods" },
      { property: "og:description", content: "Provides High Premium Quality Foods From Japan" },
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: "BOSBA Premium Foods" },
      { name: "twitter:title", content: "BOSBA Premium Foods" },
      { name: "twitter:description", content: "Provides High Premium Quality Foods From Japan" },
      {
        property: "og:image",
        content:
          "https://storage.googleapis.com/gpt-engineer-file-uploads/o2CDzeAcwUexXadSyG3Sks57zMi1/social-images/social-1779769529532-686086918_1643455840538679_1852951828791255588_n.webp",
      },
      {
        name: "twitter:image",
        content:
          "https://storage.googleapis.com/gpt-engineer-file-uploads/o2CDzeAcwUexXadSyG3Sks57zMi1/social-images/social-1779769529532-686086918_1643455840538679_1852951828791255588_n.webp",
      },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&display=swap",
        // Lets the admin add-on image download read these rules and embed the font.
        crossOrigin: "anonymous",
      },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: BIP_CAPTURE }} />
        <script dangerouslySetInnerHTML={{ __html: META_PIXEL }} />
        <noscript>
          <img
            height="1"
            width="1"
            style={{ display: "none" }}
            src={`https://www.facebook.com/tr?id=${META_PIXEL_ID}&ev=PageView&noscript=1`}
          />
        </noscript>
        <script dangerouslySetInnerHTML={{ __html: TIKTOK_PIXEL }} />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(ORG_JSON_LD) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(WEBSITE_JSON_LD) }}
        />
        {/* Chumnouykar AI sales chat widget — disabled 2026-09-09 */}
        {false && (
          <script
            defer
            src="https://chumnouykar.bcietech.com/widget.js"
            data-widget-key="wgt_Bgxs9SdWg4RE6vcJdpZp4SCuUsFt6KbZf7gTYALWaX4"
          />
        )}
        {/* Salesmartly live chat widget */}
        <script src="https://plugin-code.salesmartly.com/js/project_764441_796603_1783350385.js" />
      </head>
      <body>
        {children}
        <Scripts />
        {CF_ANALYTICS_TOKEN && (
          <script
            defer
            src="https://static.cloudflareinsights.com/beacon.min.js"
            data-cf-beacon={`{"token": "${CF_ANALYTICS_TOKEN}"}`}
          />
        )}
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  const { strings, siteLocale } = Route.useLoaderData();

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (import.meta.env.PROD) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    } else {
      // In dev the SW caches stale modules and survives hard refresh; tear it down.
      navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
      caches?.keys().then((ks) => ks.forEach((k) => caches.delete(k)));
    }
  }, []);

  useEffect(() => {
    // A tab open since an earlier deploy references chunk hashes that no longer
    // exist (e.g. the lazily-imported jspdf for invoices). Vite fires this when a
    // dynamic import 404s — reload once to pull the current asset manifest.
    const onPreloadError = () => {
      const KEY = "chunk-reload-at";
      const last = Number(sessionStorage.getItem(KEY) || 0);
      if (Date.now() - last > 10000) {
        sessionStorage.setItem(KEY, String(Date.now()));
        window.location.reload();
      }
    };
    window.addEventListener("vite:preloadError", onPreloadError);
    return () => window.removeEventListener("vite:preloadError", onPreloadError);
  }, []);

  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isFirstPageview = useRef(true);

  useEffect(() => {
    // The inline head script already fires the first PageView pixel call on
    // initial load (with its own event ID stashed on window) — only the
    // client-side pixel needs to skip re-firing here. The server-side CAPI
    // mirror still needs to be sent for every PageView, first one included,
    // using that same event ID so Meta dedupes the two into one event
    // instead of double-counting.
    const eventId = isFirstPageview.current
      ? ((window as any).__fbInitialPageviewEventId as string | undefined)
      : crypto.randomUUID();

    if (isFirstPageview.current) {
      isFirstPageview.current = false;
    } else {
      (window as any).fbq?.("track", "PageView", {}, { eventID: eventId });
    }

    if (eventId) {
      waitForPixelCookies().then(() => {
        sendCapiEvent({
          data: {
            eventId,
            eventName: "PageView",
            customData: {},
            eventSourceUrl: window.location.href,
          },
        }).catch(() => {});
      });
    }
  }, [pathname]);

  return (
    <>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <LanguageProvider initialStrings={strings} initialSiteLocale={siteLocale}>
            <AuthProvider>
              <WishlistProvider>
                <CartProvider>
                  <Outlet />
                  <CartDrawer />
                  <InstallPrompt />
                  <Toaster />
                </CartProvider>
              </WishlistProvider>
            </AuthProvider>
          </LanguageProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </>
  );
}
