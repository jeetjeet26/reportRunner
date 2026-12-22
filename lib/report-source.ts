// PDF text runs on the same baseline can represent separate chart/table cells.
// Preserve words split within a run and separate cells with a visible gap.
export function renderItems(items: Array<{str:string; transform:number[]; width:number}>) {
  let result = "";
  let right: number | undefined;
  let y: number | undefined;
  for (const item of items) {
    if (!item.str.trim()) continue;
    const left = item.transform[4], baseline = item.transform[5];
    if (baseline !== y) {
      if (result) result += "\n";
    } else if (right !== undefined && left - right > 5) result += " | ";
    else if (right !== undefined && left - right > 1) result += " ";
    result += item.str;
    y = baseline;
    right = left + item.width;
  }
  // Large kerning also occurs between words in display headings.
  return result.replace(/([a-z]) \| (?=[a-z])/gi, "$1 ");
}

// The same source can be present both in the combined view and per community.
// Keep operator notes and ambiguous narrative claims out of both model inputs.
export function draftingData(json: string): string {
  const packet = JSON.parse(json);
  const clean = (s: Record<string, any>) => {
    const flagged = s.data_quality?.length > 0;
    const ads = s.google_ads?.kpis;
    const webEvents = ads && (ads.key_events != null || ads.website_conversions != null || ads.leads != null);
    if (webEvents) {
      delete s.google_ads.summary;
      if (ads.website_conversions != null && ads.website_conversions === ads.leads) delete ads.leads;
      if (ads.ad_conversions == null && ads.google_ads_conversions == null) {
        delete ads.cost_per_conversion_usd;
        delete ads.cpa_usd;
      }
    }
    if (flagged || webEvents) {
      delete s.anomalies;
      delete s.top_keywords_or_creatives;
    }
    if (flagged) {
      for (const entry of Object.values(s) as any[]) {
        if (entry?.kpis && Object.values(entry.kpis).some(Number.isFinite)) delete entry.summary;
      }
    }
    delete s.data_quality;
  };
  if (packet.per_community) for (const item of packet.per_community) clean(item.sections);
  clean(packet);
  delete packet.pdf_local_path;
  delete packet.looker_report_url;
  return JSON.stringify(packet);
}
