/**
 * Static API shim.
 *
 * The original site fetched catalog/project data at runtime from the DSN API.
 * This script answers those GET requests from static snapshots in /api-data/:
 *  - exact snapshots for every enumerable request (manifest.json);
 *  - product search/suggestions emulated over full ordered product lists.
 * Anything else (POST forms, unknown requests) falls through to the live API.
 */
(function () {
  'use strict';

  var API = 'https://api.dsnempresas.com.ar/api';
  var manifest = null;
  var listCache = {};

  /** FNV-1a 32-bit hash over UTF-16 code units, hex. Must match build_api.py. */
  function hash(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  /** Canonical request key: path + query params sorted by name then value. */
  function canonical(path, params) {
    var pairs = [];
    params.forEach(function (v, k) { pairs.push([k, v]); });
    pairs.sort(function (a, b) {
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    });
    if (!pairs.length) return path;
    return path + '?' + pairs.map(function (p) {
      return encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1]);
    }).join('&');
  }

  function parse(url) {
    var u = new URL(url);
    return { path: u.pathname.slice('/api'.length), params: u.searchParams };
  }

  function loadManifest() {
    if (manifest) return manifest;
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', '/api-data/manifest.json', false);
      xhr.send();
      manifest = xhr.status === 200 ? JSON.parse(xhr.responseText) : { exact: {}, lists: {} };
    } catch (e) {
      manifest = { exact: {}, lists: {} };
    }
    return manifest;
  }

  function isApi(url) {
    return typeof url === 'string' && url.indexOf(API) === 0;
  }

  function exactLocal(url) {
    var p = parse(url);
    var h = hash(canonical(p.path, p.params));
    return loadManifest().exact[h] ? '/api-data/' + h + '.json' : null;
  }

  // ---------- search emulation ----------

  function norm(s) {
    return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
  }

  function listKey(catalogId, category, sort, direction) {
    return [catalogId, category || '_all', sort + (sort === 'name' ? '-' + (direction || 'asc') : '')].join('/');
  }

  function getList(key) {
    if (!loadManifest().lists[key]) return Promise.resolve(null);
    if (!listCache[key]) {
      listCache[key] = origFetch.call(window, '/api-data/lists/' + key + '.json').then(function (r) {
        return r.ok ? r.json() : null;
      });
    }
    return listCache[key];
  }

  function aggregate(products) {
    var attrs = {};
    var cats = {};
    products.forEach(function (p) {
      (p.attributes || []).forEach(function (a) {
        var k = attrs[a.keySlug] || (attrs[a.keySlug] = { key: a.keySlug, keySlug: a.keySlug, values: {} });
        var v = k.values[a.valueSlug] || (k.values[a.valueSlug] = { value: a.value, valueSlug: a.valueSlug, count: 0 });
        v.count++;
      });
      (p.categories || []).forEach(function (c) {
        var e = cats[c.id] || (cats[c.id] = { id: c.id, name: String(c.id), count: 0 });
        e.count++;
      });
    });
    return {
      attributes: Object.keys(attrs).map(function (k) {
        var a = attrs[k];
        return { key: a.key, keySlug: a.keySlug, values: Object.keys(a.values).map(function (v) { return a.values[v]; }) };
      }),
      categories: Object.keys(cats).map(function (k) { return cats[k]; }),
    };
  }

  /** Scores a product against search tokens; 0 means no match. */
  function score(p, tokens) {
    var name = norm(p.name);
    var text = norm(p.searchText || [p.name, p.slug, p.description].join(' '));
    var s = 0;
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (text.indexOf(t) === -1) return 0;
      s += name.indexOf(t) === 0 ? 4 : name.indexOf(t) !== -1 ? 2 : 1;
    }
    return s;
  }

  function filterBySearch(products, q, keepOrder) {
    var tokens = norm(q).split(/\s+/).filter(Boolean);
    if (!tokens.length) return products;
    var scored = [];
    products.forEach(function (p, idx) {
      var s = score(p, tokens);
      if (s) scored.push({ p: p, s: s, i: idx });
    });
    if (!keepOrder) scored.sort(function (a, b) { return b.s - a.s || a.i - b.i; });
    return scored.map(function (x) { return x.p; });
  }

  function jsonResponse(body) {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  function emulateSearch(params) {
    var q = params.get('search') || '';
    var sort = params.get('sort') || 'relevance';
    var key = listKey(params.get('catalogId') || '1', params.get('category'), sort, params.get('sortDirection'));
    return getList(key).then(function (list) {
      if (!list) return null;
      var page = Math.max(1, parseInt(params.get('page') || '1', 10));
      var limit = Math.max(1, parseInt(params.get('limit') || '12', 10));
      var products = q ? filterBySearch(list.products, q, sort !== 'relevance') : list.products;
      var total = products.length;
      return jsonResponse({
        products: products.slice((page - 1) * limit, page * limit),
        pagination: { total: total, page: page, limit: limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
        aggregations: q ? aggregate(products) : list.aggregations,
      });
    });
  }

  function emulateSuggestions(params) {
    var key = listKey(params.get('catalogId') || '1', null, 'relevance');
    return getList(key).then(function (list) {
      if (!list) return null;
      var limit = parseInt(params.get('limit') || '8', 10);
      var products = filterBySearch(list.products, params.get('q') || '', false).slice(0, limit);
      return jsonResponse({ products: products, categories: [] });
    });
  }

  // ---------- interception ----------

  function miss(url) {
    if (window.console) console.info('[api-shim] live request:', url);
  }

  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : input && input.url;
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var args = arguments;
    if (!isApi(url)) return origFetch.apply(window, args);
    if (method !== 'GET') { miss(url); return origFetch.apply(window, args); }

    var local = exactLocal(url);
    if (local) return origFetch.call(window, local);

    var p = parse(url);
    var emulated = null;
    if (p.path === '/search/products') emulated = emulateSearch(p.params);
    else if (p.path === '/search/suggestions') emulated = emulateSuggestions(p.params);
    if (!emulated) { miss(url); return origFetch.apply(window, args); }
    return emulated.then(function (res) {
      if (!res) miss(url);
      return res || origFetch.apply(window, args);
    });
  };

  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var u = String(url);
    if (isApi(u) && String(method).toUpperCase() === 'GET') {
      var local = exactLocal(u);
      if (local) {
        var args = Array.prototype.slice.call(arguments);
        args[1] = local;
        return origOpen.apply(this, args);
      }
    }
    if (isApi(u)) miss(u);
    return origOpen.apply(this, arguments);
  };
})();
