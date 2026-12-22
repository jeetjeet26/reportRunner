export const runtime = "nodejs";

import { NextRequest } from "next/server";
import { reviewReport } from "@/lib/report-review";
import { env } from "@/lib/env";
import { getRecapsByIds, fetchClientByExactCommunity, fetchClientByExactTitle, matchPdfToCommunity, postMarkdownAsBlocksToPage } from "@/lib/notion";
import { normalizeChannels, reportScope, filterExtractionByAllowedChannels } from "@/lib/channels";
import { downloadPdfToTmp, isDirectPdfUrl } from "@/lib/pdf";
import { extractFromPdfToJson, draftMarkdownReport } from "@/lib/claude";
import { gateChannelsInMarkdown, polishNarrativeReport } from "@/lib/formatting";
import { logEvent } from "@/lib/logger";
import fs from "fs";
import os from "os";
import path from "path";

type Job = {
  jobId: string;
  communities: string[];
  pdfUrls: string[];
  lookerUrl: string | null;
  label: string;
};

function sseFormat(event: string, data: unknown): string {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  return `event: ${event}\n` + `data: ${payload}\n\n`;
}

export async function GET(req: NextRequest) {
  void env; // validate
  const { searchParams } = new URL(req.url);
  const month = (searchParams.get("month") || "").trim();
  const idsCsv = (searchParams.get("ids") || "").trim();
  const concurrencyParam = Number(searchParams.get("concurrency") || "3");
  const concurrency = Number.isFinite(concurrencyParam) && concurrencyParam > 0 ? Math.min(Math.floor(concurrencyParam), 5) || 1 : 3;
  const wantedIds = Array.from(new Set(idsCsv.split(",").map(s => s.trim()).filter(Boolean)));
  if (!month || !wantedIds.length || wantedIds.some(id => !/^[0-9a-f-]{32,36}$/i.test(id))) {
    return new Response(sseFormat("job_error", { message: "Choose a month and valid recap rows." }) + sseFormat("done", {}), { headers: { "content-type": "text/event-stream" } });
  }
  // Optional: mapping of rowId -> upload sessionId for including locally uploaded PDFs
  let sessionMap: Record<string, string> = {};
  const sessionsParam = searchParams.get("sessions");
  if (sessionsParam) {
    try { sessionMap = JSON.parse(decodeURIComponent(sessionsParam)); } catch {}
  }

  const stream = new TransformStream();
  const writer = stream.writable.getWriter();
  const encoder = new TextEncoder();

  let cancelled = false;
  let closed = false;
  async function send(event: string, data: unknown) {
    if (cancelled || closed) throw new Error("Report stream closed");
    await writer.write(encoder.encode(sseFormat(event, data)));
  }
  const heartbeat = setInterval(() => {
    void send("heartbeat", {}).catch(() => { cancelled = true; clearInterval(heartbeat); });
  }, 15000);
  const onAbort = () => {
    cancelled = true;
    clearInterval(heartbeat);
    void writer.abort().catch(() => {});
  };
  req.signal.addEventListener("abort", onAbort, { once: true });
  if (req.signal.aborted) onAbort();

  (async () => {
    try {
      await send("batch_start", { count: wantedIds.length });
      const all = await getRecapsByIds(wantedIds, month);
      const jobs: Job[] = all.map(r => ({ jobId: r.rowId, communities: r.communities, pdfUrls: r.pdfUrls, lookerUrl: r.lookerUrl, label: r.descriptor }));
      let index = 0;

      // Helpers to read an upload manifest from tmp by sessionId
      function readUploadManifest(sessionId: string): null | {
        files: Array<{ name: string; localPath: string; size: number }>; requiredTotal: number; notionPdfCount: number; uploadedCount: number; expiresAt: number;
      } {
        try {
          const p = path.join(os.tmpdir(), "reportRunner_uploads", sessionId, "manifest.json");
          const raw = fs.readFileSync(p, "utf8");
          const m = JSON.parse(raw);
          return {
            files: (m?.files || []).map((f: any) => ({ name: String(f.name || "upload.pdf"), localPath: String(f.localPath || ""), size: Number(f.size || 0) })),
            requiredTotal: Number(m?.requiredTotal || 0),
            notionPdfCount: Number(m?.notionPdfCount || 0),
            uploadedCount: Number(m?.uploadedCount || 0),
            expiresAt: Number(m?.expiresAt || 0),
          };
        } catch { return null; }
      }

      async function runJob(job: Job) {
        const { jobId, communities, pdfUrls, lookerUrl } = job;
        try {
          if (cancelled) return;
          await send("job_start", { jobId, label: job.label });
          await send("job_phase", { jobId, phase: "Finding client" });

          // Resolve clients and allowed channels
          const clientRecords = [] as Array<{ name: string; allowed: string[]; tracking?: string[]; looker: string | null; clientPropStatus: string; trackStatus: string; lookerStatus: string; cam: string | null; }>;
          for (const community of communities) {
            const rec = await fetchClientByExactCommunity(community).catch(() => null);
            if (rec) {
              clientRecords.push({
                name: rec.community || community,
                allowed: normalizeChannels(rec.platforms_channels),
                tracking: rec.tracking_channels,
                looker: rec.looker_report_url,
                clientPropStatus: rec.client_property_status,
                trackStatus: rec.tracking_review_status,
                lookerStatus: rec.looker_review_status,
                cam: rec.client_account_manager,
              });
              continue;
            }
            const byTitle = await fetchClientByExactTitle(community).catch(() => null);
            if (byTitle) {
              clientRecords.push({
                name: byTitle.client,
                allowed: normalizeChannels(byTitle.platforms_channels),
                tracking: byTitle.tracking_channels,
                looker: byTitle.looker_report_url,
                clientPropStatus: byTitle.client_property_status,
                trackStatus: byTitle.tracking_review_status,
                lookerStatus: byTitle.looker_review_status,
                cam: byTitle.client_account_manager,
              });
            } else {
              clientRecords.push({ name: community, allowed: [], looker: null, clientPropStatus: "", trackStatus: "", lookerStatus: "", cam: null });
            }
          }

          // Gate each PDF by its own community before building the overall view.
          const mappingWarnings = new Set<string>();

          await send("job_phase", { jobId, phase: "Locating PDF" });

          // Determine candidate PDFs (remote URLs) and include any locally uploaded PDFs for this row
          const candidateUrls: string[] = [];
          for (const u of pdfUrls) {
            if (await isDirectPdfUrl(u)) candidateUrls.push(u);
          }
          if (candidateUrls.length === 0 && lookerUrl && await isDirectPdfUrl(lookerUrl)) {
            candidateUrls.push(lookerUrl);
          }
          if (candidateUrls.length === 0) {
            // Try per-client Looker URLs if any are direct PDFs
            for (const c of clientRecords) {
              if (c.looker && await isDirectPdfUrl(c.looker)) candidateUrls.push(c.looker);
            }
          }
          // Local uploaded PDFs via session
          const sessionIdForRow = sessionMap[jobId];
          let uploadedFiles: Array<{ name: string; localPath: string }> = [];
          if (sessionIdForRow) {
            const man = readUploadManifest(sessionIdForRow);
            if (man && Date.now() <= man.expiresAt) {
              uploadedFiles = man.files.filter(f => f.localPath && fs.existsSync(f.localPath));
              // Represent local files as pseudo-urls
              for (let i = 0; i < uploadedFiles.length; i++) {
                const pseudo = `local:${i}:${uploadedFiles[i].name}`;
                candidateUrls.push(pseudo);
              }
            }
          }
          if (candidateUrls.length === 0) {
            await send("job_error", { jobId, message: "No direct PDF found" });
            return;
          }

          // Build file objects for name-based matching
          const filesForMatching = candidateUrls.map(url => {
            let name = "";
            try {
              if (url.startsWith("local:")) {
                const parts = url.split(":");
                name = parts[parts.length - 1] || "";
              } else {
                const u = new URL(url);
                const segs = u.pathname.split("/");
                name = segs[segs.length - 1] || "";
              }
            } catch {}
            return { url, name };
          });

          // Map PDFs to communities (filename-based; fallback to position-based; else shared)
          const communityToUrls = new Map<string, string[]>();
          const multipleCommunities = communities.length > 1;
          for (let i = 0; i < communities.length; i++) {
            const community = communities[i];
            let matched: string | null = null;
            try {
              matched = matchPdfToCommunity(community, filesForMatching);
            } catch {}
            if (matched) {
              communityToUrls.set(community, [matched]);
              continue;
            }
            // Fallback: position-based when counts align
            if (multipleCommunities) mappingWarnings.add("Check PDF assignment for " + community + " before posting.");
            if (candidateUrls.length === communities.length) {
              const pos = candidateUrls[i] ? [candidateUrls[i]] : [];
              if (pos.length > 0) {
                communityToUrls.set(community, pos);
                continue;
              }
            }
            // Ambiguous → share all
            communityToUrls.set(community, [...candidateUrls]);
          }

          if (!multipleCommunities && communities.length === 1) {
            communityToUrls.set(communities[0], [...new Set(candidateUrls)]);
          }
          if (multipleCommunities) {
            const assigned = [...communityToUrls.values()].flat();
            if (new Set(assigned).size !== assigned.length || candidateUrls.some(url => !assigned.includes(url))) {
              mappingWarnings.add("Check shared or unmatched PDFs before posting.");
            }
          }
          // Download all unique PDFs once, skipping local pseudo-urls
          const uniqueUrls = Array.from(new Set(candidateUrls));
          const urlToTmpPath = new Map<string, string>();
          const tmpPathsAll: string[] = [];
          try {
            console.log(`[runJob ${jobId}] Starting to download ${uniqueUrls.length} PDFs`);
            for (let i = 0; i < uniqueUrls.length; i++) {
              const id = uniqueUrls[i];
              if (id.startsWith("local:")) {
                // Resolve to the uploaded local file path
                const idx = Number(id.split(":")[1] || 0);
                const f = uploadedFiles[idx];
                if (f && f.localPath) {
                  console.log(`[runJob ${jobId}] Using local file: ${f.localPath}`);
                  urlToTmpPath.set(id, f.localPath);
                }
              } else {
                const base = `${clientRecords[0]?.name || communities[0]}-${month}-${i + 1}`;
                console.log(`[runJob ${jobId}] Downloading PDF ${i + 1}/${uniqueUrls.length}: ${id.substring(0, 100)}...`);
                const p = await downloadPdfToTmp(id, base);
                urlToTmpPath.set(id, p);
                tmpPathsAll.push(p);
                console.log(`[runJob ${jobId}] Successfully downloaded to ${p}`);
              }
            }
            console.log(`[runJob ${jobId}] All PDFs downloaded successfully`)

            await send("job_phase", { jobId, phase: "Extracting" });
            console.log(`[runJob ${jobId}] Starting extraction for ${communities.length} communities`);

            // Extract per community, merging within each community
            const expandScope = !multipleCommunities || !mappingWarnings.size;
            const perCommunity: Array<{ community: string; extraction: any }> = [];
            for (const community of communities) {
              if (cancelled) return;
              const urls = communityToUrls.get(community) || uniqueUrls;
              const extractions: any[] = [];
              const record = clientRecords[perCommunity.length];
              const configured = record.allowed;
              console.log(`[runJob ${jobId}] Extracting for community: ${community} (${urls.length} PDFs)`);
              for (const u of urls) {
                const p = urlToTmpPath.get(u)!;
                console.log(`[runJob ${jobId}] Extracting from: ${p}`);
                const extracted = await extractFromPdfToJson({
                  clientName: community, monthLabel: month, pdfLocalPath: p,
                  onPdfText: text => {
                    if (!expandScope) return configured;
                    const scope = reportScope(configured, record.tracking ?? [], text);
                    for (const note of scope.warnings) mappingWarnings.add(community + " — " + note);
                    record.allowed = [...new Set([...record.allowed, ...scope.allowed])];
                    return scope.allowed;
                  },
                });
                console.log(`[runJob ${jobId}] Extraction complete`);
                extractions.push(extracted);
              }
              // Merge extraction objects for this community
              const merged: Record<string, any> = {};
              const keys = ["site","seo","youtube","geofencing","google_ads","meta_ads","linkedin","email_marketing","ils","anomalies","data_quality","top_keywords_or_creatives"];
              for (const key of keys) {
                const vals = extractions.map(e => (e as any)[key]).filter(Boolean);
                if (vals.length === 0) continue;
                if (Array.isArray(vals[0])) {
                  merged[key] = Array.from(new Set(vals.flat())).slice(0, 50);
                } else {
                  const summaries = vals.flatMap((v: any) => Array.isArray(v?.summary) ? v.summary : []).slice(0, 20);
                  const kpis: Record<string, number | null> = Object.create(null);
                  for (const value of vals) {
                    for (const [k, v] of Object.entries(value.kpis ?? {})) {
                      if (typeof v !== "number" || !Number.isFinite(v)) continue;
                      if (k in kpis && kpis[k] !== v) {
                        mappingWarnings.add(community + " — conflicting " + key + " " + k + " in PDFs.");
                        kpis[k] = null;
                      } else kpis[k] = v;
                    }
                  }
                  merged[key] = { ...(kpis ? { kpis } : {}), ...(summaries.length ? { summary: summaries } : {}) };
                }
              }
              const allowed = clientRecords[perCommunity.length].allowed;
              perCommunity.push({ community, extraction: filterExtractionByAllowedChannels(merged, allowed) });
            }

            // Aggregate combined high-level view across communities
            const combined: Record<string, any> = {};
            const sectionKeys = ["site","seo","youtube","geofencing","google_ads","meta_ads","linkedin","email_marketing","ils"] as const;
            const arrayKeys = ["anomalies","data_quality","top_keywords_or_creatives"] as const;

            // Arrays: union/dedupe
            for (const akey of arrayKeys) {
              const arrs = perCommunity.map(pc => pc.extraction[akey]).filter(Boolean);
              if (arrs.length > 0) {
                combined[akey] = Array.from(new Set(arrs.flat())).slice(0, 50);
              }
            }

            // Do not average rates, counts or costs across communities. Raw
            // community figures remain available in per_community below.
            for (const skey of sectionKeys) {
              const sections = perCommunity.map(pc => pc.extraction[skey]).filter(Boolean);
              if (sections.length === 0) continue;
              const summaries = sections.flatMap((s: any) => Array.isArray(s?.summary) ? s.summary : []);
              const sectionObj: any = {};
              if (sections.length === 1 && sections[0].kpis) sectionObj.kpis = sections[0].kpis;
              if (summaries.length > 0) sectionObj.summary = Array.from(new Set(summaries)).slice(0, 20);
              if (Object.keys(sectionObj).length > 0) combined[skey] = sectionObj;
            }

            const allowed_channels = Array.from(new Set(clientRecords.flatMap(c => c.allowed)));
            const filtered = filterExtractionByAllowedChannels(combined, allowed_channels);

            // Also prepare per-community filtered sections for Community Highlights mode
            const perCommunityFiltered = perCommunity.map((pc, index) => ({
              community: pc.community,
              allowed_channels: clientRecords[index].allowed,
              sections: pc.extraction,
            }));

            await send("job_phase", { jobId, phase: "Drafting" });
            console.log(`[runJob ${jobId}] Starting drafting phase`);

            const contextPacket = {
              clients: clientRecords.map(c => ({ name: c.name, client_property_status: c.clientPropStatus, tracking_review_status: c.trackStatus, looker_review_status: c.lookerStatus, client_account_manager: c.cam })),
              communities,
              month,
              allowed_channels,
              multi_community: multipleCommunities,
              suppress_property_sections: multipleCommunities,
              community_highlights_mode: multipleCommunities,
              per_community: perCommunityFiltered,
            };

            if (cancelled) return;
            let markdown = await draftMarkdownReport({ contextPacketJson: JSON.stringify(contextPacket), extractionJson: JSON.stringify(filtered ?? {}) });
            console.log(`[runJob ${jobId}] Draft complete, polishing...`);
            markdown = gateChannelsInMarkdown(markdown, allowed_channels);
            markdown = polishNarrativeReport(markdown);

            console.log(`[runJob ${jobId}] Sending result (${markdown.length} chars)`);
            if (!markdown.trim()) throw new Error("Empty draft after service filtering. Review the PDF and service list.");
            const reviewed = reviewReport(markdown, month, perCommunityFiltered);
            const warnings = [...mappingWarnings, ...reviewed.warnings];
            markdown = reviewed.markdown;
            await send("job_result", { jobId, markdown, warnings });
            if (warnings.length) return; // Editable draft remains available for manual review.

            // Auto-post to Notion
            await send("job_phase", { jobId, phase: "Posting to Notion" });
            try {
              if (cancelled) return;
              await postMarkdownAsBlocksToPage({ pageId: jobId, markdown });
              console.log(`[runJob ${jobId}] Successfully posted to Notion`);
              await send("job_posted", { jobId });
            } catch (postErr: any) {
              console.error(`[runJob ${jobId}] Failed to post to Notion: ${postErr?.message || postErr}`);
              await send("job_post_error", { jobId, message: String(postErr?.message || postErr) || "Failed to post to Notion" });
            }
          } finally {
            // cleanup
            console.log(`[runJob ${jobId}] Cleaning up ${tmpPathsAll.length} temporary files`);
            for (const p of tmpPathsAll) {
              try { if (p && fs.existsSync(p)) await fs.promises.unlink(p); } catch {}
            }
          }
        } catch (e: any) {
          console.error(`[runJob ${jobId}] Error: ${e?.message || e}`, e);
          await send("job_error", { jobId, message: String(e?.message || e) || "Unknown error" });
        }
      }

      await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
        while (!cancelled) {
          const job = jobs[index++];
          if (!job) return;
          await runJob(job);
        }
      }));
      if (!cancelled) await send("done", {});
    } catch (err: any) {
      if (!cancelled) {
        try {
          await send("job_error", { message: String(err?.message || err) || "Unknown error" });
          await send("done", {});
        } catch {}
      }
    } finally {
      clearInterval(heartbeat);
      req.signal.removeEventListener("abort", onAbort);
      closed = true;
      try { await writer.close(); } catch {}

    }
  })();

  return new Response(stream.readable, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}


