// node tests/extension.test.js : runs extension/background.js against a fake network
const assert = require("assert"), fs = require("fs"), path = require("path"), vm = require("vm");
let listener = null;
const pdfBytes = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(30000, 32)]);
const routes = {
  "https://alma.example/link1": { status:302, location:"https://journals.example/article/1" },
  "https://journals.example/article/1": { html:'<html><head><meta name="citation_pdf_url" content="/article/1.pdf"></head></html>' },
  "https://journals.example/article/1.pdf": { pdf:true },
  "https://doi.org/api/handles/10.1/abc?type=URL": { json:{ values:[{ type:"URL", data:{ value:"https://pub.example/abc" } }] } },
  "https://doi.org/10.1/abc": { status:302, location:"https://pub.example/abc" },
  "https://pub.example/abc": { status:403, html:"<title>Just a moment...</title> cf-chl" },
  "https://brill.com/view/journals/x/1/1/article-p1_1.xml": { html:"<a href='/downloadpdf/journals/x/1/1/article-p1_1.pdf'>PDF</a>" },
  "https://brill.com/downloadpdf/journals/x/1/1/article-p1_1.pdf": { pdf:true },
};
function fakeFetch(url){
  let u = url, hops = 0;
  while (routes[u] && routes[u].location && hops++ < 5) u = routes[u].location;
  const r = routes[u];
  if (!r) return Promise.resolve(mk(u, 404, "text/html", Buffer.from("not found")));
  if (r.pdf) return Promise.resolve(mk(u, 200, "application/pdf", pdfBytes));
  if (r.json) return Promise.resolve(mk(u, 200, "application/json", Buffer.from(JSON.stringify(r.json))));
  return Promise.resolve(mk(u, r.status || 200, "text/html", Buffer.from(r.html)));
}
function mk(url, status, ctype, buf){
  return { url, status, ok: status >= 200 && status < 300, headers:{ get: k => k.toLowerCase() === "content-type" ? ctype : null },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), text: async () => buf.toString(), json: async () => JSON.parse(buf.toString()) };
}
const ctx = { chrome:{ runtime:{ getManifest:() => ({ version:"1.0.0" }), onMessageExternal:{ addListener: f => listener = f } }, tabs:{ onRemoved:{ addListener(){} } }, declarativeNetRequest:{ updateSessionRules: async () => {} } },
  fetch:fakeFetch, AbortController, setTimeout, clearTimeout, URL, btoa:s => Buffer.from(s, "binary").toString("base64"), console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8"), ctx);
const ask = msg => new Promise(res => { const r = listener(msg, {}, res); if (r !== true && msg.type !== "ping") res(undefined); });
(async () => {
  assert.deepEqual(await ask({ type:"ping" }), { ok:true, version:"1.0.0", panel:false });
  assert.deepEqual(await new Promise(res => listener({ type:"ping" }, { tab:{ id:7 } }, res)), { ok:true, version:"1.0.0", panel:true });
  let r = await ask({ type:"fetchPdf", doi:"", oaUrls:[], almaLinks:[{ name:"Journals", url:"https://alma.example/link1" }] });
  assert.equal(r.ok, true); assert.equal(r.host, "journals.example"); assert.equal(r.route, "alma1"); assert.equal(r.size, pdfBytes.length);
  console.log("ok - follows a Bowdoin access link to the PDF its page lists");
  r = await ask({ type:"fetchPdf", doi:"10.1/abc", oaUrls:[], almaLinks:[] });
  assert.equal(r.ok, false); assert.ok(/bot check/.test(r.reason), r.reason); assert.equal(r.botUrl, "https://pub.example/abc");
  console.log("ok - reports a publisher's bot check instead of saving its page");
  r = await ask({ type:"fetchPdf", doi:"", oaUrls:[], almaLinks:[{ name:"Brill", url:"https://brill.com/view/journals/x/1/1/article-p1_1.xml" }] });
  assert.equal(r.ok, true); assert.equal(r.host, "brill.com");
  console.log("ok - Brill rule turns an article page into its PDF");
  r = await ask({ type:"fetchPdf", doi:"", oaUrls:["https://nowhere.example/x.pdf"], almaLinks:[] });
  assert.equal(r.ok, false);
  console.log("ok - gives up cleanly when nothing works");
  console.log("extension tests passed");
})().catch(e => { console.error(e); process.exit(1); });
