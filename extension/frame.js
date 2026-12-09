/* RSCVD Lending Review: keeps every link inside Lending Review's viewer panel.
   Runs only in pages shown inside the panel on https://r-boulanger.github.io;
   anywhere else it does nothing. Links and pop-ups that would open a new tab
   or replace Lending Review itself are sent to the panel (named "rscvd-panel"). */
(function(){
  var TOP = "https://r-boulanger.github.io", PANEL = "rscvd-panel";
  if (window.top === window) return;
  var ao = location.ancestorOrigins;
  if (!ao || !ao.length || ao[ao.length - 1] !== TOP) return;
  var isPanel = window.parent === window.top;   // the panel's own page, not a frame inside it

  // window.open(...) from the page -> load in the panel
  var origOpen = window.open;
  window.open = function(url, name, features){
    if (url === undefined || url === null || url === "" || url === "about:blank") return origOpen.apply(window, arguments);
    return origOpen.call(window, url, PANEL);
  };

  function retarget(t, kind){
    t = (t || "").toLowerCase();
    if (t === "" || t === "_self") return null;
    if (t === "_parent" && !isPanel) return null;           // a frame inside the page: leave it
    if (t === "_top" || t === "_parent" || t === "_blank" || t === "_new" || t !== PANEL) return PANEL;
    return null;
  }
  function baseTarget(){ var b = document.querySelector("base[target]"); return b ? b.getAttribute("target") : ""; }

  // Links: fix the target just before the browser follows it
  document.addEventListener("click", function(e){
    var a = e.target && e.target.closest && e.target.closest("a[href], area[href]");
    if (!a) return;
    var nt = retarget(a.getAttribute("target") || baseTarget());
    if (nt) a.setAttribute("target", nt);
  }, true);
  document.addEventListener("auxclick", function(e){   // middle-click -> panel too
    var a = e.target && e.target.closest && e.target.closest("a[href]");
    if (!a || e.button !== 1) return;
    e.preventDefault(); origOpen.call(window, a.href, PANEL);
  }, true);
  // Forms that post into a new tab
  document.addEventListener("submit", function(e){
    var f = e.target; if (!f || !f.getAttribute) return;
    var nt = retarget(f.getAttribute("target") || baseTarget());
    if (nt) f.setAttribute("target", nt);
  }, true);

  if (!isPanel) return;
  // Tell Lending Review where the panel is, for its address bar
  function report(){ try { window.top.postMessage({ rscvdPanel:"at", url:location.href, title:document.title }, TOP); } catch(e){} }
  ["pushState", "replaceState"].forEach(function(k){
    var o = history[k]; history[k] = function(){ var r = o.apply(this, arguments); setTimeout(report, 0); return r; };
  });
  window.addEventListener("popstate", report); window.addEventListener("hashchange", report);
  window.addEventListener("load", report); document.addEventListener("DOMContentLoaded", report);
  // Back / Forward buttons in Lending Review's panel bar
  window.addEventListener("message", function(e){
    if (e.origin !== TOP || !e.data || !e.data.rscvdPanel) return;
    if (e.data.rscvdPanel === "back") history.back();
    if (e.data.rscvdPanel === "forward") history.forward();
  });
})();
