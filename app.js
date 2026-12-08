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
function save(){ localStorage.setItem(KEY, JSON.stringify(Q)); }

function importRequests(list, complete){
  const incoming = list.map(cleanRequest).filter(r => r.tn);
  const seen = new Set(incoming.map(r => r.tn));
  let added = 0;
  for (const r of incoming){
    const it = Q.items[r.tn];
    if (!it){ Q.items[r.tn] = { req:r, auto:null, flag:null }; added++; }
    else { it.req = { ...it.req, ...r }; it.gone = false; }
  }
  // A full collection that no longer lists a request means someone else filled it or it was withdrawn
  if (complete) for (const tn of Object.keys(Q.items)) if (!seen.has(tn) && !Q.items[tn].gone) Q.items[tn].gone = true;
  Q.order = [...new Set([...incoming.map(r => r.tn), ...Q.order])].filter(tn => Q.items[tn]);
  Q.order.sort((a, b) => +b - +a);
  Q.importedAt = new Date().toISOString();
  save();
  return { added, total:incoming.length };
}

/* What a request counts as right now */
function cat(it){
  if (it.flag === "supplied") return "supplied";
  if (it.flag === "unavailable") return "unavailable";
  if (it.flag === "available") return "available";
  if (!it.auto) return "pending";
  if (it.auto.error) return "check";
  return ({ online:"available", free:"available", print:"print", check:"check", none:"unavailable" })[it.auto.status] || "check";
}
const CATS = [
  ["available", "Likely available"], ["print", "Print only"], ["check", "Needs a look"],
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
}

/* ---------------------------------------------------------------
   Tabs and list
   --------------------------------------------------------------- */
function visible(){ return Q.order.map(tn => Q.items[tn]).filter(it => it && !it.gone); }
function renderTabs(){
  const v = visible(), n = {};
  for (const it of v){ const c = cat(it); n[c] = (n[c] || 0) + 1; }
  n.all = v.length;
  $("tabs").innerHTML = CATS.map(([k, label]) => '<button data-tab="' + k + '" class="' + (TAB === k ? "on" : "") + '">' + label + '<span class="n">' + (n[k] || 0) + "</span></button>").join("") +
    '<span class="grow"></span><span class="prog">' + (RUNNING ? "Checking Bowdoin's access… " + DONE + " of " + TODO : Q.importedAt ? "Collected " + new Date(Q.importedAt).toLocaleString([], { month:"short", day:"numeric", hour:"numeric", minute:"2-digit" }) : "") + "</span>";
  $("tabs").querySelectorAll("button[data-tab]").forEach(b => b.onclick = () => { TAB = b.dataset.tab; renderTabs(); renderList(); });
}

function itemTitle(q){ return q.atitle ? "<b>" + esc(q.atitle) + "</b> · <i>" + esc(q.jtitle || "") + "</i>" : "<b>" + esc(q.jtitle || "(no title)") + "</b>"; }
function renderList(){
  const pane = $("listPane");
  const v = visible();
  if (!v.length){ pane.innerHTML = setupHTML(); wireSetup(); return; }
  const f = FILTER.toLowerCase();
  const rows = v.filter(it => (TAB === "all" || cat(it) === TAB || (TAB === "unavailable" && cat(it) === "pending" && false)))
               .filter(it => !f || JSON.stringify(it.req).toLowerCase().includes(f));
  let h = '<div class="tools"><input type="search" id="q" placeholder="Search requests" value="' + esc(FILTER) + '">' +
          '<button id="btnRecheck" title="Run the automatic check again for every request">Re-check all</button></div>';
  if (!rows.length) h += '<div class="empty">Nothing here.' + (TAB === "available" && RUNNING ? " Still checking…" : "") + "</div>";
  for (const it of rows){
    const q = it.req, c = cat(it);
    const why = it.flag ? "Marked by staff" + (it.note ? ": " + esc(it.note) : "") : it.auto ? esc((it.auto.reasons || [])[0] || "") : "";
    h += '<div class="item' + (q.tn === SEL ? " sel" : "") + '" data-tn="' + esc(q.tn) + '">' +
         '<div><span class="tn">' + esc(q.tn) + '</span> <span class="lib">· ' + esc(q.lib || "") + (q.year ? " · " + esc(q.year) : "") + "</span></div>" +
         '<span class="badge s-' + c + '">' + BADGE[c] + (it.saved ? " · PDF saved" : "") + "</span>" +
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
  const s = $("btnSample"); if (s) s.onclick = async () => { const r = await fetch("sample-requests.json"); const j = await r.json(); importRequests(j.requests, false); afterImport(); };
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
function afterImport(){ TAB = "all"; renderTabs(); renderList(); checkAll().then(() => { if (TAB === "all") { TAB = "available"; renderTabs(); renderList(); } }); }

// The bookmarklet opens this page with #import and waits for "ready"
if (location.hash === "#import" && window.opener){
  const ping = setInterval(() => { try { window.opener.postMessage({ type:"rscvd-ready" }, "*"); } catch(e){} }, 400);
  window.addEventListener("message", e => {
    if (!e.data || e.data.type !== "rscvd-requests" || !/^https:\/\/app\.rscvd\.ifla\.org$/.test(e.origin)) return;
    clearInterval(ping);
    importRequests(e.data.requests || [], !!e.data.complete);
    history.replaceState(null, "", location.pathname);
    afterImport();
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
const DB = () => new Promise((ok, no) => { const r = indexedDB.open("rscvd-review", 1); r.onupgradeneeded = () => r.result.createObjectStore("kv"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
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
  if (!PDF){
    box.innerHTML = '<div id="drop">Drop the complete PDF here, or <a href="#" id="pick">choose a file</a>.<br><span class="muted">Download it from Bowdoin\'s access first. It\'s checked and shown here before you save it.</span><input type="file" id="file" accept=".pdf,application/pdf" hidden></div>';
    $("pick").onclick = e => { e.preventDefault(); $("file").click(); };
    $("file").onchange = e => { const f = e.target.files[0]; if (f) loadPdf(f, f.name); };
    return;
  }
  const checks = pdfChecks(), bad = checks.some(c => c[0] === "bad");
  box.innerHTML = '<div class="muted" style="margin-bottom:6px"><strong>' + esc(PDF.name) + "</strong> · " + (PDF.pages ? PDF.pages + " pages · " : "") + (PDF.blob.size / 1048576).toFixed(1) + ' MB · <a href="#" id="pdfX">remove</a></div>' +
    checkList(checks) +
    '<div style="margin:10px 0;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button class="primary" id="btnSave">' + (bad ? "Save anyway as " : "Looks complete: save as ") + esc(tn) + '.pdf</button><span class="muted" id="saveMsg"></span></div>' +
    '<iframe id="viewer" title="PDF preview"></iframe>';
  const v = $("viewer"); v.src = PDF.url; v.style.display = "block";
  $("pdfX").onclick = e => { e.preventDefault(); URL.revokeObjectURL(PDF.url); PDF = null; renderPdf(); };
  $("btnSave").onclick = () => savePdf(tn + ".pdf");
  if (canPickFolder) folder(false).then(f => { const m = $("saveMsg"); if (m && !m.textContent) m.textContent = f ? "Saves into " + f.name : "You'll pick the RSCVD PDFs folder the first time."; }).catch(() => {});
  else $("saveMsg").textContent = "Your browser will download it as " + tn + ".pdf (use Chrome or Edge to save straight into a folder).";
}

document.addEventListener("dragover", e => { e.preventDefault(); const d = $("drop"); if (d) d.classList.add("over"); });
document.addEventListener("dragleave", e => { const d = $("drop"); if (d && e.target === d) d.classList.remove("over"); });
document.addEventListener("drop", e => { e.preventDefault(); if (!SEL) return; const f = [...(e.dataTransfer?.files || [])].find(f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)); if (f) loadPdf(f, f.name); });

async function loadPdf(blob, name){
  const tn = SEL;
  PDF = { blob, name, url:URL.createObjectURL(new Blob([blob], { type:"application/pdf" })), pages:null, text:"", error:"" };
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
   Settings and start
   --------------------------------------------------------------- */
async function renderFolderRow(){
  const row = $("folderRow");
  if (!canPickFolder){ row.textContent = "This browser downloads PDFs instead. Use Chrome or Edge to save into a folder."; return; }
  const f = await folder(false).catch(() => null);
  row.innerHTML = (f ? "<strong>" + esc(f.name) + "</strong> · " : "") + '<a href="#" id="chgFolder">' + (f ? "change" : "choose a folder") + "</a>";
  $("chgFolder").onclick = async e => { e.preventDefault(); await kvSet("folder", null); try { await folder(true); } catch(err){} renderFolderRow(); };
}
$("btnSettings").onclick = () => { const s = $("settings"); s.hidden = !s.hidden; $("setEmail").value = cfg.email; renderFolderRow(); };
$("setClose").onclick = () => $("settings").hidden = true;
$("setSave").onclick = () => { cfg.email = $("setEmail").value.trim(); localStorage.setItem("rscvd-email", cfg.email); $("settings").hidden = true; };
$("setReset").onclick = () => { if (confirm("Forget all " + Q.order.length + " requests and their flags in this browser?")){ Q = { items:{}, order:[] }; save(); SEL = null; renderTabs(); renderList(); renderDetail(); $("settings").hidden = true; } };
$("btnSetup").onclick = () => { SEL = null; $("listPane").innerHTML = setupHTML(); wireSetup(); renderDetail(); };

renderTabs(); renderList(); checkAll();
