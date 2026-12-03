import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import ClientErrorLogger from "@/components/ClientErrorLogger";
import { BASE_PATH } from "@/lib/base-path";
import "./globals.css";

const figtree = localFont({
  src: "../../node_modules/@fontsource-variable/figtree/files/figtree-latin-wght-normal.woff2",
  display: "swap",
  variable: "--font-figtree",
  weight: "300 900",
  style: "normal",
});

export const metadata: Metadata = {
  title: "WebTunes",
  description: "Your personal music library, anywhere",
};

// Zoom is locked because an accidental pinch or input-focus zoom breaks the fixed
// player and nav chrome; iOS ignores this for pinch but honours it on input focus.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
};

// On a poor connection the service worker can win its 1 s race on response
// headers alone (the root loading.tsx splash streams immediately) while the
// rest of the page never arrives. If an app page is still on the splash after
// a few seconds, fall back to the cached downloads page. Inline rather than a
// client component so it runs even when the page's JS chunks aren't cached.
// Only app routes: auth, share and OAuth pages must keep waiting.
const SPLASH_WATCHDOG = `setTimeout(function () {
  var base = ${JSON.stringify(BASE_PATH)};
  var dl = base + "/downloads";
  if (!document.getElementById("wt-splash")) return;
  if (!navigator.serviceWorker || !navigator.serviceWorker.controller) return;
  if (!/^\\/(discover|library|playlists|album|artist)?(\\/|$)/.test(location.pathname.slice(base.length))) return;
  caches.match(dl).then(function (r) {
    if (r && document.getElementById("wt-splash")) location.replace(dl);
  });
}, 4000);`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${figtree.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col bg-surface-0 text-fg">
        <script dangerouslySetInnerHTML={{ __html: SPLASH_WATCHDOG }} />
        <ClientErrorLogger />
        {children}
      </body>
    </html>
  );
}
