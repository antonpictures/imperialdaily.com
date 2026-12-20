import type { MetadataRoute } from "next";

// The public pages of the website, for Google and every other crawler that
// reads /sitemap.xml. The call itself needs a session, so only the doors are
// listed. The desktop app serves this too and pays nothing for it.
export default function sitemap(): MetadataRoute.Sitemap {
  const now = new Date();
  return [
    { url: "https://imperialdaily.com/", lastModified: now, changeFrequency: "weekly", priority: 1 },
    { url: "https://imperialdaily.com/signin", lastModified: now, changeFrequency: "monthly", priority: 0.4 },
  ];
}
