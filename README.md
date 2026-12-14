# RSCVD Lending Review (Bowdoin)

A web page for working through RSCVD's **orphaned lending requests**: it collects every request from RSCVD, checks each one against Bowdoin's access, sorts them, and lets staff review and save a complete PDF as `TN.pdf` before supplying it in RSCVD.

## How it works

1. **Collect.** The *Send to Lending Review* bookmarklet (drag it from the site's *Get requests* panel) runs on RSCVD's Orphaned requests page. It switches to 100 rows, steps through every page, reads each request (TN, requesting library, citation, ISSN/ISBN/DOI/PMID), and hands them to this site. On a single request's page it sends that request, including the "Original publisher's version" note.
2. **Check automatically.** For every request the site asks:
   - **Europe PMC** (when there's a PMID or DOI) for the DOI, volume, pages and any free full text;
   - **Bowdoin's Alma link resolver** (`bowdoin.primo.exlibrisgroup.com/view/uresolver/01CBB_BOWC/openurl`, no sign-in) for online access *for that date*, print holdings, and Colby/Bates holdings.
3. **Sort.** Requests land in *Likely available*, *Print only*, *Needs a look* (no identifiers, or the check failed) and *Not available*. Staff can override with **✗ Not available**, **✓ Can supply** and **Supplied in RSCVD**. Flags are kept in this browser.
4. **Review a PDF.** On a request: Primo links (Find It, DOI, title, ISSN), an optional Crossref/OpenAlex citation check, then drop the downloaded PDF in. The page counts pages against the citation, looks for the title and author, flags preview/paywall wording and author manuscripts, and shows the PDF.
5. **Save.** *Save as TN.pdf* writes into a folder you choose once (Chrome/Edge), or downloads `TN.pdf` elsewhere.
6. **Supply** in RSCVD: parachute (*Will supply*) → attach `TN.pdf` → send. Nothing is sent to RSCVD from this site.

## Files

- `index.html`, `app.js`: the site.
- `rscvd.js`: request parsing, the resolver check and the bookmarklet.
- `citecheck.js`: citation matching and Primo/OpenURL links, copied from [ILL-Addons](https://github.com/r-boulanger/ILL-Addons) `verify.html`.
- `sample-requests.json`: a few real requests from 2026-12-08 to try it with.
- `collect.js`: what the bookmark loads; built from `rscvd.js` with `node tools/build.js`.
- `chapter.js`: for chapter requests, finds the chapter DOI (Crossref) and cuts the chapter out of a whole-book PDF (tests/chapter.test.js needs `npm i pdf-lib@1.17.1 pdfjs-dist@3.11.174`).
- `extension/`: the Chrome/Edge PDF helper (zipped as `RSCVD-PDF-helper.zip`). It fetches PDFs the same way as the ILL citation checker's Fetch PDF ([ILL-Addons](https://github.com/r-boulanger/ILL-Addons) `StrategyAgent.lua`): Bowdoin's Alma links, free copies (Europe PMC, OpenAlex, Unpaywall), EBSCO's EIT search (when an EBSCO profile is set in Settings), Brill and De Gruyter Brill rules, then the DOI and the publisher's page. A PDF counts only if it is complete (ends with `%%EOF`) and isn't a Brill preview. Sites behind a bot check (Cloudflare, AWS WAF) and EBSCO's own viewer get a **Get it in a browser tab** button: the helper opens a tab and keeps the PDF as soon as the tab receives it. Removing a wrong PDF makes the next try skip the route it came from.
- `tests/`: `node tests/test.js` and `node tests/extension.test.js`.

## Hosting

It's a static site. Serve the folder over https (GitHub Pages works) so the bookmarklet can open it and the folder picker is allowed.
