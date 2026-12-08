/* citecheck.js: citation matching, scoring and Primo/OpenURL link building.
   Copied unchanged from r-boulanger/ILL-Addons verify.html (sections 3 to 6b, commit f2a9aa5).
   Expects these globals to exist first: cfg, RULES, P. */
/* =================================================================
   3. Text helpers and scoring
   ================================================================= */
const STOP = new Set("a an the of and in on for to with from by at as its is are or & de la le el der die das und".split(" "));
function norm(s){
  return String(s||"").normalize("NFD").replace(/[̀-ͯ]/g,"").toLowerCase()
    .replace(/<[^>]+>/g," ").replace(/[^a-z0-9]+/g," ").trim();
}
function tokens(s, keepStop){ return norm(s).split(" ").filter(t => t && (keepStop || !STOP.has(t))); }
function lev(a,b){
  if (a === b) return 0;
  const m = a.length, n = b.length; if (!m || !n) return m || n;
  let prev = Array.from({length:n+1},(_,j)=>j);
  for (let i=1;i<=m;i++){
    const cur=[i];
    for (let j=1;j<=n;j++) cur[j]=Math.min(prev[j]+1,cur[j-1]+1,prev[j-1]+(a[i-1]===b[j-1]?0:1));
    prev=cur;
  }
  return prev[n];
}
// Do two words match? Allows typos, and abbreviations when abbrev=true ("J Adolesc")
function wordMatch(a, b, abbrev){
  if (a === b) return true;
  if (abbrev && a.length >= 1 && b.startsWith(a)) return true;
  const L = Math.max(a.length, b.length);
  if (L >= 8) return lev(a,b) <= 2;
  if (L >= 5) return lev(a,b) <= 1;
  return false;
}
// Similarity 0..1 between the patron's text (a) and a database's text (b)
function similarity(a, b, abbrev){
  const A = tokens(a), B = tokens(b);
  if (!A.length || !B.length) return 0;
  const used = new Set(); let hit = 0;
  for (const t of A){
    const j = B.findIndex((u,k) => !used.has(k) && wordMatch(t,u,abbrev));
    if (j >= 0){ used.add(j); hit++; }
  }
  const dice = 2*hit/(A.length+B.length);
  const containment = A.length >= 3 ? hit/A.length : 0;   // patron truncated the title
  return Math.max(dice, 0.92*containment);
}
function surname(s){
  s = String(s||"").trim(); if (!s) return "";
  if (s.includes(",")) return norm(s.split(",")[0]).split(" ").pop();
  const parts = norm(s).split(" ").filter(p => p.length > 1);
  return parts.length ? parts[parts.length-1] : norm(s);
}
function authorMatch(reqAuthor, list){
  const sn = surname(reqAuthor); if (!sn || !list || !list.length) return null;
  return list.some(a => tokens(a,true).some(t => wordMatch(sn,t,false))) ? 1 : 0;
}
function yearOf(s){ const m = String(s||"").match(/\b(1[5-9]\d\d|20\d\d)\b/); return m ? +m[1] : null; }
function yearScore(req, got){
  if (!req || !got) return null;
  const d = Math.abs(req-got); return d === 0 ? 1 : d === 1 ? 0.6 : d === 2 ? 0.3 : 0;
}
// "41-9" -> {start:41,end:49}
function pageRange(s){
  const m = String(s||"").match(/(\d+)\s*[-–—]+\s*(\d+)/);
  if (!m){ const one = String(s||"").match(/\d+/); return one ? {start:+one[0], end:null} : null; }
  let a = m[1], b = m[2];
  if (+b < +a && b.length < a.length) b = a.slice(0, a.length-b.length) + b;
  return { start:+a, end:+b };
}
function samePages(a,b){ const x = pageRange(a), y = pageRange(b); if (!x || !y) return null; return x.start === y.start ? 1 : 0; }

/* Identifiers */
function findDOI(r){
  const all = [r.DOI, r.SpecIns, r.CitedIn, r.PhotoArticleTitle, r.ISSN].filter(Boolean).join(" ");
  const m = all.match(/10\.\d{4,9}\/[^\s"<>]+/); return m ? m[0].replace(/[.,;)\]]+$/,"") : "";
}
function isbnValid(s){
  if (s.length === 10){ let t=0; for (let i=0;i<10;i++){ const c = s[i]==="X"?10:+s[i]; if (isNaN(c)) return false; t += c*(10-i); } return t%11 === 0; }
  if (s.length === 13){ let t=0; for (let i=0;i<13;i++){ const c=+s[i]; if (isNaN(c)) return false; t += c*(i%2?3:1); } return t%10 === 0; }
  return false;
}
function findISBNs(r){
  const out = []; const txt = [r.ISSN, r.SpecIns, r.DOI].filter(Boolean).join(" ").toUpperCase();
  for (const m of txt.matchAll(/(?:97[89][-\s]?)?(?:\d[-\s]?){9}[\dX]/g)){
    const c = m[0].replace(/[-\s]/g,""); if ((c.length === 10 || c.length === 13) && isbnValid(c) && !out.includes(c)) out.push(c);
  }
  return out;
}
function findISSN(r){
  const m = String(r.ISSN||"").toUpperCase().match(/\b(\d{4})-?(\d{3}[\dX])\b/);
  return m && !findISBNs(r).length ? m[1]+"-"+m[2] : "";
}

/* What kind of request is this? */
function requestKind(r){
  const dt = norm(r.DocumentType), rt = norm(r.RequestType);
  if (dt.includes("chapter") || (r.PhotoItemAuthor && r.PhotoArticleTitle)) return "chapter";
  if (rt === "loan" || (!r.PhotoArticleTitle && r.LoanTitle)) return "book";
  return "article";
}

/* Normalized view of the request */
function reqView(r){
  const kind = requestKind(r);
  if (kind === "book") return { kind, title:r.LoanTitle, author:r.LoanAuthor, year:yearOf(r.LoanDate), publisher:r.LoanPublisher, edition:r.LoanEdition };
  return { kind, title:r.PhotoArticleTitle, author:r.PhotoArticleAuthor, container:r.PhotoJournalTitle,
           volume:r.PhotoJournalVolume, issue:r.PhotoJournalIssue, year:yearOf(r.PhotoJournalYear), pages:r.PhotoJournalInclusivePages,
           bookAuthor:r.PhotoItemAuthor, publisher:r.PhotoItemPublisher };
}

/* Score a candidate record 0..100 against the request */
// Main title = the part before a colon, e.g. "Sound alliances : indigenous peoples…" -> "Sound alliances"
const mainTitleOf = t => String(t || "").split(/\s[:=]\s?|:\s/)[0];
function bookTitleSimilarity(a, c){
  return Math.max(similarity(a, c), 0.9 * similarity(mainTitleOf(a), mainTitleOf(c)));
}
function scoreCandidate(q, c){
  const parts = [];
  const add = (w, s) => { parts.push([w, s === null || s === undefined ? 0.5 : s]); };
  if (q.kind === "book"){
    add(55, q.title ? bookTitleSimilarity(q.title, [c.title, c.subtitle].filter(Boolean).join(": ")) : null);
    if (q.author) add(25, authorMatch(q.author, c.authors));
    if (q.year) add(10, c.years && c.years.includes(q.year) ? 1 : (c.year && q.year > c.year ? 0.6 : yearScore(q.year, c.year)));
    if (q.publisher) add(10, c.publisher ? similarity(q.publisher, c.publisher, true) : null);
  } else {
    add(50, q.title ? similarity(q.title, [c.title, c.subtitle].filter(Boolean).join(" ")) : null);
    if (q.author) add(15, authorMatch(q.author, c.authors));
    if (q.year) add(10, yearScore(q.year, c.year));
    if (q.container) add(15, c.container ? similarity(q.container, c.container, true) : null);
    if (q.volume) add(5, c.volume ? (String(c.volume).trim() === String(q.volume).trim() ? 1 : 0) : null);
    if (q.pages) add(5, samePages(q.pages, c.pages));
  }
  const W = parts.reduce((t,p)=>t+p[0],0);
  return Math.round(100 * parts.reduce((t,p)=>t+p[0]*p[1],0) / W);
}
function confidenceOf(score, byId){
  if (byId) return "High";
  return score >= 80 ? "High" : score >= 60 ? "Medium" : score >= 40 ? "Low" : "None";
}

/* =================================================================
   4. Free bibliographic sources
   ================================================================= */
const mailto = () => cfg.email ? "mailto=" + encodeURIComponent(cfg.email) : "";
async function getJSON(url){
  const r = await fetch(url);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("HTTP " + r.status + " from " + new URL(url).host);
  return r.json();
}
function fromCrossref(w){
  return {
    source:"Crossref", doi:w.DOI, type:w.type, title:(w.title||[])[0]||"", subtitle:(w.subtitle||[])[0]||"",
    authors:((w.author && w.author.length) ? w.author : (w.editor || [])).map(a => [a.family,a.given].filter(Boolean).join(", ") || a.name || ""),
    editors:!(w.author && w.author.length) && (w.editor || []).length > 0,
    container:(w["container-title"]||[])[0]||"", volume:w.volume||"", issue:w.issue||"", pages:w.page||"",
    year:(w.issued?.["date-parts"]?.[0]||[])[0]||null, publisher:w.publisher||"",
    years:[...new Set(["issued","published-print","published-online","published"].map(k => (w[k]?.["date-parts"]?.[0]||[])[0]).filter(Boolean))].sort(),
    issn:w.ISSN||[], isbn:w.ISBN||[], language:w.language||""
  };
}
function fromOpenAlex(w){
  const src = w.primary_location?.source || {};
  return {
    source:"OpenAlex", doi:(w.doi||"").replace(/^https?:\/\/doi\.org\//,""), type:w.type, title:w.title||"", subtitle:"",
    authors:(w.authorships||[]).map(a => a.author?.display_name).filter(Boolean),
    container:src.display_name||"", volume:w.biblio?.volume||"", issue:w.biblio?.issue||"",
    pages:[w.biblio?.first_page,w.biblio?.last_page].filter(Boolean).join("-"),
    year:w.publication_year||null, years:w.publication_year ? [w.publication_year] : [],
    publisher:src.host_organization_name || (/book/i.test(w.type||"") ? src.display_name || "" : ""), issn:src.issn||[], isbn:[],
    language:w.language||"", oaUrl:w.open_access?.oa_url||"", link:w.id
  };
}
function fromOpenLibrary(b){
  return {
    source:"Open Library", title:b.title||"", subtitle:b.subtitle||"", authors:b.author_name||[],
    year:b.first_publish_year||null, years:(b.publish_year||[]).slice().sort(), publisher:(b.publisher||[]).slice(0,3).join("; "),
    isbn:(b.isbn||[]).slice(0,12), oclc:(b.oclc||[]).slice(0,5), lccn:(b.lccn||[]).slice(0,2),
    editions:b.edition_count||null, language:(b.language||[]).join(", "), link:"https://openlibrary.org"+b.key
  };
}
const SOURCES = {
  crossrefDOI: async doi => { const d = await getJSON("https://api.crossref.org/works/"+encodeURIComponent(doi)+"?"+mailto()); return d ? [fromCrossref(d.message)] : []; },
  crossrefSearch: async (q, author) => {
    let u = "https://api.crossref.org/works?rows=8&query.bibliographic="+encodeURIComponent(q);
    if (author) u += "&query.author="+encodeURIComponent(author);
    const d = await getJSON(u+"&"+mailto()); return (d?.message?.items||[]).map(fromCrossref);
  },
  openalexDOI: async doi => { const d = await getJSON("https://api.openalex.org/works/doi:"+encodeURIComponent(doi)+"?"+mailto()); return d ? [fromOpenAlex(d)] : []; },
  openalexSearch: async q => { const d = await getJSON("https://api.openalex.org/works?per-page=8&search="+encodeURIComponent(q)+"&"+mailto()); return (d?.results||[]).map(fromOpenAlex); },
  books: async ({title, author, isbn, q}) => {
    const p = [];
    if (isbn) p.push("isbn="+encodeURIComponent(isbn));
    else { if (title) p.push("title="+encodeURIComponent(title)); if (author) p.push("author="+encodeURIComponent(surname(author))); if (q) p.push("q="+encodeURIComponent(q)); }
    const f = "key,title,subtitle,author_name,first_publish_year,publish_year,publisher,isbn,edition_count,language,oclc,lccn";
    const d = await getJSON("https://openlibrary.org/search.json?limit=8&fields="+f+"&"+p.join("&"));
    return (d?.docs||[]).map(fromOpenLibrary);
  },
  unpaywall: async doi => {
    if (!cfg.email) return null;
    const d = await getJSON("https://api.unpaywall.org/v2/"+encodeURIComponent(doi)+"?email="+encodeURIComponent(cfg.email));
    if (!d || !d.is_oa) return null;
    const b = d.best_oa_location || {};
    return { url:b.url_for_pdf || b.url, version:b.version, host:b.host_type, license:b.license };
  }
};

/* Run the right searches for this request. `log` reports progress. */
async function lookUp(r, log, override){
  const q = reqView(r);
  const doi = findDOI(r), isbns = findISBNs(r);
  const jobs = [];
  const run = (label, fn) => jobs.push(fn().then(x => { log(label, true); return x || []; }, e => { log(label + " (failed: " + e.message + ")", false); return []; }));

  if (override){
    if (q.kind === "book") run("Open Library: " + override, () => SOURCES.books({ q:override }));
    else { run("Crossref: " + override, () => SOURCES.crossrefSearch(override)); run("OpenAlex: " + override, () => SOURCES.openalexSearch(override)); }
  } else if (q.kind === "book"){
    if (doi){ run("Crossref DOI " + doi, () => SOURCES.crossrefDOI(doi)); run("OpenAlex DOI", () => SOURCES.openalexDOI(doi)); }
    if (isbns.length) run("Open Library by ISBN " + isbns[0], () => SOURCES.books({ isbn:isbns[0] }));
    if (q.title) run("Open Library by title/author", () => SOURCES.books({ title:q.title, author:q.author }));
    if (q.title && !isbns.length) run("Open Library keywords", () => SOURCES.books({ q:[q.title, surname(q.author)].join(" ") }));
  } else {
    if (doi){ run("Crossref DOI " + doi, () => SOURCES.crossrefDOI(doi)); run("OpenAlex DOI", () => SOURCES.openalexDOI(doi)); }
    const bib = [q.title, surname(q.author), q.container, q.year].filter(Boolean).join(" ");
    if (q.title){
      run("Crossref citation search", () => SOURCES.crossrefSearch(bib));
      run("OpenAlex title search", () => SOURCES.openalexSearch([q.title, surname(q.author)].filter(Boolean).join(" ")));
    }
    if (q.kind === "chapter" && q.container) run("Open Library: host book", () => SOURCES.books({ title:q.container, author:q.bookAuthor || q.author }));
  }

  const lists = await Promise.all(jobs);
  let all = lists.flat();
  const idDOI = doi && !override ? doi.toLowerCase() : "";
  const scored = all.map(c => ({ ...c, score:scoreCandidate(q, c), byId:(idDOI && (c.doi||"").toLowerCase() === idDOI) || (isbns.length && (c.isbn||[]).some(i => isbns.includes(i))) }));
  // The host book of a chapter is not a candidate for the chapter itself
  const main = q.kind === "chapter" ? scored.filter(c => c.source !== "Open Library") : scored;
  const host = q.kind === "chapter" ? scored.filter(c => c.source === "Open Library").map(c => ({...c, score:Math.round(100*similarity(q.container, c.title))})).sort((a,b)=>b.score-a.score)[0] : null;
  const merged = mergeCandidates(main);
  merged.sort((a,b) => (b.byId - a.byId) || (b.score - a.score));
  const top = merged[0] || null;
  const confidence = top ? confidenceOf(top.score, top.byId) : "None";
  const best = confidence === "None" ? null : top;   // nothing plausible: don't pretend
  const trusted = confidence === "High" || confidence === "Medium";
  let oa = null;
  if (best && best.doi && trusted){
    try { oa = await SOURCES.unpaywall(best.doi); } catch(e){ log("Unpaywall (failed)", false); }
    if (!oa && best.oaUrl) oa = { url:best.oaUrl, host:"OpenAlex" };
    if (cfg.email) log("Unpaywall open-access check", true);
  }
  return { q, doi, isbns, issn:findISSN(r), candidates:merged, best, oa, confidence,
           host: host && host.score >= 60 ? host : null };
}

/* Crossref and OpenAlex often return the same article: combine by DOI */
function mergeCandidates(list){
  const byKey = new Map(), out = [];
  for (const c of list){
    const key = c.doi ? "doi:"+c.doi.toLowerCase() : c.link || (c.source + norm(c.title) + c.year);
    if (!byKey.has(key)){ byKey.set(key, {...c, sources:[c.source]}); out.push(byKey.get(key)); continue; }
    const m = byKey.get(key);
    if (!m.sources.includes(c.source)) m.sources.push(c.source);
    for (const k of ["volume","issue","pages","publisher","language","oaUrl","container"]) if (!m[k] && c[k]) m[k] = c[k];
    if ((!m.issn || !m.issn.length) && c.issn) m.issn = c.issn;
    m.score = Math.max(m.score, c.score); m.byId = m.byId || c.byId;
  }
  return out;
}

/* =================================================================
   5. Compare the request with the best match, field by field
   ================================================================= */
/* Each row gets a score from 0 to 1 for how well the request's value matches
   the verified record, using the same rules as the overall match score:
   High = 0.85 or more, Medium = 0.6 or more, Low = below 0.6. */
function fieldConfidence(score){ return score >= 0.85 ? "High" : score >= 0.6 ? "Medium" : "Low"; }
function compareFields(r, res){
  const q = res.q, b = res.best; if (!b) return [];
  const rows = [];
  const row = (label, field, req, got, scoreFn) => {
    got = got === undefined || got === null ? "" : String(got);
    req = req || "";
    if (!got && !req) return;
    if (got && !req){ rows.push({ label, field, req, got, status:"add", score:null, conf:"" }); return; }
    if (!got && req){ rows.push({ label, field, req, got, status:"none", score:null, conf:"" }); return; }
    let score = Number(scoreFn(req, got));
    if (!isFinite(score)) score = 0;
    score = Math.max(0, Math.min(1, score));
    rows.push({ label, field, req, got, score, conf:fieldConfidence(score), status: score >= 0.85 ? "match" : "fix" });
  };
  const exact = (a,c) => norm(a) === norm(c) ? 1 : 0;
  // Text that matches only after allowing typos or abbreviations tops out at 95%,
  // so an exact match (100%) can be told apart from a close one.
  const capInexact = (a,c,v) => norm(a) === norm(c) ? 1 : Math.min(v, 0.95);
  const titleScore = (a,c) => capInexact(a, c, 0.6 * similarity(a,c) + 0.4 * similarity(c,a));
  // Journal / book titles: also compare the main titles before any colon,
  // so "Critical Arts: A South-North Journal…" matches "Critical Arts".
  const mainTitle = t => String(t || "").split(/\s[:=]\s?|:\s/)[0];
  const containerScore = (a,c) => {
    const pairs = [[a,c],[mainTitle(a),c],[a,mainTitle(c)],[mainTitle(a),mainTitle(c)]];
    let best = 0;
    for (const [x,y] of pairs) if (x && y) best = Math.max(best, similarity(x, y, true) * (x === a && y === c ? 1 : 0.95));
    return capInexact(a, c, best);
  };
  const authorScore = list => a => authorMatch(a, list) === 1 ? 1 : 0;
  const fullTitle = [b.title, b.subtitle].filter(Boolean).join(": ");
  if (q.kind === "book"){
    row("Title", "LoanTitle", r.LoanTitle, fullTitle, (a,c) => capInexact(a, c, Math.max(titleScore(a,c), 0.9 * titleScore(mainTitleOf(a), mainTitleOf(c)))));
    row(b.editors ? "Author / editor" : "Author", "LoanAuthor", r.LoanAuthor, (b.authors||[]).slice(0,3).join("; ") + (b.editors ? " (ed.)" : ""), authorScore(b.authors));
    const yrs = (b.years && b.years.length ? b.years : [b.year]).filter(Boolean);
    // A later year than the record usually means a reprint, new edition or ebook release.
    row("Date", "LoanDate", r.LoanDate,
        yrs.includes(q.year) ? String(q.year) : yrs.length ? "Record: " + yrs.join(", ") + (q.year && q.year > Math.max(...yrs) ? " (later year may be a reprint or ebook edition)" : "") : "",
        a => { const y = yearOf(a); if (yrs.includes(y)) return 1; const near = yearScore(y, b.year); if (near) return near; return y && b.year && y > b.year ? 0.6 : 0; });
    // Publisher names: one containing the other ("Bloomsbury Academic" / "Bloomsbury Academic eBooks") counts as a strong match
    const contained = (a,c) => { const A = tokens(a), C = tokens(c); const [sh, lo] = A.length <= C.length ? [A, C] : [C, A]; return sh.length >= 1 && sh.every(t => lo.some(u => wordMatch(t, u, true))); };
    row("Publisher", "LoanPublisher", r.LoanPublisher, b.publisher, (a,c) => capInexact(a, c, contained(a,c) ? 0.9 : similarity(a,c,true)));
    row("ISBN", "ISSN", r.ISSN, (b.isbn||[]).slice(0,3).join(", "), a => findISBNs({ISSN:a}).some(i => (b.isbn||[]).includes(i)) ? 1 : 0);
    row("OCLC number", "ESPNumber", r.ESPNumber, (b.oclc||[]).slice(0,3).join(", "), a => (b.oclc||[]).includes(String(a).replace(/\D/g,"")) ? 1 : 0);
    row("DOI", "DOI", r.DOI, b.doi, (a,c) => a.toLowerCase().includes(String(c).toLowerCase()) ? 1 : 0);
  } else {
    row(q.kind === "chapter" ? "Chapter title" : "Article title", "PhotoArticleTitle", r.PhotoArticleTitle, fullTitle, titleScore);
    row("Author", "PhotoArticleAuthor", r.PhotoArticleAuthor, (b.authors||[]).slice(0,3).join("; ") + ((b.authors||[]).length > 3 ? " et al." : ""), authorScore(b.authors));
    row(q.kind === "chapter" ? "Book title" : "Journal", "PhotoJournalTitle", r.PhotoJournalTitle, b.container, containerScore);
    row("Volume", "PhotoJournalVolume", r.PhotoJournalVolume, b.volume, exact);
    row("Issue", "PhotoJournalIssue", r.PhotoJournalIssue, b.issue, exact);
    row("Year", "PhotoJournalYear", r.PhotoJournalYear, b.year, (a,c) => yearScore(yearOf(a), +c) ?? 0);
    const pr = pageRange(b.pages);
    row("Pages", "PhotoJournalInclusivePages", r.PhotoJournalInclusivePages, b.pages, a => {
      const x = pageRange(a); if (!x || !pr || x.start !== pr.start) return 0;
      return (!x.end || !pr.end || x.end === pr.end) ? 1 : 0.7;      // right start page, wrong end page
    });
    const issns = [].concat(b.issn||[]);
    if (q.kind === "article") row("ISSN", "ISSN", r.ISSN, issns.join(", "), a => issns.map(x => x.replace("-","")).includes(String(a).toUpperCase().replace(/[^0-9X]/g,"")) ? 1 : 0);
    if (q.kind === "chapter" && res.host) row("Book ISBN", "ISSN", r.ISSN, (res.host.isbn||[]).slice(0,3).join(", "), a => findISBNs({ISSN:a}).some(i => (res.host.isbn||[]).includes(i)) ? 1 : 0);
    row("DOI", "DOI", r.DOI, b.doi, (a,c) => a.toLowerCase().includes(c.toLowerCase()) ? 1 : 0);
  }
  return rows;
}

/* =================================================================
   6. Build the strategy  — edit the wording or order freely
   ================================================================= */
/* Which CBB library holds a print copy, from the library name Alma gives.
   Edit the patterns if your Alma uses other library names. */
function cbbSchool(library){
  const n = String(library || "");
  if (/colby|miller/i.test(n)) return "Colby";
  if (/bates|ladd/i.test(n)) return "Bates";
  return "Bowdoin";
}
// Bowdoin's and CBB partners' holdings for the item, from the Alma resolver answer
function holdingsFrom(a){
  const shelf = p => /^available|on shelf|in place/i.test(p.status || "") && !/unavail|not avail/i.test(p.status || "");
  const print = (a.print || []).map(p => ({ ...p, school: cbbSchool(p.library) }));
  const bow = print.filter(p => p.school === "Bowdoin"), partner = print.filter(p => p.school !== "Bowdoin");
  return { online: (a.online || []).filter(o => o.available), digital: a.digital || [],
           bowPrint: bow, bowShelf: bow.filter(shelf), partner, partnerShelf: partner.filter(shelf),
           pageURL: a.pageURL || "" };
}
const where = list => list.map(p => [p.school !== "Bowdoin" ? p.school : "", p.library, p.location, p.call].filter(Boolean).join(", ")).filter(Boolean).slice(0, 3).join("; ");

function buildStrategy(r, res, rows){
  const steps = [];   // each: { text, why }
  const q = res.q, b = res.best, conf = res.confidence;
  const fixes = rows.filter(x => x.status === "fix");
  const adds  = rows.filter(x => x.status === "add" && ["DOI","ISSN","ISBN","OCLC number","Book ISBN"].includes(x.label));
  const year = (b && b.year) || q.year;
  const age = year ? new Date().getFullYear() - year : null;
  const daysLeft = r.NotWantedAfter && !isNaN(Date.parse(r.NotWantedAfter)) ? Math.ceil((Date.parse(r.NotWantedAfter) - Date.now())/864e5) : null;
  const urgent = daysLeft !== null && daysLeft <= RULES.urgentDays;
  const say = (text, why) => steps.push({ text, why });

  const hostOnly = q.kind === "chapter" && res.host && (!b || conf === "None" || conf === "Low");
  if (hostOnly){
    const h = res.host;
    say("The host book is verified: " + [(h.authors||[])[0], h.title, h.year].filter(Boolean).join(", ") + ". The chapter itself isn't indexed in the article databases, which is common for older or print-only books.",
        "Confirm the chapter title and pages from the book's table of contents (Google Books or the publisher's page) if the patron's details look doubtful.");
  }
  // Can't verify
  else if (!b || conf === "None" || conf === "Low"){
    say("Treat the citation as unverified before sending it anywhere.",
        conf === "Low" && b ? "The closest database match is weak (" + b.score + "/100). Compare it with the request below." : "No database returned a plausible match.");
    if (r.CitedIn) say("Check the source the patron cited: " + r.CitedIn + ".", "Errors usually come from the citing work; the original reference often clears it up.");
    say("Try a looser search with the \"Search again\" box, e.g. the 3–4 most distinctive title words plus the author's surname.", "");
    say("If still nothing, ask the patron for a screenshot or link to where they saw the item.", "");
  }

  // Already at Bowdoin, or at Colby/Bates (CBB)? From the Alma check on the Borrowing page.
  const H = res.holdings;
  let owned = false;
  if (H && !H.error && b && conf !== "Low" && conf !== "None"){
    const yr = year ? " for " + year : "";
    if (H.online.length){
      owned = true;
      say("Bowdoin already has this online (" + H.online.slice(0, 3).map(o => o.name).join("; ") + "): cancel the ILL request and send the patron the link.",
          "Found by Bowdoin's Alma link resolver" + yr + ". Check the coverage before cancelling.");
    } else if (H.digital.length){
      owned = true;
      say("Bowdoin has a digital copy (" + H.digital[0].name + "): cancel and send the patron the link.", "Found by Bowdoin's Alma link resolver.");
    } else if (H.bowShelf.length){
      owned = true;
      say("Bowdoin owns this in print and it's on the shelf (" + where(H.bowShelf) + "): cancel the ILL request and point the patron to it, or page it for them.", "From Alma: " + (H.bowShelf[0].status || "available") + ".");
    } else if (H.bowPrint.length){
      say("Bowdoin owns this but its copy isn't on the shelf (" + (H.bowPrint[0].status || "status unknown") + "): borrow only if the patron can't wait, or place a hold or recall.", where(H.bowPrint));
    }
    if (!owned && H.partner.length && q.kind !== "article"){
      const schools = [...new Set(H.partner.map(p => p.school))].join(" or ");
      say("Request it from " + schools + " through " + RULES.consortium + " in Compass before using ILL.",
          (H.partnerShelf.length ? "On the shelf: " + where(H.partnerShelf) : "Held: " + where(H.partner)) + ". " + RULES.consortium + " delivery is free and usually faster than ILL.");
    }
  }

  if (owned) say("Only if Bowdoin's copy won't work for the patron, continue with the steps below.", "");

  // Free copy first
  if (res.oa && res.oa.url) say("Send the patron the free legal copy (" + (res.oa.version || res.oa.host || "open access") + ") and close the request if it meets their need.", res.oa.url);

  // Fix the record
  if (fixes.length && b && conf !== "None") say("Update the request before sending: " + fixes.map(f => f.label.toLowerCase()).join(", ") + ".", "Lenders reject citations that don't match their holdings.");
  if (adds.length && b && conf !== "Low" && conf !== "None") say("Add the verified identifiers to the request: " + adds.map(a => a.label + " " + a.got.split(",")[0]).join("; ") + ".", "Searching by identifier finds lenders faster and avoids wrong-edition supply.");


  if (q.kind === "book"){
    const isbn = b && b.isbn && b.isbn[0], oclc = b && b.oclc && b.oclc[0];
    if (RULES.stateNetwork && !owned)
      say("Check " + RULES.stateNetwork + " next and request it there if a Maine library lends it.", "Maine libraries usually deliver faster and at no cost; go to " + RULES.primaryNetwork + " if " + RULES.stateNetwork + " has no lendable copy.");
    say("Search " + RULES.primaryNetwork + " by " + (oclc ? "OCLC # " + oclc : isbn ? "ISBN " + isbn : "title and author") + " and build the lending string from libraries showing holdings.",
        norm(r.AcceptAlternateEdition) === "yes" ? "Patron accepts any edition: use the work-level (all editions) results for a longer lending string." :
        b && b.editions > 1 ? "This work has " + b.editions + " editions and the patron hasn't said any edition is fine; confirm the edition." : "");
    if (age !== null && age <= RULES.purchaseIfPublishedWithinYears && RULES.purchaseProgram)
      say("Consider " + RULES.purchaseProgram + " instead of borrowing.", "Published " + year + "; new titles are often cheaper to buy and lenders may not lend them yet.");
    if (year && year < RULES.publicDomainBefore) say("Check HathiTrust and the Internet Archive for a full-view digital copy.", "Published " + year + ", likely public domain in the US.");
    if (norm(r.AcceptNonEnglish) === "no" && b && b.language && !/eng/.test(b.language)) say("Confirm the language with the patron.", "Records list language(s): " + b.language + ".");
  } else {
    const issn = b && [].concat(b.issn||[])[0];
    if (q.kind === "chapter" && (res.host || (b && conf !== "Low" && conf !== "None"))){
      const hisbn = res.host && res.host.isbn && res.host.isbn[0];
      say("Request a scan of the chapter from the host book" + (hisbn ? " (ISBN " + hisbn + ")" : "") + " through " + RULES.primaryNetwork + ".",
          "Put chapter title, authors and pages in the request; if no lender will scan it, borrow the whole book instead.");
    } else if (q.kind === "article") {
      if (RULES.fastNetwork) say("Send to " + RULES.fastNetwork + " first" + (issn ? " using ISSN " + issn : "") + (year ? " for " + year : "") + ".", urgent ? "Needed within " + daysLeft + " day(s)." : "Fast article delivery for journals held by partners.");
      say("Otherwise search " + RULES.primaryNetwork + (issn ? " by ISSN " + issn : " by journal title") + " and pick lenders whose holdings cover " + (b && b.volume ? "vol. " + b.volume + ", " : "") + (year || "the year") + ".",
          "Check holdings statements: many libraries have gaps or embargoes for recent years.");
      if (RULES.copyrightYears && age !== null && age >= 0 && age < RULES.copyrightYears)
        say("Copyright: this " + year + " article counts toward the \u201crule of " + RULES.copyrightLimit + "\u201d for " + ((b && b.container) || q.container || "this journal") + " this year.",
            "ILL guidelines (CONTU) allow " + RULES.copyrightLimit + " articles a year from a journal's last " + RULES.copyrightYears + " years without fees. Check ILLiad's copyright tracking; past the limit, pay royalties (CCC)" + (RULES.articleSupplier ? " or buy it from " + RULES.articleSupplier : "") + ".");
      if (RULES.articleSupplier && (urgent || (age !== null && age <= RULES.recentArticleYears)))
        say("If no lender can supply quickly, buy from " + RULES.articleSupplier + (b && b.doi ? " using DOI " + b.doi : "") + ".", urgent ? "The request is urgent." : "Recent articles are often under embargo for lenders.");
      else if (RULES.articleSupplier) say("If lenders can't supply, fall back to " + RULES.articleSupplier + ".", "");
    }
    if (year && year < RULES.publicDomainBefore) say("Check HathiTrust and the Internet Archive for a digitized volume.", "Published " + year + ".");
    if (norm(r.AcceptNonEnglish) === "no" && b && b.language && b.language !== "en") say("Confirm the language with the patron.", "Record language: " + b.language + ".");
  }

  if (r.LendingString) say("Remember lenders already tried: " + r.LendingString + ".", "If these were exhausted, move to the alternatives above.");
  if (urgent && q.kind === "book") say("Flag as rush: the patron needs it within " + daysLeft + " day(s).", "");
  return steps;
}

/* Handy search links */
function searchLinks(r, res){
  const q = res.q, b = res.best, L = [];
  const enc = encodeURIComponent;
  const title = (b && b.title) || q.title || "";
  const who = surname((b && b.authors && b.authors[0]) || q.author);
  if (q.kind === "book"){
    const id = (b && b.oclc && b.oclc[0]) ? "no:" + b.oclc[0] : (b && b.isbn && b.isbn[0]) ? "bn:" + b.isbn[0] : "ti:" + title + (who ? " au:" + who : "");
    L.push(["WorldCat", "https://search.worldcat.org/search?q=" + enc(id)]);
    L.push(["HathiTrust", "https://catalog.hathitrust.org/Search/Home?lookfor=" + enc(title + " " + who) + "&type=all"]);
    L.push(["Internet Archive", "https://archive.org/search?query=" + enc(title)]);
    if (b && b.link) L.push(["Open Library record", b.link]);
  } else {
    const issn = b && [].concat(b.issn||[])[0];
    if (q.kind === "article") L.push(["WorldCat (journal)", "https://search.worldcat.org/search?q=" + enc(issn ? "in:" + issn : "ti:" + ((b && b.container) || q.container || ""))]);
    L.push(["Google Scholar", "https://scholar.google.com/scholar?q=" + enc('"' + title + '"' + (who ? " " + who : ""))]);
    if (b && b.doi) L.push(["Publisher page (DOI)", "https://doi.org/" + b.doi]);
    if (q.kind === "chapter") L.push(["WorldCat (book)", "https://search.worldcat.org/search?q=" + enc(res.host && res.host.isbn && res.host.isbn[0] ? "bn:" + res.host.isbn[0] : "ti:" + (q.container||""))]);
  }
  return L;
}

/* Plain-text summary for ILLiad notes */
function summaryText(r, res, rows, steps){
  const b = res.best, lines = [];
  const trusted = res.confidence === "High" || res.confidence === "Medium";
  if (!b && res.host) lines.push("Citation check (" + new Date().toLocaleDateString() + "): host book verified (" + [res.host.title, res.host.year, (res.host.isbn||[])[0] && "ISBN " + res.host.isbn[0]].filter(Boolean).join(", ") + "); chapter not in article databases");
  else lines.push("Citation check (" + new Date().toLocaleDateString() + "): confidence " + res.confidence + (b ? " (" + b.score + "/100, " + b.sources.join(" + ") + ")" : ""));
  if (b) lines.push((trusted ? "Verified: " : "Closest match (unconfirmed): ") + citationLine(res));
  const fx = trusted ? rows.filter(x => x.status === "fix" || x.status === "add") : [];
  if (fx.length) lines.push("Changes: " + fx.map(f => f.label + ": " + (f.req ? '"' + f.req + '" -> ' : "") + '"' + f.got + '"').join("; "));
  if (res.oa && res.oa.url) lines.push("Free copy: " + res.oa.url);
  steps.forEach((s,i) => lines.push((i+1) + ". " + s.text));
  return lines.join("\n");
}
function citationLine(res){
  const b = res.best; if (!b) return "";
  const au = (b.authors||[]).slice(0,3).join("; ") + ((b.authors||[]).length > 3 ? " et al." : "");
  const t = [b.title, b.subtitle].filter(Boolean).join(": ");
  if (res.q.kind === "book") return [au, t, b.publisher, b.year].filter(Boolean).join(". ");
  return [au, t, [b.container, b.volume && "vol. " + b.volume, b.issue && "no. " + b.issue, b.year && "(" + b.year + ")", b.pages && "pp. " + b.pages].filter(Boolean).join(", ")].filter(Boolean).join(". ");
}

/* =================================================================
   6b. eResource helpers: OpenURL for your link resolver, holdings links
   ================================================================= */
/* Primo's /discovery/openurl page, in the same OpenURL 0.1 format EBSCO sends:
   genre, atitle, title, issn/isbn, volume, issue, spage, pages, date, au, ID=doi:... */
function primoOpenURL(base, r, res){
  const q = res.q, b = res.best || {};
  const p = [];
  const set = (k,v) => { if (v !== undefined && v !== null && String(v).trim()) p.push(k + "=" + encodeURIComponent(String(v).trim())); };
  const firstAuthor = (b.authors && b.authors[0]) || q.author || "";
  const year = b.year || q.year;
  if (q.kind === "book"){
    set("genre", "book");
    set("title", [b.title, b.subtitle].filter(Boolean).join(": ") || q.title);
    set("isbn", (b.isbn||[])[0] || findISBNs(r)[0]);
    if (b.doi || findDOI(r)) set("ID", "doi:" + (b.doi || findDOI(r)));
  } else {
    const chapter = q.kind === "chapter";
    set("genre", chapter ? "bookitem" : "article");
    set("atitle", [b.title, b.subtitle].filter(Boolean).join(": ") || q.title);
    set("title", b.container || q.container);
    if (chapter) set("isbn", (res.host && res.host.isbn || [])[0] || findISBNs(r)[0]);
    else set("issn", String([].concat(b.issn||[])[0] || findISSN(r) || "").replace(/-/g, ""));
    set("volume", b.volume || q.volume); set("issue", b.issue || q.issue);
    const pr = pageRange(b.pages || q.pages);
    if (pr){ set("spage", pr.start); if (pr.end) set("pages", pr.start + "-" + pr.end); }
    if (b.doi) set("ID", "doi:" + b.doi);
  }
  set("date", year);
  set("au", firstAuthor);
  set("sid", "ILLiad:CitationCheck");
  return base + (base.includes("?") ? "&" : "?") + p.join("&");
}
function openURL(base, r, res){
  if (!base) return "";
  const q = res.q, b = res.best || {};
  const p = new URLSearchParams();
  p.set("url_ver","Z39.88-2004"); p.set("ctx_ver","Z39.88-2004"); p.set("rfr_id","info:sid/illiad:citationcheck");
  const set = (k,v) => { if (v !== undefined && v !== null && String(v).trim()) p.set(k, String(v).trim()); };
  const firstAuthor = (b.authors && b.authors[0]) || q.author || "";
  const year = b.year || q.year;
  if (q.kind === "book"){
    p.set("rft_val_fmt","info:ofi/fmt:kev:mtx:book"); p.set("rft.genre","book");
    set("rft.btitle", [b.title, b.subtitle].filter(Boolean).join(": ") || q.title);
    set("rft.isbn", (b.isbn||[])[0] || findISBNs(r)[0]);
    set("rft.pub", b.publisher || q.publisher);
  } else {
    const chapter = q.kind === "chapter";
    p.set("rft_val_fmt", chapter ? "info:ofi/fmt:kev:mtx:book" : "info:ofi/fmt:kev:mtx:journal");
    p.set("rft.genre", chapter ? "bookitem" : "article");
    set("rft.atitle", [b.title, b.subtitle].filter(Boolean).join(": ") || q.title);
    set(chapter ? "rft.btitle" : "rft.jtitle", b.container || q.container);
    set(chapter ? "rft.isbn" : "rft.issn", chapter ? ((res.host && res.host.isbn || [])[0] || findISBNs(r)[0]) : ([].concat(b.issn||[])[0] || findISSN(r)));
    set("rft.volume", b.volume || q.volume); set("rft.issue", b.issue || q.issue);
    const pr = pageRange(b.pages || q.pages);
    if (pr){ set("rft.spage", pr.start); set("rft.epage", pr.end); }
    if (b.doi) p.set("rft_id", "info:doi/" + b.doi);
  }
  set("rft.date", year);
  const last = String(firstAuthor).includes(",") ? firstAuthor.split(",")[0] : String(firstAuthor).split(" ").pop();
  set("rft.aulast", last);
  return base + (base.includes("?") ? (/[?&]$/.test(base) ? "" : "&") : "?") + p.toString();
}
function eHoldingsLinks(r, res){
  const q = res.q, b = res.best || {}, enc = encodeURIComponent, L = [];
  const ou = openURL(cfg.resolver, r, res);
  if (ou) L.push(["Check Bowdoin access (Primo)", /\/discovery\/openurl/.test(cfg.resolver) ? primoOpenURL(cfg.resolver, r, res) : ou, true]);
  const issn = [].concat(b.issn||[])[0] || findISSN(r);
  const isbn = (b.isbn||[])[0] || (res.host && res.host.isbn || [])[0] || findISBNs(r)[0];
  const itemTitle = [b.title, b.subtitle].filter(Boolean).join(": ") || q.title;
  // Search terms: drop characters that confuse Primo's search box (# " ? etc.)
  const tidy = t => String(t || "").replace(/[#"?*()\[\]{}]/g, " ").replace(/\s+/g, " ").trim();
  const primo = (label, term, main) => { term = tidy(term); if (term && cfg.catalog) L.push([label, cfg.catalog.replace("{q}", enc(term)), main]); };
  if (q.kind === "book"){
    primo("Search Primo by ISBN " + (isbn || ""), isbn, true);
    primo("Search Primo by DOI", b.doi || findDOI(r), !isbn);
    primo("Search Primo by title", mainTitleOf(itemTitle).length > 3 ? itemTitle : itemTitle, !isbn && !(b.doi || findDOI(r)));
  } else {
    const container = b.container || q.container;
    primo("Search Primo by DOI", b.doi, true);
    primo(q.kind === "chapter" ? "Search Primo by chapter title" : "Search Primo by article title", itemTitle, !b.doi);
    if (q.kind === "article") primo("Search Primo by ISSN " + (issn || ""), issn, false);
    else primo("Search Primo by ISBN " + (isbn || ""), isbn, false);
    primo(q.kind === "chapter" ? "Search Primo by book title" : "Search Primo by journal title", container, false);
  }
  // exactly one highlighted button
  let seen = false; for (const x of L){ if (x[2] && !seen) seen = true; else x[2] = false; } if (!seen && L[0]) L[0][2] = true;
  if (b.doi) L.push(["Publisher page (DOI)", "https://doi.org/" + b.doi]);
  return L;
}
function eSummary(r, res){
  const lines = [], b = res.best;
  const trusted = res.confidence === "High" || res.confidence === "Medium";
  lines.push("eResource check (" + new Date().toLocaleDateString() + "): confidence " + res.confidence);
  if (b) lines.push((trusted ? "Verified: " : "Closest match (unconfirmed): ") + citationLine(res));
  const ids = b ? [b.doi && "DOI " + b.doi, [].concat(b.issn||[]).length && "ISSN " + [].concat(b.issn).join(", "), (b.isbn||[]).length && "ISBN " + b.isbn.slice(0,2).join(", ")].filter(Boolean) : [];
  if (ids.length) lines.push(ids.join(" · "));
  const ou = openURL(cfg.resolver, r, res);
  if (ou) lines.push("Link resolver: " + ou);
  return lines.join("\n");
}


/* ---- Alma resolver answer parsing, also from ILL-Addons verify.html (section 6c) ---- */
const stripTags = t => String(t || "").replace(/<br\s*\/?>/gi, "; ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/[\s;]+$/, "").replace(/^[\s;]+/, "").trim();
function parseAlmaCTO(xml){
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  if (doc.getElementsByTagName("parsererror").length) return null;
  const root = doc.documentElement;
  if (!root || !/uresolver|context/i.test(root.localName)) return null;
  const services = [...doc.getElementsByTagNameNS("*", "context_service")].map(cs => {
    const keys = {};
    for (const k of cs.getElementsByTagNameNS("*", "key")) keys[k.getAttribute("id")] = (k.textContent || "").trim();
    const urlEl = cs.getElementsByTagNameNS("*", "resolution_url")[0] || cs.getElementsByTagNameNS("*", "target_url")[0];
    return { type:cs.getAttribute("service_type") || "", keys, url:urlEl ? urlEl.textContent.trim() : "" };
  });
  const pick = (keys, re) => { for (const [k,v] of Object.entries(keys)) if (re.test(k) && v) return v; return ""; };
  const online = [], print = [], digital = [], license = [];
  for (const s of services){
    const k = s.keys;
    for (const [id,v] of Object.entries(k)) if (/licen|(^|_)ill(_|$)|interlibrary/i.test(id) && v && !/^(false|0)$/i.test(v)) license.push(id.replace(/_/g," ") + ": " + stripTags(v));
    if (/FullTxt/i.test(s.type)){
      online.push({ name: k.package_public_name || k.package_display_name || k.public_name || k.package_name || k.interface_name || "Online resource",
        coverage: stripTags(k.Availability || k.availability || pick(k, /coverage/i)), available: !/^true$/i.test(k.Filtered || k.filtered || ""),
        reason: stripTags(k.filter_reason || ""), free: k.Is_free === "1" || /^true$/i.test(k.Is_free || ""), note: stripTags(k.public_note || k.Authentication_note || ""), url: s.url });
    } else if (/Holding/i.test(s.type)){
      print.push({ library: pick(k, /library/i), location: pick(k, /location/i), call: pick(k, /call/i), status: pick(k, /avail/i) });
    } else if (/Digital/i.test(s.type)){
      digital.push({ name: k.public_name || k.package_public_name || "Digital copy", url: s.url });
    }
  }
  return { services, online, print, digital, license:[...new Set(license)] };
}
