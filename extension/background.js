/* RSCVD Lending Review: PDF helper.
   Lending Review (a web page) can't download PDFs from publishers' sites: browsers
   block that. This extension does the download for it, as this browser, so it uses
   the same Bowdoin access (campus network or proxy sign-in) staff have here.
   It only answers https://r-boulanger.github.io (see manifest "externally_connectable").
   The route order follows the ILL-Addons FetchPdf (StrategyAgent.lua):
     1. Bowdoin's online access links from Alma, in Alma's order
     2. a free open-access copy
     3. site rules for where the DOI points (Brill, De Gruyter Brill)
     4. the DOI link itself, then the PDF listed on the publisher's article page */

const VERSION = chrome.runtime.getManifest().version;
const MAX_BYTES = 80 * 1024 * 1024;

chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ping"){
    if (sender.tab && sender.tab.id >= 0) allowPanel(sender.tab.id).then(() => reply({ ok:true, version:VERSION, panel:true }), () => reply({ ok:true, version:VERSION, panel:false }));
    else reply({ ok:true, version:VERSION, panel:false });
    return true;
  }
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

async function get(url, accept){
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 30000);
  try { return await fetch(url, { credentials:"include", redirect:"follow", signal:ctl.signal, headers:{ "Accept": accept || "text/html,application/xhtml+xml,application/pdf,*/*" } }); }
  finally { clearTimeout(t); }
}
async function readPdf(resp){
  const buf = await resp.arrayBuffer();
  if (buf.byteLength > MAX_BYTES) return { why:"the file is too large (" + Math.round(buf.byteLength / 1048576) + " MB)" };
  const head = new Uint8Array(buf.slice(0, 1024));
  let s = ""; for (const b of head) s += String.fromCharCode(b);
  const at = s.indexOf("%PDF-");
  if (at < 0) return { why:"the site sent a web page, not a PDF" };
  if (buf.byteLength < 20000) return { why:"the PDF is suspiciously small (" + buf.byteLength + " bytes), probably a cover page" };
  return { buf };
}
function toBase64(buf){
  const bytes = new Uint8Array(buf); let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/* ---------- the routes ---------- */
async function fetchPdf({ doi, oaUrls, almaLinks, chapterFirst }){
  doi = /^10\.\d+\//.test(doi || "") ? doi : "";
  const reasons = []; let botUrl = null; let landing = doi ? "https://doi.org/" + doi : ((almaLinks || [])[0] || {}).url || "";

  const done = (buf, finalUrl, source, route) => ({ ok:true, base64:toBase64(buf), size:buf.byteLength, finalUrl, host:hostOf(finalUrl), source, route });

  async function attempt(url, label, route){
    if (isPreviewPdf(url)){ const full = (brillPdfUrls(url) || [])[0]; if (!full) return { why:"only a preview PDF was offered" }; url = full; }
    let r; try { r = await get(url, "application/pdf,*/*"); } catch(e){ return { why:hostOf(url) + ": " + (e.name === "AbortError" ? "timed out" : e.message) }; }
    if (!r.ok){ const t = await r.text().catch(() => ""); if (looksLikeBotCheck(r.status, t)){ botUrl = botUrl || url; return { why:hostOf(url) + " only serves it to a regular browser window (bot check)" }; } return { why:hostOf(url) + ": HTTP " + r.status }; }
    const p = await readPdf(r);
    if (p.buf) return { result:done(p.buf, r.url, label, route) };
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
        return p.buf ? { result:done(p.buf, pageUrl, label, route) } : { why:hostOf(pageUrl) + ": " + p.why };
      }
      const html = await r.text();
      if (looksLikeBotCheck(r.status, html)){ botUrl = botUrl || pageUrl; return { why:hostOf(pageUrl) + " only serves its pages to a regular browser window (bot check)" }; }
      if (route === "doi") landing = pageUrl;
      const cands = pagePdfCandidates(html, pageUrl, doi);
      if (!cands.length){
        let next = pageRedirect(html);
        if (!next){ const inner = pageUrl.match(/[?&]q?url=(https?(?:%3A|:)[^&]+)/i); if (inner) next = decodeURIComponent(inner[1]); }
        if (!next || hop === 3) return { why: why || (hostOf(pageUrl) + " doesn't list a PDF on its page" + (/ebsco/i.test(pageUrl) ? " (EBSCO opens PDFs in its own viewer)" : "")) };
        url = abs(next, pageUrl); continue;
      }
      for (const c of cands){ const a = await attempt(c.url, label, route); if (a.result) return a; why = a.why; }
      return { why };
    }
    return { why };
  }

  // Routes 3 and 4: site rules for where the DOI points, then the DOI link and the publisher's page
  async function viaDoi(){
    if (!doi) return null;
    let target = null;
    try { const j = await (await get("https://doi.org/api/handles/" + doi + "?type=URL", "application/json")).json(); target = ((j.values || []).find(v => v.type === "URL") || {}).data?.value || null; } catch(e){}
    const rules = target && (brillPdfUrls(target) || (degruyterPdfUrl(target, doi) ? [degruyterPdfUrl(target, doi)] : null));
    for (const u of rules || []){ const a = await attempt(u, hostOf(target), "site"); if (a.result) return a.result; reasons.push(a.why); }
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
    const t = await tryLink(a.url, "Bowdoin: " + (a.name || hostOf(a.url)), "alma" + (i + 1));
    if (t.result) return t.result;
    reasons.push((a.name || hostOf(a.url)) + ": " + t.why);
  }
  // 2. Free open-access copies
  for (const u of oaUrls || []){
    const t = /\.pdf($|\?)|pdf=render|\/pdf\//i.test(u) ? await attempt(u, "free copy", "free") : await tryLink(u, "free copy", "free");
    if (t.result) return t.result;
    reasons.push("free copy: " + t.why);
  }
  if (!doi) return { ok:false, reason:"No automatic download worked" + (reasons.length ? " (" + reasons.join("; ") + ")" : "") + ".", landing, botUrl };
  if (!chapterFirst){ const r = await viaDoi(); if (r) return r; }
  return { ok:false, reason:"No automatic download worked (" + reasons.filter(Boolean).join("; ") + ").", landing, botUrl };
}
