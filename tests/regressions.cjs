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
    '@/lib/channels':{normalizeChannels:x=>x,filterExtractionByAllowedChannels:x=>x},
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
