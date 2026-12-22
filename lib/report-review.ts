import { CHANNELS, mentionsChannel, normalizeChannels, type Channel } from "@/lib/channels";
import { normalizeYearMonth, tryParseMonth } from "@/lib/intent_utils";
import type { Extraction } from "@/lib/schema";

const metricNames = {
  ctr_pct: "click-through rate",
  engagement_rate_pct: "engagement rate",
  conversion_rate_pct: "conversion rate",
  open_rate_pct: "open rate",
  cpc_usd: "cost per click",
  cpl_usd: "cost per lead",
  cost_per_conversion_usd: "cost per conversion",
  average_session_duration_seconds: "average session duration",
};

type Metric = keyof typeof metricNames;
export type Goal = {
  channel: Channel;
  metric: Metric;
  direction: "at_least" | "at_most";
  target: number;
  from: string; // YYYY-MM, inclusive
  through: string;
  source: string; // Internal approval reference, never rendered
};

// Intentionally empty until Digital signs off. No fallback to the legacy averages.
const approvedGoals: readonly Goal[] = [];

type ReportScope = {
  community: string;
  allowed_channels: string[];
  sections: Extraction;
};

const format = (n: number, key: Metric) =>
  key.endsWith("_usd") ? "$" + n.toFixed(2) : String(n) + (key.endsWith("_pct") ? "%" : " seconds");

function validNumber(value: unknown, metric: Metric): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 &&
    (!metric.endsWith("_pct") || value <= 100);
}

function activeGoals(goals: readonly Goal[], month: string) {
  if (!goals.length) return [];
  const date = tryParseMonth(month);
  if (!date || date.matched.trim().toLowerCase() !== month.trim().toLowerCase()) {
    throw new Error("Select a single report month for goal comparisons.");
  }
  const when = normalizeYearMonth(date.year, date.month);
  const seen = new Set<string>();
  return goals.filter(goal => {
    const validMonth = /^\d{4}-(0[1-9]|1[012])$/;
    if (!validMonth.test(goal.from) || !validMonth.test(goal.through) || goal.from > goal.through ||
        !goal.source.trim() || !validNumber(goal.target, goal.metric)) {
      throw new Error("Invalid approved goal. Check the source, dates, target and units.");
    }
    if (when < goal.from || when > goal.through) return false;
    const key = goal.channel + "/" + goal.metric;
    if (seen.has(key)) throw new Error("Overlapping goals for " + key);
    seen.add(key);
    return true;
  });
}

// Keep operator warnings out of the client-facing report. Compare actuals only
// within the community where they were measured, never against a pooled mean.
export function reviewReport(
  markdown: string, month: string, scopes: ReportScope[], goals: readonly Goal[] = approvedGoals
) {
  const warnings = new Set<string>();
  const lines: string[] = [];
  const active = activeGoals(goals, month);
  // A Looker delta alone does not identify the comparison window. The
  // extraction contract has no authoritative start/end dates for it.
  if (/\b(?:year[-\s–—]+(?:over|on|to)[-\s–—]+year|month[-\s–—]+(?:over|on|to)[-\s–—]+month|yoy|mom|(?:last|prior|previous)\s+(?:year|month)|a year ago)\b/i.test(markdown)) {
    warnings.add("Check the comparison dates against the source before posting. A percentage change alone does not identify the period.");
  }
  if (!markdown.trim()) warnings.add("The report has no draft text.");
  if (!scopes.length) warnings.add("Check the community mapping.");
  for (const {community, allowed_channels, sections} of scopes) {
    const allowed = normalizeChannels(allowed_channels);
    const label = community || "Report";
    if (!allowed.length) warnings.add(label + " — check the service list in Notion.");
    if (sections.data_quality?.some(note => note.trim())) {
      warnings.add(label + " — confirm source discrepancies before posting. " + sections.data_quality.filter(note => note.trim()).slice(0, 2).join(" ").slice(0, 450));
    }
    let narrative = markdown;
    if (scopes.length > 1) {
      const parts = markdown.split(/^###\s+/m).slice(1);
      const match = parts.find(part => part.split("\n", 1)[0].replace(/\*/g, "").trim().toLowerCase() === label.toLowerCase());
      narrative = match?.split(/^##\s+/m)[0] ?? "";
      if (!match) warnings.add(label + " — check the missing community heading.");
    }
    for (const channel of allowed) {
      const data = sections[CHANNELS[channel].key];
      const present = data?.summary?.some(t => t.trim()) ||
        Object.values(data?.kpis ?? {}).some(v => Number.isFinite(v));
      if (!present) {
        warnings.add(label + " — no " + channel + " results extracted. Check the PDF and service mapping.");
        continue;
      }
      const hasResults = scopes.length > 1
        ? mentionsChannel(narrative, channel)
        : narrative.split(/^###\s+/m).slice(1).some(part => {
            const [heading, ...body] = part.split(/^##\s+/m)[0].split("\n");
            const paragraph = body.join(" ").replace(/[*_#-]/g, "").trim();
            return mentionsChannel(heading, channel) && paragraph.length > 0 &&
              !/^(?:n\/a|no (?:data|results)|not (?:provided|available))/i.test(paragraph);
          });
      if (channel !== "Google Analytics" && !hasResults) {
        warnings.add(label + " — " + channel + " was extracted but is missing from the draft.");
      }
      if (channel === "Google Ads") {
        const kpis = data?.kpis ?? {};
        const plain = narrative.replace(/[*_,]/g, "");
        if (kpis.ad_conversions == null && kpis.google_ads_conversions == null &&
            /\b(?:cost (?:per|\/) (?:ad )?conv(?:ersion)?s?|CPA)\b/i.test(plain) &&
            (kpis.key_events != null || kpis.website_conversions != null || kpis.leads != null)) {
          warnings.add(label + " — check ad conversion cost separately from website events.");
        }
        for (const value of [kpis.key_events, kpis.website_conversions]) {
          if (!Number.isFinite(value)) continue;
          if (new RegExp("\\b" + value + "\\s+(?:ad |google ads )?(?:leads|conversions)\\b", "i").test(plain)) {
            warnings.add(label + " — verify that website events have not been labeled as ad conversions.");
          }
        }
      }
      for (const goal of active.filter(g => g.channel === channel)) {
        const key = goal.metric;
        const actual = data?.kpis?.[key];
        if (!validNumber(actual, key)) {
          warnings.add(label + " — check " + channel + " " + metricNames[key] + " before comparing it with the goal.");
          continue;
        }
        const floor = goal.direction === "at_least";
        const met = floor ? actual >= goal.target : actual <= goal.target;
        const prefix = scopes.length > 1 ? label + " · " : "";
        lines.push(prefix + channel + " " + metricNames[key] + " was " + format(actual, key) +
          (met ? " and met" : " and missed") + " the goal of " +
          (floor ? "at least " : "at most ") + format(goal.target, key) + ".");
      }
    }
  }
  const appendix = lines.length && markdown.trim() ? "\n\n## Progress against goals\n\n" + lines.join("\n\n") : "";
  return { markdown: markdown + appendix, warnings: [...warnings] };
}
