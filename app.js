/* app.js: the review queue. State lives in this browser's localStorage. */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const mark = k => ({ok:"✓", warn:"!", bad:"✗", info:"•"}[k]);
const checkList = items => '<ul class="checks">' + items.map(([k, t]) => '<li><span class="mark m-' + k + '">' + mark(k) + "</span><span>" + t + "</span></li>").join("") + "</ul>";
const APP_URL = location.href.split("#")[0].replace(/index\.html$/, "");

/* ---------------------------------------------------------------
   Queue state
   items[tn] = { req, auto:{status, reasons, online:[names], free, checkedAt, error}, flag, note, saved, gone }
   flag: "available" | "unavailable" | "supplied" | null (staff decision, wins over auto)
   --------------------------------------------------------------- */
const KEY = "rscvd-queue-v1";
let Q = load();
function load(){ try { return JSON.parse(localStorage.getItem(KEY)) || { items:{}, order:[] }; } catch(e){ return { items:{}, order:[] }; } }
let save = function(){ localStorage.setItem(KEY, JSON.stringify(Q)); };

function importRequests(list, complete){
  const incoming = list.map(cleanRequest).filter(r => r.tn);
  const seen = new Set(incoming.map(r => r.tn));
  let added = 0;
  // Requests first seen in this collection make up the New tab. A full collection starts a new
  // batch; a single request sent from its own page joins the current batch.
  const stamp = complete || !Q.lastImport ? new Date().toISOString() : Q.lastImport;
  if (complete || !Q.lastImport){ Q.prevImport = Q.lastImport || null; Q.lastImport = stamp; }
  for (const r of incoming){
    const it = Q.items[r.tn];
    if (!it){ Q.items[r.tn] = { req:r, auto:null, flag:null, firstSeen:stamp }; added++; }
    else { it.req = { ...it.req, ...r }; it.gone = false; }
  }
  // A full collection that no longer lists a request means someone else filled it or it was withdrawn
  if (complete) for (const tn of Object.keys(Q.items)) if (!seen.has(tn) && !Q.items[tn].gone) Q.items[tn].gone = true;
  Q.order = [...new Set([...incoming.map(r => r.tn), ...Q.order])].filter(tn => Q.items[tn]);
  Q.order.sort((a, b) => +b - +a);
  Q.importedAt = new Date().toISOString();
  save();
  return { added, total:incoming.length, seenBefore:incoming.length - added };
}
/* Marked "Can supply" (or saved) but not yet marked Supplied in RSCVD */
const toSupply = it => it.flag === "available";
const isNew = it => it.firstSeen && it.firstSeen === Q.lastImport && !it.flag;

/* What a request counts as right now */
function cat(it){
  if (it.flag === "supplied") return "supplied";
  if (it.flag === "unavailable") return "unavailable";
  if (it.flag === "available") return "available";
  if (it.pdf && it.pdf.status === "whole") return "check";   // a whole ebook came back for a chapter request
  if (!it.auto) return "pending";
  if (it.auto.error) return "check";
  return ({ online:"available", free:"available", print:"print", check:"check", none:"unavailable" })[it.auto.status] || "check";
}
const CATS = [
  ["new", "New"], ["tosupply", "To supply"], ["pdf", "PDF found"], ["available", "Likely available"], ["print", "Print only"], ["check", "Needs a look"],
  ["unavailable", "Not available"], ["supplied", "Supplied"], ["all", "All"]
];
const BADGE = { available:"Likely available", print:"Print only", check:"Needs a look", unavailable:"Not available", supplied:"Supplied", pending:"Checking…" };
let TAB = "available", SEL = null, FILTER = "";

/* ---------------------------------------------------------------
   Automatic check of every request: Europe PMC (PMIDs), then Alma
   --------------------------------------------------------------- */
let RUNNING = false, DONE = 0, TODO = 0;
async function checkOne(tn){
  const it = Q.items[tn]; if (!it) return;
  let q = it.req, epmc = null;
  try { if (q.pmid || q.doi) epmc = await europePMC(q); } catch(e){}
  q = enrich(q, epmc);
  try {
    const alma = await almaLookup(q);
    const d = decideAvailability(q, alma, epmc);
    it.auto = { status:d.status, reasons:d.reasons, online:d.online.map(o => ({ name:o.name, coverage:o.coverage, url:o.url })),
                print:d.print, free:d.free, epmc, checkedAt:new Date().toISOString() };
  } catch(e){
    it.auto = { status:"check", error:e.message, reasons:["Automatic check failed: " + e.message], checkedAt:new Date().toISOString(), epmc };
  }
}
async function checkAll(force){
  if (RUNNING) return;
  const tns = Q.order.filter(tn => !Q.items[tn].gone && (force || !Q.items[tn].auto));
  if (!tns.length) return;
  RUNNING = true; DONE = 0; TODO = tns.length; renderTabs();
  const queue = tns.slice();
  const worker = async () => { while (queue.length){ const tn = queue.shift(); await checkOne(tn); DONE++; save(); if (DONE % 5 === 0 || !queue.length){ renderTabs(); renderList(); } if (tn === SEL) renderDetail(); } };
  await Promise.all([worker(), worker(), worker(), worker()]);
  RUNNING = false; save(); renderTabs(); renderList();
  fetchAll();
}

/* ---------------------------------------------------------------
   Automatic PDF fetching, through the PDF helper extension
   (extension/ in this repo). Web pages can't download from
   publishers' sites; the extension does it as this browser, with
   its Bowdoin access. Found PDFs are kept in this browser until saved.
   --------------------------------------------------------------- */
const EXT_ID = "pfmammaijjbbecpinikdffifaenpbkam";
let HELPER = null, FETCHING = false, FDONE = 0, FTODO = 0;
const hasPdf = it => it.pdf && it.pdf.status === "found" && it.flag !== "supplied" && it.flag !== "unavailable";
function helperCall(msg){
  return new Promise(ok => {
    try {
      if (!(window.chrome && chrome.runtime && chrome.runtime.sendMessage)) return ok(null);
      chrome.runtime.sendMessage(EXT_ID, msg, r => { if (chrome.runtime.lastError) ok(null); else ok(r); });
    } catch(e){ ok(null); }
  });
}
let PANEL_ALL = false;   // helper 1.1+ lets any site show in the viewer panel
async function detectHelper(){ const r = await helperCall({ type:"ping" }); HELPER = r && r.ok ? r.version : null; PANEL_ALL = !!(r && r.panel); return HELPER; }

async function oaUrlsFor(it){
  const q = enrich(it.req, it.auto && it.auto.epmc), out = [];
  const e = it.auto && it.auto.epmc;
  if (e && e.oa && e.pdf) out.push(e.pdf);
  if (q.doi){
    try {
      const w = await (await fetch("https://api.openalex.org/works/doi:" + encodeURIComponent(q.doi) + (cfg.email ? "?mailto=" + encodeURIComponent(cfg.email) : ""))).json();
      const pages = [];
      for (const loc of [w.best_oa_location, ...(w.locations || [])]) if (loc && loc.is_oa){
        if (q.pubverRequired && loc.version && loc.version !== "publishedVersion") continue;
        if (loc.pdf_url) out.push(loc.pdf_url);
        else if (loc.landing_page_url) pages.push(loc.landing_page_url);   // the helper reads the PDF its page lists
      }
      if (!out.length && w.open_access && w.open_access.oa_url) out.push(w.open_access.oa_url);   // the ILL checker's OpenAlex free copy
      out.push(...pages);
    } catch(err){}
    if (cfg.email) try { const u = await SOURCES.unpaywall(q.doi); if (u && u.url && !(q.pubverRequired && u.version && u.version !== "publishedVersion")) out.push(u.url); } catch(err){}
  }
  return [...new Set(out)].slice(0, 5);
}

async function fetchOne(tn){
  const it = Q.items[tn]; if (!it) return;
  const q = enrich(it.req, it.auto && it.auto.epmc);
  const oaUrls = await oaUrlsFor(it);
  const almaLinks = ((it.auto && it.auto.online) || []).filter(o => o.url).map(o => ({ name:o.name, url:o.url }));
  // A chapter: look up the chapter's own DOI and pages, and try the chapter's page first
  let doi = q.doi || "", chapterFirst = false;
  if (q.kind === "chapter"){
    if (!it.chapter) try { it.chapter = (await chapterMeta(q)) || {}; } catch(e){ it.chapter = {}; }
    if (it.chapter.doi){ doi = it.chapter.doi; chapterFirst = true; }
  }
  let r = null;
  // Routes that gave a wrong PDF before (removed by staff) are skipped, like the ILL checker's "Try again"
  const skip = (it.pdf && it.pdf.skip) || [];
  const title = (q.kind === "book" ? q.jtitle : q.atitle) || q.jtitle || "";
  const author = surname(String(q.au || "").split(";")[0]) || "";
  if (HELPER) r = await helperCall({ type:"fetchPdf", tn, doi, oaUrls, almaLinks, chapterFirst, title, author, skip, ebsco:ebscoCfg() });
  else {
    // Without the helper only a few free sites (like arXiv) let a web page download from them
    for (const u of oaUrls){
      try { const resp = await fetch(u); const buf = await resp.arrayBuffer(); const head = String.fromCharCode(...new Uint8Array(buf.slice(0, 5)));
            if (head === "%PDF-" && buf.byteLength > 20000){ r = { ok:true, buf, size:buf.byteLength, host:new URL(resp.url).host, source:"free copy" }; break; } } catch(e){}
    }
    if (!r) r = { ok:false, reason:"The PDF helper isn't installed, so only a few free sites can be downloaded from here.", landing:q.doi ? "https://doi.org/" + q.doi : "" };
  }
  if (!r) r = { ok:false, reason:"The PDF helper didn't answer." };
  if (r.ok){
    const buf = r.buf || Uint8Array.from(atob(r.base64), c => c.charCodeAt(0)).buffer;
    it.pdf = { status:"found", source:r.source, host:r.host, size:buf.byteLength, route:r.route || "", skip, at:new Date().toISOString() };
    await storeFetched(tn, it, q, { buf, source:r.source, host:r.host, finalUrl:r.finalUrl || "" });
  } else {
    it.pdf = { status:"failed", reason:r.reason, landing:r.landing || "", botUrl:r.botUrl || "", browserUrl:r.browserUrl || "", browserKind:r.browserKind || "",
               skip, at:new Date().toISOString(), helper:!!HELPER };
  }
  save();
}
/* EBSCO (EBSCOhost Integration Toolkit) sign-in, as in the ILL checker's EbscoProfile and
   EbscoPassword settings. Kept in this browser only; sent only to the PDF helper. */
function ebscoCfg(){ const profile = localStorage.getItem("rscvd-ebsco-profile") || "", password = localStorage.getItem("rscvd-ebsco-password") || "";
  return profile && password ? { profile, password } : null; }

/* Get it in a browser tab (helper 1.4+): for sites that only serve a real browser
   window (bot checks) or show PDFs in their own viewer (EBSCO). The helper opens the
   address in a tab and keeps the PDF as soon as the tab receives it. */
async function fetchInTab(tn, onNote){
  const it = Q.items[tn]; const f = it && it.pdf; if (!f || !f.browserUrl) return false;
  const start = await helperCall({ type:"openInTab", url:f.browserUrl, kind:f.browserKind || "pdf" });
  if (!start || !start.ok){ onNote((start && start.reason) || "The PDF helper didn't answer. It needs version 1.4 for this."); return false; }
  for (;;){
    await new Promise(ok => setTimeout(ok, 1500));
    const s = await helperCall({ type:"tabStatus", id:start.id });
    if (!s){ onNote("The PDF helper stopped answering."); return false; }
    if (s.state === "wait"){ onNote(s.note || "Waiting for the PDF…"); continue; }
    if (s.state === "err"){ onNote(s.reason || "Something went wrong."); return false; }
    const buf = Uint8Array.from(atob(s.base64), c => c.charCodeAt(0)).buffer;
    const q = enrich(it.req, it.auto && it.auto.epmc);
    it.pdf = { status:"found", source:s.source, host:s.host, size:buf.byteLength, route:"browser", skip:f.skip || [], at:new Date().toISOString() };
    await storeFetched(tn, it, q, { buf, source:s.source, host:s.host, finalUrl:s.finalUrl || "" });
    save();
    return true;
  }
}
/* Store a fetched PDF. For a chapter request, a whole-book PDF is cut down to the
   chapter when chapter.js can find it confidently; otherwise it's kept whole and the
   request goes to "Needs a look" with a suggested range to cut by hand. */
async function storeFetched(tn, it, q, rec){
  if (q.kind === "chapter" && q.atitle){
    it.pdf.chk = 1;
    let c = null;
    try { c = await cutChapter(rec.buf, q, q.pages || (it.chapter && it.chapter.pages) || ""); }
    catch(e){ c = { ok:false, total:null, suggest:null, why:"The chapter check couldn't read this PDF (" + e.message + "). Check that it's only the chapter." }; }
    if (c && c.ok){
      await pdfPut(tn, { ...rec, buf:c.buf, full:rec.buf });
      it.pdf.cut = { from:c.from, to:c.to, total:c.total, how:c.how }; it.pdf.size = c.buf.byteLength;
      return;
    }
    if (c){
      await pdfPut(tn, { ...rec, full:rec.buf });
      Object.assign(it.pdf, { status:"whole", why:c.why, suggest:c.suggest, total:c.total });
      return;
    }
  }
  await pdfPut(tn, rec);
}
/* PDFs fetched before the chapter check existed: check them once */
async function recheckChapters(){
  for (const tn of Q.order){
    const it = Q.items[tn];
    if (!it || !it.pdf || it.pdf.status !== "found" || it.pdf.chk || it.saved) continue;
    const q = enrich(it.req, it.auto && it.auto.epmc);
    if (q.kind !== "chapter" || !q.atitle){ continue; }
    const v = await pdfGet(tn); if (!v || !v.buf) continue;
    if (!it.chapter) try { it.chapter = (await chapterMeta(q)) || {}; } catch(e){ it.chapter = {}; }
    await storeFetched(tn, it, q, v); save();
  }
  renderTabs(); renderList(); if (SEL) renderDetail();
}
async function fetchAll(force){
  if (FETCHING || RUNNING) return;
  await detectHelper();
  const tns = Q.order.filter(tn => { const it = Q.items[tn]; return it && !it.gone && cat(it) === "available" && !it.saved &&
    (force ? !hasPdf(it) : (!it.pdf || (it.pdf.status === "failed" && !it.pdf.helper && HELPER))); });
  if (!tns.length) return;
  FETCHING = true; FDONE = 0; FTODO = tns.length; renderTabs();
  const queue = tns.slice();
  const worker = async () => { while (queue.length){ const tn = queue.shift(); try { await fetchOne(tn); } catch(e){} FDONE++; renderTabs(); if (FDONE % 3 === 0 || !queue.length) renderList(); if (tn === SEL) renderDetail(); } };
  await Promise.all([worker(), worker()]);
  FETCHING = false; renderTabs(); renderList();
}

/* ---------------------------------------------------------------
   Tabs and list
   --------------------------------------------------------------- */
function visible(){ return Q.order.map(tn => Q.items[tn]).filter(it => it && !it.gone); }
function renderTabs(){
  const v = visible(), n = {};
  for (const it of v){ const c = cat(it); n[c] = (n[c] || 0) + 1; }
  n.all = v.length;
  n.pdf = v.filter(hasPdf).length;
  n.tosupply = v.filter(toSupply).length;
  n.new = v.filter(isNew).length;
  $("tabs").innerHTML = CATS.map(([k, label]) => '<button data-tab="' + k + '" class="' + (TAB === k ? "on" : "") + '">' + label + '<span class="n">' + (n[k] || 0) + "</span></button>").join("") +
    '<span class="grow"></span><span class="prog">' + (RUNNING ? "Checking Bowdoin's access… " + DONE + " of " + TODO : FETCHING ? "Fetching PDFs… " + FDONE + " of " + FTODO : Q.importedAt ? "Collected " + new Date(Q.importedAt).toLocaleString([], { month:"short", day:"numeric", hour:"numeric", minute:"2-digit" }) : "") + "</span>";
  $("tabs").querySelectorAll("button[data-tab]").forEach(b => b.onclick = () => { TAB = b.dataset.tab; renderTabs(); renderList(); });
}

function itemTitle(q){ return q.atitle ? "<b>" + esc(q.atitle) + "</b> · <i>" + esc(q.jtitle || "") + "</i>" : "<b>" + esc(q.jtitle || "(no title)") + "</b>"; }
function renderList(){
  const pane = $("listPane");
  const v = visible();
  if (!v.length){ pane.innerHTML = setupHTML(); wireSetup(); return; }
  const f = FILTER.toLowerCase();
  const rows = v.filter(it => TAB === "all" || (TAB === "pdf" ? hasPdf(it) : TAB === "tosupply" ? toSupply(it) : TAB === "new" ? isNew(it) : cat(it) === TAB))
               .filter(it => !f || JSON.stringify(it.req).toLowerCase().includes(f));
  let h = (SUMMARY ? '<div class="muted" style="background:#fff;border:1px solid var(--line);border-left:4px solid var(--green);border-radius:6px;padding:8px 12px;margin-bottom:10px">' + esc(SUMMARY) + "</div>" : "") + '<div class="tools"><input type="search" id="q" placeholder="Search requests" value="' + esc(FILTER) + '">' +
          '<button id="btnRecheck" title="Run the automatic check again for every request">Re-check all</button></div>';
  if (!rows.length) h += '<div class="empty">' + (TAB === "new" ? "No new requests since the last collection." : "Nothing here.") + (RUNNING ? " Still checking…" : "") + "</div>";
  for (const it of rows){
    const q = it.req, c = cat(it);
    const why = it.flag ? "Marked by staff" + (it.note ? ": " + esc(it.note) : "") : it.auto ? esc((it.auto.reasons || [])[0] || "") : "";
    h += '<div class="item' + (q.tn === SEL ? " sel" : "") + '" data-tn="' + esc(q.tn) + '">' +
         '<div>' + (isNew(it) && TAB !== "new" ? '<span class="badge s-supplied" style="margin-right:6px">New</span>' : "") + '<span class="tn">' + esc(q.tn) + '</span> <span class="lib">· ' + esc(q.lib || "") + (q.year ? " · " + esc(q.year) : "") + "</span></div>" +
         '<span class="badge s-' + c + '">' + BADGE[c] + (it.saved ? " · PDF saved" : hasPdf(it) ? " · PDF found" + (it.pdf.cut ? " (chapter cut)" : "") : it.pdf && it.pdf.status === "whole" ? " · Whole book: cut the chapter" : "") + "</span>" +
         '<div class="ti">' + itemTitle(q) + "</div>" + (why ? '<div class="why">' + why + "</div>" : "") + "</div>";
  }
  pane.innerHTML = h;
  pane.querySelectorAll(".item").forEach(el => el.onclick = () => select(el.dataset.tn));
  const qi = $("q"); qi.oninput = () => { FILTER = qi.value; const pos = qi.selectionStart; renderList(); const n = $("q"); n.focus(); n.setSelectionRange(pos, pos); };
  $("btnRecheck").onclick = () => checkAll(true);
}

function select(tn){
  SEL = tn; PDF = null; CITE = null;
  document.querySelectorAll(".item").forEach(el => el.classList.toggle("sel", el.dataset.tn === tn));
  renderDetail();
}

/* ---------------------------------------------------------------
   Getting requests in: bookmarklet, paste, sample
   --------------------------------------------------------------- */
function setupHTML(){
  return '<div class="setup"><h2>Get the orphaned requests from RSCVD</h2><ol>' +
    '<li>Drag this button to your bookmarks bar: <a class="bm" id="bmLink" href="#">Send to Lending Review</a> <button id="bmCopy" title="For browsers that cannot drag links, like Safari on iPhone or iPad">Copy bookmark code</button></li>' +
    '<li>Open RSCVD → Lending → <strong>Orphaned requests</strong> and click the bookmark. It goes through every page (100 rows at a time), then opens this site with all the requests.</li>' +
    "<li>This site checks each one against Bowdoin's access and sorts them into <em>Likely available</em>, <em>Print only</em>, <em>Needs a look</em> and <em>Not available</em>.</li></ol>" +
    '<p class="muted">Clicking it on a single request\'s page sends just that request, including its "publisher\'s version" note.</p>' +
    '<details><summary class="muted" style="cursor:pointer">Or paste requests</summary><p class="muted">Paste what the bookmark copied, or the text of one request from RSCVD.</p>' +
    '<textarea id="pasteBox" rows="5"></textarea><div style="margin-top:8px;display:flex;gap:8px"><button class="primary" id="btnPaste">Add requests</button></div></details>' +
    '<p style="margin-top:14px"><button id="btnSample">Try it with sample requests</button></p></div>';
}
function wireSetup(){
  const a = $("bmLink"); if (a) a.href = bookmarkletSource(APP_URL);
  if (a) a.onclick = e => { e.preventDefault(); alert("Drag this button to your bookmarks bar, then click it on RSCVD's Orphaned requests page."); };
  const c = $("bmCopy"); if (c) c.onclick = async () => { await navigator.clipboard.writeText(bookmarkletSource(APP_URL)); c.textContent = "Copied: paste it as a bookmark's address"; };
  const p = $("btnPaste"); if (p) p.onclick = () => pasteImport($("pasteBox").value);
  const s = $("btnSample"); if (s) s.onclick = async () => { const r = await fetch("sample-requests.json"); const j = await r.json(); afterImport(importRequests(j.requests, false)); };
}
function pasteImport(text){
  text = String(text || "").trim();
  let list = null, complete = false;
  try { const j = JSON.parse(text); list = Array.isArray(j) ? j : j.requests; complete = !!j.complete; } catch(e){}
  if (!list && /^javascript:/i.test(text)){ alert("That's the bookmark's code, not requests. Put it in a bookmark's address, click the bookmark on RSCVD's Orphaned requests page, then click \"Open in Lending Review\" when it finishes."); return; }
  if (!list){ const one = parseRequestText(text); list = one.tn ? [one] : []; }
  if (!list.length){ alert("I couldn't find a request in that. Paste what the bookmark copied, or a request's text including its number."); return; }
  const r = importRequests(list, complete); afterImport(r);
}
let SUMMARY = "";
function afterImport(r){
  if (r) SUMMARY = "Collected " + r.total + " request" + (r.total === 1 ? "" : "s") + ": " + r.added + " new, " + r.seenBefore + " already seen (their flags are kept).";
  TAB = "new"; renderTabs(); renderList(); checkAll();
}

// The bookmarklet opens this page with #import and waits for "ready"
if (location.hash === "#import" && window.opener){
  const ping = setInterval(() => { try { window.opener.postMessage({ type:"rscvd-ready" }, "*"); } catch(e){} }, 400);
  window.addEventListener("message", e => {
    if (!e.data || e.data.type !== "rscvd-requests" || !/^https:\/\/app\.rscvd\.ifla\.org$/.test(e.origin)) return;
    clearInterval(ping);
    const r = importRequests(e.data.requests || [], !!e.data.complete);
    history.replaceState(null, "", location.pathname);
    afterImport(r);
  });
  setTimeout(() => clearInterval(ping), 30000);
}
// If the hand-off didn't arrive (the browser opened us without a link back), the
// bookmark also copied the requests: Cmd/Ctrl+V anywhere on the page brings them in.
if (location.hash === "#import") setTimeout(() => {
  if (location.hash !== "#import") return;
  const pane = $("listPane");
  pane.insertAdjacentHTML("afterbegin", '<div class="setup" id="pasteHint" style="margin-bottom:12px"><h2>Almost there</h2><p>The bookmark copied the requests. Press <strong>' + (/Mac|iPhone|iPad/.test(navigator.platform || "") ? "Cmd" : "Ctrl") + '+V</strong> on this page to bring them in.</p></div>');
}, window.opener ? 4000 : 300);
document.addEventListener("paste", e => {
  if (e.target.closest && e.target.closest("input, textarea")) return;
  const text = e.clipboardData && e.clipboardData.getData("text/plain");
  if (!text) return;
  e.preventDefault();
  const h = $("pasteHint"); if (h) h.remove();
  history.replaceState(null, "", location.pathname);
  pasteImport(text);
});

/* ---------------------------------------------------------------
   Detail panel
   --------------------------------------------------------------- */
let PDF = null, CITE = null;
function setFlag(flag, note){
  const it = Q.items[SEL]; if (!it) return;
  it.flag = it.flag === flag ? null : flag; if (note !== undefined) it.note = note;
  save(); renderTabs(); renderList(); renderDetail();
}
function renderDetail(){
  const pane = $("detailPane");
  const it = Q.items[SEL];
  if (!it){ pane.innerHTML = '<div class="empty">Pick a request to review it.</div>'; return; }
  const q = it.req, c = cat(it), a = it.auto || {};
  const R = toIlliad(enrich(q, a.epmc));
  const res0 = { q:reqView(R), best:(CITE && CITE.best) || (R.DOI ? { doi:R.DOI } : null) };
  let h = '<div class="d-head"><div><h2>Request ' + esc(q.tn) + '</h2><div class="muted">for ' + esc(q.lib || "?") + (q.created ? " · received " + esc(q.created) : "") + "</div></div>" +
          '<span class="spacer"></span><span class="badge s-' + c + '">' + BADGE[c] + "</span></div>";
  h += '<div class="d-body">';
  h += '<div class="flags"><button class="' + (it.flag === "unavailable" ? "primary" : "danger") + '" id="fNo">✗ Not available</button>' +
       '<button class="' + (it.flag === "available" ? "primary" : "") + '" id="fYes">✓ Can supply</button>' +
       '<button class="' + (it.flag === "supplied" ? "primary" : "") + '" id="fDone">Supplied in RSCVD</button>' +
       '<a class="muted" style="align-self:center;margin-left:auto" target="_blank" rel="noopener" href="https://app.rscvd.ifla.org/library/' + RSCVD_LIBRARY + "/lending/" + encodeURIComponent(q.tn) + '">Open in RSCVD ↗</a></div>';

  const rows = [[q.atitle ? "Journal / book" : "Title", q.jtitle], ["Article / chapter", q.atitle], ["Authors", q.au], ["Year", q.year],
    ["Volume", R.PhotoJournalVolume], ["Issue", R.PhotoJournalIssue], ["Pages", R.PhotoJournalInclusivePages], ["Publisher", q.pub],
    ["ISSN", q.issn], ["ISBN", q.isbn], ["DOI", R.DOI], ["PMID", q.pmid], ["Note", q.notes]].filter(x => x[1]);
  h += '<div class="sec"><h3>Citation</h3><dl>' + rows.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl></div>";
  if (q.pubverRequired) h += '<div class="sec">' + checkList([["warn", "The requester wants the <strong>publisher's version</strong>, not an author's manuscript."]]) + "</div>";

  // Bowdoin access
  h += '<div class="sec"><h3>Bowdoin access</h3>';
  if (!it.auto) h += '<p class="muted">Checking…</p>';
  else {
    const L = [];
    for (const o of a.online || []) L.push(["ok", esc(o.name) + (o.coverage ? ' <span class="muted">' + esc(o.coverage.replace(/;\s*$/, "")) + "</span>" : "") + (o.url ? ' · <a target="_blank" rel="noopener" href="' + esc(o.url) + '">open</a>' : "")]);
    for (const p of a.print || []) L.push(["warn", "Print: " + esc([p.library, p.location, p.call, p.status].filter(Boolean).join(" · "))]);
    if (a.free) L.push(["ok", 'Free copy: <a target="_blank" rel="noopener" href="' + esc(a.free.url) + '">' + esc(a.free.label) + "</a>"]);
    if (!L.length) for (const r of a.reasons || []) L.push([a.status === "check" ? "warn" : "bad", esc(r)]);
    h += checkList(L) + '<p class="muted" style="margin:6px 0 0">Checked ' + esc(new Date(a.checkedAt).toLocaleString()) + ' · <a href="#" id="reOne">check again</a></p>';
  }
  h += "</div>";

  // Links into Primo
  h += '<div class="sec"><h3>Find it in Primo</h3><div class="links">' +
       eHoldingsLinks(R, res0).map(([t, u, main]) => '<a href="' + esc(u) + '" target="_blank" rel="noopener"' + (main ? ' class="main"' : "") + ">" + esc(t) + "</a>").join("") + "</div></div>";

  // Citation verification (on demand: it calls Crossref and OpenAlex)
  h += '<div class="sec" id="citeSec"><h3>Verify the citation</h3>' + (CITE ? citeHTML() : '<button id="btnCite">Check Crossref and OpenAlex</button> <span class="muted">Confirms the article exists as cited and finds its DOI and pages.</span>') + "</div>";

  // PDF
  h += '<div class="sec"><h3>PDF</h3><div id="pdfSec"></div></div>';
  h += '<div class="sec"><h3>Lend it in RSCVD</h3>' + checkList([
    [it.saved ? "ok" : "info", it.saved ? "PDF saved as " + esc(q.tn) + ".pdf" : "Save a complete PDF above."],
    ["info", "In RSCVD, click the parachute (<em>Will supply</em>) on request " + esc(q.tn) + ", attach " + esc(q.tn) + ".pdf and send it."],
    ["info", "Then mark it <em>Supplied in RSCVD</em> here."]]) + "</div>";
  h += "</div>";
  pane.innerHTML = h;

  $("fNo").onclick = () => setFlag("unavailable");
  $("fYes").onclick = () => setFlag("available");
  $("fDone").onclick = () => setFlag("supplied");
  const re = $("reOne"); if (re) re.onclick = async e => { e.preventDefault(); it.auto = null; renderDetail(); await checkOne(q.tn); save(); renderTabs(); renderList(); renderDetail(); };
  const bc = $("btnCite"); if (bc) bc.onclick = async () => { bc.disabled = true; bc.textContent = "Checking…"; try { CITE = await lookUp(R, () => {}); CITE.R = R; } catch(e){ CITE = { error:e.message }; } if (SEL === q.tn) renderDetail(); };
  renderPdf();
}

function citeHTML(){
  if (CITE.error) return '<p class="m-bad">The lookup failed: ' + esc(CITE.error) + "</p>";
  const b = CITE.best;
  let h = '<span class="badge ' + CITE.confidence + '">' + CITE.confidence + " confidence</span> ";
  if (!b) return h + '<span class="muted">No database has a confident match. Search Primo with the request as written.</span>';
  h += esc(citationLine(CITE));
  const fixes = compareFields(CITE.R, CITE).filter(x => x.status === "fix");
  if (fixes.length) h += '<p class="muted" style="margin:6px 0 0">Differs from the request: ' + esc(fixes.map(x => x.label + " (request: " + (x.req || "blank") + ", found: " + (x.found || "") + ")").join("; ")) + "</p>";
  if (CITE.oa && CITE.oa.url) h += '<p style="margin:6px 0 0">Open-access copy: <a target="_blank" rel="noopener" href="' + esc(CITE.oa.url) + '">' + esc(CITE.oa.host || "link") + "</a>" + (CITE.oa.version && CITE.oa.version !== "publishedVersion" ? ' <span class="m-warn">(' + esc(CITE.oa.version) + ", not the publisher's version)</span>" : "") + "</p>";
  return h;
}

/* ---------------------------------------------------------------
   PDF: drop, check, preview, save as TN.pdf
   --------------------------------------------------------------- */
const canPickFolder = "showDirectoryPicker" in window;
const DB = () => new Promise((ok, no) => { const r = indexedDB.open("rscvd-review", 2); r.onupgradeneeded = () => { for (const s of ["kv", "pdfs"]) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); }; r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
async function pdfPut(tn, v){ const db = await DB(); return new Promise(ok => { const t = db.transaction("pdfs", "readwrite"); t.objectStore("pdfs").put(v, tn); t.oncomplete = ok; t.onerror = ok; }); }
async function pdfGet(tn){ const db = await DB(); return new Promise(ok => { const r = db.transaction("pdfs").objectStore("pdfs").get(tn); r.onsuccess = () => ok(r.result); r.onerror = () => ok(null); }); }
async function kvGet(k){ const db = await DB(); return new Promise(ok => { const r = db.transaction("kv").objectStore("kv").get(k); r.onsuccess = () => ok(r.result); r.onerror = () => ok(null); }); }
async function kvSet(k, v){ const db = await DB(); return new Promise(ok => { const t = db.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = ok; t.onerror = ok; }); }
async function folder(ask){
  let h = await kvGet("folder").catch(() => null);
  if (h){ let p = await h.queryPermission({ mode:"readwrite" }); if (p !== "granted" && ask) p = await h.requestPermission({ mode:"readwrite" }); if (p === "granted" || !ask) return h; }
  if (!ask) return null;
  h = await window.showDirectoryPicker({ id:"rscvd-pdfs", mode:"readwrite" }); await kvSet("folder", h); return h;
}

function renderPdf(){
  const box = $("pdfSec"); if (!box) return;
  const tn = SEL;
  const it = Q.items[tn];
  if (!PDF){
    const f = it && it.pdf;
    if (f && (f.status === "found" || f.status === "whole")){
      box.innerHTML = '<p class="muted">Loading the PDF fetched from ' + esc(f.host || "") + "…</p>";
      pdfGet(tn).then(v => { if (SEL !== tn) return;
        if (!v || !v.buf){ it.pdf = null; save(); renderPdf(); return; }
        const from = "Fetched automatically from " + (v.host || "") + (v.source ? " (" + v.source + ")" : "");
        if (f.status === "whole") loadPdf(new Blob([v.full || v.buf], { type:"application/pdf" }), tn + ".pdf", "", f.why);
        else loadPdf(new Blob([v.buf], { type:"application/pdf" }), tn + ".pdf", from + (!f.cut ? "" : f.cut.how === "hand" ? ". You kept PDF pages " + f.cut.from + "–" + f.cut.to + (f.cut.total ? " of " + f.cut.total : "") + " of the whole book." : ". The whole book came back, so only the chapter was kept: PDF pages " + f.cut.from + "–" + f.cut.to + " of " + f.cut.total + ", found by " + f.cut.how + "."));
      });
      return;
    }
    let h = "";
    const tabOk = f && f.status === "failed" && f.browserUrl && HELPER && !/^1\.[0-3]\./.test(HELPER);
    if (tabOk) h += '<div style="margin-bottom:8px"><button class="primary" id="btnTab">Get it in a browser tab</button> <span class="muted" id="tabMsg">' +
      (f.browserKind === "page" ? "Opens EBSCO in a new tab: click <strong>PDF Full Text</strong> there and the PDF comes back here by itself." :
       "Opens the PDF in a new tab: if the site shows a check, it clears by itself (or do what it asks), and the PDF comes back here by itself.") + "</span></div>";
    if (f && f.status === "failed") h += '<div style="margin-bottom:8px">' + checkList([["warn", "Couldn't fetch it automatically: " + esc(f.reason || "")]]) +
      ((f.botUrl || f.landing) ? '<div class="links" style="margin-top:6px">' + (f.botUrl ? '<a target="_blank" rel="noopener" href="' + esc(f.botUrl) + '">Open the PDF in a browser tab</a>' : "") + (f.landing ? '<a target="_blank" rel="noopener" href="' + esc(f.landing) + '">Open the publisher\'s page</a>' : "") + "</div>" : "") + "</div>";
    if (!HELPER) h += '<p class="muted">Install the PDF helper (Settings) so PDFs are fetched automatically.</p>';
    h += '<div style="margin-bottom:8px"><button id="btnFetch">' + (f ? "Try fetching again" : "Fetch the PDF") + '</button> <span class="muted" id="fetchMsg"></span></div>';
    box.innerHTML = h + '<div id="drop">Or drop the complete PDF here, or <a href="#" id="pick">choose a file</a>.<br><span class="muted">It\'s checked and shown here before you save it.</span><input type="file" id="file" accept=".pdf,application/pdf" hidden></div>';
    $("pick").onclick = e => { e.preventDefault(); $("file").click(); };
    $("file").onchange = e => { const fl = e.target.files[0]; if (fl) loadPdf(fl, fl.name); };
    if ($("btnTab")) $("btnTab").onclick = async () => { $("btnTab").disabled = true;
      const ok = await fetchInTab(tn, t => { if (SEL === tn && $("tabMsg")) $("tabMsg").textContent = t; });
      if (ok){ renderTabs(); renderList(); if (SEL === tn) renderPdf(); } else if ($("btnTab")) $("btnTab").disabled = false; };
    $("btnFetch").onclick = async () => { const b = $("btnFetch"); b.disabled = true; $("fetchMsg").textContent = "Fetching…"; await detectHelper(); await fetchOne(tn); renderTabs(); renderList(); if (SEL === tn) renderPdf(); };
    return;
  }
  const checks = pdfChecks(), bad = checks.some(c => c[0] === "bad");
  const fp = it && it.pdf, showCut = fp && (fp.status === "whole" || fp.cut);
  const sg = fp && (fp.status === "whole" ? fp.suggest : fp.cut) || {};
  const cutBox = showCut ? '<div class="cutbox" style="margin:8px 0;padding:8px 10px;background:var(--mint);border-radius:6px">' +
      (fp.status === "whole" ? "<strong>Cut out the chapter:</strong> " : "Cut a different range from the whole book: ") +
      'keep PDF pages <input id="cutFrom" type="number" min="1" style="width:5em" value="' + (sg.from || "") + '"> to <input id="cutTo" type="number" min="1" style="width:5em" value="' + (sg.to || "") + '"> ' +
      '<button id="btnCut">Cut</button> <span class="muted" id="cutMsg">' + (fp.status === "whole" ? "Use the page numbers in the PDF viewer below (PDF pages, not the book's printed numbers)." : "") + "</span></div>" : "";
  box.innerHTML = (PDF.warn ? '<div class="m-bad" style="margin-bottom:4px">⚠ ' + esc(PDF.warn) + "</div>" : "") + (PDF.note ? '<div class="m-ok" style="margin-bottom:4px">✓ ' + esc(PDF.note) + "</div>" : "") + cutBox + '<div class="muted" style="margin-bottom:6px"><strong>' + esc(PDF.name) + "</strong> · " + (PDF.pages ? PDF.pages + " pages · " : "") + (PDF.blob.size / 1048576).toFixed(1) + ' MB · <a href="#" id="pdfX">remove</a></div>' +
    checkList(checks) +
    '<div style="margin:10px 0;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button class="primary" id="btnSave">' + (bad ? "Save anyway as " : "Looks complete: save as ") + esc(tn) + '.pdf</button><span class="muted" id="saveMsg"></span></div>' +
    '<iframe id="viewer" title="PDF preview"></iframe>';
  const v = $("viewer"); v.src = PDF.url; v.style.display = "block";
  $("pdfX").onclick = e => { e.preventDefault(); URL.revokeObjectURL(PDF.url); PDF = null; if (it && it.pdf && it.pdf.status === "found"){ const sk = [...(it.pdf.skip || []), ...(it.pdf.route ? [it.pdf.route] : [])];
      it.pdf = { status:"failed", reason:"the fetched PDF was removed" + (it.pdf.route ? "; trying again skips the route it came from (" + it.pdf.route + ")" : ""), skip:sk, at:new Date().toISOString(), helper:true }; save(); renderTabs(); renderList(); } renderPdf(); };
  $("btnSave").onclick = () => savePdf(tn + ".pdf");
  if ($("btnCut")) $("btnCut").onclick = async () => {
    const a = +$("cutFrom").value, b = +$("cutTo").value; $("cutMsg").textContent = "Cutting…";
    try {
      const v = await pdfGet(tn); const full = v.full || v.buf;
      const buf = await cutPages(full, a, b);
      await pdfPut(tn, { ...v, buf, full });
      it.pdf = { ...it.pdf, status:"found", cut:{ from:a, to:b, total:fp.total || (fp.cut && fp.cut.total) || null, how:"hand" }, size:buf.byteLength, why:undefined, suggest:undefined };
      save(); URL.revokeObjectURL(PDF.url); PDF = null; renderTabs(); renderList(); renderPdf();
    } catch(e){ $("cutMsg").textContent = e.message; }
  };
  if (canPickFolder) folder(false).then(f => { const m = $("saveMsg"); if (m && !m.textContent) m.textContent = f ? "Saves into " + f.name : "You'll pick the RSCVD PDFs folder the first time."; }).catch(() => {});
  else $("saveMsg").textContent = "Your browser will download it as " + tn + ".pdf (use Chrome or Edge to save straight into a folder).";
}

document.addEventListener("dragover", e => { e.preventDefault(); const d = $("drop"); if (d) d.classList.add("over"); });
document.addEventListener("dragleave", e => { const d = $("drop"); if (d && e.target === d) d.classList.remove("over"); });
document.addEventListener("drop", e => { e.preventDefault(); if (!SEL) return; const f = [...(e.dataTransfer?.files || [])].find(f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)); if (f) loadPdf(f, f.name); });

async function loadPdf(blob, name, note, warn){
  const tn = SEL;
  PDF = { blob, name, note:note || "", warn:warn || "", url:URL.createObjectURL(new Blob([blob], { type:"application/pdf" })), pages:null, text:"", error:"" };
  renderPdf();
  try {
    if (!window.pdfjsLib) throw new Error("the PDF reader didn't load");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    const doc = await pdfjsLib.getDocument({ data:new Uint8Array(await blob.arrayBuffer()) }).promise;
    PDF.pages = doc.numPages;
    const texts = [];
    for (const n of [...new Set([1, 2, doc.numPages])].filter(n => n <= doc.numPages)) texts.push((await (await doc.getPage(n)).getTextContent()).items.map(i => i.str).join(" "));
    PDF.text = texts.join(" \n ");
  } catch(e){ PDF.error = e.message; }
  if (SEL === tn) renderPdf();
}

function pdfChecks(){
  if (PDF.error) return [["warn", "Couldn't read the PDF's text (" + esc(PDF.error) + "). Check it by eye."]];
  if (PDF.pages === null) return [["info", "Reading the PDF…"]];
  const it = Q.items[SEL], q = enrich(it.req, it.auto && it.auto.epmc), b = CITE && CITE.best;
  const out = [];
  const pr = pageRange((b && b.pages) || q.pages);
  const expected = pr && pr.end ? pr.end - pr.start + 1 : null;
  if (expected) out.push(PDF.pages >= expected ? ["ok", PDF.pages + " pages; the citation has " + expected + " (pp. " + pr.start + "–" + pr.end + ")."] : ["bad", "Only " + PDF.pages + " of the " + expected + " pages in the citation (pp. " + pr.start + "–" + pr.end + "). It may be a preview or an excerpt."]);
  else out.push(["info", PDF.pages + " pages. The citation has no page range to compare" + (CITE ? "." : " (Verify the citation to get one).")]);
  const text = norm(PDF.text);
  if (!text.trim()) { out.push(["warn", "No text layer (a scan?), so the title and author can't be checked automatically."]); return out; }
  const title = (b && b.title) || q.atitle || q.jtitle;
  if (title){
    const words = tokens(title).filter(w => w.length > 3), hit = words.filter(w => text.includes(w)).length, share = words.length ? hit / words.length : 0;
    out.push([share >= .7 ? "ok" : share >= .4 ? "warn" : "bad", share >= .7 ? "The title appears in the PDF." : "Only " + hit + " of " + words.length + " title words appear in the PDF. Make sure it's the right item."]);
  }
  const au = (b && b.authors && b.authors[0]) || (q.au || "").split(/,|;| and /)[0];
  if (au){ const s = norm(surname(au)); if (s) out.push(text.includes(s) ? ["ok", "The first author's name appears."] : ["warn", "The first author's surname (" + esc(surname(au)) + ") isn't on the first pages."]); }
  if (/this is a sample|purchase (the )?full|sign in to (view|download)|preview (pages|only)/i.test(PDF.text)) out.push(["bad", "The PDF has preview or paywall wording in it."]);
  if (q.pubverRequired && /accepted manuscript|author accepted|pre-?print|postprint/i.test(PDF.text)) out.push(["bad", "This looks like an author's manuscript, and the requester wants the publisher's version."]);
  return out;
}

async function savePdf(fileName){
  const msg = $("saveMsg"), tn = SEL;
  try {
    if (canPickFolder){
      const dir = await folder(true);
      let exists = false; try { await dir.getFileHandle(fileName); exists = true; } catch(e){}
      if (exists && !confirm(fileName + " is already in " + dir.name + ". Replace it?")) return;
      const w = await (await dir.getFileHandle(fileName, { create:true })).createWritable(); await w.write(PDF.blob); await w.close();
      msg.innerHTML = '<span class="m-ok">✓ Saved in ' + esc(dir.name) + "</span>";
    } else {
      const a = document.createElement("a"); a.href = PDF.url; a.download = fileName; document.body.appendChild(a); a.click(); a.remove();
      msg.innerHTML = '<span class="m-ok">✓ Downloaded as ' + esc(fileName) + "</span>";
    }
    const it = Q.items[tn]; it.saved = true; if (!it.flag) it.flag = "available"; save(); renderTabs(); renderList();
  } catch(e){ if (e.name !== "AbortError") msg.innerHTML = '<span class="m-bad">Couldn\'t save: ' + esc(e.message) + "</span>"; }
}

/* ---------------------------------------------------------------
   Sharing progress between computers
   1. The PDFs folder: any TN.pdf already in it counts as saved, so it isn't fetched again.
   2. A progress file (flags, notes, history; no PDFs). Export/Import in Settings, and,
      when the PDFs folder is open, kept automatically as lending-review-progress.json
      inside it, so computers sharing a synced folder stay in step.
   --------------------------------------------------------------- */
const PROGRESS_FILE = "lending-review-progress.json";
const FLAG_RANK = { available:1, unavailable:2, supplied:3 };
function progressData(){
  const items = {};
  for (const tn of Object.keys(Q.items)){
    const it = Q.items[tn], o = { req:it.req, auto:it.auto, flag:it.flag || null, note:it.note || "", saved:!!it.saved, firstSeen:it.firstSeen || null, gone:!!it.gone };
    if (it.chapter) o.chapter = it.chapter;
    items[tn] = o;
  }
  return { app:"rscvd-lending-review", version:1, exportedAt:new Date().toISOString(), lastImport:Q.lastImport || null, prevImport:Q.prevImport || null, importedAt:Q.importedAt || null, items };
}
/* Merge another computer's progress into this one. Flags: the more final one wins
   (Supplied over Not available over Can supply); "saved" and notes are kept from either. */
function mergeProgress(d){
  if (!d || d.app !== "rscvd-lending-review" || !d.items) throw new Error("That isn't a Lending Review progress file.");
  let added = 0, updated = 0;
  for (const [tn, o] of Object.entries(d.items)){
    const it = Q.items[tn];
    if (!it){ Q.items[tn] = { req:o.req, auto:o.auto || null, flag:o.flag || null, note:o.note || "", saved:!!o.saved, firstSeen:o.firstSeen || null, gone:!!o.gone, chapter:o.chapter }; added++; continue; }
    let ch = false;
    if (o.flag && (FLAG_RANK[o.flag] || 0) > (FLAG_RANK[it.flag] || 0)){ it.flag = o.flag; ch = true; }
    if (o.saved && !it.saved){ it.saved = true; ch = true; }
    if (o.note && !it.note){ it.note = o.note; ch = true; }
    if (o.firstSeen && (!it.firstSeen || o.firstSeen < it.firstSeen)){ it.firstSeen = o.firstSeen; ch = true; }
    if (!it.auto && o.auto){ it.auto = o.auto; ch = true; }
    if (!it.chapter && o.chapter) it.chapter = o.chapter;
    if (ch) updated++;
  }
  if (d.lastImport && (!Q.lastImport || d.lastImport > Q.lastImport)){ Q.prevImport = Q.lastImport || null; Q.lastImport = d.lastImport; }
  Q.order = [...new Set([...Q.order, ...Object.keys(d.items)])].filter(tn => Q.items[tn]).sort((a, b) => +b - +a);
  save();
  return { added, updated };
}
function exportProgress(){
  const blob = new Blob([JSON.stringify(progressData())], { type:"application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "lending-review-progress-" + new Date().toISOString().slice(0, 10) + ".json";
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
/* The folder, if this browser may read it without asking (or ask, after a click) */
async function folderIfAllowed(ask){
  if (!canPickFolder) return null;
  const h = await kvGet("folder").catch(() => null); if (!h) return null;
  let p = await h.queryPermission({ mode:"readwrite" });
  if (p !== "granted" && ask) p = await h.requestPermission({ mode:"readwrite" });
  return p === "granted" ? h : null;
}
let SYNC_NOTE = "";
async function syncFolder(ask){
  const dir = await folderIfAllowed(ask);
  if (!dir){ SYNC_NOTE = (await kvGet("folder").catch(() => null)) ? "ask" : ""; renderSyncBar(); return false; }
  let marked = 0, merged = null;
  try { const f = await (await dir.getFileHandle(PROGRESS_FILE)).getFile(); merged = mergeProgress(JSON.parse(await f.text())); } catch(e){ if (e.name !== "NotFoundError") console.warn("progress file:", e.message); }
  for await (const [name, h] of dir.entries()){
    const m = h.kind === "file" && name.match(/^(\d{3,7})\.pdf$/i); if (!m) continue;
    const it = Q.items[m[1]]; if (it && !it.saved){ it.saved = true; if (!it.flag) it.flag = "available"; marked++; }
  }
  save(); await writeProgress(dir);
  SYNC_NOTE = "Synced with " + dir.name + (marked ? ": " + marked + " already saved there" : "") + (merged && (merged.added + merged.updated) ? (marked ? ", " : ": ") + (merged.added + merged.updated) + " updated from the other computer" : "") + ".";
  renderSyncBar(); renderTabs(); renderList();
  return true;
}
async function writeProgress(dir){
  try {
    dir = dir || await folderIfAllowed(false); if (!dir) return;
    try { const f = await (await dir.getFileHandle(PROGRESS_FILE)).getFile(); mergeProgress(JSON.parse(await f.text())); } catch(e){}
    const w = await (await dir.getFileHandle(PROGRESS_FILE, { create:true })).createWritable(); await w.write(JSON.stringify(progressData())); await w.close();
  } catch(e){ console.warn("couldn't write progress:", e.message); }
}
let writeTimer = null;
const _save = save;
save = function(){ _save(); clearTimeout(writeTimer); writeTimer = setTimeout(() => writeProgress(), 4000); };
function renderSyncBar(){
  const el = $("syncBar"); if (!el) return;
  if (SYNC_NOTE === "ask"){ el.innerHTML = 'Check the PDFs folder for requests handled on another computer: <button id="syncBtn">Check folder</button>'; el.hidden = false; $("syncBtn").onclick = () => syncFolder(true); }
  else { el.hidden = true; el.innerHTML = ""; }
}

/* ---------------------------------------------------------------
   Settings and start
   --------------------------------------------------------------- */
async function renderFolderRow(){
  const row = $("folderRow");
  if (!canPickFolder){ row.textContent = "This browser downloads PDFs instead. Use Chrome or Edge to save into a folder."; return; }
  const f = await folder(false).catch(() => null);
  row.innerHTML = (f ? "<strong>" + esc(f.name) + "</strong> · " : "") + '<a href="#" id="chgFolder">' + (f ? "change" : "choose a folder") + "</a>";
  $("chgFolder").onclick = async e => { e.preventDefault(); await kvSet("folder", null); try { await folder(true); } catch(err){} renderFolderRow(); syncFolder(false).then(renderSyncRow); };
}
async function renderHelperRow(){
  const v = await detectHelper();
  $("helperRow").innerHTML = v ? '<span class="m-ok">✓ Installed (version ' + esc(v) + ")</span>" + ' · <a href="#" id="fetchAllBtn">fetch PDFs for every likely-available request</a>'
      + (PANEL_ALL && !/^1\.[0-3]\./.test(v) ? "" : '<br><strong>Update available:</strong> version 1.4 fetches more PDFs the way the ILL citation checker does: sites with a bot check or EBSCO\'s viewer through a browser tab, EBSCO search, and a check that the PDF isn\'t cut off. <a href="install-helper.html" target="_blank" rel="noopener">How to update</a>.')
    : 'Not installed in this browser. <a href="install-helper.html" target="_blank" rel="noopener">How to install it</a> (Chrome or Edge, about a minute).';
  const b = $("fetchAllBtn"); if (b) b.onclick = e => { e.preventDefault(); $("settings").hidden = true; fetchAll(true); };
}
function renderSyncRow(){ const r = $("syncRow"); if (r) r.innerHTML = (SYNC_NOTE && SYNC_NOTE !== "ask" ? '<span class="m-ok">✓ ' + esc(SYNC_NOTE) + "</span><br>" : "") + 'Kept automatically in the PDFs folder as ' + PROGRESS_FILE + ', or move it by hand: <button id="expBtn">Export progress</button> <button id="impBtn">Import progress</button><input type="file" id="impFile" accept=".json,application/json" hidden> <span id="impMsg"></span>';
  $("expBtn").onclick = exportProgress; $("impBtn").onclick = () => $("impFile").click();
  $("impFile").onchange = async e => { const f = e.target.files[0]; if (!f) return;
    try { const r = mergeProgress(JSON.parse(await f.text())); $("impMsg").innerHTML = '<span class="m-ok">✓ ' + r.added + " added, " + r.updated + " updated</span>"; renderTabs(); renderList(); if (SEL) renderDetail(); }
    catch(err){ $("impMsg").innerHTML = '<span class="m-bad">' + esc(err.message) + "</span>"; } }; }
$("btnSettings").onclick = () => { const s = $("settings"); s.hidden = !s.hidden; $("setEmail").value = cfg.email; $("setEbscoProf").value = localStorage.getItem("rscvd-ebsco-profile") || ""; $("setEbscoPwd").value = localStorage.getItem("rscvd-ebsco-password") || ""; renderFolderRow(); renderHelperRow(); renderSyncRow(); };
$("setClose").onclick = () => $("settings").hidden = true;
$("setSave").onclick = () => { cfg.email = $("setEmail").value.trim(); localStorage.setItem("rscvd-email", cfg.email);
  localStorage.setItem("rscvd-ebsco-profile", $("setEbscoProf").value.trim()); localStorage.setItem("rscvd-ebsco-password", $("setEbscoPwd").value); $("settings").hidden = true; };
$("setReset").onclick = () => { if (confirm("Forget all " + Q.order.length + " requests and their flags in this browser?")){ Q = { items:{}, order:[] }; save(); SEL = null; renderTabs(); renderList(); renderDetail(); $("settings").hidden = true; } };
$("btnSetup").onclick = () => { SEL = null; $("listPane").innerHTML = setupHTML(); wireSetup(); renderDetail(); };

renderTabs(); renderList();
Promise.all([detectHelper(), syncFolder(false).catch(() => {})]).then(() => { renderTabs(); recheckChapters().catch(() => {}).then(() => checkAll()).then(() => fetchAll()); });

/* ---------------------------------------------------------------
   In-app viewer. Primo lets itself be shown inside another page. With the
   PDF helper (1.1+) installed, every site does, and every link clicked inside
   the panel stays in the panel. Without the helper, other sites open in one
   reused window beside this one. RSCVD always opens outside, because inside
   the panel it would not keep your sign-in.
   --------------------------------------------------------------- */
const FRAMEABLE = /(^|\.)primo\.exlibrisgroup\.com$/i;
const OUTSIDE = /(^|\.)rscvd\.ifla\.org$/i;
function openViewer(url, label){
  $("vFrame").src = url; $("vAddr").textContent = url; $("vTitle").textContent = label || "";
  $("viewer-pane").hidden = false; $("viewer-pane").dataset.url = url;
  const h = $("vHint");
  if (h) h.innerHTML = PANEL_ALL && !/^1\.[0-2]\./.test(HELPER || "") ? "" : '<a href="install-helper.html" target="_blank" rel="noopener">' + (HELPER ? "Update" : "Install") + " the PDF helper</a> so links stay in this panel";
}
function openSideWindow(url){
  const w = Math.max(700, Math.round(screen.availWidth * 0.5)), h = screen.availHeight;
  const left = (screen.availLeft || 0) + screen.availWidth - w, top = screen.availTop || 0;
  const win = window.open(url, "rscvd-viewer", "popup,width=" + w + ",height=" + h + ",left=" + left + ",top=" + top);
  if (win) win.focus(); else window.open(url, "_blank");
}
function inPanel(url){
  let host = ""; try { host = new URL(url).host; } catch(err){ return false; }
  if (OUTSIDE.test(host)) return false;
  return PANEL_ALL || FRAMEABLE.test(host);
}
const panelSay = what => { try { $("vFrame").contentWindow.postMessage({ rscvdPanel:what }, "*"); } catch(e){} };
$("vBack").onclick = () => panelSay("back");
$("vFwd").onclick = () => panelSay("forward");
$("vClose").onclick = () => { $("viewer-pane").hidden = true; $("vFrame").src = "about:blank"; };
$("vWin").onclick = () => { const u = $("viewer-pane").dataset.url; $("vClose").click(); openSideWindow(u); };
document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("viewer-pane").hidden) $("vClose").click(); });
function inPanelFrame(w){   // is w the panel's page or a frame inside it?
  const p = $("vFrame").contentWindow;
  for (let i = 0; w && i < 8; i++){ if (w === p) return true; if (w === w.parent) return false; w = w.parent; }
  return false;
}
window.addEventListener("message", e => {   // a page nested inside the panel asks to open a link in the panel
  if (!e.data || e.data.rscvdPanel !== "go" || !inPanelFrame(e.source)) return;
  const u = String(e.data.url || ""); if (!/^https?:/i.test(u)) return;
  let host = ""; try { host = new URL(u).host; } catch(err){}
  if (OUTSIDE.test(host)) openSideWindow(u); else { $("vFrame").src = u; $("vAddr").textContent = u; $("viewer-pane").dataset.url = u; }
});
window.addEventListener("message", e => {   // the helper tells us where the panel has gone
  if (!e.data || e.data.rscvdPanel !== "at" || e.source !== $("vFrame").contentWindow) return;
  const u = String(e.data.url || ""); if (!/^https?:/.test(u)) return;
  $("vAddr").textContent = u; $("viewer-pane").dataset.url = u;
  if (e.data.title) $("vTitle").textContent = String(e.data.title).slice(0, 60);
});
document.addEventListener("click", e => {
  const a = e.target.closest && e.target.closest("#detailPane a[href^='http'], #listPane a[href^='http'], #viewer-pane a[href^='http']");
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;   // Cmd/Ctrl-click still opens a normal tab
  e.preventDefault();
  if (inPanel(a.href)) openViewer(a.href, a.textContent.trim().slice(0, 60));
  else openSideWindow(a.href);
});
