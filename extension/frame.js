/* RSCVD Lending Review: keeps every link inside Lending Review's viewer panel.
   Runs only in pages shown inside the panel on https://r-boulanger.github.io;
   anywhere else it does nothing. Links, pop-ups and forms that would open a new
   tab or replace Lending Review itself load in the panel instead. Pages nested
   inside the panel page (Primo shows its "View it" services in one) ask
   Lending Review to load the link in the panel. */
(function(){
  var TOP = "https://r-boulanger.github.io", PANEL = "rscvd-panel";
  if (window.top === window) return;
  var ao = location.ancestorOrigins;
  if (!ao || !ao.length || ao[ao.length - 1] !== TOP) return;
  var isPanel = window.parent === window.top;   // the panel's own page, not a frame inside it
  if (isPanel){ try { window.name = PANEL; } catch(e){} }

  function absUrl(u){ try { return new URL(String(u), location.href).href; } catch(e){ return null; } }
  function go(u){
    var url = absUrl(u); if (!url || !/^https?:/i.test(url)) return false;
    if (isPanel) location.assign(url);
    else window.top.postMessage({ rscvdPanel:"go", url:url }, TOP);
    return true;
  }

  // window.open(...) -> the panel. window.open("") then .location = url is handled too.
  var origOpen = window.open;
  function fakeWindow(){
    var w = { closed:false, opener:window, focus:function(){}, blur:function(){}, close:function(){ w.closed = true; },
              document:{ open:function(){}, write:function(){}, writeln:function(){}, close:function(){} } };
    var loc = {}; Object.defineProperty(loc, "href", { set:go, get:function(){ return "about:blank"; } });
    loc.assign = go; loc.replace = go; loc.toString = function(){ return "about:blank"; };
    Object.defineProperty(w, "location", { set:go, get:function(){ return loc; } });
    return w;
  }
  window.open = function(url, name, features){
    if (url === undefined || url === null || url === "" || url === "about:blank") return fakeWindow();
    var t = String(name || "").toLowerCase();
    if (t === "_self") { location.assign(absUrl(url)); return window; }
    return go(url) ? (isPanel ? window : fakeWindow()) : origOpen.apply(window, arguments);
  };

  function leaves(t){
    t = String(t || "").toLowerCase();
    if (t === "" || t === "_self") return false;
    if (t === "_parent" && !isPanel) return false;   // a frame inside the page: leave it
    return true;                                     // _blank, _new, _top, a named window
  }
  function baseTarget(){ var b = document.querySelector("base[target]"); return b ? b.getAttribute("target") : ""; }

  // Links
  document.addEventListener("click", function(e){
    if (e.defaultPrevented) return;
    var a = e.target && e.target.closest && e.target.closest("a[href], area[href]");
    if (!a) return;
    var href = a.getAttribute("href") || "";
    if (/^(javascript:|#)/i.test(href) || a.hasAttribute("download")) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || leaves(a.getAttribute("target") || baseTarget())){
      if (go(a.href)){ e.preventDefault(); e.stopImmediatePropagation(); }
    }
  }, true);
  document.addEventListener("auxclick", function(e){   // middle-click
    var a = e.target && e.target.closest && e.target.closest("a[href]");
    if (!a || e.button !== 1) return;
    if (go(a.href)) e.preventDefault();
  }, true);
  // Forms that post into a new tab: send them to the panel by name
  document.addEventListener("submit", function(e){
    var f = e.target; if (!f || !f.getAttribute) return;
    if (leaves(f.getAttribute("target") || baseTarget())) f.setAttribute("target", PANEL);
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
