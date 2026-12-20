import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { chatExists, getSetting, readUiState } from "@companion/db";
import { cleanAssistantName } from "@companion/shared";
import { Geist, Geist_Mono } from "next/font/google";
import { Providers } from "./providers";
import { WindowControls } from "@/components/WindowControls";
import { Toasts } from "@/components/Toasts";
import "./globals.css";

// Bundled at BUILD time by next/font (self-hosted, no runtime fetch): the same
// Geist files ship inside the app, so type renders identically on macOS and
// Windows — the layout's spacing was designed around Geist metrics.
const geistSans = Geist({ subsets: ["latin", "cyrillic"], variable: "--font-geist-sans" });
const geistMono = Geist_Mono({ subsets: ["latin", "cyrillic"], variable: "--font-geist-mono" });

const BOOT_LOOK = `try{var a=window.openlive&&window.openlive.appearance&&window.openlive.appearance.get();if(a&&a.look==="glass")document.documentElement.dataset.look="glass"}catch(e){}`;

/** The window title is the assistant's name (Settings → General), read per
 *  request like the rest of this layout; the client hook keeps it current
 *  after a rename without a reload. On the public website the page is the
 *  product, not one character: its title and description are the brand's, so
 *  searching for Imperial Daily finds it instead of "Alice". */
export function generateMetadata(): Metadata {
  const hosted = (process.env.ALICE_PROFILE ?? process.env.NEXT_PUBLIC_PROFILE ?? "").trim() === "hosted";
  if (hosted) {
    const title = "Imperial Daily - The Super Agent you can Call";
    const description = "Imperial Daily is the Super Agent you can Call: a cast of characters that hear you, remember you and answer out loud. Meet Alice, Radius, Carlton, Codex, SpaceX, The Octocat and more.";
    return {
      metadataBase: new URL("https://imperialdaily.com"),
      title: { default: title, template: "%s · Imperial Daily" },
      description,
      applicationName: "Imperial Daily",
      keywords: ["Imperial Daily", "imperialdaily", "super agent", "AI agent", "voice agent", "AI companion", "call an AI", "Alice of SIFTA"],
      alternates: { canonical: "/" },
      robots: { index: true, follow: true, googleBot: { index: true, follow: true, "max-image-preview": "large", "max-snippet": -1 } },
      openGraph: {
        type: "website",
        siteName: "Imperial Daily",
        title,
        description,
        url: "https://imperialdaily.com/",
        images: [{ url: "/og.jpg", width: 1200, height: 630, alt: "Imperial Daily - The Super Agent you can Call" }],
      },
      twitter: { card: "summary_large_image", title, description, images: ["/og.jpg"] },
      appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: "Imperial Daily" },
    };
  }
  return {
    title: cleanAssistantName(getSetting("assistantName")),
    description: "Alice, built by SIFTA: the superintelligence you can call. Hears you, remembers you, answers out loud. Bring your own model or talk to your coding agents — the whole voice loop runs on your device.",
    // iPhone: installable to the home screen and full-screen like an app.
    appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: cleanAssistantName(getSetting("assistantName")) },
  };
}

// iPhone-compatible: real device width, no zoom-on-rotate surprise, and
// viewport-fit=cover so safe-area insets reach the CSS (notch, home indicator).
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#0b0b0f",
};

/** What ui.json remembers, minus an open chat that has since been deleted:
 *  the window comes back to the home instead. */
function remembered() {
  const groups = readUiState();
  const chat = groups.ui?.openChat;
  if (typeof chat === "string") {
    let there = false;
    try { there = chatExists(chat); } catch { /* the database cannot be read: the home it is */ }
    if (!there) delete groups.ui!.openChat;
  }
  return groups;
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Read per request, never at build: the first HTML is the view the person left.
  await connection();
  // Which build this is, in the HTML the server already knows: the client reads
  // it back when NEXT_PUBLIC_PROFILE was not baked in at build time. A hosted
  // deploy that forgot the public var used to render the desktop app's whole
  // chrome — folders, agents, model menus — to visitors.
  const profile = (process.env.ALICE_PROFILE ?? process.env.NEXT_PUBLIC_PROFILE ?? "").trim();
  const hosted = profile === "hosted";
  // What search engines read about the site: the brand, the product, and where
  // it lives. Only the public website; the desktop app is not a web page.
  const structuredData = hosted ? {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "Organization", "@id": "https://imperialdaily.com/#org", name: "Imperial Daily", url: "https://imperialdaily.com/", logo: "https://imperialdaily.com/icon.svg" },
      { "@type": "WebSite", "@id": "https://imperialdaily.com/#site", url: "https://imperialdaily.com/", name: "Imperial Daily", description: "The Super Agent you can Call", publisher: { "@id": "https://imperialdaily.com/#org" } },
      { "@type": "SoftwareApplication", name: "Imperial Daily", applicationCategory: "ProductivityApplication", operatingSystem: "Web, macOS, Windows, Linux", url: "https://imperialdaily.com/", description: "A cast of AI characters that hear you, remember you and answer out loud.", offers: { "@type": "Offer", price: "0", priceCurrency: "USD" } },
    ],
  } : null;
  return (
    <html lang="en" suppressHydrationWarning data-profile={profile || undefined} className={`${geistSans.variable} ${geistMono.variable}`}>
      <head>
        {/* Before the first paint: the desktop shell says which look this window
            wears, so a glass window never flashes flat. lib/look.ts takes over. */}
        <script dangerouslySetInnerHTML={{ __html: BOOT_LOOK }} />
        {structuredData && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }} />}
      </head>
      <body className="h-full antialiased">
        <Providers saved={remembered()}>{children}</Providers>
        <Toasts />
        {/* Last in the body on purpose: Chromium builds the window's drag region in
            DOM order, so any later `-webkit-app-region: drag` header re-covers these
            controls' no-drag rect and the OS swallows the clicks as window drags. */}
        <WindowControls />
      </body>
    </html>
  );
}
