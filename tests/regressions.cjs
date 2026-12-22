const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const source = file => fs.readFileSync(path.join(root, file), 'utf8');
async function load(file, mocks, globals = {}) {
  const context = vm.createContext({ console, Response, Request, URL, TransformStream, TextEncoder, AbortController, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, ...globals });
  const cache = new Map();
  const makeMock = (key, value) => {
    if (!cache.has(key)) cache.set(key, new vm.SyntheticModule(Object.keys(value), function () { for (const [k, v] of Object.entries(value)) this.setExport(k, v); }, { context }));
    return cache.get(key);
  };
  const mod = new vm.SourceTextModule(stripTypeScriptTypes(source(file)), {
    context,
    importModuleDynamically: async key => { const m = makeMock(key, mocks[key]); if (m.status === 'unlinked') await m.link(() => {}); if (m.status !== 'evaluated') await m.evaluate(); return m; },
  });
  await mod.link(key => { if (!mocks[key]) throw new Error('Missing mock '+key); return makeMock(key, mocks[key]); });
  await mod.evaluate();
  return mod.namespace;
}
async function notionFetch(impl, options = {}) {
  const m = await load('lib/notion-fetch.ts', {});
  return m.createNotionFetch(impl, { gapMs: 0, retryDelayMs: 1, timeoutMs: 100, ...options });
}
test('Notion read retries a transient 503 and then succeeds', async () => {
  let calls = 0;
  const f = await notionFetch(async () => new Response('{}', { status: ++calls === 1 ? 503 : 200 }));
  assert.equal((await f('https://api.notion.com/v1/databases/id/query', { method: 'POST' })).status, 200);
  assert.equal(calls, 2);
});
test('Notion retry count is bounded and writes are never replayed', async () => {
  let calls = 0;
  const f = await notionFetch(async () => { calls++; return new Response('{}', { status: 503 }); });
  assert.equal((await f('https://api.notion.com/v1/databases/id/query', { method: 'POST' })).status, 503);
  assert.equal(calls, 3);
  calls = 0;
  await f('https://api.notion.com/v1/blocks/id/children', { method: 'PATCH' });
  assert.equal(calls, 1);
});
test('Notion queues parallel starts instead of bursting', async () => {
  const starts = [];
  const f = await notionFetch(async () => { starts.push(Date.now()); return new Response('{}'); }, { gapMs: 20 });
  await Promise.all([1, 2, 3].map(() => f('https://api.notion.com/v1/pages/id')));
  assert.ok(starts[1] - starts[0] >= 15);
  assert.ok(starts[2] - starts[1] >= 15);
});
test('Notion timeout covers a response that stalls after headers', async () => {
  const f = await notionFetch(async (_, { signal }) => ({ status: 200, statusText: 'OK', headers: {}, arrayBuffer: () => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')))) }), { timeoutMs: 5, attempts: 1 });
  await assert.rejects(() => f('https://api.notion.com/v1/pages/id'), /timeout/);
});
function runner() {
  const text = source('app/bulk/components/BulkRunner.tsx');
  const code = text.slice(text.indexOf('  const startRun ='), text.indexOf('  const onChangeMarkdown ='));
  const events = {}; let closed = false; let jobs = {}; let running = false;
  const esRef = { current: null }, stopRef = { current: null };
  const ctx = { month: 'November 2026', selected: new Set(['row']), recaps: [{jobId:'row',descriptor:'Report'}], uploadSessions:{}, concurrency:3, esRef, stopRef,
    setIsRunning: value => { running = value; }, setJobs: value => { jobs = typeof value === 'function' ? value(jobs) : value; },
    EventSource: class { constructor() { this.close = () => {closed=true;}; this.addEventListener = (name, cb) => {events[name]=cb;}; } },
    setInterval: () => 1, clearInterval: () => {}, Date, Object, Set, JSON, encodeURIComponent,
  };
  vm.runInNewContext(stripTypeScriptTypes(code)+'\nstartRun();',ctx);
  return { event: (name, data={}) => events[name]({data:JSON.stringify(data)}), disconnect: () => esRef.current.onerror(), stop: () => stopRef.current(), jobs: () => jobs, closed: () => closed, running: () => running };
}
test('Batch-wide Notion error fails every pending report and closes EventSource', () => {
  const r=runner(); r.event('job_error',{message:'Notion temporarily unavailable'});
  assert.equal(r.jobs().row.status,'error'); assert.match(r.jobs().row.error,/Notion/); assert.ok(r.closed()); assert.equal(r.running(),false);
});
test('Unexpected done and network disconnect cannot leave a job running', () => {
  for (const action of ['done','disconnect','stop']) {
    const r=runner(); r.event('job_start',{jobId:'row',label:'Report'});
    if(action==='done') r.event('done'); else r[action]();
    assert.equal(r.jobs().row.status,'error'); assert.ok(r.closed()); assert.equal(r.running(),false);
  }
});
test('Posting phase cannot revert a generated report to running', () => {
  const r=runner(); r.event('job_result',{jobId:'row',markdown:'# Report'});
  r.event('job_phase',{jobId:'row',phase:'Posting to Notion'});
  assert.equal(r.jobs().row.status,'done'); r.event('job_posted',{jobId:'row'}); r.event('done');
  assert.equal(r.jobs().row.status,'done'); assert.equal(r.jobs().row.postStatus,'posted');
});
const id='42107fe0-7610-8099-a3b9-ca0b179c3c30';
async function stream(getRecapsByIds, globals={}) {
  return load('app/api/bulk/stream/route.ts', {
    'next/server': {NextRequest:Request}, '@/lib/env':{env:{}},
    '@/lib/notion': {getRecapsByIds, fetchClientByExactCommunity:async()=>null,fetchClientByExactTitle:async()=>null,matchPdfToCommunity:()=>null,postMarkdownAsBlocksToPage:async()=>{}},
    '@/lib/report-review': {reviewReport: markdown => ({markdown, warnings: []})},
    '@/lib/channels':{normalizeChannels:x=>x,reportScope:()=>({allowed:[],warnings:[]}),filterExtractionByAllowedChannels:x=>x},
    '@/lib/pdf':{isDirectPdfUrl:async()=>false,downloadPdfToTmp:async()=>''},
    '@/lib/claude':{extractFromPdfToJson:async()=>({}),draftMarkdownReport:async()=>''},
    '@/lib/formatting':{gateChannelsInMarkdown:x=>x,polishNarrativeReport:x=>x}, '@/lib/logger':{logEvent:()=>{}},
    fs:{default:fs},os:{default:require('node:os')},path:{default:path},
  },globals);
}
const req=()=>new Request('http://localhost/api/bulk/stream?month=November%202026&ids='+id);
test('Stream sends start immediately, then a terminal error and done on Notion failure',async()=>{
  const m=await stream(async()=>{throw new Error('Notion 503');}); const res=await m.GET(req());const body=await res.text();
  assert.match(body,/event: batch_start/); assert.match(body,/event: job_error/); assert.match(body,/Notion 503/);assert.match(body,/event: done/);
});
test('Missing selection returns a closed error stream instead of deadlocking',async()=>{
  const m=await stream(async()=>{throw new Error('should not query');}); const res=await m.GET(new Request('http://localhost/api/bulk/stream'));assert.match(await res.text(),/event: done/);
});
test('Heartbeat is sent while Notion loading is slow',async()=>{
  let release;const loading=new Promise(resolve=>{release=resolve;});
  const m=await stream(()=>loading,{setInterval:fn=>setInterval(fn,5)});const res=await m.GET(req());const reader=res.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value),/batch_start/);
  assert.match(new TextDecoder().decode((await reader.read()).value),/heartbeat/);
  release([]);while(!(await reader.read()).done){}
});
test('Per-job failure still terminates the worker pool',async()=>{
  const m=await stream(async()=>[{rowId:id,communities:['Example'],pdfUrls:[],lookerUrl:null,descriptor:'Example'}]);const res=await m.GET(req());const body=await res.text();
  assert.match(body,/No direct PDF found/);assert.match(body,/event: done/);
});

async function reportModules() {
  const channels = await load('lib/channels.ts', {});
  const dates = await load('lib/intent_utils.ts', {});
  const formatting = await load('lib/formatting.ts', { '@/lib/channels': channels });
  const review = await load('lib/report-review.ts', {
    '@/lib/channels': channels, '@/lib/intent_utils': dates,
  });
  return { channels, formatting, review };
}

const exampleScope = {
  community:'Example', allowed_channels:['Google Ads','Meta Ads'],
  sections:{google_ads:{kpis:{ctr_pct:4.5}}, meta_ads:{kpis:{cpl_usd:0}}}
};
const exampleText = '### Google Ads\n\nSearch was steady.\n\n### Meta Ads\n\nCosts decreased.';
const fixtureGoals = [
  {channel:'Google Ads',metric:'ctr_pct',direction:'at_least',target:5,from:'2027-01',through:'2027-12',source:'fixture only'},
  {channel:'Meta Ads',metric:'cpl_usd',direction:'at_most',target:45,from:'2027-01',through:'2027-12',source:'fixture only'},
];

test('Approved dated rules compare percentages and costs with zero valid and no fallback figures', async () => {
  const {review} = await reportModules();
  const run=(month, goals)=>review.reviewReport(exampleText, month,[exampleScope],goals);
  assert.equal(run('January 2027').markdown,exampleText);
  assert.equal(run('December 2026',fixtureGoals).markdown,exampleText);
  assert.equal(run('2028-01',fixtureGoals).markdown,exampleText);
  const result=run('2027-01',fixtureGoals);
  assert.equal(result.warnings.length,0);
  assert.match(result.markdown,/4.5% and missed the goal of at least 5%/);
  assert.match(result.markdown,/\$0.00 and met the goal of at most \$45.00/);
  assert.doesNotMatch(result.markdown,/fixture only/);
  assert.throws(()=>run('2027-01',[...fixtureGoals,fixtureGoals[0]]),/Overlapping/);
  assert.throws(()=>run('2027-01',[{...fixtureGoals[0],target:110}]),/Invalid/);
});
test('No proxy comparisons from ambiguous keys, out of range metrics or excluded services',async()=>{
  const {review}=await reportModules();
  for (const ctr_pct of [null,undefined,101,Infinity,-1]) {
    const scope={...exampleScope,allowed_channels:['Google Ads'],sections:{google_ads:{kpis:{ctr_pct,ctr:0.05}},meta_ads:exampleScope.sections.meta_ads}};
    const result=review.reviewReport('### Paid search\nMetrics are under review.','January 2027',[scope],fixtureGoals);
    assert.equal(result.markdown,'### Paid search\nMetrics are under review.');
    assert.equal(result.warnings.length,1);
  }
});
test('SEO data cannot satisfy an absent paid search summary', async()=>{
  const {review}=await reportModules();
  const scope={community:'Example',allowed_channels:['Google Ads','SEO'],sections:{seo:{summary:['Organic search rose.']}}};
  const missing=review.reviewReport('SEO Highlights','November 2026',[scope]);
  assert.match(missing.warnings[0],/no Google Ads results extracted/);
  const absent=review.reviewReport('SEO Highlights','November 2026',[{...scope,sections:{...scope.sections,...exampleScope.sections}}]);
  assert.match(absent.warnings[0],/Google Ads was extracted but is missing/);
});
test('Each community gets independent coverage checks and its own goal comparison', async()=>{
  const {review}=await reportModules();
  const scopes=[exampleScope,{...exampleScope,community:'Other',allowed_channels:['Google Ads'],sections:{google_ads:{kpis:{ctr_pct:7}}}}];
  const r=review.reviewReport('### Example\nGoogle Ads and Meta Ads\n### Other\nPerformance improved.', 'January 2027', scopes, fixtureGoals);
  assert.match(r.warnings[0],/^Other — Google Ads was extracted/);
  assert.match(r.markdown,/Other · Google Ads click-through rate was 7% and met/);
  assert.match(r.markdown,/Example · Google Ads click-through rate was 4.5% and missed/);
});
test('Normalize channel aliases and retain only services authorized for the community',async()=>{
  const {channels,formatting}=await reportModules();
  const allowed=channels.normalizeChannels(['Paid Search','Google Ads','YouTube Ads','Geo-fencing','SEO','Meta','unknown']);
  assert.deepEqual([...allowed],['Google Ads','YouTube','Geofencing','SEO','Meta Ads']);
  const extracted=channels.filterExtractionByAllowedChannels({google_ads:{},seo:{},site:{},youtube:{},geofencing:{},linkedin:{}},allowed);
  assert.deepEqual(Object.keys(extracted),['google_ads','seo','youtube','geofencing']);
  const cleaned=formatting.gateChannelsInMarkdown('### YouTube Ads\nVideo\n### LinkedIn Ads\nRemoved\n### SEO\nOrganic search\n### Paid Search\nPPC',allowed);
  assert.doesNotMatch(cleaned,/Removed/);
  assert.match(cleaned,/Video/); assert.match(cleaned,/Organic search/); assert.match(cleaned,/PPC/);
});
test('Extraction validates additional supported sections and prompts contain no retired target ranges',async()=>{
  const schema=await load('lib/schema.ts',{zod:require('zod')});
  const fields={seo:{kpis:{clicks:0}},geofencing:{summary:['Reach grew.']},youtube:{kpis:{views:3}}};
  assert.ok(schema.ExtractionSchema.safeParse(fields).success);
  for (const key of Object.keys(fields)) assert.ok(schema.ExtractionJsonSchema.properties[key]);
  const prompts=await load('lib/prompts.ts',{'@/lib/schema':schema});
  assert.doesNotMatch(prompts.draftingSystem(),/5-6%|\$35-\$65|\$30-\$60/);
  assert.match(prompts.extractionUser('',''),/ctr_pct/);
});

test('Bulk report keeps all service PDFs, posts a complete draft once and holds missing-service drafts',async()=>{
  const { channels, formatting, review } = await reportModules();
  for (const complete of [true,false]) {
    const posted=[];
    const notionRow={rowId:id,communities:['Example'],pdfUrls:['https://example.test/example-seo.pdf','https://example.test/example-paid.pdf'],descriptor:'Example',lookerUrl:null};
    const m=await load('app/api/bulk/stream/route.ts',{
      'next/server':{NextRequest:Request}, '@/lib/env':{env:{}},
      '@/lib/notion':{
        getRecapsByIds:async()=>[notionRow],
        fetchClientByExactCommunity:async()=>({community:'Example',platforms_channels:['SEO','Paid Search']}),
        fetchClientByExactTitle:async()=>null,matchPdfToCommunity:()=>notionRow.pdfUrls[0],
        postMarkdownAsBlocksToPage:async payload=>posted.push(payload)
      },
      '@/lib/channels':channels,'@/lib/formatting':formatting,'@/lib/report-review':review,
      '@/lib/pdf':{isDirectPdfUrl:async()=>true,downloadPdfToTmp:async u=>u},
      '@/lib/claude':{
        extractFromPdfToJson:async ({pdfLocalPath})=>pdfLocalPath.endsWith('seo.pdf')?{seo:{kpis:{clicks:42}}}:{google_ads:{kpis:{clicks:91}}},
        draftMarkdownReport:async({extractionJson})=>{
          const data=JSON.parse(extractionJson);
          assert.equal(data.seo.kpis.clicks,42);assert.equal(data.google_ads.kpis.clicks,91);
          return '### SEO\nOrganic clicks reached 42.'+(complete?'\n### Google Ads\nPaid clicks reached 91.':'');
        }
      },
      '@/lib/logger':{logEvent:()=>{}}, fs:{default:{existsSync:()=>false}},os:{default:require('node:os')},path:{default:path},
    });
    const body=await (await m.GET(req())).text();
    assert.match(body,/event: job_result/); assert.match(body,/event: done/); assert.doesNotMatch(body,/event: job_error/);
    assert.equal(posted.length,complete?1:0);
    if(complete) { assert.match(body,/event: job_posted/);assert.match(posted[0].markdown,/Paid clicks reached 91/); }
    else { assert.match(body,/Google Ads was extracted but is missing/);assert.doesNotMatch(body,/event: job_posted/); }
  }
});
test('Review warnings leave the draft editable without claiming posting is in progress',()=>{
  const r=runner(); r.event('job_result',{jobId:'row',markdown:'# Report',warnings:['Check Google Ads']}); r.event('done');
  assert.equal(r.jobs().row.phase,'Review needed'); assert.equal(r.jobs().row.postStatus,undefined);
  assert.equal(r.jobs().row.markdown,'# Report');assert.equal(r.running(),false);
});

test('An empty reporting list recovers only tracked services with exact PDF headings',async()=>{
  const {channels}=await reportModules();
  const scope=channels.reportScope([],['Google Ads','Google Search','Google Analytics','@SEO','ILS'],
    'Website Performance\nPaid Search Advertising\nTop Paid Search Keywords\nOrganic | Traffic\nSome YouTube Ads were tested');
  assert.deepEqual([...scope.allowed],['Google Analytics','Google Ads','SEO']);
  assert.equal(scope.warnings.length,0);
});
test('Unconfigured dedicated service pages stay in a review draft and do not enable unrelated services',async()=>{
  const {channels}=await reportModules();
  const scope=channels.reportScope(['Google Analytics','Google Ads'],['Google Ads','Meta Ads','@SEO','Email','ILS'],
    'Paid Search Advertising\nPaid Social Advertising\nGeofencing Advertising\nGeofencing Advertising\nYouTube Advertising\nOrganic Traffic');
  assert.deepEqual([...scope.allowed],['Google Analytics','Google Ads','Meta Ads','Geofencing','YouTube','SEO']);
  assert.equal(scope.warnings.length,2);
  assert.match(scope.warnings.join(' '),/Geofencing.*YouTube/);
});
test('Paid social without clear attribution requires review rather than guessing the ad platform',async()=>{
  const {channels}=await reportModules();
  for (const tracking of [[],['LinkedIn Ads','Meta Ads']]) {
    const scope=channels.reportScope(['Google Ads'],tracking,'Paid Social Advertising');
    assert.deepEqual([...scope.allowed],['Google Ads']);
    assert.match(scope.warnings[0],/Confirm which platform/);
  }
});
test('Website actions cannot be silently paired with paid conversion costs',async()=>{
  const {review}=await reportModules();
  const source=[{community:'Example',allowed_channels:['Google Ads'],sections:{google_ads:{kpis:{website_conversions:78,cost_per_conversion_usd:16}}}}];
  const result=review.reviewReport('### Google Ads\nGoogle Ads generated 78 conversions at a cost per conversion of $16.', 'November 2026',source);
  assert.equal(result.warnings.length,2);
  assert.equal(review.reviewReport('### Google Ads\nGoogle Ads traffic generated 78 website conversions.', 'November 2026',source).warnings.length,0);
});
test('PDF text retains section headings and separates numeric table cells',async()=>{
 const {renderItems}=await load('lib/report-source.ts',{});
 const item=(str,x,y,width)=>({str,width,transform:[1,0,0,1,x,y]});
 assert.equal(renderItems([item('Paid Search Advertising',10,12,70),item('123',0,10,10),item('34',20,10,10)]),'Paid Search Advertising\n123 | 34');
});
test('Draft inputs exclude conflicting CPA and commentary in both copies of the source',async()=>{
 const {draftingData}=await load('lib/report-source.ts',{});
 const sections={google_ads:{summary:['unverified claim'],kpis:{website_conversions:52,leads:52,cost_per_conversion_usd:55,cpc_usd:0.98}},data_quality:['mismatch'],anomalies:['claim']};
 for (const value of [sections,{per_community:[{sections}]}]) {
   const cleaned=draftingData(JSON.stringify(value));
   assert.doesNotMatch(cleaned,/claim|leads|cost_per_conversion_usd|mismatch/);
   assert.match(cleaned,/website_conversions/);assert.match(cleaned,/cpc_usd/);
 }
});
test('A casual reference outside a section is not adequate single-report coverage',async()=>{
 const {review}=await reportModules();
 for(const draft of ['## Takeaways\nGoogle Ads not provided','### Google Ads\nNo data','### Google Ads\n\n## Takeaways\nGrowth.']){
  const check=review.reviewReport(draft,'November 2026',[exampleScope]);
  assert.match(check.warnings[0],/Google Ads was extracted but is missing/);
 }
});
test('Headings with wide letter spacing retain complete service names',async()=>{
 const {renderItems}=await load('lib/report-source.ts',{});
 const text=renderItems([{str:"Organic",transform:[1,0,0,1,10,4],width:30},{str:"Traffic",transform:[1,0,0,1,52,4],width:25}]);
 assert.equal(text,'Organic Traffic');
 const {channels}=await reportModules();
 assert.deepEqual([...channels.reportScope([],['@SEO'],text).allowed],['SEO']);
});
test('Unverified time comparisons are held for review before bulk posting', async()=>{
  const {review}=await reportModules();
  for (const label of ['year-over-year','YoY','from last month','month over month','a year ago']) {
    const r=review.reviewReport(exampleText+'\nNew users rose 11% '+label+'.','November 2026',[exampleScope]);
    assert.match(r.warnings[0],/comparison dates/);
    assert.doesNotMatch(r.markdown,/Check the comparison/);
  }
  assert.equal(review.reviewReport(exampleText+'\nNew users rose 11% against the comparison period.','November 2026',[exampleScope]).warnings.length,0);
});
