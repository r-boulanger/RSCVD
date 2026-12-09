/* Book chapters.
   RSCVD chapter requests want one chapter, but Bowdoin's ebook links often give the
   whole book. So, for a chapter:
     1. chapterMeta: find the chapter's own DOI and page range in Crossref, so the
        helper can try the chapter's page (which usually offers just the chapter) first.
     2. cutChapter: if a PDF still comes back as the whole book, find the chapter in it
        (the book's bookmarks, its page numbers, or the chapter title on the page),
        and keep only those pages. If it can't tell confidently, it doesn't guess:
        the request goes to "Needs a look" with a suggested range to cut by hand.
   Uses pdf.js (pdfjsLib) to read and pdf-lib (PDFLib) to cut. */

const CH_STOP = new Set(["the","a","an","of","and","in","on","for","to","with","by","at","from","as","or","its","into","is"]);
function chNorm(s){ return String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim(); }
function chWords(s){ return chNorm(s).split(" ").filter(w => w.length > 2 && !CH_STOP.has(w)); }
/* Share of a's words that appear in b (0..1) */
function chMatch(a, b){
  const wa = chWords(a); if (!wa.length) return 0;
  const nb = " " + chNorm(b) + " ";
  return wa.filter(w => nb.includes(" " + w + " ")).length / wa.length;
}
function chRange(s){
  const m = String(s || "").match(/(\d+)\s*[-–—]+\s*(\d+)/); if (!m) return null;
  let a = m[1], b = m[2]; if (+b < +a && b.length < a.length) b = a.slice(0, a.length - b.length) + b;
  return +b >= +a ? { start:+a, end:+b } : null;
}

/* 1. The chapter's own DOI and pages, from Crossref */
async function chapterMeta(q, fetchFn){
  fetchFn = fetchFn || fetch;
  if (!q || q.kind !== "chapter" || !q.atitle) return null;
  const isbns = String(q.isbn || "").replace(/-/g, "").match(/\d{9}[\dX]|\d{13}/gi) || [];
  const base = "https://api.crossref.org/works?rows=8&select=DOI,title,page,type,container-title,ISBN&query.bibliographic=" +
    encodeURIComponent((q.atitle + " " + (q.jtitle || "")).slice(0, 300)) + "&filter=type:book-chapter";
  const tries = isbns.slice(0, 2).map(i => base + ",isbn:" + i).concat([base]);
  for (const url of tries){
    let items = [];
    try { items = ((await (await fetchFn(url)).json()).message || {}).items || []; } catch(e){ continue; }
    let best = null, bestScore = 0;
    for (const it of items){
      const t = (it.title || [])[0] || "";
      const s = Math.min(chMatch(q.atitle, t), chMatch(t, q.atitle));
      const book = (it["container-title"] || [])[0] || "";
      const sameBook = url.includes(",isbn:") || !q.jtitle || chMatch(q.jtitle, book) >= 0.6;
      if (sameBook && s > bestScore){ best = it; bestScore = s; }
    }
    if (best && bestScore >= 0.8) return { doi:best.DOI, pages:best.page || "", title:(best.title || [])[0] || "", book:(best["container-title"] || [])[0] || "" };
  }
  return null;
}

/* 2. Cut the chapter out of a whole-book PDF.
   Returns null when the PDF isn't a whole book (nothing to do),
   { ok:true, buf, from, to, total, how } when it cut the chapter (from/to are 1-based PDF pages),
   { ok:false, total, suggest:{from,to}|null, why } when it couldn't tell confidently. */
async function cutChapter(buf, q, pages){
  const pr = chRange(pages || (q && q.pages));
  const expected = pr ? pr.end - pr.start + 1 : null;
  if (typeof window !== "undefined" && pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc)
    pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  const doc = await pdfjsLib.getDocument({ data:new Uint8Array(buf.slice(0)) }).promise;
  const N = doc.numPages;
  const whole = expected ? (N > expected + 6 && N > expected * 1.5) : N > 80;
  if (!whole){ doc.destroy && doc.destroy(); return null; }

  const textCache = {};
  const pageText = async i => {   // i: 0-based
    if (i < 0 || i >= N) return "";
    if (!(i in textCache)) textCache[i] = (await (await doc.getPage(i + 1)).getTextContent()).items.map(x => x.str).join(" ");
    return textCache[i];
  };
  const titleNear = async i => { let best = 0; for (const j of [i, i - 1, i + 1]) best = Math.max(best, chMatch(q.atitle, (await pageText(j)).slice(0, 1500))); return best; };

  let from = null, to = null, how = "";

  // a. The book's bookmarks (outline): a bookmark named like the chapter
  try {
    const flat = [];
    const walk = async (items, depth) => { for (const o of items || []){
      let idx = null;
      try { const dest = typeof o.dest === "string" ? await doc.getDestination(o.dest) : o.dest; if (dest && dest[0]) idx = typeof dest[0] === "number" ? dest[0] : await doc.getPageIndex(dest[0]); } catch(e){}
      flat.push({ title:o.title || "", depth, idx }); await walk(o.items, depth + 1); } };
    await walk(await doc.getOutline(), 0);
    let bi = -1, bs = 0;
    flat.forEach((o, k) => { if (o.idx === null) return; const s = Math.min(chMatch(q.atitle, o.title), chMatch(o.title, q.atitle) + 0.2); if (s > bs){ bs = s; bi = k; } });
    if (bi >= 0 && bs >= 0.75){
      const o = flat[bi];
      const next = flat.slice(bi + 1).find(x => x.idx !== null && x.depth <= o.depth && x.idx > o.idx);
      from = o.idx; to = next ? next.idx - 1 : N - 1; how = "the book's bookmark for the chapter";
      if (expected && Math.abs((to - from + 1) - expected) > 3) to = from + expected - 1;
    }
  } catch(e){}

  // b. Page labels that match the printed page numbers
  if (from === null && pr){
    try {
      const labels = await doc.getPageLabels();
      if (labels){ const a = labels.indexOf(String(pr.start)); if (a >= 0){ from = a; const b = labels.indexOf(String(pr.end)); to = b >= a ? b : a + expected - 1; how = "the book's page numbers"; } }
    } catch(e){}
  }

  // c. Printed page numbers on the pages themselves: find the offset between PDF page and printed number
  if (from === null && pr){
    const votes = {};
    const step = Math.max(1, Math.floor(N / 40));
    for (let i = Math.min(10, N - 1); i < N; i += step){
      const items = (await (await doc.getPage(i + 1)).getTextContent()).items.map(x => x.str.trim()).filter(Boolean);
      for (const s of items.slice(0, 4).concat(items.slice(-4))) if (/^\d{1,4}$/.test(s)){ const off = (i + 1) - +s; votes[off] = (votes[off] || 0) + 1; }
    }
    const top = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 4){ const off = +top[0]; from = pr.start + off - 1; to = pr.end + off - 1; how = "the printed page numbers"; }
  }

  // d. The chapter title at the top of a page
  if (from === null){
    let bi = -1, bs = 0;
    for (let i = 0; i < N; i++){ const s = chMatch(q.atitle, (await pageText(i)).slice(0, 600)); if (s > bs){ bs = s; bi = i; } if (s === 1 && i > 4) break; }
    if (bi >= 0 && bs >= 0.85 && expected){ from = bi; to = bi + expected - 1; how = "the chapter title on its first page"; }
    else if (bi >= 0 && bs >= 0.85) return { ok:false, total:N, suggest:{ from:bi + 1, to:null }, why:"The PDF is the whole book (" + N + " pages). The chapter seems to start on PDF page " + (bi + 1) + ", but the request has no page range to say where it ends." };
  }

  if (from === null) return { ok:false, total:N, suggest:null, why:"The PDF is the whole book (" + N + " pages), and the chapter couldn't be found in it automatically." };
  from = Math.max(0, from); to = Math.min(N - 1, Math.max(from, to));
  const suggest = { from:from + 1, to:to + 1 };

  // Check: the chapter title should be on (or right next to) its first page
  const seen = await titleNear(from);
  if (seen < 0.6) return { ok:false, total:N, suggest, why:"The PDF is the whole book (" + N + " pages). By " + how + " the chapter would be PDF pages " + suggest.from + "–" + suggest.to + ", but its title isn't on that first page, so it wasn't cut automatically." };

  const src = await PDFLib.PDFDocument.load(buf, { ignoreEncryption:true });
  const out = await PDFLib.PDFDocument.create();
  const idx = []; for (let i = from; i <= to; i++) idx.push(i);
  (await out.copyPages(src, idx)).forEach(p => out.addPage(p));
  const bytes = await out.save();
  return { ok:true, buf:bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), from:from + 1, to:to + 1, total:N, how };
}

/* Cut given PDF pages (1-based, inclusive) by hand */
async function cutPages(buf, from, to){
  const src = await PDFLib.PDFDocument.load(buf, { ignoreEncryption:true });
  const N = src.getPageCount(); from = Math.max(1, from | 0); to = Math.min(N, to | 0);
  if (!(to >= from)) throw new Error("Pick pages between 1 and " + N + ".");
  const out = await PDFLib.PDFDocument.create();
  const idx = []; for (let i = from - 1; i < to; i++) idx.push(i);
  (await out.copyPages(src, idx)).forEach(p => out.addPage(p));
  const bytes = await out.save();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

if (typeof module !== "undefined") module.exports = { chMatch, chRange, chapterMeta, cutChapter, cutPages };
