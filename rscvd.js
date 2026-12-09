/* rscvd.js: RSCVD request data, Bowdoin availability check, and the bookmarklet.
   Works in the browser (index.html) and in Node (tests/test.js). */

const ALMA_RESOLVER = "https://bowdoin.primo.exlibrisgroup.com/view/uresolver/01CBB_BOWC/openurl";
const RSCVD_LIBRARY = "50";   // Bowdoin's library number in RSCVD addresses

/* ---------------------------------------------------------------
   Request model. One object per RSCVD request:
   { tn, lib, created, kind, jtitle, atitle, au, year, pub, vol, iss, pages,
     issn, isbn, doi, pmid, notes, pubverRequired }
   --------------------------------------------------------------- */
const FIELDS = ["tn","lib","created","kind","jtitle","atitle","au","year","pub","vol","iss","pages","issn","isbn","doi","pmid","notes"];

function cleanRequest(o){
  const r = {};
  for (const k of FIELDS) if (o[k] !== undefined && o[k] !== null && String(o[k]).trim()) r[k] = String(o[k]).replace(/\s+/g, " ").trim();
  if (r.doi) r.doi = (r.doi.match(/10\.\d{4,9}\/[^\s"<>]+/) || [""])[0].replace(/[.,;)\]]+$/, "");
  if (r.pmid) r.pmid = (r.pmid.match(/\d{5,9}/) || [""])[0];
  if (r.issn){ const m = r.issn.toUpperCase().match(/(\d{4})-?(\d{3}[\dX])/); r.issn = m ? m[1] + "-" + m[2] : r.issn; }
  r.pubverRequired = /publisher'?s version/i.test(r.notes || "") || o.pubverRequired === true;
  if (r.atitle && r.jtitle && r.atitle.toLowerCase() === r.jtitle.toLowerCase()) delete r.atitle;   // RSCVD repeats the title for whole books
  if (r.kind === "book" && r.atitle) r.kind = "chapter";
  if (!r.kind) r.kind = !r.atitle ? "book" : (r.isbn && !r.issn ? "chapter" : "article");
  for (const k of Object.keys(r)) if (r[k] === "") delete r[k];
  return r;
}

/* The same request in ILLiad field names, for the shared citecheck.js code */
function toIlliad(q){
  if (q.kind === "book") return { TransactionNumber:q.tn, RequestType:"Loan", DocumentType:"Book",
    LoanTitle:q.jtitle, LoanAuthor:q.au, LoanDate:q.year, LoanPublisher:q.pub, ISSN:q.isbn || "", DOI:q.doi || "" };
  return { TransactionNumber:q.tn, RequestType:"Article", DocumentType:q.kind === "chapter" ? "Book Chapter" : "Article",
    PhotoArticleTitle:q.atitle, PhotoArticleAuthor:q.au, PhotoJournalTitle:q.jtitle, PhotoJournalYear:q.year,
    PhotoJournalVolume:q.vol, PhotoJournalIssue:q.iss, PhotoJournalInclusivePages:q.pages,
    PhotoItemPublisher:q.pub, ISSN:q.issn || q.isbn || "", DOI:q.doi || "" };
}

/* Parse text copied from an RSCVD request (list row or detail page) */
function parseRequestText(text){
  text = String(text || "").trim();
  if (text.startsWith("{") || text.startsWith("[")){
    try { const j = JSON.parse(text); return cleanRequest(Array.isArray(j) ? j[0] : j.requests ? j.requests[0] : j); } catch(e){}
  }
  const lines = text.split(/\n+/).map(s => s.trim()).filter(Boolean);
  const o = {};
  const grab = (re, k) => { const m = text.match(re); if (m && !o[k]) o[k] = m[1].trim(); };
  grab(/^\s*(\d{3,7})\s*$/m, "tn");
  grab(/\/lending\/(\d+)/, "tn");
  grab(/Author\/s\s*(.+?)\s*(?=Article\/Chapter author|Year|Publisher|$)/m, "au");
  grab(/Year\s*(\d{4})/, "year");
  grab(/Publisher\s*(.+?)\s*(?=ISSN|ISBN|DOI|PMID|$)/m, "pub");
  grab(/ISSN\s*([\dXx-]{8,9})/, "issn");
  grab(/ISBN\s*([\d-]{10,17}X?)/, "isbn");
  grab(/(10\.\d{4,9}\/[^\s"<>]+)/, "doi");
  grab(/PMID\s*(\d{5,9})/, "pmid");
  grab(/(Original publisher'?s version[^\n]*)/i, "notes");
  // Library: the line right before "N days ago", or a line with University/Library/College
  const ago = lines.findIndex(l => /days? ago/i.test(l));
  if (ago > 0) o.lib = lines[ago - 1];
  else { const l = lines.find(l => /universit|librar|college|institut/i.test(l) && !/Author\/s/.test(l)); if (l) o.lib = l; }
  // Title line: the first line after the library that is not a status/date; "Journal  Article" split on 2+ spaces
  const start = ago >= 0 ? ago + 1 : 0;
  const tl = lines.slice(start).find(l => !/^(Request Received|\d{2}\/\d{2}\/\d{4}|Author\/s|ISSN|ISBN|DOI|PMID|Original publisher)/i.test(l) && l !== o.tn && l !== o.lib && !/days? ago/.test(l));
  if (tl){
    const parts = tl.split(/\s{2,}| \s*/).map(s => s.trim()).filter(Boolean);
    o.jtitle = parts[0]; if (parts.length > 1) o.atitle = parts.slice(1).join(" ");
  }
  return cleanRequest(o);
}

function requestToHash(q){
  const p = new URLSearchParams();
  for (const k of FIELDS) if (q[k]) p.set(k, q[k]);
  return p.toString();
}
function hashToRequest(p){ const o = {}; for (const k of FIELDS) if (p.get(k)) o[k] = p.get(k); return cleanRequest(o); }

/* ---------------------------------------------------------------
   Bowdoin availability from Alma's link resolver (no sign-in needed)
   --------------------------------------------------------------- */
function resolverURL(q, extra){
  const p = new URLSearchParams();
  p.set("url_ver", "Z39.88-2004"); p.set("ctx_ver", "Z39.88-2004"); p.set("rfr_id", "info:sid/rscvd:review");
  const set = (k, v) => { if (v) p.set(k, v); };
  if (q.kind === "book"){
    p.set("rft.genre", "book"); set("rft.btitle", q.jtitle); set("rft.isbn", q.isbn); set("rft.pub", q.pub);
  } else {
    p.set("rft.genre", q.kind === "chapter" ? "bookitem" : "article");
    set("rft.atitle", q.atitle);
    set(q.kind === "chapter" ? "rft.btitle" : "rft.jtitle", q.jtitle);
    set("rft.issn", q.issn); set("rft.isbn", q.isbn);
    set("rft.volume", q.vol); set("rft.issue", q.iss);
    const sp = String(q.pages || "").match(/(\d+)\s*[-–]\s*(\d+)/);
    if (sp){ set("rft.spage", sp[1]); set("rft.epage", sp[2]); }
  }
  set("rft.date", q.year);
  if (q.au) set("rft.aulast", q.au.split(/[,;]| and /)[0].trim().split(" ").pop());
  if (q.doi) p.set("rft_id", "info:doi/" + q.doi);
  else if (q.pmid) p.set("rft_id", "info:pmid/" + q.pmid);
  return (extra || ALMA_RESOLVER) + "?" + p.toString();
}

/* Decide what Bowdoin can do with a request, from the parsed resolver answer.
   status: "online" | "print" | "free" | "none" | "check" (no identifiers to go on) */
function decideAvailability(q, alma, epmc){
  const H = holdingsFrom(alma || { online:[], print:[], digital:[] });
  const out = { status:"none", reasons:[], online:H.online, filtered:[], print:H.bowPrint, partner:H.partner, free:null };
  if (alma) out.filtered = (alma.online || []).filter(o => !o.available);
  if (H.online.length){ out.status = "online"; out.reasons.push("Online at Bowdoin: " + [...new Set(H.online.map(o => o.name))].slice(0, 3).join("; ")); }
  else if (H.digital.length){ out.status = "online"; out.reasons.push("Bowdoin digital copy"); }
  if (out.status === "none" && H.bowPrint.length){
    out.status = "print";
    out.reasons.push("Print at Bowdoin: " + H.bowPrint.map(p => [p.location, p.call].filter(Boolean).join(" ")).slice(0, 2).join("; ") + " (would need scanning)");
  }
  if (epmc && epmc.pdf && epmc.oa){
    out.free = { url: epmc.pdf, label: "Europe PMC " + (epmc.pmcid || "") };
    if (out.status === "none"){ out.status = "free"; out.reasons.push("Free full text in Europe PMC (" + (epmc.pmcid || "open access") + ")"); }
  }
  if (out.status === "none"){
    if (out.filtered.length) out.reasons.push("Bowdoin's online coverage doesn't include " + (q.year || "this date") + ": " + out.filtered.slice(0, 2).map(o => o.name + (o.coverage ? " (" + o.coverage.replace(/;\s*$/, "") + ")" : "")).join("; "));
    else if (!q.issn && !q.isbn && !q.doi && !q.pmid && q.kind !== "book") { out.status = "check"; out.reasons.push("No ISSN, ISBN, DOI or PMID: the resolver can't match it reliably. Search Primo by title."); }
    else out.reasons.push("Bowdoin has no online or print copy listed");
    if (H.partner.length && out.status === "none") out.reasons.push("Colby/Bates have it in print (not Bowdoin)");
  }
  return out;
}

async function almaLookup(q, fetchFn){
  const f = fetchFn || fetch;
  const r = await f(resolverURL(q) + "&svc_dat=CTO");
  if (!r.ok) throw new Error("resolver HTTP " + r.status);
  const xml = await r.text();
  const parsed = parseAlmaCTO(xml);
  if (!parsed) throw new Error("the resolver's answer couldn't be read");
  return parsed;
}

async function europePMC(q, fetchFn){
  if (!q.pmid && !q.doi) return null;
  const f = fetchFn || fetch;
  const query = q.pmid ? "EXT_ID:" + q.pmid + " AND SRC:MED" : 'DOI:"' + q.doi + '"';
  const r = await f("https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=core&pageSize=1&query=" + encodeURIComponent(query));
  if (!r.ok) throw new Error("Europe PMC HTTP " + r.status);
  const d = ((await r.json()).resultList || {}).result || [];
  if (!d[0]) return null;
  const x = d[0], ji = x.journalInfo || {};
  return { doi:x.doi || "", pmcid:x.pmcid || "", oa:x.isOpenAccess === "Y" || x.inPMC === "Y" && x.hasPDF === "Y",
           title:x.title || "", volume:ji.volume || "", issue:ji.issue || "", pages:x.pageInfo || "",
           issn:(ji.journal || {}).issn || "", journal:(ji.journal || {}).title || "", year:x.pubYear || "",
           pdf: x.pmcid ? "https://europepmc.org/articles/" + x.pmcid + "?pdf=render" : "" };
}

/* Fill gaps in the request from Europe PMC (never overwrites what the requester gave) */
function enrich(q, epmc){
  if (!epmc) return q;
  const e = { ...q };
  if (!e.doi && epmc.doi) e.doi = epmc.doi;
  if (!e.vol && epmc.volume) e.vol = epmc.volume;
  if (!e.iss && epmc.issue) e.iss = epmc.issue;
  if (!e.pages && epmc.pages) e.pages = epmc.pages;
  if (!e.issn && epmc.issn) e.issn = epmc.issn;
  return e;
}

/* ---------------------------------------------------------------
   Bookmarklet. Runs on app.rscvd.ifla.org. On the orphaned list it
   collects every page; on a request's detail page it collects that one.
   Then it opens the review site and hands the requests over.
   --------------------------------------------------------------- */
/* The collector itself. The bookmark only loads collect.js from the site (built from
   this function by tools/build.js), so changes here reach everyone without
   anyone re-making their bookmark. */
function rscvdCollector(APP){
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const T = (el, s) => { const e = s ? el.querySelector(s) : el; return e ? e.textContent.replace(/\s+/g, " ").trim() : ""; };
    const toast = (() => { let d = document.getElementById("rscvd-review-toast");
      if (!d){ d = document.createElement("div"); d.id = "rscvd-review-toast";
        d.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:99999;background:#00492c;color:#fff;padding:12px 16px;border-radius:8px;font:14px Archivo,Arial,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3);max-width:340px";
        document.body.appendChild(d); }
      return t => { d.textContent = t; }; })();
    function scrape(el, tnFallback){
      const a = el.querySelector(".request_id a");
      const tn = (a && (a.getAttribute("href").match(/lending\/(\d+)/) || [])[1]) || T(el, ".request_id span") || tnFallback || "";
      const q = { tn, lib: T(el, "[id^='tooltip-']"), created: T(el, ".status-date"),
        jtitle: T(el, ".pub_title"), atitle: T(el, ".part_title"),
        au: T(el, "span.authors span.authors > span") || T(el, ".authors > span"),
        year: T(el, ".pubyear span"), pub: T(el, ".publisher > span"),
        kind: /fa-book/.test((el.querySelector(".mat_type i") || {}).className || "") ? "book" : "" };
      el.querySelectorAll(".identifiers > span, .referenceCit .volume, .referenceCit .issue, .referenceCit .pages").forEach(s => {
        const key = ({ issn:"issn", isbn:"isbn", doi:"doi", pmid:"pmid", volume:"vol", issue:"iss", pages:"pages" })[s.className.split(" ")[0]];
        const inner = s.querySelector(":scope > span"); if (key) q[key] = T(inner || s);
      });
      const notes = [...el.querySelectorAll(".requestData .label")].map(x => T(x)).join("; ");
      if (notes) q.notes = notes;
      return q;
    }
    async function waitFor(fn, ms){ const t0 = Date.now(); while (Date.now() - t0 < (ms || 15000)){ if (fn()) return true; await sleep(200); } return false; }
    const firstTN = () => T(document, ".list-row .request_id span");
    const range = () => { const s = [...document.querySelectorAll(".pagination span")].map(x => T(x)).find(x => /\d+-\d+ of \d+/.test(x)); return s || ""; };
    (async () => {
      let reqs = [];
      if (document.querySelector(".list-row")){
        // 100 rows per page, then from the first page to the last
        const dd = document.querySelector(".perPageDropdown .dropdown-toggle");
        if (dd && T(dd) !== "100"){
          const before = range();
          const item = [...document.querySelectorAll(".perPageDropdown .dropdown-item")].find(b => T(b) === "100");
          if (item){ item.click(); await waitFor(() => range() !== before && document.querySelectorAll(".list-row").length > 20, 15000); await sleep(400); }
        }
        let back = document.querySelector(".pagination .step-backward");
        while (back && !back.disabled){ const f = firstTN(); back.click(); await waitFor(() => firstTN() && firstTN() !== f); await sleep(300); back = document.querySelector(".pagination .step-backward"); }
        const total = +((range().match(/of (\d+)/) || [])[1] || 0);
        for (let guard = 0; guard < 100; guard++){
          document.querySelectorAll(".list-row").forEach(row => reqs.push(scrape(row)));
          toast("Collecting RSCVD requests… " + reqs.length + (total ? " of " + total : ""));
          const next = document.querySelector(".pagination .step-forward");
          if (!next || next.disabled || next.classList.contains("disabled")) break;
          const f = firstTN(); next.click();
          if (!await waitFor(() => firstTN() && firstTN() !== f)) break;
          await sleep(300);
        }
        const seen = new Set(); reqs = reqs.filter(r => r.tn && !seen.has(r.tn) && seen.add(r.tn));
      } else {
        const tn = (location.pathname.match(/lending\/(\d+)/) || [])[1];
        const box = document.querySelector(".lendingDetail") || document.querySelector("main") || document.body;
        if (!tn){ toast("Open the Orphaned requests list (or one request) in RSCVD, then click the bookmarklet again."); return; }
        reqs = [scrape(box, tn)];
      }
      const payload = { type:"rscvd-requests", library:(location.pathname.match(/library\/(\d+)/) || [])[1] || "", collectedAt:new Date().toISOString(), complete: !!document.querySelector(".list-row"), requests:reqs };
      // Safari (and some Chrome setups) only allow copying and opening a tab right after a click,
      // so the hand-off waits for a click on this button.
      const n = reqs.length;
      const box = document.getElementById("rscvd-review-toast");
      box.textContent = "Collected " + n + " request" + (n === 1 ? "" : "s") + ". ";
      const btn = document.createElement("button");
      btn.textContent = "Open in Lending Review";
      btn.style.cssText = "margin-left:6px;background:#fff;color:#00492c;border:0;border-radius:6px;padding:6px 12px;font:600 14px Archivo,Arial,sans-serif;cursor:pointer";
      box.appendChild(btn);
      btn.onclick = () => {
        const json = JSON.stringify(payload);
        try { navigator.clipboard.writeText(json).catch(() => {}); } catch(e){}
        const w = window.open(APP + "#import", "rscvd-review");
        if (!w){ toast("Your browser blocked the new tab. The requests are copied: open Lending Review, click Get requests, and paste them."); return; }
        toast("Sending " + n + " requests…");
        let sent = false;
        const onMsg = e => { if (e.source === w && e.data && e.data.type === "rscvd-ready" && !sent){ sent = true; w.postMessage(payload, "*"); toast("Sent " + n + " requests to Lending Review."); window.removeEventListener("message", onMsg); } };
        window.addEventListener("message", onMsg);
        setTimeout(() => { if (!sent) toast("Lending Review didn't answer. The requests are copied: click Get requests there and paste them."); }, 20000);
      };
    })();
}

/* The bookmark: a short loader for collect.js */
function bookmarkletSource(appURL){
  const src = "(function(){var s=document.createElement('script');s.src=" + JSON.stringify(appURL.replace(/\/?$/, "/") + "collect.js?t=") + "+Date.now();s.onerror=function(){alert('Lending Review could not load its collector. Check your connection and try again.')};document.body.appendChild(s);})();void 0";
  return "javascript:" + encodeURIComponent(src);
}

if (typeof module !== "undefined") module.exports = { rscvdCollector, cleanRequest, toIlliad, parseRequestText, requestToHash, hashToRequest, resolverURL, decideAvailability, almaLookup, europePMC, enrich, bookmarkletSource, FIELDS };
