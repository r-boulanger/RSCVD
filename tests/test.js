// Run: node tests/test.js   (needs Node 18+; uses jsdom-free DOMParser shim only for the XML test)
const assert = require("assert");
const fs = require("fs"), path = require("path");
global.cfg = { email:"", catalog:"https://bowdoin.primo.exlibrisgroup.com/discovery/search?query=any,contains,{q}", resolver:"https://bowdoin.primo.exlibrisgroup.com/discovery/openurl?institution=01CBB_BOWC&vid=01CBB_BOWC:BOWDOIN" };
global.RULES = {}; global.P = new URLSearchParams("");
const vm = require("vm");
vm.runInThisContext(fs.readFileSync(path.join(__dirname, "..", "citecheck.js"), "utf8"));
const m = require("../rscvd.js");
let n = 0; const t = (name, fn) => { fn(); n++; console.log("ok -", name); };

t("parses a request copied from the RSCVD list", () => {
  const r = m.parseRequestText(` 31133
Request Received
 12/08/2026 5:52 PM
University of Northampton Library
0 days ago

Minerva cardioangiologica  Clinical and capillaroscopic evaluation of chronic uncomplicated venous insufficiency

Author/s A Costantini, T De Bernardi, A GottiYear 1999Publisher National Institutes of Health
ISSN 0026-4725PMID  10356940`);
  assert.equal(r.tn, "31133"); assert.equal(r.lib, "University of Northampton Library");
  assert.equal(r.jtitle, "Minerva cardioangiologica"); assert.match(r.atitle, /^Clinical and capillaroscopic/);
  assert.equal(r.year, "1999"); assert.equal(r.issn, "0026-4725"); assert.equal(r.pmid, "10356940"); assert.equal(r.kind, "article");
  assert.equal(r.au, "A Costantini, T De Bernardi, A Gotti");
});
t("cleans DOIs written as URLs and spots books and chapters", () => {
  assert.equal(m.cleanRequest({ tn:"1", doi:"DOI: https://doi.org/10.59797/ija.v69i4.5506" }).doi, "10.59797/ija.v69i4.5506");
  assert.equal(m.cleanRequest({ tn:"1", doi:"https://webstore.ansi.org/x?utm_source=chatgpt.com" }).doi, undefined);
  assert.equal(m.cleanRequest({ tn:"2", kind:"book", jtitle:"Ricerche", atitle:"Ricerche" }).kind, "book");
  assert.equal(m.cleanRequest({ tn:"3", kind:"book", jtitle:"La Maddalena", atitle:"Tra Ovidio", isbn:"978-88-366-6444-3" }).kind, "chapter");
  assert.equal(m.cleanRequest({ tn:"4", notes:"Original publisher's version (not OA author's version)" }).pubverRequired, true);
});
t("builds a resolver address with the citation", () => {
  const u = new URL(m.resolverURL(m.cleanRequest({ tn:"5", jtitle:"Nature", atitle:"X", issn:"0028-0836", year:"2018", vol:"558", pages:"595-599", doi:"10.1038/s41586-018-0225-9" })));
  assert.equal(u.host, "bowdoin.primo.exlibrisgroup.com");
  assert.equal(u.searchParams.get("rft.issn"), "0028-0836"); assert.equal(u.searchParams.get("rft.spage"), "595");
  assert.equal(u.searchParams.get("rft_id"), "info:doi/10.1038/s41586-018-0225-9");
});
t("sorts resolver answers into online / print / not available", () => {
  const q = m.cleanRequest({ tn:"6", issn:"1649-5195", year:"2025" });
  const filtered = { online:[{ name:"ProQuest Central", coverage:"Available from 2004 until 2011", available:false }], print:[], digital:[] };
  const d1 = m.decideAvailability(q, filtered, null);
  assert.equal(d1.status, "none"); assert.match(d1.reasons[0], /coverage doesn't include 2025/);
  const d2 = m.decideAvailability(q, { online:[{ name:"Nature", available:true }], print:[], digital:[] }, null);
  assert.equal(d2.status, "online");
  const d3 = m.decideAvailability(q, { online:[], print:[{ library:"Hawthorne-Longfellow Library", location:"Stacks", call:"HF5387", status:"Available" }], digital:[] }, null);
  assert.equal(d3.status, "print");
  const d4 = m.decideAvailability(q, { online:[], print:[{ library:"Colby Miller Library", status:"Available" }], digital:[] }, null);
  assert.equal(d4.status, "none"); assert.ok(d4.reasons.some(r => /Colby\/Bates/.test(r)));
  const d5 = m.decideAvailability(m.cleanRequest({ tn:"7", jtitle:"The Other Clare", atitle:"Quinn Friary Graffiti" }), { online:[], print:[], digital:[] }, null);
  assert.equal(d5.status, "check");
  const d6 = m.decideAvailability(q, { online:[], print:[], digital:[] }, { oa:true, pdf:"https://europepmc.org/articles/PMC1?pdf=render", pmcid:"PMC1" });
  assert.equal(d6.status, "free");
});
t("bookmarklet is a single javascript: URL that parses", () => {
  const s = m.bookmarkletSource("https://example.org/RSCVD/");
  assert.ok(s.startsWith("javascript:(") && !/\n/.test(s));
  new Function(decodeURIComponent(s.slice("javascript:".length)));
  assert.ok(s.length < 2000 && /collect\.js/.test(decodeURIComponent(s)));
});
t("collect.js is built from the current collector", () => {
  const built = fs.readFileSync(path.join(__dirname, "..", "collect.js"), "utf8");
  assert.ok(built.includes(m.rscvdCollector.toString()), "run node tools/build.js");
  new Function(built);
});
t("sample requests load", () => {
  const j = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "sample-requests.json"), "utf8"));
  assert.ok(j.requests.map(m.cleanRequest).every(r => r.tn));
});
console.log(n + " tests passed");
