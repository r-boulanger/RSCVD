// node tests/extension.test.js : runs extension/background.js against a fake network
const assert = require("assert"), fs = require("fs"), path = require("path"), vm = require("vm");
let listener = null, headersListener = null, removedTabs = [];
const pdfBytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(30000, 32), Buffer.from("\n%%EOF\n")]);
const cutBytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(30000, 32)]);   // no %%EOF: cut off part-way
const routes = {
  "https://alma.example/link1": { status:302, location:"https://journals.example/article/1" },
  "https://journals.example/article/1": { html:'<html><head><meta name="citation_pdf_url" content="/article/1.pdf"></head></html>' },
  "https://journals.example/article/1.pdf": { pdf:true },
  "https://doi.org/api/handles/10.1/abc?type=URL": { json:{ values:[{ type:"URL", data:{ value:"https://pub.example/abc" } }] } },
  "https://doi.org/10.1/abc": { status:302, location:"https://pub.example/abc" },
  "https://pub.example/abc": { status:403, html:"<title>Just a moment...</title> cf-chl" },
  "https://brill.com/view/journals/x/1/1/article-p1_1.xml": { html:"<a href='/downloadpdf/journals/x/1/1/article-p1_1.pdf'>PDF</a>" },
  "https://brill.com/downloadpdf/journals/x/1/1/article-p1_1.pdf": { pdf:true },
  "https://cut.example/a.pdf": { bytes:cutBytes },
  "https://doi.org/api/handles/10.2/waf?type=URL": { json:{ values:[] } },
  "https://doi.org/10.2/waf": { status:302, location:"https://waf.example/article" },
  "https://waf.example/article": { status:202, html:"", headers:{ "x-amzn-waf-action":"challenge" } },
  "https://alma.example/ebsco": { status:302, location:"https://research.ebsco.com/c/abc/details/xyz" },
  "https://research.ebsco.com/c/abc/details/xyz": { html:"<html><body>EBSCO record</body></html>" },
  "https://alma.example/two": { status:302, location:"https://journals.example/article/1" },
  "https://eit.ebscohost.com/Services/SearchService.asmx/Info?prof=c.g.p&pwd=pw": { xml:'<info><dbInfo><db shortName="aph"/><db shortName="a9h"/></dbInfo></info>' },
};
routes["https://eit.ebscohost.com/Services/SearchService.asmx/Search?prof=c.g.p&pwd=pw&query=" + encodeURIComponent('"10.3/eb"') + "&db=aph&db=a9h&startrec=1&numrec=10&format=detailed&sort=relevance&authType=profile"] =
  { xml:'<searchResponse><rec><header shortDbName="aph" uiTerm="123"><controlInfo><artinfo><ui type="doi">10.3/EB</ui><tig><atl>A Study</atl></tig></artinfo></controlInfo></header><pdfLink>https://content.ebscohost.example/pdf/123.pdf</pdfLink></rec></searchResponse>' };
routes["https://content.ebscohost.example/pdf/123.pdf"] = { pdf:true };
function fakeFetch(url){
  let u = url, hops = 0;
  while (routes[u] && routes[u].location && hops++ < 5) u = routes[u].location;
  const r = routes[u];
  if (!r) return Promise.resolve(mk(u, 404, "text/html", Buffer.from("not found")));
  if (r.pdf) return Promise.resolve(mk(u, 200, "application/pdf", pdfBytes));
  if (r.bytes) return Promise.resolve(mk(u, 200, "application/pdf", r.bytes));
  if (r.json) return Promise.resolve(mk(u, 200, "application/json", Buffer.from(JSON.stringify(r.json))));
  if (r.xml) return Promise.resolve(mk(u, 200, "text/xml", Buffer.from(r.xml)));
  return Promise.resolve(mk(u, r.status || 200, "text/html", Buffer.from(r.html), r.headers));
}
function mk(url, status, ctype, buf, extra){
  const h = { "content-type":ctype, ...(extra || {}) };
  return { url, status, ok: status >= 200 && status < 300, headers:{ get: k => h[k.toLowerCase()] || null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), text: async () => buf.toString(), json: async () => JSON.parse(buf.toString()) };
}
const ctx = { chrome:{ runtime:{ getManifest:() => ({ version:"1.0.0" }), onMessageExternal:{ addListener: f => listener = f } },
    tabs:{ onRemoved:{ addListener(){} }, create: async o => ({ id:42, url:o.url }), remove: async id => { removedTabs.push(id); } },
    webRequest:{ onHeadersReceived:{ addListener: f => headersListener = f } },
    declarativeNetRequest:{ updateSessionRules: async () => {} } },
  fetch:fakeFetch, AbortController, setTimeout, clearTimeout, URL, btoa:s => Buffer.from(s, "binary").toString("base64"), console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8"), ctx);
const ask = msg => new Promise(res => { const r = listener(msg, {}, res); if (r !== true && msg.type !== "ping") res(undefined); });
const wait = ms => new Promise(ok => setTimeout(ok, ms));
(async () => {
  assert.deepEqual(await ask({ type:"ping" }), { ok:true, version:"1.0.0", panel:false });
  assert.deepEqual(await new Promise(res => listener({ type:"ping" }, { tab:{ id:7 } }, res)), { ok:true, version:"1.0.0", panel:true });
  let r = await ask({ type:"fetchPdf", doi:"", oaUrls:[], almaLinks:[{ name:"Journals", url:"https://alma.example/link1" }] });
  assert.equal(r.ok, true); assert.equal(r.host, "journals.example"); assert.equal(r.route, "alma1"); assert.equal(r.size, pdfBytes.length);
  console.log("ok - follows a Bowdoin access link to the PDF its page lists");
  r = await ask({ type:"fetchPdf", doi:"10.1/abc", oaUrls:[], almaLinks:[] });
  assert.equal(r.ok, false); assert.ok(/bot check/.test(r.reason), r.reason); assert.equal(r.botUrl, "https://pub.example/abc");
  assert.equal(r.browserUrl, "https://pub.example/abc"); assert.equal(r.browserKind, "pdf");
  console.log("ok - reports a publisher's bot check and offers a browser tab");
  r = await ask({ type:"fetchPdf", doi:"10.2/waf", oaUrls:[], almaLinks:[] });
  assert.equal(r.ok, false); assert.ok(/bot check/.test(r.reason), r.reason); assert.equal(r.browserUrl, "https://waf.example/article");
  console.log("ok - spots an AWS WAF bot check (status 202, x-amzn-waf-action)");
  r = await ask({ type:"fetchPdf", doi:"", oaUrls:[], almaLinks:[{ name:"Brill", url:"https://brill.com/view/journals/x/1/1/article-p1_1.xml" }] });
  assert.equal(r.ok, true); assert.equal(r.host, "brill.com");
  console.log("ok - Brill rule turns an article page into its PDF");
  r = await ask({ type:"fetchPdf", doi:"", oaUrls:["https://cut.example/a.pdf"], almaLinks:[] });
  assert.equal(r.ok, false); assert.ok(/cut off/.test(r.reason), r.reason);
  console.log("ok - turns down a PDF that was cut off part-way");
  r = await ask({ type:"fetchPdf", doi:"", oaUrls:[], almaLinks:[{ name:"EBSCO", url:"https://alma.example/ebsco" }] });
  assert.equal(r.ok, false); assert.equal(r.browserKind, "page"); assert.equal(r.browserUrl, "https://alma.example/ebsco");
  console.log("ok - EBSCO's viewer page is offered in a browser tab");
  r = await ask({ type:"fetchPdf", doi:"", oaUrls:[], almaLinks:[{ name:"One", url:"https://alma.example/link1" }, { name:"Two", url:"https://alma.example/two" }], skip:["alma1"] });
  assert.equal(r.ok, true); assert.equal(r.route, "alma2");
  console.log("ok - skips the route a removed PDF came from");
  r = await ask({ type:"fetchPdf", doi:"10.3/eb", title:"A study", author:"Smith", oaUrls:[], almaLinks:[], ebsco:{ profile:"c.g.p", password:"pw" } });
  assert.equal(r.ok, true); assert.equal(r.route, "ebsco"); assert.equal(r.source, "EBSCO");
  console.log("ok - finds a PDF through EBSCO's search by DOI");
  r = await ask({ type:"fetchPdf", doi:"", oaUrls:["https://nowhere.example/x.pdf"], almaLinks:[] });
  assert.equal(r.ok, false);
  console.log("ok - gives up cleanly when nothing works");
  // browser tab capture
  const start = await ask({ type:"openInTab", url:"https://journals.example/viewer", kind:"pdf" });
  assert.equal(start.ok, true); await wait(5);
  assert.equal((await ask({ type:"tabStatus", id:start.id })).state, "wait");
  headersListener({ tabId:99, statusCode:200, url:"https://journals.example/article/1.pdf", responseHeaders:[{ name:"Content-Type", value:"application/pdf" }] });   // another tab: ignored
  await wait(5); assert.equal((await ask({ type:"tabStatus", id:start.id })).state, "wait");
  headersListener({ tabId:42, statusCode:200, url:"https://journals.example/article/1.pdf", responseHeaders:[{ name:"Content-Type", value:"application/pdf" }] });
  await wait(20);
  r = await ask({ type:"tabStatus", id:start.id });
  assert.equal(r.state, "done"); assert.equal(r.ok, true); assert.equal(r.route, "browser"); assert.equal(r.size, pdfBytes.length); assert.deepEqual(removedTabs, [42]);
  console.log("ok - keeps the PDF a browser tab receives");
  console.log("extension tests passed");
})().catch(e => { console.error(e); process.exit(1); });
