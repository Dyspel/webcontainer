/**
 * The script injected into preview HTML when preview observation is on.
 *
 * It runs in the preview page, first thing in <head>, and does two things:
 *
 *   1. Records console calls, uncaught errors, unhandled rejections, and
 *      network requests (fetch, XMLHttpRequest, resource and navigation
 *      timing), and posts them in batches to `window.parent`.
 *   2. Answers three requests from `window.parent` only: `ping`, `dom`
 *      (serialized live DOM) and `screenshot` (the DOM rendered to a PNG
 *      through an SVG foreignObject).
 *
 * Everything crosses as plain data over postMessage. The page is given
 * nothing of the host: the host only reads the records it receives and
 * validates every field (preview-observer.ts `sanitizeRecord`).
 *
 * The sources are plain JavaScript strings so they run unchanged in any
 * page, with no bundler helpers; the DOM operation is shared with the
 * Playwright backend, which evaluates it in the page the same way.
 */

/** Key every observer message carries. */
export const OBSERVER_MARK = '__wcPreviewObserver';

/** Size limits applied in the page (the host applies its own again). */
export const OBSERVER_LIMITS = {
  text: 8000,
  url: 2048,
  stack: 8000,
  queue: 500,
} as const;

/**
 * Helpers: value formatting and stack parsing. Defines `clip`, `fmtVal`,
 * `formatArgs`, `parseLocation`, `callerLocation`; expects `LIMITS` in scope.
 */
export const OBSERVER_HELPERS_SOURCE = String.raw`
function clip(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n) + '\u2026' : s;
}
function isErrorLike(v) {
  return !!v && typeof v === 'object' && typeof v.message === 'string' && typeof v.stack === 'string';
}
function fmtVal(v, depth, seen) {
  try {
    if (v === null) return 'null';
    var t = typeof v;
    if (t === 'undefined') return 'undefined';
    if (t === 'string') return depth > 0 ? JSON.stringify(clip(v, 500)) : v;
    if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v) + (t === 'bigint' ? 'n' : '');
    if (t === 'symbol') return v.toString();
    if (t === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    if (isErrorLike(v)) return depth > 0 ? (v.name || 'Error') + ': ' + v.message : v.stack || String(v.message);
    if (typeof v.nodeType === 'number' && typeof v.nodeName === 'string') {
      return v.nodeType === 1 && typeof v.outerHTML === 'string' ? clip(v.outerHTML, 300) : '#' + String(v.nodeName).toLowerCase();
    }
    if (seen.indexOf(v) >= 0) return '[Circular]';
    if (depth >= 3) return Array.isArray(v) ? '[Array]' : '[Object]';
    seen.push(v);
    var parts = [];
    var i;
    if (Array.isArray(v)) {
      for (i = 0; i < v.length && i < 50; i++) parts.push(fmtVal(v[i], depth + 1, seen));
      if (v.length > 50) parts.push('... ' + (v.length - 50) + ' more');
      seen.pop();
      return '[' + parts.join(', ') + ']';
    }
    var keys = Object.keys(v);
    for (i = 0; i < keys.length && i < 50; i++) {
      parts.push(keys[i] + ': ' + fmtVal(v[keys[i]], depth + 1, seen));
    }
    if (keys.length > 50) parts.push('... ' + (keys.length - 50) + ' more');
    seen.pop();
    var tag = Object.prototype.toString.call(v).slice(8, -1);
    return (tag && tag !== 'Object' ? tag + ' ' : '') + '{' + parts.join(', ') + '}';
  } catch (e) {
    return '[unserializable]';
  }
}
function formatArgs(args) {
  var a = Array.prototype.slice.call(args);
  var out = [];
  var i = 0;
  if (typeof a[0] === 'string' && /%[sdifoOc%]/.test(a[0])) {
    i = 1;
    out.push(a[0].replace(/%([sdifoOc%])/g, function (m, c) {
      if (c === '%') return '%';
      if (i >= a.length) return m;
      var v = a[i++];
      if (c === 'c') return '';
      if (c === 's') return typeof v === 'string' ? v : fmtVal(v, 1, []);
      if (c === 'd' || c === 'i') return String(parseInt(v, 10));
      if (c === 'f') return String(parseFloat(v));
      return fmtVal(v, 1, []);
    }));
  }
  for (; i < a.length; i++) out.push(fmtVal(a[i], 0, []));
  return clip(out.join(' '), LIMITS.text);
}
function parseLocation(line) {
  var m = /((?:blob:)?(?:https?|file):\/\/[^\s()]*?):(\d+):(\d+)\)?\s*$/.exec(line);
  return m ? { url: clip(m[1], LIMITS.url), line: +m[2], column: +m[3] } : null;
}
function callerLocation() {
  var stack;
  try { stack = new Error().stack; } catch (e) { return undefined; }
  if (typeof stack !== 'string') return undefined;
  var lines = stack.split('\n');
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('wc-preview-observer') >= 0) continue;
    var loc = parseLocation(lines[i]);
    if (loc) return loc;
  }
  return undefined;
}
`;

/**
 * `function wcDomOp(args)`: the live document, serialized. Also evaluated
 * by the Playwright backend, so it uses nothing but the DOM.
 *   args.selector  — only the matching elements (joined with newlines)
 *   args.text      — innerText instead of HTML
 *   args.maxLength — cut the content (default 1 000 000 characters)
 */
export const DOM_OP_SOURCE = String.raw`function wcDomOp(args) {
  args = args || {};
  var max = args.maxLength > 0 ? args.maxLength : 1000000;
  var text = !!args.text;
  var content = '';
  var matched = 1;
  function textOf(n) { return typeof n.innerText === 'string' ? n.innerText : (n.textContent || ''); }
  if (args.selector) {
    var nodes;
    try { nodes = document.querySelectorAll(String(args.selector)); } catch (e) {
      var bad = new Error('invalid selector: ' + String(args.selector));
      bad.code = 'ERR_PREVIEW_BAD_ARGUMENT';
      throw bad;
    }
    matched = nodes.length;
    var parts = [];
    for (var i = 0; i < nodes.length; i++) parts.push(text ? textOf(nodes[i]) : nodes[i].outerHTML);
    content = parts.join('\n');
  } else if (text) {
    var b = document.body || document.documentElement;
    content = b ? textOf(b) : '';
  } else {
    var dt = document.doctype;
    content = (dt ? '<!DOCTYPE ' + dt.name + (dt.publicId ? ' PUBLIC "' + dt.publicId + '"' : '') + (dt.systemId ? ' "' + dt.systemId + '"' : '') + '>\n' : '') +
      (document.documentElement ? document.documentElement.outerHTML : '');
  }
  var length = content.length;
  var truncated = length > max;
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    format: text ? 'text' : 'html',
    selector: args.selector ? String(args.selector) : null,
    matched: matched,
    content: truncated ? content.slice(0, max) : content,
    length: length,
    truncated: truncated
  };
}`;

/**
 * `async function wcScreenshotOp(args)`: render the page to a PNG without
 * leaving it. Clones the rendered tree with every element's computed style
 * inlined (only where it differs from the default or the inherited value),
 * pseudo-elements as generated rules, images, backgrounds and same-origin
 * web fonts as data URLs, then draws that inside an SVG foreignObject onto
 * a canvas. Expects `ORIG_FETCH` in scope (the page's fetch before the
 * observer wrapped it, so these loads are not logged).
 */
export const SCREENSHOT_OP_SOURCE = String.raw`async function wcScreenshotOp(args) {
  args = args || {};
  var XHTML = 'http://www.w3.org/1999/xhtml';
  var SVGNS = 'http://www.w3.org/2000/svg';
  var win = window, doc = document, de = doc.documentElement;
  var notes = [];
  var noted = {};
  function note(s) { if (!noted[s]) { noted[s] = 1; notes.push(s); } }
  function fail(msg) { var e = new Error(msg); e.code = 'ERR_PREVIEW_CAPTURE'; return e; }
  if (!de) throw fail('the page has no document element');
  var maxEl = args.maxElements > 0 ? args.maxElements : 8000;
  var vw = Math.max(1, Math.round(win.innerWidth || de.clientWidth || 1));
  var vh = Math.max(1, Math.round(win.innerHeight || de.clientHeight || 1));
  var docW = Math.max(vw, de.scrollWidth || 0);
  var docH = Math.max(vh, de.scrollHeight || 0, doc.body ? doc.body.scrollHeight : 0);
  var full = !!args.fullPage;
  var width = full ? docW : vw;
  var height = full ? Math.min(docH, args.maxHeight > 0 ? args.maxHeight : 16384) : vh;
  if (full && docH > height) note('the page is ' + docH + ' px tall; the image stops at ' + height + ' px');
  var sx = full ? 0 : Math.round(win.scrollX || 0);
  var sy = full ? 0 : Math.round(win.scrollY || 0);
  var scale = args.scale > 0 ? Math.min(args.scale, 4) : 1;
  var cdoc = doc.implementation.createHTMLDocument('');
  var fetcher = typeof ORIG_FETCH === 'function' ? ORIG_FETCH : win.fetch;
  var INHERITED = /^(color|cursor|direction|visibility|white-space|white-space-collapse|word-spacing|word-break|word-wrap|overflow-wrap|letter-spacing|line-height|line-break|list-style|quotes|tab-size|text-align|text-align-last|text-indent|text-transform|text-shadow|text-rendering|text-justify|text-wrap|text-size-adjust|text-underline-position|text-underline-offset|text-emphasis|text-orientation|text-combine-upright|text-decoration-skip-ink|font|hyphens|hyphenate|orphans|widows|writing-mode|caption-side|empty-cells|border-collapse|border-spacing|-webkit-text-fill-color|-webkit-text-stroke|-webkit-text-security|-webkit-font-smoothing|-webkit-locale|-webkit-hyphenate|-webkit-rtl-ordering|-webkit-user-modify|-webkit-print-color-adjust|-webkit-tap-highlight-color|-webkit-line-break|-webkit-border-horizontal-spacing|-webkit-border-vertical-spacing|paint-order|fill|stroke|marker|image-rendering|image-orientation|pointer-events|caret-color|accent-color|color-scheme|color-interpolation|print-color-adjust|shape-rendering|clip-rule|dominant-baseline|ruby-position|forced-color-adjust|math-|speak)/;
  var SKIP = { script: 1, style: 1, link: 1, meta: 1, noscript: 1, template: 1, head: 1, title: 1, base: 1 };
  var REPLACE = { iframe: 1, video: 1, audio: 1, object: 1, embed: 1, frame: 1 };

  // Defaults: each tag's style with no page CSS, read in a blank frame.
  var sandbox = doc.createElement('iframe');
  sandbox.setAttribute('aria-hidden', 'true');
  sandbox.style.cssText = 'position:fixed;left:-99999px;top:0;width:10px;height:10px;border:0;visibility:hidden';
  (doc.body || de).appendChild(sandbox);
  var sdoc = null;
  try { sdoc = sandbox.contentDocument; } catch (e) { sdoc = null; }
  var defaults = {};
  function defaultsFor(el) {
    var key = (el.namespaceURI || '') + ' ' + el.localName;
    if (defaults[key]) return defaults[key];
    var map = {};
    if (sdoc && sdoc.body) {
      try {
        var isHtml = !el.namespaceURI || el.namespaceURI === XHTML;
        var probe = isHtml ? sdoc.createElement(el.localName.indexOf('-') >= 0 ? 'span' : el.localName) : sdoc.createElementNS(el.namespaceURI, el.localName);
        var holder = !isHtml && el.namespaceURI === SVGNS && el.localName !== 'svg' ? sdoc.createElementNS(SVGNS, 'svg') : null;
        if (holder) { holder.appendChild(probe); sdoc.body.appendChild(holder); } else sdoc.body.appendChild(probe);
        var st = sandbox.contentWindow.getComputedStyle(probe);
        for (var i = 0; i < st.length; i++) map[st[i]] = st.getPropertyValue(st[i]);
        (holder || probe).parentNode.removeChild(holder || probe);
      } catch (e) { /* no defaults: every property is written */ }
    }
    defaults[key] = map;
    return map;
  }
  function styleOf(cs, def, parentVals, own) {
    var out = '';
    for (var i = 0; i < cs.length; i++) {
      var p = cs[i];
      var v = cs.getPropertyValue(p);
      var inh = INHERITED.test(p);
      if (inh) own[p] = v;
      if (def) {
        if (inh) { if (parentVals[p] === v) continue; }
        else if (def[p] === v) continue;
      }
      out += p + ':' + v + ';';
    }
    return out;
  }

  var count = 0, truncated = false, uid = 0, pseudoCss = '';
  var urlNodes = [];
  var scrolled = false;
  function walk(src, parentVals, isRoot) {
    if (src.nodeType === 3) return cdoc.createTextNode(src.data);
    if (src.nodeType !== 1) return null;
    var tag = src.localName;
    if (SKIP[tag] && (!src.namespaceURI || src.namespaceURI === XHTML)) return null;
    if (src === sandbox) return null;
    if (count >= maxEl) { truncated = true; return null; }
    count++;
    var cs = win.getComputedStyle(src);
    if (cs.display === 'none') return null;
    var ns = src.namespaceURI || XHTML;
    var isHtml = ns === XHTML;
    var clone;
    var own = {};
    if (isHtml && tag === 'canvas') {
      clone = cdoc.createElement('img');
      try { clone.setAttribute('src', src.toDataURL()); } catch (e) { note('a canvas could not be read and is left blank'); }
    } else if (isHtml && REPLACE[tag]) {
      clone = cdoc.createElement('div');
      if (tag === 'video' && src.poster) { clone = cdoc.createElement('img'); clone.setAttribute('src', src.poster); urlNodes.push(clone); }
      else note('embedded ' + tag + ' content is drawn as an empty box');
    } else {
      // A custom element's tag is not created (that would run its constructor).
      clone = isHtml ? cdoc.createElement(tag.indexOf('-') >= 0 ? 'span' : tag) : cdoc.createElementNS(ns, src.tagName);
    }
    if (!REPLACE[tag] && tag !== 'canvas') {
      for (var a = 0; a < src.attributes.length; a++) {
        var at = src.attributes[a];
        var n = at.name.toLowerCase();
        if (n.indexOf('on') === 0 || n === 'style' || n === 'srcset' || n === 'sizes' || n === 'loading') continue;
        try {
          if (at.namespaceURI) clone.setAttributeNS(at.namespaceURI, at.name, at.value);
          // Names like @click or :class are valid HTML but not XML: they would break the image.
          else if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(at.name)) clone.setAttribute(at.name, at.value);
        } catch (e) { /* not representable */ }
      }
    }
    if (isHtml && tag === 'img') {
      var srcUrl = src.currentSrc || src.src;
      if (srcUrl) { clone.setAttribute('src', srcUrl); urlNodes.push(clone); }
    }
    if (isHtml && tag === 'input') {
      var type = (src.type || '').toLowerCase();
      if (type === 'checkbox' || type === 'radio') { if (src.checked) clone.setAttribute('checked', ''); else clone.removeAttribute('checked'); }
      else if (type !== 'password' && type !== 'file') clone.setAttribute('value', src.value);
    }
    if (isHtml && tag === 'option') { if (src.selected) clone.setAttribute('selected', ''); else clone.removeAttribute('selected'); }
    var styleText = styleOf(cs, isRoot ? null : defaultsFor(src), parentVals, own);
    if (/url\(/.test(styleText)) urlNodes.push(clone);
    clone.setAttribute('style', styleText);
    if (src.scrollTop || src.scrollLeft) { if (src !== de && src !== doc.body) scrolled = true; }
    ['::before', '::after'].forEach(function (pseudo) {
      var pc = win.getComputedStyle(src, pseudo);
      var content = pc.getPropertyValue('content');
      if (!content || content === 'none' || content === 'normal') return;
      var cls = 'wcobs-' + (++uid);
      clone.setAttribute('class', ((clone.getAttribute('class') || '') + ' ' + cls).trim());
      pseudoCss += '.' + cls + pseudo + '{' + styleOf(pc, null, {}, {}) + '}\n';
    });
    if (isHtml && tag === 'textarea') { clone.textContent = src.value; return clone; }
    if (REPLACE[tag] || tag === 'canvas') return clone;
    var kids = src.shadowRoot ? src.shadowRoot.childNodes : src.childNodes;
    if (tag === 'slot' && typeof src.assignedNodes === 'function') {
      var assigned = src.assignedNodes({ flatten: true });
      if (assigned.length) kids = assigned;
    }
    for (var k = 0; k < kids.length; k++) {
      var c = walk(kids[k], own, false);
      if (c) clone.appendChild(c);
    }
    return clone;
  }

  var cache = {};
  var budget = { count: 0, bytes: 0 };
  function dataUrl(url) {
    if (/^data:/i.test(url)) return Promise.resolve(url);
    if (cache[url]) return cache[url];
    if (budget.count >= 300 || budget.bytes > 40e6) { note('some images were left out (too many or too large)'); return Promise.resolve(null); }
    budget.count++;
    cache[url] = Promise.resolve().then(function () { return fetcher.call(win, url, { credentials: 'same-origin' }); })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.blob(); })
      .then(function (blob) {
        budget.bytes += blob.size;
        return new Promise(function (res, rej) {
          var fr = new FileReader();
          fr.onload = function () { res(fr.result); };
          fr.onerror = function () { rej(fr.error); };
          fr.readAsDataURL(blob);
        });
      })
      .catch(function () { note('some images could not be loaded (cross-origin or failed) and are blank'); return null; });
    return cache[url];
  }
  function absolute(u, base) { try { return new URL(u, base).href; } catch (e) { return u; } }
  async function inlineUrls(text, base) {
    var re = /url\((['"]?)([^'")]+)\1\)/g, m, found = [];
    while ((m = re.exec(text))) found.push(m[2]);
    for (var i = 0; i < found.length; i++) {
      if (/^data:/i.test(found[i])) continue;
      var d = await dataUrl(absolute(found[i], base));
      text = text.split(found[i]).join(d || 'data:,');
    }
    return text;
  }
  async function fontFaces() {
    var out = '';
    var sheets = doc.styleSheets;
    for (var s = 0; s < sheets.length; s++) {
      var sheet = sheets[s], rules;
      try { rules = sheet.cssRules; } catch (e) { note('fonts from cross-origin stylesheets are not embedded'); continue; }
      var stack = [rules];
      while (stack.length) {
        var list = stack.pop();
        for (var r = 0; r < list.length; r++) {
          var rule = list[r];
          if (rule.cssRules) stack.push(rule.cssRules);
          if (typeof rule.cssText === 'string' && rule.cssText.indexOf('@font-face') === 0) {
            out += (await inlineUrls(rule.cssText, sheet.href || location.href)) + '\n';
          }
        }
      }
    }
    return out;
  }

  try {
    var root = walk(de, {}, true);
    if (!root) throw fail('the document element is not rendered');
    if (truncated) note('only the first ' + maxEl + ' elements are drawn');
    if (scrolled) note('scroll positions inside scrolled elements are not kept');
    if (full) note('fixed-position elements are drawn once, where they sit at the top of the page');
    for (var u = 0; u < urlNodes.length; u++) {
      var node = urlNodes[u];
      var s = node.getAttribute('src');
      if (s && node.localName === 'img') {
        var d = await dataUrl(absolute(s, location.href));
        if (d) node.setAttribute('src', d); else node.removeAttribute('src');
      }
      var st = node.getAttribute('style');
      if (st && /url\(/.test(st)) node.setAttribute('style', await inlineUrls(st, location.href));
    }
    var fonts = await fontFaces();
    var styleEl = cdoc.createElement('style');
    styleEl.textContent = fonts + (await inlineUrls(pseudoCss, location.href));
    root.insertBefore(styleEl, root.firstChild);
    var xhtml = new XMLSerializer().serializeToString(root);
    var bg = win.getComputedStyle(de).backgroundColor;
    if (!bg || bg === 'transparent' || /rgba\(.*,\s*0\)$/.test(bg)) bg = doc.body ? win.getComputedStyle(doc.body).backgroundColor : '';
    if (!bg || bg === 'transparent' || /rgba\(.*,\s*0\)$/.test(bg)) bg = '#ffffff';
    var svg = '<svg xmlns="' + SVGNS + '" width="' + width + '" height="' + height + '">' +
      '<foreignObject x="' + (-sx) + '" y="' + (-sy) + '" width="' + docW + '" height="' + docH + '">' + xhtml + '</foreignObject></svg>';
    var img = new Image();
    var loaded = new Promise(function (res, rej) {
      img.onload = function () { res(null); };
      img.onerror = function () { rej(fail('the browser could not draw the serialized page')); };
    });
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await loaded;
    var canvas = doc.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    var ctx = canvas.getContext('2d');
    if (!ctx) throw fail('no 2d canvas');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(scale, scale);
    ctx.drawImage(img, 0, 0, width, height);
    var url;
    try { url = canvas.toDataURL('image/png'); } catch (e) { throw fail('the canvas cannot be exported (' + ((e && e.message) || e) + ')'); }
    return {
      mimeType: 'image/png',
      data: url.slice(url.indexOf(',') + 1),
      width: canvas.width,
      height: canvas.height,
      cssWidth: width,
      cssHeight: height,
      url: location.href,
      title: doc.title,
      elements: count,
      truncated: truncated,
      notes: notes
    };
  } finally {
    if (sandbox.parentNode) sandbox.parentNode.removeChild(sandbox);
  }
}`;

/** The whole page script. Self-contained; safe to inject into any HTML page. */
export function buildObserverScript(): string {
  return `(function () {
'use strict';
var MARK = ${JSON.stringify(OBSERVER_MARK)};
var LIMITS = ${JSON.stringify(OBSERVER_LIMITS)};
var w = window;
try {
  if (w[MARK + 'On']) return;
  Object.defineProperty(w, MARK + 'On', { value: true });
} catch (e) { return; }
var cs = document.currentScript;
if (cs && cs.parentNode) cs.parentNode.removeChild(cs);
var parentWin = w.parent;
if (!parentWin || parentWin === w) return;
var setT = w.setTimeout.bind(w);
var ORIG_FETCH = typeof w.fetch === 'function' ? w.fetch : null;
var perf = w.performance;
function now() { return perf && perf.now ? perf.now() : Date.now(); }
function round(n) { return typeof n === 'number' && isFinite(n) ? Math.round(n * 100) / 100 : null; }
var pageId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
var port = (function () {
  var m = /^\\/_container\\/(\\d+)(?:\\/|$)/.exec(location.pathname);
  if (m) return +m[1];
  m = /^(\\d+)\\./.exec(location.hostname);
  return m ? +m[1] : null;
})();
${OBSERVER_HELPERS_SOURCE}
${DOM_OP_SOURCE}
${SCREENSHOT_OP_SOURCE}
function post(m) { try { parentWin.postMessage(m, '*'); } catch (e) { /* parent gone */ } }
var queue = [], dropped = 0, timer = 0;
function flush() {
  timer = 0;
  if (!queue.length && !dropped) return;
  var batch = queue, d = dropped;
  queue = []; dropped = 0;
  var m = { kind: 'records', pageId: pageId, port: port, url: location.href, records: batch, dropped: d };
  m[MARK] = 1;
  post(m);
}
function emit(r) {
  r.time = Date.now();
  if (queue.length >= LIMITS.queue) { queue.shift(); dropped++; }
  queue.push(r);
  if (!timer) timer = setT(flush, 25);
}
emit({ kind: 'page', event: 'start' });

// Console.
var con = w.console;
if (con) {
  ['log', 'info', 'warn', 'error', 'debug', 'trace'].forEach(function (lv) {
    var orig = con[lv];
    if (typeof orig !== 'function') return;
    con[lv] = function () {
      try { emit({ kind: 'console', level: lv, text: formatArgs(arguments), location: callerLocation() }); } catch (e) { /* never break the page */ }
      return orig.apply(this, arguments);
    };
  });
  var origAssert = con.assert;
  if (typeof origAssert === 'function') {
    con.assert = function (cond) {
      if (!cond) {
        try {
          var rest = Array.prototype.slice.call(arguments, 1);
          emit({ kind: 'console', level: 'error', text: 'Assertion failed' + (rest.length ? ': ' + formatArgs(rest) : ''), location: callerLocation() });
        } catch (e) { /* ignore */ }
      }
      return origAssert.apply(this, arguments);
    };
  }
}

// Errors, and elements that failed to load (those do not bubble: capture).
var failedByElement = {}, failedByTiming = {};
function statusFromTiming(url) {
  try {
    var list = perf.getEntriesByName(url);
    for (var i = list.length - 1; i >= 0; i--) if (list[i].responseStatus > 0) return list[i].responseStatus;
  } catch (e) { /* no timing */ }
  return null;
}
w.addEventListener('error', function (ev) {
  var t = ev && ev.target;
  if (t && t !== w && t.nodeType === 1) {
    var url = t.currentSrc || t.src || t.href || '';
    if (!url || failedByTiming[url]) return;
    failedByElement[url] = 1;
    emit({ kind: 'network', initiator: 'resource', resourceType: String(t.localName), method: 'GET', url: clip(url, LIMITS.url), status: statusFromTiming(url), error: 'failed to load', durationMs: null });
    return;
  }
  var err = ev && ev.error;
  emit({
    kind: 'error', errorType: 'uncaught',
    message: clip((err && err.message) || (ev && ev.message) || String(err), LIMITS.text),
    stack: isErrorLike(err) ? clip(err.stack, LIMITS.stack) : undefined,
    location: ev && ev.filename ? { url: clip(ev.filename, LIMITS.url), line: ev.lineno | 0, column: ev.colno | 0 } : undefined
  });
}, true);
w.addEventListener('unhandledrejection', function (ev) {
  var r = ev && ev.reason;
  emit({
    kind: 'error', errorType: 'unhandledrejection',
    message: clip(r && typeof r === 'object' && typeof r.message === 'string' ? r.message : fmtVal(r, 0, []), LIMITS.text),
    stack: isErrorLike(r) ? clip(r.stack, LIMITS.stack) : undefined
  });
});

// Network: fetch and XMLHttpRequest, wrapped; everything else from Resource Timing.
function absUrl(u) { try { return new URL(String(u), location.href).href; } catch (e) { return String(u); } }
if (ORIG_FETCH) {
  w.fetch = function (input, init) {
    var t0 = now();
    var method = 'GET', url = '';
    try {
      method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
      url = absUrl(typeof input === 'string' ? input : (input && (input.url || input.href)) || input);
    } catch (e) { /* keep defaults */ }
    var p = ORIG_FETCH.apply(this, arguments);
    try {
      p.then(function (res) {
        emit({ kind: 'network', initiator: 'fetch', method: method, url: clip(res.url || url, LIMITS.url), status: res.status, durationMs: round(now() - t0) });
      }, function (err) {
        emit({ kind: 'network', initiator: 'fetch', method: method, url: clip(url, LIMITS.url), status: null, error: clip((err && err.message) || String(err), 500), durationMs: round(now() - t0) });
      });
    } catch (e) { /* not a promise */ }
    return p;
  };
}
var XHR = w.XMLHttpRequest;
if (XHR && XHR.prototype && typeof WeakMap === 'function') {
  var xinfo = new WeakMap();
  var oOpen = XHR.prototype.open, oSend = XHR.prototype.send;
  XHR.prototype.open = function (m, u) {
    try { xinfo.set(this, { method: String(m || 'GET').toUpperCase(), url: absUrl(u) }); } catch (e) { /* ignore */ }
    return oOpen.apply(this, arguments);
  };
  XHR.prototype.send = function () {
    var info = xinfo.get(this);
    if (info) {
      var t0 = now(), xhr = this, how = '';
      var mark = function (ev) { how = ev.type; };
      xhr.addEventListener('error', mark);
      xhr.addEventListener('abort', mark);
      xhr.addEventListener('timeout', mark);
      xhr.addEventListener('loadend', function () {
        var st = xhr.status || null;
        emit({ kind: 'network', initiator: 'xhr', method: info.method, url: clip(xhr.responseURL || info.url, LIMITS.url), status: st, error: st ? undefined : (how || 'error'), durationMs: round(now() - t0) });
      });
    }
    return oSend.apply(this, arguments);
  };
}
function onTiming(e) {
  var it = e.initiatorType;
  if (it === 'fetch' || it === 'xmlhttprequest') return;
  var st = typeof e.responseStatus === 'number' && e.responseStatus > 0 ? e.responseStatus : null;
  if ((st === null || st >= 400) && failedByElement[e.name]) return;
  if (st !== null && st >= 400) failedByTiming[e.name] = 1;
  emit({ kind: 'network', initiator: 'resource', resourceType: String(it || 'other'), method: 'GET', url: clip(e.name, LIMITS.url), status: st, durationMs: round(e.duration), size: e.transferSize || e.encodedBodySize || undefined });
}
try {
  new PerformanceObserver(function (list) { list.getEntries().forEach(onTiming); }).observe({ type: 'resource', buffered: true });
} catch (e) { /* no Resource Timing */ }

// Page lifecycle.
document.addEventListener('DOMContentLoaded', function () { emit({ kind: 'page', event: 'domcontentloaded', title: clip(document.title, 500) }); });
w.addEventListener('load', function () {
  setT(function () {
    var nav = null;
    try { nav = perf.getEntriesByType('navigation')[0] || null; } catch (e) { nav = null; }
    emit({ kind: 'network', initiator: 'navigation', resourceType: 'document', method: 'GET', url: clip(location.href, LIMITS.url),
      status: nav && nav.responseStatus > 0 ? nav.responseStatus : null, durationMs: round(now()), size: (nav && nav.transferSize) || undefined });
    emit({ kind: 'page', event: 'load', title: clip(document.title, 500) });
    flush();
  }, 0);
});
w.addEventListener('pagehide', function () { emit({ kind: 'page', event: 'unload' }); flush(); });

// Requests from the parent page only.
var OPS = {
  ping: function () { return { url: location.href, title: document.title, readyState: document.readyState, width: w.innerWidth, height: w.innerHeight }; },
  dom: wcDomOp,
  screenshot: wcScreenshotOp
};
w.addEventListener('message', function (ev) {
  var d = ev.data;
  if (!d || typeof d !== 'object' || d[MARK] !== 1 || d.kind !== 'req') return;
  if (ev.source !== parentWin) return;
  try { ev.stopImmediatePropagation(); } catch (e) { /* ignore */ }
  var id = d.id;
  function done(ok, v) {
    var m = { kind: 'res', pageId: pageId, id: id, ok: ok };
    if (ok) m.value = v; else m.error = v;
    m[MARK] = 1;
    post(m);
  }
  var op = Object.prototype.hasOwnProperty.call(OPS, d.op) ? OPS[d.op] : null;
  if (!op) { done(false, { code: 'ERR_PREVIEW_BAD_ARGUMENT', message: 'unknown operation' }); return; }
  flush();
  Promise.resolve().then(function () { return op(d.args || {}); }).then(function (v) { flush(); done(true, v); }, function (e) {
    done(false, { code: (e && typeof e.code === 'string') ? e.code : 'ERR_PREVIEW_CAPTURE', message: clip((e && e.message) || String(e), 2000) });
  });
}, true);
})();
//# sourceURL=wc-preview-observer.js
`;
}

/**
 * Insert `script` as the first thing in <head> (after the opening tag), or
 * at the top of the document when there is no head. `</` inside the source
 * is escaped so it cannot close the element early.
 */
export function injectObserverScript(html: string, script: string = buildObserverScript()): string {
  if (html.includes('<script data-wc-preview-observer>')) return html;
  const tag = '<script data-wc-preview-observer>' + script.replace(/<\//g, '<\\/') + '</script>';
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  const root = /<html(?:\s[^>]*)?>/i.exec(html);
  if (root) {
    const at = root.index + root[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  // Keep a leading doctype first so the page stays in standards mode.
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return html.slice(0, doctype[0].length) + tag + html.slice(doctype[0].length);
  return tag + html;
}
