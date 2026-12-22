// Keep Notion labels, extraction keys and report headings in sync.
export const CHANNELS = {
  "Google Ads": { key: "google_ads", aliases: ["paid search", "ppc", "adwords", "search advertising", "google adwords", "google paid search"] },
  "Meta Ads": { key: "meta_ads", aliases: ["meta", "facebook ads", "instagram ads", "meta advertising", "facebook / instagram ads"] },
  "LinkedIn": { key: "linkedin", aliases: ["linkedin ads", "paid linkedin"] },
  "Email Marketing": { key: "email_marketing", aliases: ["email campaign"] },
  "ILS/Listing Sites": { key: "ils", aliases: ["ils", "listing sites", "apartment guide", "apartments.com"] },
  "Google Analytics": { key: "site", aliases: ["ga4", "google analytics 4", "website performance", "website", "site traffic", "direct traffic", "referral traffic"] },
  "SEO": { key: "seo", aliases: ["search engine optimization", "organic search", "organic traffic"] },
  "YouTube": { key: "youtube", aliases: ["youtube ads", "youtube advertising"] },
  "Geofencing": { key: "geofencing", aliases: ["geo fencing", "geo-fencing"] },
} as const;

export type Channel = keyof typeof CHANNELS;
export const CHANNEL_NAMES = Object.keys(CHANNELS) as Channel[];
const names = (c: Channel) => [c.toLowerCase(), ...CHANNELS[c].aliases];
export const CHANNEL_MAPPING = Object.fromEntries(CHANNEL_NAMES.flatMap(c => names(c).map(label => [label, c])));

export function normalizeChannels(values: string[]): Channel[] {
  return [...new Set(values.flatMap(v => {
    const key = v.trim().replace(/^@/, "").toLowerCase().replace(/\s+/g, " ");
    return Object.hasOwn(CHANNEL_MAPPING, key) ? [CHANNEL_MAPPING[key] as Channel] : [];
  }))];
}

export function mentionsChannel(text: string, channel: Channel) {
  const normalized = text.toLowerCase().replace(/[^a-z0-9./]+/g, " ");
  return names(channel).some(label => {
    const needle = label.replace(/[^a-z0-9./]+/g, " ").replaceAll(".", "\\.");
    return new RegExp("\\b" + needle + "\\b").test(normalized);
  });
}

export function filterExtractionByAllowedChannels<T extends Record<string, any> | null | undefined>(
  extraction: T, allowedChannels: string[]
): T {
  if (!extraction || typeof extraction !== "object") return extraction;
  const keys = new Set(["anomalies", "data_quality", "top_keywords_or_creatives"]);
  if (!allowedChannels.length) keys.add("site");
  for (const channel of normalizeChannels(allowedChannels)) keys.add(CHANNELS[channel].key);
  return Object.fromEntries(Object.entries(extraction).filter(([key]) => keys.has(key))) as T;
}

// The tracking field includes services that may have no report for this month.
// Only exact PDF section headings can add to the reporting configuration.
// A service missing from both Notion fields requires an operator's review.
export function reportScope(configured: string[], tracking: string[], text: string) {
  const allowed = new Set(normalizeChannels(configured));
  const tracked = new Set(normalizeChannels(tracking));
  const warnings = new Set<string>();
  const headings = new Map<string, Channel>([
    ["paid search advertising", "Google Ads"], ["google ads", "Google Ads"],
    ["organic traffic", "SEO"], ["organic search", "SEO"],
    ["youtube advertising", "YouTube"], ["youtube ads", "YouTube"],
    ["geofencing advertising", "Geofencing"], ["geo-fencing advertising", "Geofencing"],
    ["website performance", "Google Analytics"], ["meta ads", "Meta Ads"],
    ["linkedin advertising", "LinkedIn"], ["linkedin ads", "LinkedIn"],
  ]);
  for (const line of text.split(/\r?\n/)) {
    const title = line.trim().replace(/[\s|]+/g, " ").toLowerCase();
    let channel = headings.get(title);
    if (title === "paid social advertising") {
      const possible = (["Meta Ads", "LinkedIn"] as const).filter(c => allowed.has(c) || tracked.has(c));
      if (possible.length !== 1) {
        warnings.add("Confirm which platform the Paid Social Advertising page covers.");
        continue;
      }
      channel = possible[0];
    }
    if (!channel || allowed.has(channel)) continue;
    if (!tracked.has(channel)) warnings.add("Verify " + channel + " before posting. It appears in the PDF but neither Notion field lists it.");
    allowed.add(channel);
  }
  return { allowed: [...allowed], warnings: [...warnings] };
}
