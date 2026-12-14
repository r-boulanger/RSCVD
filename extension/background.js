/* RSCVD Lending Review: PDF helper.
   Lending Review (a web page) can't download PDFs from publishers' sites: browsers
   block that. This extension does the download for it, as this browser, so it uses
   the same Bowdoin access (campus network or proxy sign-in) staff have here.
   It only answers https://r-boulanger.github.io (see manifest "externally_connectable").
   The route order follows the ILL-Addons FetchPdf (StrategyAgent.lua):
     1. Bowdoin's online access links from Alma, in Alma's order
     2. a free open-access copy
     3. EBSCO (EBSCOhost EIT API), when a profile is set in Lending Review's Settings
     4. site rules for where the DOI points (Brill, De Gruyter Brill)
     5. the DOI link itself, then the PDF listed on the publisher's article page
   Like the ILL checker, a PDF only counts if it starts with %PDF, ends with %%EOF
   (not cut off), and isn't Brill's free preview. Sites that only serve a real
   browser window (Cloudflare, AWS WAF bot checks; EBSCO's own viewer) can be
   opened in a tab: the helper keeps the PDF as soon as the tab receives it
   ("Get it in a browser tab", the ILL checker's PDF Preview tab). */

const VERSION = chrome.runtime.getManifest().version;
const MAX_BYTES = 80 * 1024 * 1024;

chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ping"){
    if (sender.tab && sender.tab.id >= 0) allowPanel(sender.tab.id).then(() => reply({ ok:true, version:VERSION, panel:true }), () => reply({ ok:true, version:VERSION, panel:false }));
    else reply({ ok:true, version:VERSION, panel:false });
    return true;
  }
  if (msg.type === "openInTab"){ reply(openInTab(msg)); return; }
  if (msg.type === "tabStatus"){ reply(tabStatus(msg.id)); return; }
  if (msg.type === "tabCancel"){ endCapture(msg.id, { state:"err", reason:"Cancelled." }); reply({ ok:true }); return; }
  if (msg.type === "fetchPdf"){
    fetchPdf(msg).then(reply, e => reply({ ok:false, reason:"The helper failed: " + (e && e.message || e) }));
    return true;   // answer comes later
  }
});

/* ---------- viewer panel ----------
   Many sites send a header that says "don't show me inside another page".
   Only for frames inside a Lending Review tab, drop that header so the page can
   show in Lending Review's viewer panel. Other tabs and sites are untouched. */
async function allowPanel(tabId){
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds:[tabId],
    addRules:[{ id:tabId, priority:1,
      action:{ type:"modifyHeaders", responseHeaders:[
        { header:"x-frame-options", operation:"remove" },
        { header:"content-security-policy", operation:"remove" } ] },
      condition:{ tabIds:[tabId], resourceTypes:["sub_frame"] } }]
  });
}
chrome.tabs.onRemoved.addListener(id => { chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds:[id] }).catch(() => {}); });

/* ---------- helpers ---------- */
const hostOf = u => { try { return new URL(u).host; } catch(e){ return String(u || ""); } };
const unescapeHtml = s => String(s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const abs = (u, base) => { try { return new URL(unescapeHtml(u), base).href; } catch(e){ return null; } };

function metaContent(html, name){
  for (const tag of String(html).match(/<meta[^>]*>/gi) || []){
    const n = (tag.match(/\s(?:name|property)\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (n && n.toLowerCase() === name.toLowerCase()){
      const c = (tag.match(/\scontent\s*=\s*"([^"]*)"/i) || tag.match(/\scontent\s*=\s*'([^']*)'/i) || [])[1];
      if (c) return unescapeHtml(c);
    }
  }
  return null;
}
function pdfLinkTag(html){
  for (const tag of String(html).match(/<link[^>]*>/gi) || []){
    if (/application\/pdf/i.test(tag)){ const h = (tag.match(/href\s*=\s*["']([^"']+)["']/i) || [])[1]; if (h) return unescapeHtml(h); }
  }
  return null;
}
const isPreviewPdf = u => /\/previewpdf\//i.test(String(u || ""));
function brillPdfUrls(url){
  const m = String(url || "").match(/^(https?:\/\/[\w.-]*brill\.com)(\/[^?#]*)/i); if (!m) return null;
  let [, base, path] = m;
  const prev = path.match(/^\/previewpdf(\/.+)$/); if (prev) path = "/downloadpdf" + prev[1];
  const rest = (path.match(/^\/downloadpdf(\/.+)\.(?:pdf|xml)$/) || path.match(/^\/(?:display|view)(\/.+)\.xml$/) || [])[1];
  return rest ? [base + "/downloadpdf" + rest + ".pdf", base + "/downloadpdf" + rest + ".xml"] : null;
}
function degruyterPdfUrl(url, doi){
  const m = String(url || "").match(/^(https?:\/\/[\w.-]*degruyter(?:brill)?\.com)/i); if (!m) return null;
  const d = (String(url).match(/\/document\/doi\/(10\.[^?#]+?)\/[a-z]+(?:[?#]|$)/i) || [])[1] || doi || "";
  return /^10\.\d+\//.test(d) ? m[1] + "/document/doi/" + d + "/pdf" : null;
}
function pagePdfCandidates(html, pageUrl, doi){
  const out = [], seen = new Set();
  const add = (u, route) => { if (u && !seen.has(u) && !isPreviewPdf(u)){ seen.add(u); out.push({ url:u, route }); } };
  let listed = metaContent(html, "citation_pdf_url") || pdfLinkTag(html);
  if (listed) listed = abs(listed, pageUrl);
  const brill = brillPdfUrls(pageUrl);
  if (brill || (listed && brillPdfUrls(listed))){
    const btn = (String(html).match(/href\s*=\s*["']([^"']*\/downloadpdf\/[^"']*)["']/i) || [])[1];
    if (btn) add(abs(btn, pageUrl), "pagerule");
    for (const u of brill || []) add(u, "pagerule");
    if (listed) for (const u of (isPreviewPdf(listed) ? brillPdfUrls(listed) || [] : [listed])) add(u, "page");
  } else {
    add(listed, "page");
    add(degruyterPdfUrl(pageUrl, doi), "pagerule");
  }
  return out;
}
function pageRedirect(html){
  const m = String(html).match(/<meta[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["']([^"']+)["']/i) ||
            String(html).match(/<meta[^>]*content\s*=\s*["']([^"']+)["'][^>]*http-equiv\s*=\s*["']?refresh/i);
  let t = m && (m[1].match(/url\s*=\s*'?([^']+)'?/i) || [])[1];
  if (!t && html.length < 20000) t = (html.match(/location\.replace\(\s*["']([^"']+)["']/) || html.match(/location\.href\s*=\s*["']([^"']+)["']/) || html.match(/window\.location\s*=\s*["']([^"']+)["']/) || [])[1];
  return t ? unescapeHtml(t) : null;
}
const looksLikeBotCheck = (status, html) => (status === 403 || status === 503 || status === 429) &&
  /cf-chl|challenge-platform|captcha|are you a robot|verify you are human|Just a moment|perimeterx|datadome/i.test(html);
/* The ILL checker's IsBotCheck: AWS CloudFront/WAF answers non-browser requests with
   an x-amzn-waf-action header, or status 202 and an empty body (De Gruyter Brill);
   Cloudflare marks its challenges with cf-mitigated: challenge. */
function isBotCheck(resp, length, text){
  const h = k => (resp.headers && resp.headers.get(k)) || "";
  if (h("x-amzn-waf-action")) return true;
  if (/^challenge$/i.test(h("cf-mitigated"))) return true;
  if (resp.status === 202 && (length || 0) < 1000) return true;
  return text != null && looksLikeBotCheck(resp.status, text);
}
const isEbscoHost = u => /(^|\.)(ebsco|ebscohost)\.com$/i.test(hostOf(u).replace(/:\d+$/, ""));

async function get(url, accept){
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 30000);
  try { return await fetch(url, { credentials:"include", redirect:"follow", signal:ctl.signal, headers:{ "Accept": accept || "text/html,application/xhtml+xml,application/pdf,*/*" } }); }
  finally { clearTimeout(t); }
}
/* A complete PDF ends with %%EOF, perhaps followed by a little whitespace. Only the
   last 2 KB are checked: a linearized PDF also has one near the start. */
function pdfComplete(buf){
  const tail = new Uint8Array(buf.slice(Math.max(0, buf.byteLength - 2048)));
  let s = ""; for (const b of tail) s += String.fromCharCode(b);
  return s.includes("%%EOF");
}
async function readPdf(resp){
  if (isPreviewPdf(resp.url)) return { why:"the site sent only its free preview pages, not the full text (it may not see Bowdoin's access for this item)" };
  const buf = await resp.arrayBuffer();
  if (isBotCheck(resp, buf.byteLength, null)) return { why:"only a regular browser window gets it (bot check)", bot:true };
  if (buf.byteLength > MAX_BYTES) return { why:"the file is too large (" + Math.round(buf.byteLength / 1048576) + " MB)" };
  const head = new Uint8Array(buf.slice(0, 1024));
  let s = ""; for (const b of head) s += String.fromCharCode(b);
  const at = s.indexOf("%PDF-");
  if (at < 0) return { why:"the site sent a web page, not a PDF" };
  if (buf.byteLength < 20000) return { why:"the PDF is suspiciously small (" + buf.byteLength + " bytes), probably a cover page" };
  if (!pdfComplete(buf)) return { why:"the PDF was cut off part-way (no end-of-file marker)" };
  return { buf };
}
function toBase64(buf){
  const bytes = new Uint8Array(buf); let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/* ---------- EBSCO (EBSCOhost Integration Toolkit, as in the ILL checker) ----------
   Signs in with the EIT profile (customerID.groupID.profileID) and password, lists
   the profile's databases (Info), searches them by DOI and then by title + author
   (Search), and if the matching record lists a PDF link, downloads it.
   Off unless Lending Review sends a profile and password. */
const EIT_BASE = "https://eit.ebscohost.com/Services/SearchService.asmx";
const eitDbs = new Map();   // profile -> database short names
async function eitGet(eb, method, params){
  const url = EIT_BASE + "/" + method + "?prof=" + encodeURIComponent(eb.profile) + "&pwd=" + encodeURIComponent(eb.password) + (params ? "&" + params : "");
  let r; try { r = await get(url, "application/xml, text/xml"); } catch(e){ throw new Error("EBSCO didn't answer (" + (e.name === "AbortError" ? "timed out" : e.message) + ")"); }
  const text = await r.text();
  // the address holds the password, so it is never put in a message
  if (!r.ok) throw new Error("EBSCO: " + (text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || "HTTP " + r.status));
  return text;
}
const xmlTags = (xml, name) => { const re = new RegExp("<(?:[\\w-]+:)?" + name + "\\b([^>]*)>([\\s\\S]*?)</(?:[\\w-]+:)?" + name + ">", "gi"); const out = []; let m; while ((m = re.exec(xml))) out.push({ attrs:m[1], body:m[2] }); return out; };
const xmlText = s => unescapeHtml(String(s || "").replace(/<[^>]+>/g, "")).trim();
async function eitDatabases(eb){
  if (eitDbs.has(eb.profile)) return eitDbs.get(eb.profile);
  const text = await eitGet(eb, "Info", "");
  const list = [...new Set([...text.matchAll(/<(?:[\w-]+:)?db\b[^>]*\bshortName\s*=\s*"([^"]+)"/gi)].map(m => m[1]))];
  if (!list.length) throw new Error("EBSCO didn't list any databases for this profile. It said: " + text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200));
  eitDbs.set(eb.profile, list);
  return list;
}
const STOP = new Set("a an the of and in on for to with from by at as or not".split(" "));
const words = s => (String(s || "").toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length > 1 && !STOP.has(w));
function titleOverlap(want, got){ const W = words(want), G = new Set(words(got)); return W.length ? W.filter(w => G.has(w)).length / W.length : 0; }
function eitRecords(xml){
  return xmlTags(xml, "rec").map(r => {
    const pdf = xmlText((xmlTags(r.body, "pdfLink")[0] || {}).body);
    const doiTag = (r.body.match(/<(?:[\w-]+:)?ui\b[^>]*type\s*=\s*"doi"[^>]*>([^<]*)</i) || [])[1];
    const hdr = (r.body.match(/<(?:[\w-]+:)?header\b([^>]*)>/i) || [])[1] || "";
    return { title: xmlText((xmlTags(r.body, "atl")[0] || xmlTags(r.body, "btl")[0] || {}).body),
             doi: doiTag ? xmlText(doiTag) : null, pdf: /^https?:\/\//.test(pdf) ? pdf : null,
             db: (hdr.match(/shortDbName\s*=\s*"([^"]+)"/) || [])[1] || "", an: (hdr.match(/uiTerm\s*=\s*"([^"]+)"/) || [])[1] || "" };
  });
}
function recordMatches(r, doi, title){
  const doiMatch = !!(doi && r.doi && r.doi.toLowerCase() === doi.toLowerCase());
  const titleMatch = !!title && titleOverlap(title, r.title) >= 0.8;
  return doiMatch || (titleMatch && !(doi && r.doi && !doiMatch));
}
async function ebscoFindPdf(eb, doi, title, author){
  const dbs = await eitDatabases(eb);
  const queries = [];
  if (doi) queries.push('"' + doi + '"');
  const w = words(title).slice(0, 8);
  if (w.length) queries.push("TI (" + w.join(" AND ") + ")" + (words(author)[0] ? " AND AU " + words(author)[0] : ""));
  let found = null;
  for (const q of queries){
    const xml = await eitGet(eb, "Search", "query=" + encodeURIComponent(q) + "&" + dbs.map(d => "db=" + encodeURIComponent(d)).join("&") +
      "&startrec=1&numrec=10&format=detailed&sort=relevance&authType=profile");
    for (const r of eitRecords(xml)) if (recordMatches(r, doi, title)){ if (r.pdf) return { url:r.pdf, rec:r }; found = r; }
  }
  return { why: found ? "found the record (" + found.db + " " + found.an + "), but EBSCO lists no PDF link for it" : "no matching record" };
}

/* ---------- the routes ---------- */
// skip: route names to leave out ("alma1", "free", "ebsco", "site", "doi", "page"...),
// sent when staff removed a wrong PDF, like the ILL checker's "Try again".
async function fetchPdf({ doi, oaUrls, almaLinks, chapterFirst, title, author, ebsco, skip }){
  doi = /^10\.\d+\//.test(doi || "") ? doi : "";
  const skipped = new Set(skip || []);
  const reasons = []; let botUrl = null, ebscoPage = null, ebscoPdf = null;
  let landing = doi ? "https://doi.org/" + doi : ((almaLinks || [])[0] || {}).url || "";

  const done = (buf, finalUrl, source, route) => ({ ok:true, base64:toBase64(buf), size:buf.byteLength, finalUrl, host:hostOf(finalUrl), source, route });
  // What a failed fetch tells Lending Review, with a browser-tab route when one would help
  const fail = reason => {
    const r = { ok:false, reason, landing, botUrl };
    if (botUrl){ r.browserUrl = botUrl; r.browserKind = "pdf"; }
    else if (ebscoPage){ r.browserUrl = ebscoPage; r.browserKind = "page"; }
    else if (ebscoPdf){ r.browserUrl = ebscoPdf; r.browserKind = "pdf"; }
    return r;
  };

  async function attempt(url, label, route){
    if (isPreviewPdf(url)){ const full = (brillPdfUrls(url) || [])[0]; if (!full) return { why:"only a preview PDF was offered" }; url = full; }
    let r; try { r = await get(url, "application/pdf,*/*"); } catch(e){ return { why:hostOf(url) + ": " + (e.name === "AbortError" ? "timed out" : e.message) }; }
    if (!r.ok){ const t = await r.text().catch(() => ""); if (isBotCheck(r, t.length, t)){ botUrl = botUrl || url; return { why:hostOf(url) + " only serves it to a regular browser window (bot check)" }; } return { why:hostOf(url) + ": HTTP " + r.status }; }
    const p = await readPdf(r);
    if (p.buf) return { result:done(p.buf, r.url, label, route) };
    if (p.bot) botUrl = botUrl || url;
    return { why:hostOf(r.url) + ": " + p.why };
  }

  // Follow one link to a PDF: the link itself, the PDF its page lists, a site rule, or a redirect page
  async function tryLink(link, label, route){
    let url = link, why = null;
    for (let hop = 1; hop <= 3; hop++){
      const direct = (brillPdfUrls(url) || [])[0] || degruyterPdfUrl(url, doi);
      if (direct){ const a = await attempt(direct, label, route); if (a.result) return a; why = a.why; }
      let r; try { r = await get(url); } catch(e){ return { why:hostOf(url) + ": " + (e.name === "AbortError" ? "timed out" : e.message) }; }
      const pageUrl = r.url, ctype = (r.headers.get("content-type") || "").toLowerCase();
      if (ctype.includes("application/pdf")){
        const p = await readPdf(r);
        if (p.bot) botUrl = botUrl || pageUrl;
        return p.buf ? { result:done(p.buf, pageUrl, label, route) } : { why:hostOf(pageUrl) + ": " + p.why };
      }
      const html = await r.text();
      if (isBotCheck(r, html.length, html)){ botUrl = botUrl || degruyterPdfUrl(pageUrl, doi) || (brillPdfUrls(pageUrl) || [])[0] || pageUrl; return { why:hostOf(pageUrl) + " only serves its pages to a regular browser window (bot check)" }; }
      if (route === "doi") landing = pageUrl;
      const cands = pagePdfCandidates(html, pageUrl, doi).filter(c => !skipped.has(c.route) || route !== "doi");
      if (!cands.length){
        let next = pageRedirect(html);
        if (!next){ const inner = pageUrl.match(/[?&]q?url=(https?(?:%3A|:)[^&]+)/i); if (inner) next = decodeURIComponent(inner[1]); }
        if (!next || hop === 3){
          if (isEbscoHost(pageUrl)){ ebscoPage = ebscoPage || link; return { why:"EBSCO shows the PDF in its own viewer (needs a click on PDF Full Text)" }; }
          return { why: why || (hostOf(pageUrl) + " doesn't list a PDF on its page") };
        }
        url = abs(next, pageUrl); continue;
      }
      for (const c of cands){ const a = await attempt(c.url, label, route === "doi" ? c.route : route); if (a.result) return a; why = a.why; }
      return { why };
    }
    return { why };
  }

  // Site rules for where the DOI points, then the DOI link and the publisher's page
  async function viaDoi(){
    if (!doi) return null;
    let target = null;
    try { const j = await (await get("https://doi.org/api/handles/" + doi + "?type=URL", "application/json")).json(); target = ((j.values || []).find(v => v.type === "URL") || {}).data?.value || null; } catch(e){}
    if (!skipped.has("site")){
      const rules = target && (brillPdfUrls(target) || (degruyterPdfUrl(target, doi) ? [degruyterPdfUrl(target, doi)] : null));
      for (const u of rules || []){ const a = await attempt(u, hostOf(target), "site"); if (a.result) return a.result; reasons.push(a.why); }
    }
    if (skipped.has("doi") && skipped.has("page") && skipped.has("pagerule")) return null;
    const t = await tryLink("https://doi.org/" + doi, "publisher", "doi");
    if (t.result) return t.result;
    reasons.push(t.why);
    return null;
  }

  // A book chapter with its own DOI: the chapter's page usually offers just the chapter,
  // while Bowdoin's ebook links often give the whole book. So try the chapter DOI first.
  if (chapterFirst){ const r = await viaDoi(); if (r) return r; }

  // 1. Bowdoin's online access, in Alma's order
  for (const [i, a] of (almaLinks || []).entries()){
    if (skipped.has("alma" + (i + 1)) || skipped.has("alma")) continue;
    const t = await tryLink(a.url, "Bowdoin: " + (a.name || hostOf(a.url)), "alma" + (i + 1));
    if (t.result) return t.result;
    reasons.push((a.name || hostOf(a.url)) + ": " + t.why);
  }
  // 2. Free open-access copies
  if (!skipped.has("free")) for (const u of oaUrls || []){
    const t = /\.pdf($|\?)|pdf=render|\/pdf\//i.test(u) ? await attempt(u, "free copy", "free") : await tryLink(u, "free copy", "free");
    if (t.result) return t.result;
    reasons.push("free copy: " + t.why);
  }
  // 3. EBSCO, by DOI or title + author
  if (!skipped.has("ebsco") && ebsco && ebsco.profile && ebsco.password && (doi || title)){
    try {
      const e = await ebscoFindPdf(ebsco, doi, title || "", author || "");
      if (e.url){
        const a = await attempt(e.url, "EBSCO", "ebsco");
        if (a.result) return a.result;
        ebscoPdf = ebscoPdf || e.url;
        reasons.push("EBSCO: " + a.why);
      } else reasons.push("EBSCO: " + e.why);
    } catch(err){ reasons.push(String(err.message || err)); }
  }
  if (!doi) return fail("No automatic download worked" + (reasons.length ? " (" + reasons.filter(Boolean).join("; ") + ")" : "") + ".");
  if (!chapterFirst){ const r = await viaDoi(); if (r) return r; }
  return fail("No automatic download worked (" + reasons.filter(Boolean).join("; ") + ").");
}

/* ---------- Get it in a browser tab ----------
   The ILL checker's PDF Preview tab, as a browser tab. Some sites only serve a
   real browser window (Cloudflare and AWS WAF bot checks), and EBSCO shows PDFs in
   its own viewer behind a "PDF Full Text" click. Lending Review asks to open the
   address in a tab; staff clear the check or click PDF Full Text there if asked.
   As soon as the tab receives a PDF, the helper downloads that same address again
   (the tab's check cookies now let it through), checks it like any other PDF, and
   Lending Review collects it. Nothing is clicked on the publisher's site.
   One PDF per tab, for 15 minutes. */
const captures = new Map();   // id -> { tabId, state, ... }
let captureSeq = 0;
const CAPTURE_MS = 15 * 60 * 1000;
function openInTab({ url, kind }){
  if (!/^https?:\/\//i.test(url || "")) return { ok:false, reason:"That isn't a web address." };
  const id = String(++captureSeq) + "-" + Date.now();
  const cap = { id, url, kind: kind || "pdf", state:"wait", note:"Opening the tab…", started:Date.now(), tabId:null, seen:new Set() };
  captures.set(id, cap);
  chrome.tabs.create({ url, active:true }).then(tab => {
    cap.tabId = tab.id;
    cap.note = cap.kind === "page" ? "Waiting for you to click PDF Full Text in the new tab" : "Waiting for the PDF to open in the new tab";
  }, e => endCapture(id, { state:"err", reason:"Couldn't open a tab: " + (e && e.message || e) }));
  return { ok:true, id };
}
function tabStatus(id){
  const cap = captures.get(id);
  if (!cap) return { state:"err", reason:"That browser-tab fetch has ended (the helper was restarted). Try again." };
  if (cap.state === "wait" && Date.now() - cap.started > CAPTURE_MS) endCapture(id, { state:"err", reason:"No PDF arrived in the tab within 15 minutes." });
  const out = { state:cap.state, note:cap.note, reason:cap.reason };
  if (cap.state === "done"){ Object.assign(out, cap.result); captures.delete(id); }
  else if (cap.state === "err") captures.delete(id);
  return out;
}
function endCapture(id, patch){ const cap = captures.get(id); if (cap) Object.assign(cap, patch); }
const headerOf = (details, name) => ((details.responseHeaders || []).find(h => h.name.toLowerCase() === name) || {}).value || "";
async function catchPdf(cap, url){
  if (cap.seen.has(url)) return;
  cap.seen.add(url);
  cap.note = "The PDF opened in the tab. Downloading it…";
  let r; try { r = await get(url, "application/pdf,*/*"); } catch(e){ cap.note = "The tab got a PDF, but downloading it again failed (" + e.message + "). Still watching the tab: try the viewer's download button."; return; }
  const p = r.ok ? await readPdf(r) : { why:"HTTP " + r.status };
  if (!p.buf){ cap.note = "The tab got a PDF, but " + p.why + ". Still watching the tab."; return; }
  cap.result = { ok:true, base64:toBase64(p.buf), size:p.buf.byteLength, finalUrl:r.url, host:hostOf(r.url), source:"browser tab", route:"browser" };
  cap.state = "done"; cap.note = "Got it.";
  if (cap.tabId != null) chrome.tabs.remove(cap.tabId).catch(() => {});
}
if (chrome.webRequest && chrome.webRequest.onHeadersReceived){
  chrome.webRequest.onHeadersReceived.addListener(details => {
    if (details.tabId < 0 || details.statusCode !== 200) return;
    const cap = [...captures.values()].find(c => c.tabId === details.tabId && c.state === "wait");
    if (!cap) return;
    const ctype = headerOf(details, "content-type").toLowerCase(), disp = headerOf(details, "content-disposition");
    if (ctype.includes("application/pdf") || /\.pdf\b/i.test(disp) || (ctype.includes("octet-stream") && /\.pdf(\?|$)/i.test(details.url))) catchPdf(cap, details.url);
  }, { urls:["<all_urls>"] }, ["responseHeaders"]);
}
chrome.tabs.onRemoved.addListener(tabId => {
  for (const cap of captures.values()) if (cap.tabId === tabId && cap.state === "wait") Object.assign(cap, { state:"err", reason:"The tab was closed before a PDF arrived." });
});
