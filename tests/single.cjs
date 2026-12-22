const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');

// Run the real single-report modules against in-memory Notion, PDF and AI doubles.
async function load(file, mocks, globals = {}) {
  const context = vm.createContext({ Error, Response, Request, URL, TransformStream, TextEncoder, AbortController,
    Buffer, setTimeout, clearTimeout, setInterval, clearInterval, ...globals });
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const mod = new vm.SourceTextModule(stripTypeScriptTypes(src), { context });
  await mod.link(key => {
    const value = mocks[key];
    assert.ok(value, 'Unexpected import ' + key);
    return new vm.SyntheticModule(Object.keys(value), function () {
      for (const [k, v] of Object.entries(value)) this.setExport(k, v);
    }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}

const month = 'November 2026';
const pdf = name => 'https://reports.test/' + encodeURIComponent(name) + '.pdf';
const recap = (community, names) => ({ properties: {
  'Recap Month': { type: 'select', select: { name: month } },
  Community: { type: 'rich_text', rich_text: [{ plain_text: community }] },
  'PDF To Attach': { type: 'files', files: names.map(name => ({ name: name + '.pdf', type: 'file', file: {url: pdf(name)} })) },
} });
async function lookup(rows) {
  const databases = {
    retrieve: async () => ({ properties: { 'Recap Month': { type: 'select' } } }),
    query: async ({filter}) => {
      assert.equal(filter.property, 'Recap Month');
      assert.equal(filter.select.equals, month);
      return { results: rows };
    }
  };
  const mod = await load('lib/notion.ts', {
    '@notionhq/client': {Client: class { databases = databases; }},
    '@/lib/env': {env:{NOTION_MONTHLY_RECAPS_DB_ID:'recaps'}},
    '@/lib/intent_utils': {tryParseMonth:()=>null},
    '@/lib/notion-fetch': {createNotionFetch:()=>null},
  });
  return mod.getMonthlyRecapLinks({communityName:'West Park',monthLabel:month});
}
test('Single lookup filters by month, accepts one attachment or a uniquely named community PDF', async () => {
  assert.equal((await lookup([recap('West Park',['Monthly'])])).pdfUrl, pdf('Monthly'));
  assert.equal((await lookup([recap('West Park, Harbor',['Harbor','West Park'])])).pdfUrl, pdf('West Park'));
  assert.equal(await lookup([recap('Harbor',['Harbor'])]), null);
});
test('Single lookup rejects conflicting rows, shared files, position guesses and partial reports', async () => {
  const row = recap('West Park',['West Park']);
  for (const rows of [[row,row], [recap('West Park',['SEO','Paid'])],
    [recap('West Park, Harbor',['Harbor'])], [recap('West Park, Harbor',['One','Two'])],
    [recap('West Park, Harbor',['West Park','West Park Search','Harbor'])]]) {
    await assert.rejects(lookup(rows), /PDF/);
  }
});
test('Concurrent reports for the same account and month use independent private temp paths', async () => {
  const writes = new Map();
  const mod = await load('lib/pdf.ts', {
    fs:{default:{promises:{writeFile:async (p,buf,opts)=>writes.set(p,opts)}}},
    os:{default:require('node:os')},path:{default:path},'node:crypto':require('node:crypto'),
  }, {fetch:async()=>new Response('%PDF-1.7',{headers:{'content-type':'application/pdf'}})});
  const [a,b] = await Promise.all(['West','East'].map(n=>mod.downloadPdfToTmp(pdf(n),'SharedClient-2026-11')));
  assert.notEqual(a,b);
  for (const key of [a,b]) {
    assert.equal(writes.get(key).mode,0o600);
    assert.equal(writes.get(key).flag,'wx');
  }
});
for (const stream of [false,true]) {
  test((stream?'Stream':'POST') + ' stops on ambiguity and removes temporary files on success and failure', async () => {
    const removed = [];
    const visited = [];
    let failure = 'lookup';
    const noop = ()=>{};
    const mod = await load(stream?'app/api/report/stream/route.ts':'app/api/report/route.ts',{
      'next/server':{NextRequest:Request},'@/lib/env':{env:{}},'@/lib/logger':{logEvent:noop},
      '@/lib/intent':{parseIntent:()=>({client:'West Park',month:'2026-11',month_label:month})},
      '@/lib/notion':{
        fetchClientByExactCommunity:async()=>({client:'Client',community:'West Park',platforms_channels:['SEO']}),
        fetchClientByExactTitle:noop,findFirstPdfUrlFromPage:noop,findMonthlyRecapPageId:noop,
        getMonthlyRecapLinks:async()=>{if (failure==='lookup') throw Error('Ambiguous PDF');return {pdfUrl:pdf('West Park')};},
      },
      '@/lib/report-review':{reviewReport: markdown=>({markdown,warnings:[]})},
      '@/lib/channels':{normalizeChannels:x=>x,reportScope:noop,filterExtractionByAllowedChannels:x=>x},
      '@/lib/pdf':{isDirectPdfUrl:async()=>true,downloadPdfToTmp:async url=>{visited.push(url);return 'temp.pdf';}},
      '@/lib/claude':{extractFromPdfToJson:async()=>{if(failure==='extract') throw Error('Bad file');return {};},draftMarkdownReport:async()=>'Good draft'},
      '@/lib/formatting':{gateChannelsInMarkdown:x=>x,polishNarrativeReport:x=>x,generateNarrativeContext:()=>({})},
      fs:{default:{promises:{unlink:async p=>removed.push(p)}}},
    });
    const run = async()=> (await (stream ? mod.GET(new Request('http://localhost/?prompt=test')) :
      mod.POST(new Request('http://localhost/',{method:'POST',body:JSON.stringify({prompt:'test'})})))).text();
    assert.match(await run(),/Ambiguous PDF/);
    assert.equal(visited.length,0);
    failure='extract';
    assert.match(await run(),/Bad file/);
    assert.deepEqual(removed,['temp.pdf']);
    failure=null;
    assert.match(await run(),/Good draft/);
    assert.deepEqual(removed,['temp.pdf','temp.pdf']);
  });
}
