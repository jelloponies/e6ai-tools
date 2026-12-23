// ==UserScript==
// @name         floof Source Cleaner
// @namespace    floof-admin-tools
// @version      2.0
// @icon         https://floofgens.net/vite/assets/default-j7_m83bv.svg
// @author       Jelloponies
// @description  Admin tool: scan a user's posts, pick which sources to remove, review, remove, and undo if needed.
// @match        https://floofgens.net/*
// @match        https://e621.net/*
// @noframes
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// ==/UserScript==

(function () {
  'use strict';

  const DELAY = 1100;                // ms between requests (rate limit)
  const MAX_DELAY = 5000;            // ceiling for the adaptive delay after 429s
  const MAX_RETRIES = 5;             // for 429 / 5xx / network errors
  const MAX_CONSECUTIVE_FAILS = 5;   // abort after this many failed edits in a row
  const MAX_BACKUPS = 5;             // cleanups per site that can be undone from the browser
  const MAX_LOG_LINES = 2000;
  const ROWS_PER_PAGE = 50;          // posts shown in the review list before "Show more"
  const DEFAULT_REASON = 'Removing invalid sources';
  const SITE = location.origin;

  let stopFlag = false;
  let running = false;
  let delay = DELAY;
  let scan = null;                   // { key, user, posts: [{id, sources, thumb, deleted}], partial }
  let affected = [];                 // [{ post, remove: [...], keep: [...] }] for the current choices
  let filterError = '';
  let rowsShown = ROWS_PER_PAGE;
  const skipped = new Set();         // post ids unticked in the review list
  const tickedSites = new Set();
  const failedPosts = new Map();     // post id -> error text from the last run

  // ---------- window (in a shadow root, so the site's own styles can't squash or restyle it) ----------
  const host = document.createElement('div');
  host.id = 'floof-source-cleaner';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; }
    #toggle, #panel {
      --bg: #000; --field: #222; --section: #333; --line: #4d4d4d; --text: #fff; --muted: #cbb295;
      --link: #ffee95; --hover: #f68b00; --accent: #e8c446; --bad: #ff8f80; --good: #8fdc8f;
      font: 13px/1.4 Verdana, Geneva, sans-serif; color-scheme: dark; }
    [hidden] { display: none !important; }
    #toggle { position: fixed; bottom: 16px; right: 16px; z-index: 99998; padding: 8px 12px; background: #284a81;
      color: #fff; border: 0; border-radius: 6px; cursor: pointer; }
    #toggle:hover { background: #3a5f9f; }
    #panel { position: fixed; z-index: 99999; width: 500px; height: 720px; min-width: 340px; min-height: 320px;
      max-width: 100vw; max-height: 100vh; background: var(--section); color: var(--text); border: 1px solid var(--line);
      border-radius: 8px; box-shadow: 0 4px 20px rgba(0,0,0,.7); display: flex; flex-direction: column;
      overflow: hidden; resize: both; }
    header { flex: none; display: flex; justify-content: space-between; align-items: center; padding: 8px 12px;
      background: var(--bg); border-bottom: 1px solid var(--line); cursor: move; user-select: none; touch-action: none; font-weight: bold; }
    #body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 4px 12px 12px; }
    footer { flex: none; max-height: 50%; overflow-y: auto; padding: 8px 18px 10px 12px; background: var(--bg); border-top: 1px solid var(--line); }
    h3 { margin: 14px 0 4px; font-size: 14px; color: var(--accent); }
    .hint { color: var(--muted); font-size: 11px; margin: 3px 0; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 6px; }
    .grow { flex: 1 1 140px; min-width: 0; }
    label.check { display: flex; gap: 6px; align-items: flex-start; margin-top: 6px; cursor: pointer; }
    label.check input { margin: 2px 0 0; flex: none; }
    .fieldname { display: block; margin: 10px 0 3px; font-weight: bold; }
    input[type=text], textarea { display: block; width: 100%; padding: 6px; font: inherit; background: var(--field);
      color: var(--text); border: 1px solid var(--line); border-radius: 4px; }
    .row input[type=text] { width: auto; }
    textarea { height: 76px; min-height: 48px; resize: vertical; }
    input[type=text]:focus, textarea:focus { outline: 1px solid var(--accent); }
    ::placeholder { color: #999; opacity: 1; }
    button { padding: 6px 11px; font: inherit; cursor: pointer; background: var(--field); color: var(--link);
      border: 1px solid var(--line); border-radius: 4px; }
    button:hover:not(:disabled) { color: var(--hover); border-color: var(--hover); }
    button:disabled { opacity: .5; cursor: not-allowed; }
    button.main { background: #284a81; color: #fff; font-weight: bold; }
    button.danger { background: #8c2a22; color: #fff; font-weight: bold; }
    button.main:hover:not(:disabled), button.danger:hover:not(:disabled) { color: #fff; }
    button.small { padding: 2px 7px; font-size: 11px; }
    #close { padding: 0 8px; font-size: 18px; line-height: 22px; }
    .box { border: 1px solid var(--line); border-radius: 4px; background: var(--field); overflow-y: auto; }
    #sites { max-height: 190px; padding: 2px 8px 6px; }
    #sites .check span:first-of-type { flex: 1; overflow-wrap: anywhere; }
    .num { color: var(--muted); white-space: nowrap; }
    #posts { height: 280px; min-height: 90px; resize: vertical; }
    .post { display: flex; gap: 8px; padding: 6px 8px; border-bottom: 1px solid var(--line); }
    .post.off { opacity: .45; }
    .post > input { flex: none; margin: 3px 0 0; }
    .thumb { flex: none; width: 56px; height: 56px; background: var(--bg); border-radius: 3px; overflow: hidden; display: block;
      color: var(--muted); font-size: 10px; text-align: center; line-height: 56px; text-decoration: none; }
    .thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .srcs { min-width: 0; flex: 1; font-size: 11px; overflow-wrap: anywhere; }
    a { color: var(--link); } a:hover { color: var(--hover); }
    .gone { color: var(--bad); } .gone s { text-decoration-thickness: 1px; }
    .stay { color: #bbb; }
    .err { color: var(--bad); font-weight: bold; }
    .msg { margin-top: 8px; padding: 7px 9px; border-left: 3px solid var(--accent); background: var(--field); overflow-wrap: anywhere; }
    .msg.bad { border-color: var(--bad); } .msg.good { border-color: var(--good); }
    details { margin-top: 12px; border-top: 1px solid var(--line); padding-top: 8px; }
    summary { cursor: pointer; font-weight: bold; color: var(--link); }
    summary .on { color: var(--hover); }
    .past { display: flex; gap: 6px; align-items: center; margin-top: 6px; }
    .past span { flex: 1; min-width: 0; overflow-wrap: anywhere; font-size: 12px; }
    #log { height: 150px; min-height: 60px; resize: vertical; margin-top: 6px; padding: 6px; background: var(--bg); color: var(--muted);
      font: 11px/1.4 monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
    #bar { height: 6px; border-radius: 3px; background: var(--section); overflow: hidden; margin-top: 6px; }
    #fill { height: 100%; width: 0; background: var(--accent); }
    #status { font-weight: bold; color: var(--accent); overflow-wrap: anywhere; }
    #reasonrow { margin: 0 0 6px; } #reasonrow label { font-weight: bold; }
  </style>
  <button id="toggle" title="Open or close Source Cleaner">Source Cleaner</button>
  <div id="panel" hidden>
    <header id="header"><span>Source Cleaner</span><button id="close" title="Close (anything running keeps going)">&times;</button></header>
    <div id="body">
      <h3>1. Whose posts?</h3>
      <div class="row">
        <input type="text" id="user" class="grow" placeholder="Uploader's username" aria-label="Uploader's username" autocomplete="off" spellcheck="false">
        <button id="scan" class="main">Scan posts</button>
      </div>
      <label class="check"><input type="checkbox" id="deleted"><span>Also scan deleted posts</span></label>
      <div class="hint">Scanning only reads. Nothing is changed until you press the red button.</div>
      <div id="scanmsg"></div>

      <div id="steps" hidden>
        <h3>2. What should be removed?</h3>
        <div class="hint">Tick a site to remove every link to it. The number is how many links were found.</div>
        <input type="text" id="sitefilter" placeholder="Search this list of sites" aria-label="Search this list of sites" hidden style="margin-bottom:4px">
        <div id="sites" class="box"></div>
        <label class="fieldname" for="words">Or type words or links, one per line</label>
        <textarea id="words" spellcheck="false" placeholder="deviantart&#10;patreon.com/someuser"></textarea>
        <div class="hint">Removes every source that <b>contains</b> the text. Ticked sites and typed lines are added together.</div>

        <h3>3. Check the posts</h3>
        <div id="summary"></div>
        <div id="review">
          <div class="hint"><span class="gone">&#10005; <s>Red</s></span> = will be removed. <span class="stay">Grey</span> = stays. Untick a post to leave it alone.</div>
          <div class="row" style="margin-bottom:6px"><button id="tickall" class="small">Tick all posts</button><button id="untickall" class="small">Untick all posts</button></div>
          <div id="posts" class="box"></div>
        </div>
      </div>

      <details id="advanced">
        <summary>Advanced <span id="advon" class="on"></span></summary>
        <label class="fieldname" for="tags">Extra search tags</label>
        <input type="text" id="tags" placeholder="e.g. source:*example.com*" autocomplete="off" spellcheck="false">
        <div class="hint">Only scans posts that also match these tags. Works without a username too. Scan again after changing.</div>
        <label class="fieldname" for="regex">Also remove sources matching this regex</label>
        <input type="text" id="regex" placeholder="e.g. badsite\\.com|example\\.org" autocomplete="off" spellcheck="false">
        <label class="check"><input type="checkbox" id="whole"><span>Typed lines must match the whole link, not just part of it (* = anything)</span></label>
        <label class="check"><input type="checkbox" id="all"><span class="gone">Remove ALL sources from the scanned posts</span></label>
        <div class="hint">Advanced options are cleared when you reload the page.</div>
      </details>

      <details id="undo">
        <summary>Undo &amp; backups</summary>
        <div class="hint">Undo puts the removed sources back. It never overwrites sources someone has added since.</div>
        <div id="past"></div>
        <div class="row"><button id="restore">Undo from a backup file&hellip;</button></div>
        <input type="file" id="file" accept=".json,application/json" hidden>
      </details>

      <details id="logbox">
        <summary>Activity log</summary>
        <div id="log" class="box"></div>
        <div class="row"><button id="copylog" class="small">Copy log</button><button id="clearlog" class="small">Clear log</button></div>
      </details>
    </div>
    <footer id="footer" hidden>
      <div id="reasonrow" class="row">
        <label for="reason">Edit reason</label>
        <input type="text" id="reason" class="grow">
      </div>
      <div class="row" style="margin:0"><button id="apply" class="danger grow">Remove</button><button id="stop" hidden>Stop</button></div>
      <div id="progress" hidden><div id="bar"><div id="fill"></div></div></div>
      <div id="status" role="status"></div>
    </footer>
  </div>`;
  document.body.append(host);

  const $ = (id) => root.getElementById(id);
  const panel = $('panel');
  // Typing here must not trigger the site's keyboard shortcuts.
  ['keydown', 'keyup', 'keypress'].forEach((t) => host.addEventListener(t, (e) => e.stopPropagation()));

  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    n.append(...kids);
    return n;
  };
  const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

  // ---------- move / resize ----------
  const readJSON = (key, fallback) => {
    try { return JSON.parse(GM_getValue(key, 'null')) ?? fallback; } catch { return fallback; }
  };
  let placed = false;

  function clampPanel() {
    panel.style.left = Math.min(Math.max(0, panel.offsetLeft), Math.max(0, innerWidth - panel.offsetWidth)) + 'px';
    panel.style.top = Math.min(Math.max(0, panel.offsetTop), Math.max(0, innerHeight - panel.offsetHeight)) + 'px';
  }
  function saveGeom() {
    if (panel.hidden || !placed || !panel.offsetWidth) return; // a hidden window measures 0 x 0
    GM_setValue('panelGeom2', JSON.stringify({ left: panel.offsetLeft, top: panel.offsetTop, width: panel.offsetWidth, height: panel.offsetHeight }));
  }
  function placePanel() {
    if (!placed) {
      placed = true;
      const g = readJSON('panelGeom2', {});
      if (g.width > 100 && g.height > 100) {
        panel.style.width = g.width + 'px';
        panel.style.height = g.height + 'px';
      }
      panel.style.height = Math.min(panel.offsetHeight, innerHeight - 16) + 'px';
      panel.style.left = (Number.isFinite(g.left) ? g.left : innerWidth - panel.offsetWidth - 16) + 'px';
      panel.style.top = (Number.isFinite(g.top) ? g.top : innerHeight - panel.offsetHeight - 56) + 'px';
      let t;
      new ResizeObserver(() => { clearTimeout(t); t = setTimeout(saveGeom, 300); }).observe(panel);
    }
    clampPanel();
  }
  $('toggle').onclick = () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) { placePanel(); renderPast(); if (!scan) $('user').focus(); }
  };
  $('close').onclick = () => { panel.hidden = true; };
  let drag = null;
  const header = $('header');
  header.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('#close')) return;
    drag = { dx: e.clientX - panel.offsetLeft, dy: e.clientY - panel.offsetTop };
    header.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  header.addEventListener('pointermove', (e) => {
    if (!drag) return;
    panel.style.left = (e.clientX - drag.dx) + 'px';
    panel.style.top = (e.clientY - drag.dy) + 'px';
    clampPanel();
  });
  const endDrag = () => { if (drag) { drag = null; saveGeom(); } };
  header.addEventListener('pointerup', endDrag);
  header.addEventListener('pointercancel', endDrag);
  addEventListener('resize', () => { if (!panel.hidden) clampPanel(); });

  // ---------- messages ----------
  const log = (msg) => {
    const l = $('log');
    l.append(msg + '\n');
    while (l.childNodes.length > MAX_LOG_LINES) l.firstChild.remove();
    l.scrollTop = l.scrollHeight;
  };
  function showMsg(where, text, kind = '') {
    $(where).replaceChildren(...(text ? [el('div', { className: 'msg ' + kind, textContent: text })] : []));
  }
  function setStatus(text, done, total) {
    $('status').textContent = text;
    $('progress').hidden = !running || !total;
    if (total) $('fill').style.width = Math.min(100, (done / total) * 100) + '%';
    if (running) $('toggle').textContent = 'Source Cleaner: ' + (total ? `${Math.min(100, Math.round((done / total) * 100))}%` : 'working');
  }

  // Sleeps in short slices so Stop works quickly.
  const sleep = async (ms) => {
    const end = Date.now() + ms;
    while (!stopFlag && Date.now() < end) await new Promise((r) => setTimeout(r, Math.min(250, Math.max(1, end - Date.now()))));
  };

  let editing = false; // true while posts are being changed
  addEventListener('beforeunload', (e) => { if (editing) { e.preventDefault(); e.returnValue = ''; } });

  async function guarded(fn, ...args) {
    if (running) return;
    stopFlag = false;
    delay = DELAY;
    running = true;
    updateControls();
    try { await fn(...args); }
    catch (e) { log('Error: ' + e.message); $('status').textContent = 'Error: ' + e.message; }
    finally {
      running = false;
      editing = false;
      $('progress').hidden = true;
      $('toggle').textContent = 'Source Cleaner';
      renderPast();
      refresh();
    }
  }

  // ---------- network ----------
  async function request(url, options = {}) {
    let wait = 5000;
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(url, { credentials: 'same-origin', ...options, headers: { Accept: 'application/json', ...options.headers } });
        if (r.headers.get('cf-mitigated') === 'challenge') {
          throw Object.assign(new Error('Cloudflare wants to check your browser. Reload the page, then try again.'), { status: 403 });
        }
        const text = await r.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* handled below */ }
        if (!r.ok) {
          const why = data && (data.message || data.reason);
          throw Object.assign(new Error(`${r.status} ${typeof why === 'string' ? why : r.statusText}`.trim()),
            { status: r.status, retryAfter: (parseInt(r.headers.get('Retry-After'), 10) || 0) * 1000 });
        }
        if (data === null) throw Object.assign(new Error('The site did not answer with data. Are you still logged in?'), { status: r.status });
        return data;
      } catch (e) {
        const retryable = e.status === undefined || e.status === 429 || e.status >= 500;
        if (!retryable || attempt >= MAX_RETRIES || stopFlag) throw e;
        if (e.status === 429) delay = Math.min(Math.round(delay * 1.5), MAX_DELAY);
        const ms = e.retryAfter || wait;
        log(`${e.message}: trying again in ${Math.round(ms / 1000)}s (${attempt}/${MAX_RETRIES})`);
        $('status').textContent = `The site is busy (${e.message}). Trying again in ${Math.round(ms / 1000)}s…`;
        await sleep(ms);
        if (stopFlag) throw e;
        wait = Math.min(wait * 2, 60000);
      }
    }
  }

  // The site now answers with a plain list / plain post; older versions wrapped it in { posts } / { post }.
  function toPostList(data) {
    const list = Array.isArray(data) ? data : data && data.posts;
    if (!Array.isArray(list)) throw new Error('The site answered in a format this script does not know. It probably needs an update.');
    return list;
  }
  function toSources(data) {
    const post = (data && data.post) || data;
    if (!post || !Array.isArray(post.sources)) throw new Error('The site answered in a format this script does not know. It probably needs an update.');
    return post.sources;
  }
  const getPosts = async (query, limit, page) =>
    toPostList(await request(`/posts.json?tags=${encodeURIComponent(query)}&limit=${limit}&page=${page}`));

  // Sends only the lines to remove / add, so sources edited by others in the meantime are left alone.
  // Returns the post's sources after the edit.
  async function editSources(id, { remove = [], add = [] }, reason) {
    const diff = [...remove.map((s) => `-"${s}"`), ...add.map((s) => `"${s}"`)].join('\n');
    const after = toSources(await request(`/posts/${id}.json`, {
      method: 'PATCH',
      headers: { 'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]')?.content || '' },
      body: new URLSearchParams({ 'post[source_diff]': diff, 'post[edit_reason]': reason }),
    }));
    // The site can answer "OK" without having saved, so check the result.
    const has = new Set(after.map(norm));
    if (remove.some((s) => after.includes(s))) throw new Error('the site did not save the removal');
    if (add.some((s) => !has.has(norm(s)))) throw new Error('the site did not save every source (a post can have at most 10)');
    return after;
  }

  // ---------- matching ----------
  // Drops a leading "-" (dead link marker), http(s)://, www. and trailing slashes; lowercase.
  const norm = (s) => s.trim().toLowerCase().replace(/^-/, '').replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  const NOT_LINK = 'Not a link (plain text)';
  const siteCache = new Map();
  function siteOf(s) {
    if (siteCache.has(s)) return siteCache.get(s);
    const h = norm(s).split(/[/?#:\s]/)[0];
    let site = NOT_LINK;
    if (/^\d+(\.\d+){3}$/.test(h)) site = h;
    else if (/^[^.]+(\.[^.]+)+$/.test(h)) {
      // artist.deviantart.com -> deviantart.com, but keep example.co.uk
      const p = h.split('.');
      site = p.slice(p.length > 2 && p[p.length - 1].length === 2 && /^(co|com|net|org|ac|gov|ne|or)$/.test(p[p.length - 2]) ? -3 : -2).join('.');
    }
    siteCache.set(s, site);
    return site;
  }

  function buildMatcher() {
    filterError = '';
    if ($('all').checked) return () => true;
    const whole = $('whole').checked;
    const words = $('words').value.split('\n').map(norm).filter((w) => w.replace(/\*/g, ''))
      .map((w) => {
        const body = w.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
        return new RegExp(whole ? `^${body}$` : body);
      });
    let re = null;
    if ($('regex').value) {
      try { re = new RegExp($('regex').value, 'i'); } catch (e) { filterError = 'The regex under Advanced is not valid: ' + e.message; return () => false; }
    }
    return (s) => tickedSites.has(siteOf(s)) || words.some((r) => r.test(norm(s))) || (re !== null && re.test(s));
  }

  // ---------- drawing ----------
  const scanKey = () => JSON.stringify([$('user').value.trim().replace(/ /g, '_').toLowerCase(), $('tags').value.trim(), $('deleted').checked]);
  const isStale = () => !!scan && scan.key !== scanKey();
  const chosen = () => affected.filter((a) => !skipped.has(a.post.id));

  function renderSites() {
    const counts = new Map();
    for (const p of scan.posts) for (const s of p.sources) counts.set(siteOf(s), (counts.get(siteOf(s)) || 0) + 1);
    for (const s of tickedSites) if (!counts.has(s)) tickedSites.delete(s);
    const all = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    $('sitefilter').hidden = all.length < 9;
    const q = $('sitefilter').hidden ? '' : $('sitefilter').value.trim().toLowerCase();
    const list = all.filter(([s]) => s.toLowerCase().includes(q) || tickedSites.has(s));
    $('sites').replaceChildren(...list.map(([site, n]) => {
      const box = el('input', { type: 'checkbox', checked: tickedSites.has(site), disabled: running });
      box.onchange = () => { box.checked ? tickedSites.add(site) : tickedSites.delete(site); refresh(true); };
      return el('label', { className: 'check' }, box, el('span', { textContent: site }), el('span', { className: 'num', textContent: plural(n, 'link') }));
    }));
    if (!list.length) $('sites').append(el('div', { className: 'hint', textContent: all.length ? 'No site matches your search.' : 'These posts have no sources.' }));
  }

  function postRow(a) {
    const { post } = a;
    const url = `/posts/${post.id}`;
    const box = el('input', { type: 'checkbox', checked: !skipped.has(post.id), disabled: running, title: 'Untick to leave this post alone' });
    box.setAttribute('aria-label', `Clean post ${post.id}`);
    const thumb = el('a', { className: 'thumb', href: url, target: '_blank', rel: 'noopener', title: 'Open post in a new tab' });
    if (post.thumb) {
      const img = el('img', { loading: 'lazy', alt: '' });
      img.onerror = () => { thumb.textContent = 'no image'; };
      img.src = post.thumb;
      thumb.append(img);
    } else thumb.textContent = 'no image';
    const srcs = el('div', { className: 'srcs' },
      el('div', {}, el('a', { href: url, target: '_blank', rel: 'noopener', textContent: `#${post.id}` }), post.deleted ? ' (deleted)' : ''));
    if (failedPosts.has(post.id)) srcs.append(el('div', { className: 'err', textContent: 'Failed: ' + failedPosts.get(post.id) }));
    a.remove.forEach((s) => srcs.append(el('div', { className: 'gone' }, '✕ ', el('s', { textContent: s }))));
    a.keep.forEach((s) => srcs.append(el('div', { className: 'stay', textContent: s })));
    const row = el('div', { className: 'post' + (skipped.has(post.id) ? ' off' : '') }, box, thumb, srcs);
    box.onchange = () => {
      box.checked ? skipped.delete(post.id) : skipped.add(post.id);
      row.classList.toggle('off', !box.checked);
      updateSummary();
      updateControls();
    };
    return row;
  }

  function renderPosts() {
    const list = $('posts');
    const top = list.scrollTop;
    list.replaceChildren(...affected.slice(0, rowsShown).map(postRow));
    const more = affected.length - rowsShown;
    if (more > 0) {
      const b = el('button', { className: 'small', textContent: `Show more (${more.toLocaleString()} left)` });
      b.style.margin = '8px';
      b.onclick = () => { rowsShown += ROWS_PER_PAGE; renderPosts(); };
      list.append(b);
    }
    list.scrollTop = top;
  }

  function updateSummary() {
    const picked = chosen();
    const links = picked.reduce((n, a) => n + a.remove.length, 0);
    $('review').hidden = !affected.length;
    if (filterError) return showMsg('summary', filterError, 'bad');
    const nothingPicked = !tickedSites.size && !$('words').value.trim() && !$('regex').value && !$('all').checked;
    if (nothingPicked) return showMsg('summary', 'Tick a site or type something in step 2, and the matching posts show up here.');
    if (!affected.length) return showMsg('summary', 'No sources in the scanned posts match your choices.');
    showMsg('summary', `${plural(links, 'source')} will be removed from ${plural(picked.length, 'post')}` +
      (picked.length < affected.length ? ` (${plural(affected.length - picked.length, 'post')} unticked).` : '.') +
      ($('all').checked ? ' "Remove ALL sources" is on.' : ''), $('all').checked ? 'bad' : '');
  }

  function updateControls() {
    const picked = scan ? chosen() : [];
    const links = picked.reduce((n, a) => n + a.remove.length, 0);
    const stale = isStale();
    ['user', 'deleted', 'tags', 'scan', 'words', 'regex', 'whole', 'all', 'reason', 'restore', 'tickall', 'untickall'].forEach((id) => { $(id).disabled = running; });
    root.querySelectorAll('#sites input, #posts input, #past button').forEach((n) => { n.disabled = running; });
    $('scan').textContent = scan && !stale ? 'Scan again' : 'Scan posts';
    $('stop').hidden = !running;
    $('stop').disabled = stopFlag;
    $('reasonrow').hidden = !scan;
    $('apply').hidden = !scan;
    $('apply').disabled = running || stale || !picked.length;
    $('apply').textContent = stale ? 'Step 1 has changed: scan again first'
      : picked.length ? `Remove ${plural(links, 'source')} from ${plural(picked.length, 'post')}` : 'Nothing selected to remove';
    $('footer').hidden = !scan && !running && !$('status').textContent;
    const on = [$('tags').value.trim() && 'extra tags', $('regex').value && 'regex', $('whole').checked && 'whole link', $('all').checked && 'REMOVE ALL'].filter(Boolean);
    $('advon').textContent = on.length ? `(on: ${on.join(', ')})` : '';
  }

  function refresh(resetList = false) {
    if (resetList) rowsShown = ROWS_PER_PAGE;
    $('steps').hidden = !scan;
    if (scan) {
      const match = buildMatcher();
      affected = [];
      for (const post of scan.posts) {
        const remove = post.sources.filter(match);
        if (remove.length) affected.push({ post, remove, keep: post.sources.filter((s) => !remove.includes(s)) });
      }
      renderSites();
      renderPosts();
      updateSummary();
    } else affected = [];
    updateControls();
  }

  // ---------- 1. scan ----------
  // Explains an empty result instead of just showing 0.
  async function explainEmpty(user, tags, deleted) {
    if (!user) return 'No posts match those search tags.';
    try {
      const users = await request(`/users.json?search[name_matches]=${encodeURIComponent(user)}&limit=5`);
      const found = Array.isArray(users) ? users.find((u) => u.name.toLowerCase() === user.toLowerCase()) : null;
      if (Array.isArray(users) && !found) return `There is no user called "${user}" on ${location.hostname}. Check the spelling. They may also have changed their name.`;
      if (tags) return `"${user}" exists, but none of their posts match the extra search tags under Advanced.`;
      if (!deleted) {
        await sleep(delay);
        if ((await getPosts(`user:${user} status:deleted`, 1, 1)).length) return `All of "${user}"'s posts are deleted. Tick "Also scan deleted posts" and scan again.`;
      }
      return `"${user}" exists but hasn't uploaded any posts. If they are the artist or director, clear the username and put their tag in "Extra search tags" under Advanced.`;
    } catch { return `No posts found for "${user}".`; }
  }

  async function runScan() {
    const user = $('user').value.trim().replace(/ /g, '_');
    const tags = $('tags').value.trim();
    const deleted = $('deleted').checked;
    showMsg('scanmsg', '');
    if (!user && !tags) return showMsg('scanmsg', 'Enter a username first.', 'bad');
    if (/(^|\s)[-~]?order:/i.test(tags)) return showMsg('scanmsg', 'Remove the order: tag under Advanced. Scanning needs the normal order.', 'bad');
    const query = [user && `user:${user}`, tags, deleted && 'status:any'].filter(Boolean).join(' ');
    const key = scanKey();
    scan = null;
    skipped.clear();
    failedPosts.clear();
    refresh(true);
    log(`Scanning: ${query}`);
    setStatus('Scanning…');

    let total = 0;
    try { total = (await request(`/posts/count.json?tags=${encodeURIComponent(query)}`)).count || 0; } catch { /* only used for the progress bar */ }
    const posts = [];
    let error = '';
    let page = '1', lastId = Infinity;
    try {
      while (!stopFlag) {
        const batch = await getPosts(query, 320, page);
        if (!batch.length) break;
        const minId = Math.min(...batch.map((p) => p.id));
        if (!(minId < lastId)) throw new Error('The site returned the same page twice.');
        lastId = minId;
        for (const p of batch) {
          const pre = (p.files && p.files.preview) || {};
          posts.push({
            id: p.id, sources: Array.isArray(p.sources) ? p.sources : [], deleted: !!(p.flags && p.flags.deleted),
            thumb: pre.webp || pre.jpg || (p.preview && p.preview.url) || null,
          });
        }
        setStatus(`Scanned ${posts.length.toLocaleString()}${total ? ' of ' + total.toLocaleString() : ''} posts…`, posts.length, total);
        page = 'b' + minId;
        await sleep(delay);
      }
    } catch (e) { error = e.message; log('Error: ' + error); }

    const partial = stopFlag || !!error;
    $('status').textContent = '';
    if (!posts.length) {
      const why = error ? 'Scan failed: ' + error : partial ? 'Scan stopped.' : await explainEmpty(user, tags, deleted);
      log(why);
      return showMsg('scanmsg', why, 'bad');
    }
    scan = { key, user, posts, partial };
    const links = posts.reduce((n, p) => n + p.sources.length, 0);
    const text = `Found ${plural(links, 'source')} on ${plural(posts.length, 'post')}.` +
      (error ? ` The scan broke off early (${error}), so some posts are missing.` : partial ? ' You stopped early, so some posts are missing.' : '');
    log(text);
    showMsg('scanmsg', text, partial ? 'bad' : 'good');
  }

  // ---------- backups ----------
  // { version, site, label, time, posts: { [id]: { original, after, removed } } }
  const loadBackups = () => { const l = readJSON('appliedBackups', []); return Array.isArray(l) ? l : []; };
  function saveBackup(entry) {
    if (!Object.keys(entry.posts).length) return;
    const list = [entry, ...loadBackups().filter((b) => b.time !== entry.time)].sort((a, b) => b.time - a.time);
    let mine = 0;
    GM_setValue('appliedBackups', JSON.stringify(list.filter((b) => b.site !== SITE || ++mine <= MAX_BACKUPS)));
  }
  function downloadBackup(entry) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(entry, null, 2)], { type: 'application/json' }));
    const a = el('a', { href: url, download: `sources_backup_${location.hostname}_${String(entry.label).replace(/[^\w.-]+/g, '_')}_${entry.time}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  function renderPast() {
    const mine = loadBackups().filter((b) => b.site === SITE && b.posts);
    $('past').replaceChildren(...mine.map((b) => {
      const undo = el('button', { className: 'small', textContent: b.undone ? 'Undo again' : 'Undo', disabled: running });
      undo.onclick = () => guarded(restore, b);
      const save = el('button', { className: 'small', textContent: 'Download', disabled: running });
      save.onclick = () => downloadBackup(b);
      return el('div', { className: 'past' },
        el('span', { textContent: `${new Date(b.time).toLocaleString()}: ${b.label}, ${plural(Object.keys(b.posts).length, 'post')}${b.undone ? ' (undone)' : ''}` }), undo, save);
    }));
    if (!mine.length) $('past').append(el('div', { textContent: 'No cleanups yet on this site.' }));
  }

  // ---------- 4. remove ----------
  async function apply() {
    const todo = chosen();
    if (!scan || isStale() || !todo.length) return;
    const links = todo.reduce((n, a) => n + a.remove.length, 0);
    const what = `Remove ${plural(links, 'source')} from ${plural(todo.length, 'post')}?`;
    if ($('all').checked) {
      if ((prompt(`${what}\n\n"Remove ALL sources" is on, so these posts will have NO sources left.\nType REMOVE ALL to continue.`) || '').trim() !== 'REMOVE ALL') return;
    } else if (!confirm(`${what}\n\nYou can undo this afterwards under "Undo & backups".`)) return;

    editing = true;
    failedPosts.clear();
    const reason = $('reason').value.trim() || DEFAULT_REASON;
    const entry = { version: 2, site: SITE, label: scan.user || 'search', time: Date.now(), posts: {} };
    let done = 0, removed = 0, inARow = 0, aborted = false;
    log(`Removing from ${plural(todo.length, 'post')} (${entry.label})`);
    for (const a of todo) {
      if (stopFlag) break;
      const n = done + failedPosts.size;
      setStatus(`Cleaning post ${(n + 1).toLocaleString()} of ${todo.length.toLocaleString()}…`, n, todo.length);
      try {
        const original = a.post.sources;
        const after = await editSources(a.post.id, { remove: a.remove }, reason);
        entry.posts[a.post.id] = { original, after, removed: a.remove };
        a.post.sources = after;
        done++;
        removed += a.remove.length;
        inARow = 0;
        log(`#${a.post.id} removed: ${a.remove.join(' , ')}`);
        if (done % 5 === 1) saveBackup(entry);
      } catch (e) {
        failedPosts.set(a.post.id, e.message);
        log(`#${a.post.id} FAILED: ${e.message}`);
        if (++inARow >= MAX_CONSECUTIVE_FAILS) { aborted = true; break; }
      }
      if (n + 1 < todo.length) await sleep(delay);
    }
    saveBackup(entry);
    if (done) downloadBackup(entry);
    const text = `${stopFlag ? 'Stopped. ' : aborted ? `Gave up after ${MAX_CONSECUTIVE_FAILS} failures in a row. ` : 'Done. '}` +
      `Removed ${plural(removed, 'source')} from ${plural(done, 'post')}.` +
      (failedPosts.size ? ` ${plural(failedPosts.size, 'post')} failed; the reason is shown in the list.` : '') +
      (done ? ' A backup file was downloaded.' : '');
    log(text);
    $('status').textContent = text;
  }

  // ---------- undo ----------
  // Accepts new backups, 1.4/1.5 backups, and the old flat 1.3 format.
  async function restoreFile(file) {
    let raw = null;
    try { raw = JSON.parse(await file.text()); } catch { /* handled below */ }
    const posts = raw && typeof raw === 'object' ? (raw.posts && typeof raw.posts === 'object' ? raw.posts : raw) : null;
    const strings = (a) => Array.isArray(a) && a.every((s) => typeof s === 'string');
    const ok = posts && Object.keys(posts).length && Object.entries(posts).every(([id, p]) =>
      /^\d+$/.test(id) && p && strings(p.original) && (p.after === undefined || strings(p.after)) && (p.removed === undefined || strings(p.removed)));
    if (!ok) { $('status').textContent = 'That is not a Source Cleaner backup file. Nothing was changed.'; return; }
    await restore({ site: posts === raw ? null : raw.site || null, time: raw.time, posts });
  }

  async function restore(backup) {
    if (backup.site && backup.site !== SITE) {
      $('status').textContent = `That backup is from ${backup.site}, not ${SITE}. Nothing was changed.`;
      return;
    }
    const ids = Object.keys(backup.posts);
    if (!confirm(`Put the removed sources back on ${plural(ids.length, 'post')}?` +
      (backup.site ? '' : `\n\nWARNING: this old backup does not say which site it is from. If it was not made on ${location.hostname}, it will edit the wrong posts.`))) return;
    editing = true;
    let restored = 0, already = 0, failed = 0, inARow = 0, n = 0;
    log(`Undoing a cleanup of ${plural(ids.length, 'post')}`);
    for (const id of ids) {
      if (stopFlag) break;
      setStatus(`Restoring post ${(n + 1).toLocaleString()} of ${ids.length.toLocaleString()}…`, n, ids.length);
      n++;
      const b = backup.posts[id];
      try {
        const left = new Set((b.after || []).map(norm));
        const removed = b.removed || b.original.filter((s) => !left.has(norm(s)));
        let cur = toSources(await request(`/posts/${id}.json`));
        const have = new Set(cur.map(norm));
        const add = removed.filter((s) => !have.has(norm(s)));
        if (add.length) {
          await sleep(delay);
          if (stopFlag) break;
          cur = await editSources(id, { add }, 'Restoring sources (cleanup reverted)');
          restored++;
          log(`#${id} restored`);
        } else already++;
        const inScan = scan && scan.posts.find((p) => p.id === Number(id));
        if (inScan) inScan.sources = cur;
        inARow = 0;
      } catch (e) {
        failed++;
        log(`#${id} FAILED: ${e.message}`);
        if (++inARow >= MAX_CONSECUTIVE_FAILS) break;
      }
      if (n < ids.length) await sleep(delay);
    }
    const complete = restored + already === ids.length;
    if (complete) {
      const saved = loadBackups().find((x) => x.time === backup.time && x.site === SITE);
      if (saved) saveBackup({ ...saved, undone: true });
    }
    const text = `${complete ? 'Undo finished. ' : stopFlag ? 'Undo stopped. ' : 'Undo did not finish. '}Restored ${plural(restored, 'post')}` +
      (already ? `, ${already.toLocaleString()} already had their sources` : '') + (failed ? `, ${failed.toLocaleString()} failed (see Activity log)` : '') + '.' +
      (complete ? '' : ' You can press Undo again to continue.');
    log(text);
    $('status').textContent = text;
  }

  // ---------- remembered settings ----------
  const old = readJSON('settings2', null) || readJSON('settings', {});
  $('user').value = old.user ?? old['sc-user'] ?? '';
  $('reason').value = old.reason ?? old['sc-reason'] ?? DEFAULT_REASON;
  $('words').value = old.words ?? '';
  $('deleted').checked = !!old.deleted;
  const saveSettings = () => GM_setValue('settings2', JSON.stringify({
    user: $('user').value, reason: $('reason').value, words: $('words').value, deleted: $('deleted').checked,
  }));

  // ---------- wiring ----------
  let timer;
  const later = () => { clearTimeout(timer); timer = setTimeout(() => { if (!running) refresh(true); }, 200); };
  ['user', 'tags', 'reason'].forEach((id) => { $(id).oninput = () => { saveSettings(); updateControls(); }; });
  $('deleted').onchange = () => { saveSettings(); updateControls(); };
  $('words').oninput = () => { saveSettings(); later(); };
  $('regex').oninput = later;
  $('whole').onchange = $('all').onchange = () => refresh(true);
  $('sitefilter').oninput = () => renderSites();
  ['user', 'tags'].forEach((id) => { $(id).onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) guarded(runScan); }; });
  $('scan').onclick = () => guarded(runScan);
  $('apply').onclick = () => { clearTimeout(timer); refresh(); guarded(apply); };
  $('stop').onclick = () => { stopFlag = true; $('stop').disabled = true; $('status').textContent = 'Stopping…'; };
  $('tickall').onclick = () => { affected.forEach((a) => skipped.delete(a.post.id)); refresh(); };
  $('untickall').onclick = () => { affected.forEach((a) => skipped.add(a.post.id)); refresh(); };
  $('restore').onclick = () => $('file').click();
  $('file').onchange = () => { const f = $('file').files[0]; if (f) guarded(restoreFile, f).then(() => { $('file').value = ''; }); };
  $('copylog').onclick = () => { GM_setClipboard($('log').textContent); $('copylog').textContent = 'Copied'; setTimeout(() => { $('copylog').textContent = 'Copy log'; }, 1500); };
  $('clearlog').onclick = () => { $('log').textContent = ''; };
  renderPast();
  updateControls();
})();
