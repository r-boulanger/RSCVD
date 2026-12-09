const assert = require("assert");
let PL, PJ; try { PL = require("pdf-lib"); PJ = require("pdfjs-dist/legacy/build/pdf.js"); } catch(e){ console.log("skip - chapter tests need: npm i pdf-lib@1.17.1 pdfjs-dist@3.11.174"); process.exit(0); }
global.PDFLib = PL;
global.pdfjsLib = PJ;
const { cutChapter, chapterMeta, cutPages } = require("../chapter.js");
const { PDFDocument, StandardFonts } = PDFLib;
// Book: 12 front-matter pages (roman), then printed pages 1..200. Chapter 3 "Rivers of the Maine Coast" on pp. 45-68.
async function book({ outline, labels }){
  const d = await PDFDocument.create(); const f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 212; i++){
    const p = d.addPage([400, 600]); const printed = i - 11;
    if (printed >= 1){ p.drawText(String(printed), { x:190, y:20, size:10, font:f });
      if (printed === 45) p.drawText("Rivers of the Maine Coast", { x:40, y:540, size:16, font:f });
      else p.drawText("Body text page " + printed, { x:40, y:540, size:10, font:f }); }
    else p.drawText("Front matter", { x:40, y:540, size:10, font:f });
  }
  return (await d.save()).buffer;
}
(async () => {
  const q = { kind:"chapter", atitle:"Rivers of the Maine coast", jtitle:"Maine Waters", pages:"45-68" };
  const buf = await book({});
  let r = await cutChapter(buf, q);
  assert.ok(r && r.ok, JSON.stringify(r)); assert.equal(r.from, 57); assert.equal(r.to, 80); console.log("ok - cut by printed numbers:", r.how, r.from + "-" + r.to);
  const doc = await pdfjsLib.getDocument({ data:new Uint8Array(r.buf) }).promise; assert.equal(doc.numPages, 24); console.log("ok - cut PDF has 24 pages");
  // No page range: finds title but won't guess the end
  r = await cutChapter(buf, { ...q, pages:"" }); assert.ok(r && !r.ok && r.suggest.from === 57, JSON.stringify(r)); console.log("ok - no range -> needs a look, suggests start 57");
  // Wrong title: refuses
  r = await cutChapter(buf, { ...q, atitle:"Glaciers of Norway and their retreat" }); assert.ok(r && !r.ok, JSON.stringify(r)); console.log("ok - wrong title -> not cut:", r.why.slice(0, 80));
  // Not a whole book: chapter-sized PDF
  const small = await cutPages(buf, 57, 80); r = await cutChapter(small, q); assert.equal(r, null); console.log("ok - chapter-sized PDF left alone");
  // Crossref lookup (mocked)
  const m = await chapterMeta({ kind:"chapter", atitle:"Rivers of the Maine coast", jtitle:"Maine Waters", isbn:"978-0-12-345678-9" },
    async url => ({ json: async () => ({ message:{ items:[{ DOI:"10.1/wrong", title:["Lakes of Vermont"], "container-title":["Maine Waters"] }, { DOI:"10.1/ch3", title:["Rivers of the Maine Coast"], page:"45-68", "container-title":["Maine Waters"] }] } }) }));
  assert.equal(m.doi, "10.1/ch3"); assert.equal(m.pages, "45-68"); console.log("ok - Crossref picks the chapter DOI");
})().catch(e => { console.error(e); process.exit(1); });
