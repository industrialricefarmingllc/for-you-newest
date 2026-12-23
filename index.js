// ==UserScript==
// @name         "For you" feed sorted by newest.
// @namespace    xyfy-newest-first
// @version      2.1.0
// @description  Sorts your "for you feed" by newest. (Also preloads the first 6 pages to ensure it gets most of the posts)
// @author       @nicerice / @industrialricefarmingllc
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-start
// @grant        none
// @noframes
// @license      MIT
// ==/UserScript==

// yes this is slop code, i cba to write this myself sorry ✌️

function xyfyBootstrap() {
  'use strict';

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------
  const CONFIG = {
    // Extra pages fetched after the first For you page. 6 => 7 pages total
    // (~240-260 posts). Raise it for deeper preloads; lower it if you want a
    // faster initial render (e.g. 2 => 3 pages).
    extraPages: 6,
    // Wall-clock budget for all extra fetches. If X is slow, use what arrived.
    preloadBudgetMs: 8000,
    // Per-request timeout for an extra page.
    pageTimeoutMs: 4500,
    // Cap on seenTweetIds sent with extra pages.
    maxSeenIds: 80,
    storageKey: 'xyfyNewestFirst.enabled',
    uiHostId: 'xyfy-newest-host',
  };

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const state = {
    enabled: readEnabled(),
    stats: { phase: 'waiting', pages: 0, posts: 0 },
    ui: null,
  };

  const xhrProto = XMLHttpRequest.prototype;
  const nativeOpen = xhrProto.open;
  const nativeSend = xhrProto.send;
  const nativeSetRequestHeader = xhrProto.setRequestHeader;
  const nativeAddEventListener = xhrProto.addEventListener;
  const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  // xhr -> request job
  const jobs = new WeakMap();

  function readEnabled() {
    try {
      return localStorage.getItem(CONFIG.storageKey) !== '0';
    } catch (_) {
      return true;
    }
  }

  function writeEnabled(enabled) {
    try {
      localStorage.setItem(CONFIG.storageKey, enabled ? '1' : '0');
    } catch (_) {
      /* storage unavailable; UI toggle will still reload, but preference may not persist */
    }
  }

  // ---------------------------------------------------------------------------
  // Request interception
  // ---------------------------------------------------------------------------
  function isHomePath() {
    const p = location.pathname.replace(/\/+$/, '') || '/';
    return p === '/home';
  }

  function isTimelineUrl(url) {
    try {
      const parsed = new URL(String(url), location.href);
      return parsed.pathname.endsWith('/HomeTimeline');
    } catch (_) {
      return false;
    }
  }

  // Home's own tab strip: first tab = "For you", second = "Following".
  function isForYouSelected() {
    const primary = document.querySelector('[data-testid="primaryColumn"]');
    const root = primary || document;
    const lists = root.querySelectorAll('[role="tablist"]');

    for (const list of lists) {
      const tabs = list.querySelectorAll('[role="tab"]');
      if (tabs.length < 2) continue;
      return tabs[0].getAttribute('aria-selected') === 'true';
    }
    return false;
  }

  function installNetworkHook() {
    xhrProto.open = function (method, url) {
      const result = nativeOpen.apply(this, arguments);
      const upper = String(method).toUpperCase();

      if ((upper === 'GET' || upper === 'POST') && isTimelineUrl(url)) {
        beginJob(this, upper, String(url));
      }
      return result;
    };

    xhrProto.setRequestHeader = function (name, value) {
      const job = jobs.get(this);
      if (job) job.headers[String(name)] = String(value);
      return nativeSetRequestHeader.apply(this, arguments);
    };

    xhrProto.send = function (body) {
      const job = jobs.get(this);
      if (job && !job.sent) {
        job.sent = true;
        job.body = typeof body === 'string' ? body : null;
        job.scrollYAtSend = Math.round(window.scrollY);
      }
      return nativeSend.apply(this, arguments);
    };
  }

  function beginJob(xhr, method, url) {
    const job = {
      xhr,
      method,
      url,
      headers: Object.create(null),
      body: null,
      sent: false,
      scrollYAtSend: null,
      handler: null, // X's xhr.onreadystatechange (old HTTP client, direct-load POST)
      loadHandler: null, // X's xhr.onload (new HTTP client, SPA-navigation GET)
      phase: 'pending', // pending | processing | done
    };
    jobs.set(xhr, job);

    // X assigns its handler after open() and before send():
    // - /HomeTimeline POST (old client) sets xhr.onreadystatechange
    // - /HomeTimeline GET (new client, used for in-app navigation) sets xhr.onload
    // Keep both handlers for ourselves so X sees nothing until the response has
    // been expanded and sorted.
    let readyStateHandler = null;
    let loadHandler = null;
    try {
      Object.defineProperty(xhr, 'onreadystatechange', {
        configurable: true,
        enumerable: true,
        get() {
          return readyStateHandler;
        },
        set(fn) {
          readyStateHandler = typeof fn === 'function' ? fn : null;
          job.handler = readyStateHandler;
        },
      });
      Object.defineProperty(xhr, 'onload', {
        configurable: true,
        enumerable: true,
        get() {
          return loadHandler;
        },
        set(fn) {
          loadHandler = typeof fn === 'function' ? fn : null;
          job.loadHandler = loadHandler;
        },
      });
    } catch (_) {
      // If the properties cannot be shadowed, fall back to native behavior for this XHR.
      return;
    }

    // Registered before X sets its handler (X sets it after open), so this native
    // listener runs before any addEventListener('readystatechange') listeners.
    nativeAddEventListener.call(xhr, 'readystatechange', function (event) {
      if (jobs.get(xhr) !== job) return;

      if (xhr.readyState !== 4) {
        if (job.phase === 'pending' && readyStateHandler) {
          try {
            readyStateHandler.call(xhr, event);
          } catch (err) {
            setTimeout(() => {
              throw err;
            }, 0);
          }
        }
        return;
      }

      if (job.phase === 'done') return; // our synthetic re-dispatch after transforming

      // Hold the native DONE event until the response is ready.
      if (event && typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation();
      }
      if (job.phase !== 'pending') return;
      handleDone(job);
    });
  }

  function handleDone(job) {
    const xhr = job.xhr;
    const responseType = xhr.responseType;

    // X uses the default text response. Other response types are passed through.
    if (responseType !== '' && responseType !== 'text') {
      finishJob(job, null);
      return;
    }

    let rawText = null;
    try {
      rawText = xhr.responseText;
    } catch (_) {
      rawText = null;
    }

    if (xhr.status < 200 || xhr.status >= 300 || !rawText) {
      finishJob(job, null);
      return;
    }

    job.phase = 'processing';
    processTimelineText(rawText, job)
      .then((newText) => {
        if (jobs.get(xhr) !== job) return;
        finishJob(job, newText);
      })
      .catch((err) => {
        console.warn('[XYFY] preload failed; showing original page:', err);
        finishJob(job, null);
      });
  }

  function finishJob(job, newText) {
    const xhr = job.xhr;

    if (typeof newText === 'string') {
      overrideResponseText(xhr, newText);
    }

    job.phase = 'done';

    if (job.handler) {
      try {
        job.handler.call(xhr, new Event('readystatechange'));
      } catch (err) {
        setTimeout(() => {
          throw err;
        }, 0);
      }
    }

    if (job.loadHandler) {
      try {
        job.loadHandler.call(xhr, new Event('load'));
      } catch (err) {
        setTimeout(() => {
          throw err;
        }, 0);
      }
    }

    // Let any native addEventListener('readystatechange') listeners run now, with
    // the transformed response in place. Our own listener above ignores this one.
    try {
      xhr.dispatchEvent(new Event('readystatechange'));
    } catch (_) {
      /* ignore */
    }
  }

  function overrideResponseText(xhr, text) {
    try {
      Object.defineProperty(xhr, 'responseText', {
        configurable: true,
        get() {
          return text;
        },
      });
      Object.defineProperty(xhr, 'response', {
        configurable: true,
        get() {
          return text;
        },
      });
    } catch (_) {
      /* if shadowing fails, X will at least get the original response */
    }
  }

  // ---------------------------------------------------------------------------
  // HomeTimeline response expansion + sorting
  // ---------------------------------------------------------------------------
  function getTimeline(doc) {
    return doc && doc.data && doc.data.home && doc.data.home.home_timeline_urt;
  }

  function getAddInstruction(timeline) {
    if (!timeline || !Array.isArray(timeline.instructions)) return null;
    return (
      timeline.instructions.find(
        (ins) => ins && ins.type === 'TimelineAddEntries' && Array.isArray(ins.entries)
      ) || null
    );
  }

  function isCursorEntry(entry) {
    return entry && entry.content && entry.content.entryType === 'TimelineTimelineCursor';
  }

  function getEntryTweets(entry) {
    const content = entry && entry.content;
    if (!content) return [];

    if (content.entryType === 'TimelineTimelineItem') {
      const result = content.itemContent && content.itemContent.tweet_results && content.itemContent.tweet_results.result;
      return result ? [result] : [];
    }

    if (content.entryType === 'TimelineTimelineModule' && Array.isArray(content.items)) {
      const tweets = [];
      for (const item of content.items) {
        const result =
          item && item.item && item.item.itemContent && item.item.itemContent.tweet_results && item.item.itemContent.tweet_results.result;
        if (result) tweets.push(result);
      }
      return tweets;
    }

    return [];
  }

  function unwrapTweet(result) {
    // TweetWithVisibilityResults wraps the real tweet in .tweet
    if (result && result.tweet && result.tweet.legacy) return result.tweet;
    return result;
  }

  function getTweetId(result) {
    if (!result) return null;
    return result.rest_id || (result.tweet && result.tweet.rest_id) || null;
  }

  function getTweetTime(result) {
    const tweet = unwrapTweet(result);
    const raw = tweet && tweet.legacy && tweet.legacy.created_at;
    if (!raw) return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }

  function getEntryTweetIds(entry) {
    const ids = [];
    for (const result of getEntryTweets(entry)) {
      const id = getTweetId(result);
      if (id) ids.push(id);
    }
    return ids;
  }

  function getEntryTimestamp(entry) {
    let newest = null;
    for (const result of getEntryTweets(entry)) {
      const ms = getTweetTime(result);
      if (ms !== null && (newest === null || ms > newest)) newest = ms;
    }
    return newest;
  }

  function countPosts(items) {
    let count = 0;
    for (const entry of items) count += getEntryTweets(entry).length;
    return count;
  }

  function partitionEntries(entries) {
    let topCursor = null;
    let bottomCursor = null;
    const items = [];

    for (const entry of entries) {
      if (!entry || !entry.content) continue;
      if (isCursorEntry(entry)) {
        if (entry.content.cursorType === 'Top' && !topCursor) topCursor = entry;
        else if (entry.content.cursorType === 'Bottom') bottomCursor = entry;
        continue;
      }
      items.push(entry);
    }

    return { topCursor, bottomCursor, items };
  }

  function addEntryToCollection(collection, entry) {
    const entryId = entry && entry.entryId;
    if (entryId && collection.seenEntryIds.has(entryId)) return false;

    const tweetIds = getEntryTweetIds(entry);
    // Also skip entries whose tweets are already present via a conversation module
    // (and vice versa).
    if (tweetIds.length && tweetIds.every((id) => collection.seenTweetIds.has(id))) return false;

    if (entryId) collection.seenEntryIds.add(entryId);
    for (const id of tweetIds) collection.seenTweetIds.add(id);
    collection.items.push(entry);
    return true;
  }

  function collectEntries(entries) {
    const collection = {
      topCursor: null,
      bottomCursor: null,
      items: [],
      seenEntryIds: new Set(),
      seenTweetIds: new Set(),
    };

    for (const entry of entries) {
      if (!entry || !entry.content) continue;
      if (isCursorEntry(entry)) {
        if (entry.content.cursorType === 'Top' && !collection.topCursor) collection.topCursor = entry;
        else if (entry.content.cursorType === 'Bottom') collection.bottomCursor = entry;
        continue;
      }
      addEntryToCollection(collection, entry);
    }

    return collection;
  }

  function sortEntriesNewestFirst(items) {
    const decorated = items.map((entry, index) => ({
      entry,
      index,
      time: getEntryTimestamp(entry),
    }));

    decorated.sort((a, b) => {
      if (a.time === null && b.time === null) return a.index - b.index;
      if (a.time === null) return 1; // untimed cards after timed posts
      if (b.time === null) return -1;
      if (b.time !== a.time) return b.time - a.time; // newest first
      return a.index - b.index; // stable for equal timestamps
    });

    return decorated.map((d) => d.entry);
  }

  function parseSortIndex(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    try {
      return BigInt(String(value));
    } catch (_) {
      return null;
    }
  }

  function assignSortIndexes(entries) {
    // URT entries carry a string `sortIndex` (larger = higher in the timeline).
    // X orders virtualized entries with it, so reordering the array alone is not
    // enough: give the new order a strictly descending sortIndex sequence.
    let max = null;
    for (const entry of entries) {
      const value = parseSortIndex(entry && entry.sortIndex);
      if (value !== null && (max === null || value > max)) max = value;
    }
    if (max === null) return;

    for (let i = 0; i < entries.length; i += 1) {
      entries[i].sortIndex = (max - BigInt(i)).toString();
    }
  }

  function buildSortedEntries(collection) {
    const entries = [];
    if (collection.topCursor) entries.push(collection.topCursor);
    entries.push(...sortEntriesNewestFirst(collection.items));
    if (collection.bottomCursor) entries.push(collection.bottomCursor);
    assignSortIndexes(entries);
    return entries;
  }

  // Normalize both request formats X uses for HomeTimeline:
  //  - POST with JSON body { variables, features, fieldToggles, queryId }
  //  - GET with variables/features/fieldToggles in the query string (SPA navigation)
  function getRequestData(job) {
    if (job.body) {
      try {
        const envelope = JSON.parse(job.body);
        if (envelope && envelope.variables && typeof envelope.variables === 'object') {
          return {
            kind: 'post',
            url: new URL(job.url, location.href).href,
            envelope,
            variables: envelope.variables,
          };
        }
      } catch (_) {
        /* fall through to GET parsing */
      }
    }

    try {
      const url = new URL(job.url, location.href);
      const rawVariables = url.searchParams.get('variables');
      if (rawVariables) {
        const variables = JSON.parse(rawVariables);
        if (variables && typeof variables === 'object') {
          return { kind: 'get', url, variables };
        }
      }
    } catch (_) {
      /* not a parseable timeline request */
    }

    return null;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fetchExtraPage(job, request, cursor, seenTweetIds, startedAt) {
    if (!nativeFetch || !request) return null;

    const seen = Array.from(seenTweetIds).slice(-CONFIG.maxSeenIds);
    const variables = {
      ...request.variables,
      cursor,
      seenTweetIds: seen,
    };

    const headers = new Headers();
    for (const [name, value] of Object.entries(job.headers)) {
      headers.set(name, value);
    }

    let href;
    let method;
    let bodyText;

    if (request.kind === 'get') {
      const url = new URL(request.url.href);
      url.searchParams.set('variables', JSON.stringify(variables));
      href = url.href;
      method = 'GET';
      bodyText = undefined;
    } else {
      href = new URL(request.url, location.href).href;
      method = 'POST';
      bodyText = JSON.stringify({ ...request.envelope, variables });
    }

    // One retry for transient X 5xx / network hiccups (503s do happen).
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remaining = CONFIG.preloadBudgetMs - (Date.now() - startedAt);
      if (remaining <= 250) return null;

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.min(CONFIG.pageTimeoutMs, remaining));
      let retryable = false;

      try {
        const response = await nativeFetch(href, {
          method,
          headers,
          body: bodyText,
          credentials: 'include',
          signal: controller.signal,
        });

        if (response.ok) return await response.json();

        retryable = response.status === 429 || response.status >= 500;
      } catch (_) {
        retryable = true;
      } finally {
        clearTimeout(timeout);
      }

      if (!retryable || attempt === 1) return null;

      const pause = Math.min(250, CONFIG.preloadBudgetMs - (Date.now() - startedAt) - 250);
      if (pause <= 0) return null;
      await sleep(pause);
    }

    return null;
  }

  function setStats(phase, pages, posts) {
    state.stats = { phase, pages, posts };
    updateUI();
  }

  async function processTimelineText(rawText, job) {
    let doc;
    try {
      doc = JSON.parse(rawText);
    } catch (_) {
      return null;
    }

    const timeline = getTimeline(doc);
    const add = getAddInstruction(timeline);
    if (!add) return null;

    const request = getRequestData(job);
    const variables = request && request.variables;
    const hasCursor = Boolean(variables && variables.cursor);
    const atTop = typeof job.scrollYAtSend === 'number' && job.scrollYAtSend <= 50;

    // Normally a cursor-bearing request is scroll pagination. The exception is an
    // in-app navigation to /home: X can render a cached timeline and ask for a
    // refresh page with a cursor before any preload has run. Treat that first
    // top-of-page request as an initial page too.
    const isTopRefresh = hasCursor && atTop && state.stats.phase === 'waiting';
    const isInitialPage = Boolean(variables) && (!hasCursor || isTopRefresh);

    const collection = collectEntries(add.entries);

    if (isInitialPage && CONFIG.extraPages > 0) {
      setStats('preloading', 1, countPosts(collection.items));

      const startedAt = Date.now();
      let cursor = collection.bottomCursor && collection.bottomCursor.content && collection.bottomCursor.content.value;
      let extraDone = 0;

      while (
        cursor &&
        extraDone < CONFIG.extraPages &&
        Date.now() - startedAt < CONFIG.preloadBudgetMs
      ) {
        const extraDoc = await fetchExtraPage(job, request, cursor, collection.seenTweetIds, startedAt);
        const extraAdd = extraDoc ? getAddInstruction(getTimeline(extraDoc)) : null;
        if (!extraAdd) break;

        const pageCollection = collectEntries(extraAdd.entries);
        const nextCursor =
          pageCollection.bottomCursor && pageCollection.bottomCursor.content && pageCollection.bottomCursor.content.value;

        let added = 0;
        for (const entry of pageCollection.items) {
          if (addEntryToCollection(collection, entry)) added += 1;
        }
        if (pageCollection.bottomCursor) collection.bottomCursor = pageCollection.bottomCursor;

        extraDone += 1;
        setStats('preloading', extraDone + 1, countPosts(collection.items));

        if (!added || !nextCursor || nextCursor === cursor) break;
        cursor = nextCursor;
      }

      const donePages = extraDone + 1;
      setStats('done', donePages, countPosts(collection.items));
    }

    add.entries = buildSortedEntries(collection);
    return JSON.stringify(doc);
  }

  // ---------------------------------------------------------------------------
  // On-page status / on-off pill (Shadow DOM, isolated from X's CSS)
  // ---------------------------------------------------------------------------
  function clockSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute(
      'd',
      'M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8zm.5-13H11v6l5.2 3.1.8-1.3-4.5-2.7z'
    );
    svg.appendChild(path);
    return svg;
  }

  const BUTTON_CSS = `
    :host { all: initial; }

    button {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      height: 36px;
      padding: 0 12px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: rgba(15, 20, 25, 0.88);
      color: #fff;
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
      cursor: pointer;
      user-select: none;
      -webkit-user-select: none;
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      transition: background 0.15s ease, transform 0.15s ease, color 0.15s ease;
    }

    button:hover { background: rgba(29, 155, 240, 0.95); }
    button:active { transform: scale(0.97); }
    button:focus-visible { outline: 2px solid #1d9bf0; outline-offset: 2px; }

    button[data-state="active"] {
      background: #1d9bf0;
      border-color: rgba(255, 255, 255, 0.25);
    }
    button[data-state="active"]:hover { background: #1a8cd8; }

    button[data-state="standby"],
    button[data-state="off"] {
      background: rgba(15, 20, 25, 0.72);
      color: rgba(255, 255, 255, 0.72);
      border-color: rgba(255, 255, 255, 0.12);
    }
    button[data-state="standby"]:hover,
    button[data-state="off"]:hover {
      background: rgba(29, 155, 240, 0.85);
      color: #fff;
    }

    svg {
      width: 16px;
      height: 16px;
      display: block;
      flex: 0 0 auto;
    }
  `;

  function ensureUI() {
    if (!document.body) return null;

    if (state.ui && !state.ui.host.isConnected) state.ui = null;
    if (state.ui) return state.ui;

    const stale = document.getElementById(CONFIG.uiHostId);
    if (stale) stale.remove();

    const host = document.createElement('div');
    host.id = CONFIG.uiHostId;
    host.style.cssText =
      'all: initial; position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; display: none;';

    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = BUTTON_CSS;

    const button = document.createElement('button');
    button.type = 'button';

    const label = document.createElement('span');
    label.className = 'label';

    button.append(clockSvg(), label);
    button.addEventListener('click', () => {
      state.enabled = !state.enabled;
      writeEnabled(state.enabled);
      location.reload();
    });

    shadow.append(style, button);
    document.body.appendChild(host);

    state.ui = { host, button, label };
    return state.ui;
  }

  function updateUI() {
    const current = ensureUI();
    if (!current) return;

    const onHome = isHomePath();
    current.host.style.display = onHome ? 'block' : 'none';
    if (!onHome) return;

    const forYou = isForYouSelected();
    const totalPages = CONFIG.extraPages + 1;
    let uiState;
    let text;
    let title;

    if (!state.enabled) {
      uiState = 'off';
      text = 'Newest off';
      title = 'Newest-first sorting is off. Click to turn it on and reload.';
    } else if (state.stats.phase === 'preloading') {
      uiState = 'active';
      text = `Newest · loading ${Math.max(1, state.stats.pages)}/${totalPages}`;
      title = `Preloading For you pages before sorting newest-first (${state.stats.posts} posts so far).`;
    } else if (forYou && state.stats.phase === 'done') {
      uiState = 'active';
      text = state.stats.posts > 0 ? `Newest · ${state.stats.posts} posts` : 'Newest';
      title = `For you: ${state.stats.posts} posts from ${state.stats.pages} preloaded page${state.stats.pages === 1 ? '' : 's'}, sorted newest-first before render. Click to turn off and reload.`;
    } else if (forYou) {
      uiState = 'active';
      text = 'Newest';
      title = 'Preloading For you pages, then sorting newest-first. Click to turn off and reload.';
    } else {
      uiState = 'standby';
      text = 'Newest';
      title = 'Newest-first sorting applies to the For you tab. Click to turn it off and reload.';
    }

    current.button.dataset.state = uiState;
    current.button.setAttribute('aria-pressed', String(state.enabled));
    current.button.setAttribute('aria-label', title);
    current.button.title = title;
    current.label.textContent = text;
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  function boot() {
    if (state.enabled) installNetworkHook();

    updateUI();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', updateUI, { once: true });
    }
    window.setInterval(updateUI, 700);
  }

  boot();
}

xyfyBootstrap();
