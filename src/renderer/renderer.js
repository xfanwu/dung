'use strict';

const $ = (selector) => document.querySelector(selector);

const state = {
  items: [],
  history: [],
  global: { downloadSpeed: 0, numActive: 0, numWaiting: 0 },
  settings: {
    dir: '',
    connections: 4,
    split: 4,
    globalLimit: '0',
    verifyDmg: true,
    aria2Path: '',
  },
  engine: { running: false },
  verification: new Map(),
  ui: { historyOpen: false },
};

/* ---------- formatting ---------- */

function bytes(value = 0) {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = index === 0 || size >= 100 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[index]}`;
}

function eta(remaining, speed) {
  if (!speed || speed <= 0 || remaining <= 0) return '--';
  const seconds = Math.round(remaining / speed);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return `${minutes}m ${rest}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// "5m 12s", "1h 3m", "42s"
function duration(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// Average speed over the time it was actually downloading (pauses excluded).
function speedLine(item) {
  return item.avgSpeed ? `avg ${bytes(item.avgSpeed)}/s · ${duration(item.activeMs)}` : '';
}

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Some servers never say how big the file is.
const sizeUnknown = (item) => item.status === 'probing' || (item.status === 'active' && !item.totalLength);

// Whole percent for bars and text. 100 is only ever a finished download: at
// 99.6% the beetle must not start celebrating.
function percentOf(item) {
  if (item.status === 'complete') return 100;
  if (!item.totalLength) return 0;
  return Math.min(99, Math.floor((item.completedLength / item.totalLength) * 100));
}

function sizeSoFar(item, joiner) {
  return item.totalLength
    ? `${bytes(item.completedLength)} ${joiner} ${bytes(item.totalLength)}`
    : `${bytes(item.completedLength)} so far`;
}

/* ---------- rows ---------- */

/* Dung language: status words speak beetle. Buttons stay plain (Open, Pause,
   Cancel) so nobody has to guess what a click does. Keep every status string
   here so the voice stays consistent — see docs/DESIGN.md → Voice. */
const WORDS = {
  starting: 'waking up…',
  ready: 'ready to roll',
  setup: 'needs setup',
  down: 'napping',
  sniffing: 'sniffing it out…',
  sniffingSlow: 'still sniffing — this one’s shy…',
  rolling: 'rolling',
  inLine: 'in line',
  inLineLong: 'waiting its turn',
  resting: 'resting',
  home: 'rolled home',
  dropped: 'dropped',
  saved: 'in the burrow',
  gone: 'wandered off',
  goneMeta: 'moved or deleted',
  idle: 'all quiet',
  emptyHistory: 'Nothing rolled in yet.',
};

const STATUS_LABEL = {
  probing: 'sniffing',
  active: WORDS.rolling,
  waiting: WORDS.inLine,
  paused: WORDS.resting,
  complete: WORDS.home,
  error: WORDS.dropped,
  removed: 'removed',
};

function liveRow(item) {
  const percent = percentOf(item);
  const status = item.status === 'active' ? 'active' : item.status;
  const label = STATUS_LABEL[status] || status;

  const parts = [];
  if (status === 'probing') {
    parts.push(item.slow ? WORDS.sniffingSlow : WORDS.sniffing);
  } else if (status === 'active') {
    parts.push(`${bytes(item.downloadSpeed)}/s`);
    parts.push(sizeSoFar(item, 'of'));
    if (item.totalLength) parts.push(`ETA ${eta(item.totalLength - item.completedLength, item.downloadSpeed)}`);
  } else if (status === 'waiting') {
    parts.push(WORDS.inLineLong);
    if (item.totalLength) parts.push(bytes(item.totalLength));
  } else if (status === 'paused') {
    parts.push(item.totalLength ? `${percent}% of ${bytes(item.totalLength)}` : sizeSoFar(item));
  } else if (status === 'complete') {
    parts.push(item.missing ? WORDS.goneMeta : bytes(item.totalLength));
    if (!item.missing && item.avgSpeed) parts.push(speedLine(item));
  } else {
    parts.push(failure(item));
  }

  const buttons = [];
  if ((status === 'active' || status === 'waiting') && item.extractor !== 'yt-dlp') {
    buttons.push(`<button class="mini" data-action="pause" data-gid="${item.gid}">Pause</button>`);
  }
  if (status === 'paused') {
    buttons.push(`<button class="mini" data-action="resume" data-gid="${item.gid}">Resume</button>`);
  }
  if (status === 'complete' || status === 'error') {
    if (status === 'error' && item.url) {
      buttons.push(`<button class="mini strong" data-action="retry" data-gid="${item.gid}">Try again</button>`);
    }
    if (item.missing) {
      if (item.url) buttons.push(`<button class="mini strong" data-action="again" ${fileAttrs(item)}>Download again</button>`);
    } else {
      if (item.path && status === 'complete') {
        buttons.push(`<button class="mini strong" data-action="open" ${fileAttrs(item)}>Open</button>`);
      }
      if (item.path && status === 'complete') {
        buttons.push(`<button class="mini" data-action="reveal" ${fileAttrs(item)}>Show in folder</button>`);
      }
      if (item.path && status === 'complete') {
        buttons.push(`<button class="mini" data-action="trash" ${fileAttrs(item)} title="Move the file to the Trash (you can undo)">Move to Trash</button>`);
      }
    }
    buttons.push(`<button class="mini quiet" data-action="remove" data-gid="${item.gid}" title="Remove from list (keeps the file)" aria-label="Remove from list">✕</button>`);
  } else {
    buttons.push(`<button class="mini danger" data-action="remove" data-gid="${item.gid}" title="Stop it and move the partial file to the Trash">Cancel</button>`);
  }

  const check = state.verification.get(item.gid);
  let badge = item.missing ? `<span class="badge gone">${WORDS.gone}</span>` : `<span class="badge">${label}</span>`;
  if (item.extractor === 'yt-dlp') {
    badge += '<span class="badge accent">video</span>';
  } else if (status === 'active') {
    if (item.split) {
      badge += `<span class="badge accent">split ${item.split}</span>`;
    }
    badge += `<span class="badge">threads ${item.connections}</span>`;
  }
  if (check) {
    badge += check.ok
      ? '<span class="badge ok">checksum ok</span>'
      : `<span class="badge bad">${escapeHtml(check.detail)}</span>`;
  }

  return `
    <div class="item" data-key="${item.gid}" data-status="${status}">
      <div class="item-top">
        <span class="name" title="${escapeHtml(item.path || item.name)}">${escapeHtml(item.name)}</span>
        <span class="meta" title="${escapeHtml(status === 'error' ? item.errorMessage : '')}">${escapeHtml(parts.join(' · '))}</span>
      </div>
      ${status === 'complete' ? '' : `<div class="bar"><i style="width:${percent}%"></i></div>`}
      <div class="item-bottom">
        ${badge}
        <span class="spacer"></span>
        ${buttons.join('')}
      </div>
    </div>`;
}

// data-* attributes for buttons that act on a file (path, name, source url).
function fileAttrs(item) {
  return `data-path="${escapeHtml(item.path || '')}" data-name="${escapeHtml(item.name || '')}" data-url="${escapeHtml(item.url || '')}"`;
}

function historyRow(entry) {
  const when = new Date(entry.finishedAt).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const file = fileAttrs(entry);
  // Deleted or moved in Finder/Explorer since: say so, offer to fetch it again.
  const actions = entry.missing
    ? (entry.url ? `<button class="mini strong" data-action="again" ${file}>Download again</button>` : '')
    : `<button class="mini strong" data-action="open" ${file}>Open</button>` +
      `<button class="mini" data-action="reveal" ${file}>Show in folder</button>` +
      `<button class="mini" data-action="trash" ${file} title="Move the file to the Trash (you can undo)">Move to Trash</button>`;
  const meta = [entry.missing ? WORDS.goneMeta : bytes(entry.size), entry.missing ? '' : speedLine(entry), when].filter(Boolean).join(' · ');

  return `
    <div class="item" data-key="h:${entry.id}" data-status="complete"${entry.missing ? ' data-missing="true"' : ''}>
      <div class="item-top">
        <span class="name" title="${escapeHtml(entry.path)}">${escapeHtml(entry.name)}</span>
        <span class="meta">${escapeHtml(meta)}</span>
      </div>
      <div class="item-bottom">
        <span class="badge${entry.missing ? ' gone' : ''}">${entry.missing ? WORDS.gone : WORDS.saved}</span>
        <span class="spacer"></span>
        ${actions}
        <button class="mini quiet" data-action="forget" data-id="${entry.id}" title="Remove from list (keeps the file)" aria-label="Remove from list">✕</button>
      </div>
    </div>`;
}

/* ---------- render ---------- */

/* ---------- what's happening right now ----------
   aria2 lists active, then waiting, then *oldest-first* stopped downloads, and
   video jobs come last, so list order says nothing about what just finished.
   Instead, watch each gid's status change and remember when it finished.
   (aria2's session only restores unfinished downloads, so nothing finished
   is ever "left over" at launch; a download that finished between two polls
   — a 404, a tiny file — still counts as a fresh finish.) */

const RUNNING = ['probing', 'active', 'waiting', 'paused'];
const DONE = ['complete', 'error'];
const MAX_LANES = 3;
const LANE_LINGER = 8000; // a finished lane stays this long, then folds away

const tracker = {
  status: new Map(), // gid -> last seen status
  finishedAt: new Map(), // gid -> when we saw it finish (fresh finishes only)
  added: new Map(), // gid -> order we first saw it in (higher = newer)
  count: 0,
};

function trackItems(items) {
  const now = Date.now();
  const live = new Set();
  for (const item of items) {
    live.add(item.gid);
    const before = tracker.status.get(item.gid);
    if (!tracker.added.has(item.gid)) {
      // A download that takes over from another row keeps that row's place.
      tracker.added.set(item.gid, tracker.added.get(item.from) || (tracker.count += 1));
    }
    if (DONE.includes(item.status) && !DONE.includes(before) && !tracker.finishedAt.has(item.gid)) {
      tracker.finishedAt.set(item.gid, now);
    }
    tracker.status.set(item.gid, item.status);
  }
  for (const gid of [...tracker.status.keys()]) {
    if (!live.has(gid)) {
      tracker.status.delete(gid);
      tracker.finishedAt.delete(gid);
      tracker.added.delete(gid);
    }
  }
}

const newestFirst = (a, b) => (tracker.added.get(b.gid) || 0) - (tracker.added.get(a.gid) || 0);

function runningItems() {
  // Newest first, so the big beetle follows what you just pasted.
  return state.items.filter((item) => RUNNING.includes(item.status)).sort(newestFirst);
}

function lastFinished() {
  let best = null;
  for (const item of state.items) {
    const at = tracker.finishedAt.get(item.gid);
    if (at && (!best || at > tracker.finishedAt.get(best.gid))) best = item;
  }
  return best;
}

// One download on Home: the newest running one, else the one that just
// finished — which stays (with Open) until you press Done or start another.
function currentItem() {
  const running = runningItems();
  // Prefer something actually moving over a queued/paused one.
  return running.find((item) => item.status === 'active' || item.status === 'probing') || running[0] || lastFinished();
}

function laneItems() {
  const now = Date.now();
  const fresh = state.items.filter((item) => {
    const at = tracker.finishedAt.get(item.gid);
    return at && now - at < LANE_LINGER;
  });
  return [...runningItems(), ...fresh];
}

function laneMeta(item) {
  if (item.status === 'waiting') return WORDS.inLine;
  if (item.status === 'probing') return WORDS.sniffing;
  if (item.status === 'paused') return WORDS.resting;
  if (item.status === 'complete') return item.missing ? WORDS.gone : WORDS.home;
  if (item.status === 'error') return failure(item);
  const amount = item.totalLength ? `${percentOf(item)}%` : bytes(item.completedLength);
  return item.downloadSpeed ? `${amount}  ·  ${bytes(item.downloadSpeed)}/s` : amount;
}

function laneActions(item) {
  const gid = item.gid;
  if (item.status === 'complete' && item.missing) {
    return (item.url ? `<button class="mini strong" data-action="again" ${fileAttrs(item)}>Download again</button>` : '') +
      `<button class="mini quiet" data-action="remove" data-gid="${gid}" title="Dismiss">✕</button>`;
  }
  if (item.status === 'complete' && item.path) {
    return `<button class="mini strong" data-action="open" ${fileAttrs(item)}>Open</button>` +
      `<button class="mini quiet" data-action="remove" data-gid="${gid}" title="Dismiss">✕</button>`;
  }
  if (item.status === 'paused') {
    return `<button class="mini" data-action="resume" data-gid="${gid}">Resume</button>` +
      `<button class="mini quiet" data-action="remove" data-gid="${gid}" title="Cancel">✕</button>`;
  }
  const title = item.status === 'error' || item.status === 'complete' ? 'Dismiss' : 'Cancel';
  const retry = item.status === 'error' && item.url ? `<button class="mini strong" data-action="retry" data-gid="${gid}">Try again</button>` : '';
  return `${retry}<button class="mini quiet" data-action="remove" data-gid="${gid}" title="${title}">✕</button>`;
}

function renderLanes(items) {
  const host = $('#lanes');
  // Fixed order, so a lane never moves because another one finished: the row
  // under the cursor must stay the row that gets clicked.
  const shown = items.slice(0, MAX_LANES).sort(newestFirst);
  const keep = new Set(shown.map((item) => item.gid));
  const laneOf = (gid) => host.querySelector(`.lane[data-gid="${CSS.escape(gid)}"]`);

  for (const item of shown) {
    const before = item.from && !laneOf(item.gid) && laneOf(item.from);
    if (before) before.dataset.gid = item.gid;
  }

  for (const lane of [...host.children]) {
    if (!keep.has(lane.dataset.gid)) lane.remove();
  }

  shown.forEach((item, index) => {
    let lane = laneOf(item.gid);
    if (!lane) {
      lane = document.createElement('div');
      lane.className = 'lane';
      lane.dataset.gid = item.gid;
      lane.innerHTML =
        '<div class="lane-head"><span class="lane-name"></span><span class="lane-meta"></span>' +
        '<span class="lane-actions"></span></div>' +
        '<dung-progress scale="2" no-label></dung-progress>';
      lane.isNew = true;
    }
    if (host.children[index] !== lane) host.insertBefore(lane, host.children[index] || null);

    lane.dataset.status = item.status;
    const name = lane.querySelector('.lane-name');
    name.textContent = item.name;
    name.title = item.path || item.name;
    lane.querySelector('.lane-meta').textContent = laneMeta(item);
    lane.querySelector('.lane-meta').title = item.status === 'error' ? item.errorMessage : '';
    const actions = laneActions(item);
    const slot = lane.querySelector('.lane-actions');
    if (slot.dataset.html !== actions) {
      slot.innerHTML = actions;
      slot.dataset.html = actions;
    }

    const bar = lane.querySelector('dung-progress');
    bar.toggleAttribute('indeterminate', sizeUnknown(item));
    bar.value = percentOf(item);
    // A lane that appears mid-download starts where the download already is.
    if (lane.isNew && lane.isConnected && typeof bar.jump === 'function') {
      lane.isNew = false;
      bar.jump(bar.value);
    }
    bar.setAttribute('aria-label', `${item.name} progress`);
  });

  return items.length - shown.length;
}

function stageMeta(item) {
  if (item.status === 'probing') {
    return item.slow ? WORDS.sniffingSlow : WORDS.sniffing;
  }
  if (item.status === 'complete') {
    if (item.missing) return `${bytes(item.totalLength)} · ${WORDS.goneMeta}`;
    return item.avgSpeed ? `${bytes(item.totalLength)} · avg ${bytes(item.avgSpeed)}/s in ${duration(item.activeMs)}` : bytes(item.totalLength);
  }
  if (item.status === 'error') return failure(item);
  if (item.status === 'paused') return WORDS.resting;

  const parts = [sizeSoFar(item, '/')];
  if (item.downloadSpeed) parts.push(`${bytes(item.downloadSpeed)}/s`);
  if (item.totalLength && item.downloadSpeed) {
    parts.push(`ETA ${eta(item.totalLength - item.completedLength, item.downloadSpeed)}`);
  }
  return parts.join(' · ');
}

/* ---------- progress ---------- */

const progressBar = $('#progress');

function setProgress(item) {
  progressBar.toggleAttribute('indeterminate', Boolean(item) && sizeUnknown(item));
  progressBar.toggleAttribute('no-label', !item);
  progressBar.value = item ? percentOf(item) : 0;
}

function updateStage() {
  const lanes = laneItems();
  const multi = lanes.length >= 2;
  $('#lanes').hidden = !multi;

  if (multi) {
    const extra = renderLanes(lanes);
    const othersLink = $('#others-link');
    othersLink.hidden = extra <= 0;
    othersLink.textContent = `+${extra} more`;
    $('.app').dataset.mode = 'lanes';
    // The big beetle is out of sight and falls behind; when it is back it has
    // to snap to its download, not run after it.
    delete progressBar.dataset.gid;
    return;
  }
  $('#lanes').innerHTML = '';

  const item = currentItem();
  const othersLink = $('#others-link');
  // Only downloads still on their way count; finished ones live in History.
  const others = runningItems().filter((other) => !item || other.gid !== item.gid).length;
  othersLink.hidden = others <= 0;
  othersLink.textContent = `+${others} more`;

  $('.app').dataset.mode = item ? 'active' : 'idle';

  // The big beetle follows one download at a time. When it switches to a
  // different one (or back to idle), snap instead of rolling backwards.
  const gid = item ? item.gid : '';
  if (progressBar.dataset.gid !== gid) {
    const sameDownload = item && item.from && item.from === progressBar.dataset.gid;
    progressBar.dataset.gid = gid;
    if (!sameDownload) progressBar.jump(item ? percentOf(item) : 0);
  }
  setProgress(item);

  if (!item) {
    $('#current-name').textContent = '';
    $('#current-meta').textContent = '';
    setHtml($('#current-badges'), '');
    setHtml($('#stage-actions'), '');
    return;
  }

  $('#current-name').textContent = item.name;
  $('#current-name').title = item.path || item.name;
  $('#current-meta').textContent = stageMeta(item);
  $('#current-meta').title = item.status === 'error' ? item.errorMessage : '';

  const label = item.missing ? WORDS.gone : STATUS_LABEL[item.status] || item.status;
  let badges = `<span class="badge${item.missing ? ' gone' : ''}">${label}</span>`;
  if (item.status === 'complete') {
    const check = state.verification.get(item.gid);
    if (check) {
      badges += check.ok
        ? '<span class="badge ok">checksum ok</span>'
        : `<span class="badge bad">${escapeHtml(check.detail)}</span>`;
    }
  }

  // Only touch the DOM when something changed: rebuilding on every progress
  // tick replayed the buttons' entrance animation several times a second.
  setHtml($('#current-badges'), badges);
  setHtml($('#stage-actions'), stageActions(item));
}

function setHtml(node, html) {
  if (node.dataset.html === html) return;
  node.dataset.html = html;
  node.innerHTML = html;
}

/* The list changes several times a second while something downloads. Writing
   it anew each time threw away the button under the cursor: a click that had
   just begun was lost, and so were hover and keyboard focus. So bring the page
   in line with the new HTML and leave everything that is the same alone. */
const keyOf = (node) => (node.dataset && (node.dataset.key || node.dataset.action)) || '';

function patchHtml(host, html) {
  const next = document.createElement('template');
  next.innerHTML = html;
  patchChildren(host, next.content);
}

function patchChildren(host, next) {
  const wanted = [...next.childNodes];
  const keyed = new Map([...host.children].filter(keyOf).map((child) => [keyOf(child), child]));
  wanted.forEach((node, index) => {
    const here = host.childNodes[index] || null;
    const old = keyOf(node) ? keyed.get(keyOf(node)) : here;
    if (!old || old.nodeName !== node.nodeName || keyOf(old) !== keyOf(node)) {
      host.insertBefore(node, here);
      return;
    }
    if (old !== here) host.insertBefore(old, here);
    patchNode(old, node);
  });
  while (host.childNodes.length > wanted.length) host.lastChild.remove();
}

function patchNode(old, node) {
  if (node.nodeType === Node.TEXT_NODE) {
    if (old.data !== node.data) old.data = node.data;
    return;
  }
  for (const { name, value } of node.attributes) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  for (const { name } of [...old.attributes]) if (!node.hasAttribute(name)) old.removeAttribute(name);
  patchChildren(old, node);
}

function stageActions(item) {
  const gid = item.gid;
  if (item.status === 'complete' && item.missing) {
    return (
      (item.url ? `<button class="primary" data-action="again" ${fileAttrs(item)}>Download again</button>` : '') +
      `<button class="link-btn" data-action="remove" data-gid="${gid}">Done</button>`
    );
  }
  if (item.status === 'complete') {
    return (
      (item.path ? `<button class="primary" data-action="open" ${fileAttrs(item)}>Open</button>` +
        `<button class="ghost" data-action="reveal" ${fileAttrs(item)}>Show in folder</button>` +
        `<button class="link-btn" data-action="trash" ${fileAttrs(item)} title="Move the file to the Trash (you can undo)">Move to Trash</button>` : '') +
      `<button class="link-btn" data-action="remove" data-gid="${gid}" title="Remove from list (keeps the file)">Done</button>`
    );
  }
  if (item.status === 'error') {
    return (
      (item.url ? `<button class="primary" data-action="retry" data-gid="${gid}">Try again</button>` : '') +
      `<button class="link-btn" data-action="remove" data-gid="${gid}">Dismiss</button>`
    );
  }
  const canPause = item.extractor !== 'yt-dlp' && ['active', 'waiting'].includes(item.status);
  return (
    (canPause ? `<button class="ghost" data-action="pause" data-gid="${gid}">Pause</button>` : '') +
    (item.status === 'paused' ? `<button class="primary" data-action="resume" data-gid="${gid}">Resume</button>` : '') +
    `<button class="link-btn" data-action="remove" data-gid="${gid}">Cancel</button>`
  );
}

/* ---------- state transitions ----------
   When the page changes shape (idle -> downloading -> lanes -> history), let the
   browser morph between the two layouts. Elements with a view-transition-name in
   styles.css (paste box, beetle, wordmark…) glide to their new spot. */

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function nextMode() {
  if (laneItems().length >= 2) return 'lanes';
  return currentItem() ? 'active' : 'idle';
}

let transitioning = false;
let renderQueued = false;

function render() {
  // Updates arrive several times a second. While a morph is playing, hold
  // them and render once at the end, instead of interrupting the animation.
  if (transitioning) {
    renderQueued = true;
    return;
  }
  const from = $('.app').dataset.mode;
  const to = nextMode();
  // A transition waits for the next painted frame. A hidden, minimised or
  // covered window may not paint for a long time, so only animate when the
  // page is visible, and never let a stalled transition hold updates back.
  const canAnimate = document.startViewTransition && !reduceMotion.matches && document.visibilityState === 'visible';
  if (from && from !== to && canAnimate) {
    transitioning = true;
    document.documentElement.dataset.transition = `${from}-${to}`;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      delete document.documentElement.dataset.transition;
      transitioning = false;
      if (renderQueued) {
        renderQueued = false;
        render();
      }
    };
    const watchdog = setTimeout(() => {
      try {
        vt.skipTransition();
      } catch {
        /* already done */
      }
      renderNow();
      settle();
    }, 1200);
    const vt = document.startViewTransition(renderNow);
    vt.finished.finally(settle);
  } else {
    renderNow();
  }
}

function renderNow() {
  const livePaths = new Set(state.items.map((item) => item.path).filter(Boolean));
  const historyOnly = state.history.filter((entry) => !livePaths.has(entry.path));

  const rows = [...state.items.map(liveRow), ...historyOnly.map(historyRow)];
  patchHtml($('#list'), rows.join(''));
  $('#empty').hidden = rows.length > 0;
  $('#clear-btn').hidden = !state.history.length && !state.items.some((item) => DONE.includes(item.status));

  const liveSpeed = state.items.reduce(
    (sum, item) => sum + (item.status === 'active' ? item.downloadSpeed : 0),
    0
  );
  $('#global-speed').textContent = `${bytes(liveSpeed)}/s`;

  const threads = state.items.reduce(
    (sum, item) => sum + (item.status === 'active' ? item.connections : 0),
    0
  );
  $('#threads-count').textContent = `${threads} thread${threads === 1 ? '' : 's'}`;

  const active = state.items.filter((item) => item.status === 'active').length;
  const waiting = state.items.filter((item) => item.status === 'waiting').length;
  const summary = [];
  if (active) summary.push(`${active} ${WORDS.rolling}`);
  if (waiting) summary.push(`${waiting} ${WORDS.inLine}`);
  $('#active-count').textContent = summary.join(' · ') || WORDS.idle;

  $('#folder-label').textContent = state.settings.dir || '';
  $('#folder-label').title = state.settings.dir || '';

  setDoor(state.ui.historyOpen);
  const count = state.history.length;
  $('#history-count').textContent = count > 99 ? '99+' : count ? String(count) : '';

  updateStage();
}

// New users don't know what "aria2" or an "engine" is, so the home page only ever
// says "Dung needs one free helper" and offers a single Set up button. The raw
// error stays available under "What does this install?" and in the log.
function setEngine(status) {
  const dot = $('#status-dot');
  const label = $('#engine-label');
  const card = $('#setup-card');
  const error = String(status.error || '');

  label.title = status.ok && status.info && status.info.binary ? `aria2 · ${status.info.binary}` : error;
  $('#setup-raw').textContent = error ? `Details: ${error}` : '';

  if (status.ok) {
    dot.dataset.state = 'ready';
    label.textContent = WORDS.ready;
    card.hidden = true;
  } else if (/starting/i.test(error) || !error) {
    dot.dataset.state = 'starting';
    label.textContent = WORDS.starting;
    card.hidden = true;
  } else if (/not found|ENOENT/i.test(error)) {
    dot.dataset.state = 'error';
    label.textContent = WORDS.setup;
    showSetup('missing');
  } else {
    dot.dataset.state = 'error';
    label.textContent = WORDS.down;
    showSetup('broken');
  }

  engineOk = Boolean(status.ok);
  syncAddBtn();
  if (engineOk && pendingSubmit) {
    pendingSubmit = false;
    if ($('#url-input').value.trim()) submit();
  }
  $('.app').classList.toggle('needs-setup', !card.hidden);
}

// aria2 ships inside the app, so this card is a *recovery* screen: it only
// appears if the bundled downloader is missing (antivirus, a broken install)
// or keeps crashing. Windows can repair itself; macOS needs a reinstall.
const IS_MAC = window.api.platform === 'darwin';
const RELEASES_URL = 'https://github.com/xfanwu/dung/releases/latest';

const SETUP_COPY = {
  missing: IS_MAC
    ? ['Dung needs a quick fix', 'Part of Dung went missing. Download Dung again and replace the old copy — your downloads and settings stay.', 'Get Dung again']
    : ['Dung needs a quick fix', 'Part of Dung went missing, sometimes antivirus moves it. Dung can put it back.', 'Fix it'],
  installing: ['Fixing…', 'This usually takes a few seconds. Keep Dung open.', 'Fixing…'],
  reinstall: ['Dung needs a quick fix', 'Part of Dung went missing. Download Dung again and replace the old copy — your downloads and settings stay.', 'Get Dung again'],
  unsupported: ['Install the download helper', 'Install “aria2” with your system’s package manager, then reopen Dung.', 'Try again'],
  failed: ['That didn’t work', 'Check your internet connection and try again.', 'Try again'],
  broken: ['Dung’s downloader stopped', 'Try again. If it keeps happening, quit and reopen Dung.', 'Try again'],
};

function showSetup(kind) {
  const [title, text, button] = SETUP_COPY[kind] || SETUP_COPY.failed;
  $('#setup-card').hidden = false;
  $('#setup-card').dataset.kind = kind;
  $('#setup-title').textContent = title;
  $('#setup-text').textContent = text;
  $('#install-btn').textContent = button;
  $('#install-btn').disabled = kind === 'installing';
  $('#setup-card').dataset.action =
    kind === 'broken' ? 'restart' : kind === 'reinstall' || (kind === 'missing' && IS_MAC) ? 'reinstall' : 'repair';
  $('.app').classList.add('needs-setup');
}

/* ---------- actions ---------- */

$('#list').addEventListener('click', runAction);
$('#stage-actions').addEventListener('click', runAction);
$('#lanes').addEventListener('click', runAction);

async function runAction(event) {
  const button = event.target.closest('[data-action]');
  if (!button) return;

  const { action, gid, path, id } = button.dataset;

  try {
    if (action === 'pause') await window.api.pause(gid);
    if (action === 'resume') await window.api.resume(gid);
    if (action === 'retry') {
      button.disabled = true;
      if (state.ui.historyOpen) showView('home');
      reportAdded(await window.api.retry(gid));
    }
    if (action === 'remove') {
      userRemoved.add(gid);
      await window.api.remove(gid);
      state.verification.delete(gid);
    }
    if (action === 'open' || action === 'reveal') {
      const result = action === 'open' ? await window.api.open(path) : await window.api.reveal(path);
      if (result && result.missing) {
        const name = button.dataset.name || path.split(/[\\/]/).pop();
        showNote(`“${name}” isn’t there anymore — it was moved or deleted.`);
        if (button.dataset.url) {
          againUrls = [button.dataset.url];
          $('#note-again').hidden = false;
        }
      } else if (result && result.error) {
        showError(result.error);
      }
    }
    if (action === 'trash' && path) {
      const result = await window.api.trash(path);
      if (result && result.ok) {
        const name = button.dataset.name || path.split(/[\\/]/).pop();
        showNote(`Moved “${name}” to the Trash.`);
        trashToken = result.token;
        $('#note-undo').hidden = false;
        clearTimeout(errorTimer);
        errorTimer = setTimeout(hideError, Math.max(1000, (result.delay || 7000) - 800));
      }
    }
    if (action === 'again' && button.dataset.url) {
      if (state.ui.historyOpen) showView('home');
      reportAdded(await window.api.add([button.dataset.url], { again: true }));
    }
    if (action === 'forget') {
      state.history = await window.api.forgetHistory(id);
      render();
    }
  } catch (err) {
    button.disabled = false;
    showError(err.message);
  }
}

$('#add-btn').addEventListener('click', submit);

$('#url-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') submit();
});

const LINK_RE = /^(https?:\/\/|ftp:\/\/|magnet:\?|thunder:\/\/)/i;
const hasLink = (text) => (text || '').split(/\s+/).some((part) => LINK_RE.test(part));

// Paste a link and it just goes: no extra click needed.
$('#url-input').addEventListener('paste', () => {
  setTimeout(() => {
    syncAddBtn();
    // A link starts right away; anything else gets the friendly hint now,
    // rather than sitting silently in the box.
    if ($('#url-input').value.trim()) submit();
  }, 0);
});

$('#url-input').addEventListener('input', syncAddBtn);

let engineOk = false;
let pendingSubmit = false;

function syncAddBtn() {
  $('#add-btn').disabled = !engineOk || !$('#url-input').value.trim();
}

// A download link the user copied elsewhere, offered when Dung gets focus.
let clipUrl = '';

function hideClip() {
  clipUrl = '';
  $('#clip-chip').hidden = true;
}

window.api.onClipboardLink(({ url, name }) => {
  clipUrl = url;
  $('#clip-name').textContent = name;
  $('#clip-name').title = url;
  $('#clip-chip').hidden = false;
});

$('#clip-go').addEventListener('click', () => {
  const url = clipUrl;
  hideClip();
  if (!url) return;
  if (state.ui.historyOpen) showView('home');
  $('#url-input').value = url;
  submit();
});

$('#clip-x').addEventListener('click', hideClip);

// ⌘V / Ctrl+V anywhere on the page works too, even if the box isn't focused.
document.addEventListener('paste', (event) => {
  const target = event.target;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
  if (openDialog()) return;
  const text = event.clipboardData && event.clipboardData.getData('text');
  if (!text) return;
  event.preventDefault();
  $('#url-input').value = text.trim();
  if (state.ui.historyOpen) showView('home');
  submit();
});

// Dropping a link onto the window downloads it.
const appEl = $('.app');
// dragenter/leave fire for every child element, so count them; dragleave's
// relatedTarget is unreliable in Chromium.
let dragDepth = 0;
const endDrag = () => {
  dragDepth = 0;
  appEl.classList.remove('dragging');
};
appEl.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth += 1;
  appEl.classList.add('dragging');
});
// Anywhere, dialogs included: the browser would open the dropped file instead.
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => event.preventDefault());
appEl.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) appEl.classList.remove('dragging');
});
window.addEventListener('blur', endDrag);
appEl.addEventListener('drop', (event) => {
  event.preventDefault();
  endDrag();
  if (state.ui.historyOpen) showView('home');
  const text = event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text');
  if (!text) {
    if (event.dataTransfer.files.length) showError('Dung takes links, not files. Drop or paste the link of what you want to download.');
    return;
  }
  $('#url-input').value = text.trim();
  submit();
});

function nudgeBar() {
  const bar = $('.hero-bar');
  bar.classList.remove('flash');
  void bar.offsetWidth;
  bar.classList.add('flash');
}

async function submit() {
  const input = $('#url-input');
  const raw = input.value.trim();
  if (!raw) return;
  if (clipUrl && raw.includes(clipUrl)) hideClip();

  const urls = raw.split(/\s+/).filter((url) => /^(https?:\/\/|ftp:\/\/|magnet:\?|thunder:\/\/)/i.test(url));
  if (!urls.length) {
    nudgeBar();
    showError('That doesn’t look like a link. Copy a link that starts with https:// and paste it here.');
    return;
  }

  // Pasted while Dung is still waking up: keep the link and send it the
  // moment the downloader is ready, instead of failing.
  if (!engineOk) {
    pendingSubmit = true;
    hideError();
    return;
  }

  input.value = '';
  syncAddBtn();
  hideError();

  try {
    reportAdded(await window.api.add(urls, {}));
  } catch (err) {
    showError(err.message);
    // Give the link back, unless something else is being typed by now.
    if (!input.value) input.value = raw;
    syncAddBtn();
  }
}

// Whatever started a download (paste, Try again, Download again…), say what
// happened to the links that did not simply start.
function reportAdded(result) {
  if (!result) return;
  const some = (list) => Array.isArray(list) && list.length > 0;
  if (some(result.conflicts)) result.conflicts.forEach(queueConflict);
  if (some(result.skipped)) showUnsupported();
  if (some(result.pages)) showPages(result.pages);
  if (some(result.gids) || some(result.jobs)) return;
  if (some(result.already)) {
    const have = result.already[0];
    showNote(`You already have “${have.name}” — it’s in the burrow.`, have.path);
    againUrls = result.already.map((entry) => entry.url);
    $('#note-again').hidden = false;
  } else if (some(result.duplicates)) {
    showNote('Already rolling — that link is downloading.');
  }
}

let errorTimer = null;
let errorRevealPath = '';

// aria2 refuses to touch an existing file when its control file is gone. The
// raw message names the path, but it reads like a crash and is long enough to
// overflow the banner, so translate it into something actionable.
const FILE_EXISTS = /File (.+?) exists, but a control file\s*\(\*\.aria2\) does not exist/i;

function shortError(message) {
  const match = String(message || '').match(FILE_EXISTS);
  if (!match) return message || '';
  const name = match[1].split(/[\\/]/).pop() || match[1];
  return `"${name}" already exists - delete or move it, then retry`;
}

// Why a download failed, in words that help. The downloader's own message
// stays in the tooltip and in the activity log.
const FAILURES = {
  2: 'the server stopped answering',
  3: 'not found — the link may have expired',
  4: 'not found — the link may have expired',
  6: 'the connection dropped',
  9: 'not enough disk space',
  16: 'can’t write to the download folder',
  17: 'can’t write to the download folder',
  18: 'can’t write to the download folder',
  19: 'can’t find that site — check the link and your internet',
  23: 'the link goes round in circles',
  24: 'the site wants you to sign in first',
  29: 'the server is busy — try again later',
};

function failure(item) {
  const message = item.errorMessage || '';
  if (FAILURES[item.errorCode]) return FAILURES[item.errorCode];
  if (/Failed to establish connection|Network problem/i.test(message)) return 'can’t reach the server';
  const status = (/status=(\d{3})/.exec(message) || [])[1];
  if (status === '403') return 'the server said no (403) — the link may have expired';
  if (status) return `the server answered with an error (${status})`;
  return shortError(message) || WORDS.dropped;
}

function describeError(message) {
  // Errors thrown in main arrive wrapped: "Error invoking remote method 'x': Error: …".
  const text = String(message || '').replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '');
  if (/Unrecognized URI|unsupported protocol/i.test(text)) {
    return { text: 'Dung can’t open that kind of link. Links that start with https:// or magnet: work.', reveal: '' };
  }
  const match = text.match(FILE_EXISTS);
  if (!match) return { text, reveal: '' };

  const target = match[1];
  const name = target.split(/[\\/]/).pop() || target;
  return {
    text: `"${name}" already exists, so Dung stopped instead of overwriting it. Delete or move the file, then try again.`,
    reveal: target,
  };
}

function showError(message) {
  const banner = $('#error-banner');
  banner.classList.remove('is-note');
  $('#note-again').hidden = true;
  $('#note-undo').hidden = true;
  const described = describeError(message);
  errorRevealPath = described.reveal;
  $('#error-text').textContent = described.text;
  $('#error-text').title = described.reveal;
  $('#error-reveal').hidden = !errorRevealPath;
  banner.hidden = false;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(hideError, 8000);

  $('#install-ytdlp').hidden = true; // only showPages() offers it
}

$('#error-reveal').addEventListener('click', () => {
  if (errorRevealPath) window.api.reveal(errorRevealPath);
});

// The link opens a web page, so there is no file to save. If the video helper
// isn't here yet, offer it, then try the same links again.
let pageUrls = [];

function showPages(pages) {
  const retry = pages.filter((page) => page.tryVideo).map((page) => page.url);
  showError(
    retry.length
      ? 'That link is a web page, not a file. If there’s a video on it, add free video support and Dung will try again.'
      : 'That link is a web page, not a file. Copy the link of the download button instead.'
  );
  pageUrls = retry;
  $('#install-ytdlp').hidden = !retry.length;
}

$('#install-ytdlp').addEventListener('click', async () => {
  const button = $('#install-ytdlp');
  const retry = pageUrls;
  pageUrls = [];
  clearTimeout(errorTimer); // keep the banner up while it installs
  button.disabled = true;
  button.textContent = 'Installing…';
  try {
    const result = await window.api.installExtractor();
    if (result.ok) {
      $('#error-banner').hidden = true;
      state.settings.ytdlpPath = result.binary;
      if (retry.length) {
        reportAdded(await window.api.add(retry, {}));
      }
    } else {
      $('#error-text').textContent = result.error;
    }
  } catch (err) {
    $('#error-text').textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = 'Add video support';
    button.hidden = true;
  }
});

// A calm, non-red message for things that are fine (e.g. a duplicate paste).
function showNote(message, revealPath = '') {
  showError(message);
  $('#error-banner').classList.add('is-note');
  errorRevealPath = revealPath;
  $('#error-reveal').hidden = !revealPath;
  nudgeBar();
}

// "Download again" from the already-have note: a fresh copy saved next to
// the existing file (never over it).
let againUrls = [];
let trashToken = '';

$('#note-undo').addEventListener('click', async () => {
  const token = trashToken;
  hideError();
  if (!token) return;
  const result = await window.api.untrash(token);
  if (result && !result.ok) showNote('Too late to undo here — you can still get it back from the Trash.');
});

window.api.onTrashFailed(({ error }) => showError(`Couldn’t move it to the Trash: ${error}`));
$('#note-again').addEventListener('click', async () => {
  const urls = againUrls;
  hideError();
  if (!urls.length) return;
  try {
    reportAdded(await window.api.add(urls, { again: true }));
  } catch (err) {
    showError(err.message);
  }
});

function hideError() {
  againUrls = [];
  trashToken = '';
  $('#note-undo').hidden = true;
  $('#note-again').hidden = true;
  $('#error-banner').classList.remove('is-note');
  $('#error-banner').hidden = true;
  errorRevealPath = '';
  $('#error-reveal').hidden = true;
}

$('#clear-btn').addEventListener('click', async () => {
  try {
    await window.api.clearFinished();
    state.history = [];
    render();
  } catch (err) {
    showError(err.message);
  }
});

/* ---------- dialogs ---------- */

const openDialog = () => document.querySelector('.modal-scrim:not([hidden])');

// While a dialog is open the page behind it can't be tabbed into.
function setDialog(dialog, open) {
  dialog.hidden = !open;
  $('.app').inert = Boolean(openDialog());
}

/* ---------- settings ---------- */

const settingsModal = $('#settings-modal');

function openSettings() {
  if (openDialog()) return;
  fillSettingsForm();
  refreshAgents();
  setDialog(settingsModal, true);
  $('.settings-modal').focus();
}

function fillSettingsForm() {
  const dir = state.settings.dir || '';
  $('#set-dir').value = dir;
  $('#set-dir-name').textContent = dir.split(/[\\/]/).filter(Boolean).pop() || 'Choose a folder';
  $('#set-conn').value = state.settings.connections;
  $('#set-split').value = state.settings.split;
  $('#set-limit').value = formatSpeedLimit(state.settings.globalLimit);
  $('#set-limit').classList.remove('invalid');
  $('#limit-error').hidden = true;
  $('#set-verify').checked = Boolean(state.settings.verifyDmg);
  $('#set-clip').checked = state.settings.suggestClipboard !== false;
  $('#set-trackers').checked = state.settings.publicTrackers === true;
  $('#set-binary').value = state.settings.aria2Path || '';
  $('#set-ytdlp').value = state.settings.ytdlpPath || '';
  updateConnHint();
  refreshToolStatus();
}

/* ---------- AI agents ---------- */

const AGENTS_NOTE = $('#agents-note').textContent;

async function refreshAgents() {
  let found;
  try {
    found = await window.api.agents();
  } catch {
    return;
  }
  $('#agents-note').textContent = found.blocked || AGENTS_NOTE;
  $('#agents-list').replaceChildren(
    ...(found.blocked ? [] : [...found.agents.map((agent) => agentRow(agent)), otherAgentRow()])
  );
}

function agentItem(name, note, button, bad = false) {
  const item = document.createElement('li');
  item.className = 'option';
  const text = document.createElement('span');
  text.className = 'option-text';
  const title = document.createElement('strong');
  title.textContent = name;
  const line = document.createElement('em');
  line.setAttribute('role', 'status');
  line.textContent = note;
  line.classList.toggle('is-bad', bad);
  text.append(title, line);
  item.append(text, button);
  return item;
}

function miniButton(label, action) {
  const button = document.createElement('button');
  button.className = 'mini';
  button.textContent = label;
  button.addEventListener('click', action);
  return button;
}

function copyButton(label, id) {
  const button = miniButton(label, async () => {
    await window.api.copyAgentSetup(id);
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = label; }, 2000);
  });
  return button;
}

const otherAgentRow = () => agentItem('Any other agent', 'Paste this into its MCP settings.', copyButton('Copy setup', ''));

function agentRow(agent, note = agent.connected ? 'Connected.' : 'Found on this computer.', bad = false) {
  if (agent.command && !agent.connected) {
    return agentItem(agent.name, 'Paste this command into a terminal to connect it.', copyButton('Copy command', agent.id));
  }
  const { connected, id, name } = agent;
  const swap = (fresh) => {
    item.replaceWith(fresh);
    fresh.querySelector('button').focus();
  };
  const button = miniButton(connected ? 'Disconnect' : 'Connect', async () => {
    button.disabled = true;
    button.textContent = connected ? 'Disconnecting…' : 'Connecting…';
    try {
      const now = await (connected ? window.api.disconnectAgent(id) : window.api.connectAgent(id));
      swap(agentRow(now, now.connected ? `Connected. ${now.next}` : undefined));
    } catch (err) {
      swap(agentRow(agent, describeError(err.message).text, true));
    }
  });
  button.setAttribute('aria-label', `${button.textContent} ${name}`);
  const item = agentItem(name, note, button, bad);
  return item;
}

// Says what auto-detect found (or why a typed path isn't used).
async function refreshToolStatus() {
  let status;
  try {
    status = await window.api.toolStatus();
  } catch {
    return;
  }
  const line = (el, tool, missing) => {
    let text;
    if (tool.custom && !tool.customOk) text = `Can't run this file, so it is ignored. Using: ${tool.path || 'nothing found'}`;
    else if (!tool.path) text = missing;
    else if (tool.custom) text = 'Using the file above.';
    else if (tool.bundled) text = 'Found: the copy built into Dung.';
    else if (tool.fetched) text = `Found: the copy Dung fetched (${tool.path}).`;
    else text = `Found: ${tool.path}`;
    el.textContent = text;
    el.title = tool.path;
    el.classList.toggle('is-bad', Boolean((tool.custom && !tool.customOk) || !tool.path));
  };
  line($('#aria2-status'), status.aria2, 'Not found. Leave empty to use the copy built into Dung.');
  line($('#ytdlp-status'), status.ytdlp, 'Not found yet. Dung fetches it the first time you paste a video link.');
}

function closeSettings() {
  if (settingsModal.hidden) return;
  setDialog(settingsModal, false);
  $('#settings-btn').focus();
}

function updateConnHint() {
  const value = Number($('#set-conn').value);
  const hint = $('#conn-hint');
  if (value <= 4) hint.textContent = `${value} · safe`;
  else if (value <= 8) hint.textContent = `${value} · mostly safe`;
  else hint.textContent = `${value} · corrupts files`;
  hint.style.color = value > 8 ? 'var(--danger)' : 'var(--accent-strong)';

  const split = Number($('#set-split').value);
  $('#split-hint').textContent = String(split);
}

$('#settings-btn').addEventListener('click', openSettings);
$('#settings-done').addEventListener('click', closeSettings);
$('#close-settings').addEventListener('click', closeSettings);
settingsModal.addEventListener('click', (event) => {
  if (event.target === settingsModal) closeSettings();
});



/* ---------- download conflict ---------- */

const conflictModal = $('#conflict-modal');
const conflictQueue = [];
let activeConflict = null;

function showNextConflict() {
  if (activeConflict || !conflictQueue.length) return;

  activeConflict = conflictQueue.shift();
  $('#conflict-name').textContent = activeConflict.name;
  $('#conflict-name').title = activeConflict.path || activeConflict.name;
  setDialog(conflictModal, true);
  $('#conflict-cancel').focus();
}

function queueConflict(info) {
  if (!info || (!info.id && !info.gid)) return;
  info.id = info.id || info.gid;
  conflictQueue.push(info);
  showNextConflict();
}

async function resolveConflict(action) {
  if (!activeConflict) return;

  const conflict = activeConflict;
  activeConflict = null;
  setDialog(conflictModal, false);

  try {
    await window.api.resolveConflict(conflict.id, action);
  } catch (err) {
    showError(err.message);
  }

  showNextConflict();
}

$('#conflict-cancel').addEventListener('click', () => resolveConflict('cancel'));
$('#conflict-keep').addEventListener('click', () => resolveConflict('keep-both'));
$('#conflict-overwrite').addEventListener('click', () => resolveConflict('overwrite'));
conflictModal.addEventListener('click', (event) => {
  if (event.target === conflictModal) resolveConflict('cancel');
});

/* ---------- unsupported site modal ---------- */

function showUnsupported() {
  $('#modal-text').textContent =
    "YouTube downloading is not supported due to restrictions from YouTube's side.";
  setDialog($('#modal'), true);
  $('#modal-ok').focus();
}

function hideModal() {
  setDialog($('#modal'), false);
}

$('#modal-ok').addEventListener('click', hideModal);
$('#modal').addEventListener('click', (event) => {
  if (event.target.id === 'modal') hideModal();
});

/* ---------- updates ----------
   The main process owns one update state and pushes it on every change.
   A found update downloads in the background on its own; when it is ready
   there is exactly one action — "Restart to update" — shown the same way on
   the banner and in Settings, so nobody has to close a dialog to act on it. */

let updateState = { status: 'idle', download: { phase: 'idle' } };
let bannerDismissedFor = '';

// What the update UI should say and offer right now, for both places.
function updateView(state) {
  const d = state.download || {};
  const v = state.latestVersion;
  if (!state.updateAvailable) {
    if (state.status === 'checking') return { note: 'Checking for updates…' };
    if (state.status === 'error') return { note: `Update check failed: ${state.error}` };
    if (state.status === 'done' && state.manual) return { note: `You're on the latest version (${state.currentVersion}).` };
    return { note: '' };
  }
  if (d.phase === 'downloading') return { banner: `Getting Dung ${v}… ${d.percent || 0}%`, note: `Downloading Dung ${v}… ${d.percent || 0}%` };
  if (d.phase === 'ready') return { banner: `Dung ${v} is ready.`, note: `Dung ${v} is ready.`, action: 'apply', label: 'Restart to update' };
  if (d.phase === 'applying') return { banner: 'Updating… Dung will reopen in a moment.', note: 'Updating… Dung will reopen in a moment.' };
  if (d.phase === 'failed') {
    return { banner: `Couldn't get Dung ${v} here — ${d.error}`, note: d.error, action: 'browser', label: 'Open in browser' };
  }
  return { banner: `Dung ${v} is available.`, note: `Dung ${v} is available.`, action: 'download', label: 'Download' };
}

function renderUpdate() {
  const view = updateView(updateState);
  const showBanner = Boolean(view.banner) && bannerDismissedFor !== updateState.latestVersion;
  $('#update-banner').hidden = !showBanner;
  $('#update-text').textContent = view.banner || '';
  $('#update-note').textContent = view.note || '';
  for (const button of [$('#update-download'), $('#settings-update')]) {
    button.hidden = !view.action;
    button.textContent = view.label || '';
    button.dataset.action = view.action || '';
    button.disabled = false;
  }
  $('#update-banner').classList.toggle('is-ready', view.action === 'apply');
}

function applyUpdateStatus(payload) {
  if (!payload) return;
  updateState = { ...updateState, ...payload, download: { ...(updateState.download || {}), ...(payload.download || {}) } };
  renderUpdate();
}

async function runUpdateAction(event) {
  const button = event.currentTarget;
  const action = button.dataset.action;
  if (!action) return;
  button.disabled = true;
  try {
    if (action === 'browser') {
      window.api.openExternal(updateState.pageUrl || 'https://github.com/xfanwu/dung/releases/latest');
    } else if (action === 'download') {
      await window.api.downloadUpdate();
    } else if (action === 'apply') {
      const result = await window.api.applyUpdate();
      if (result && result.manual) window.api.openExternal(result.pageUrl || 'https://github.com/xfanwu/dung/releases/latest');
      else if (result && result.opened) $('#update-note').textContent = 'The installer is open — follow it to finish.';
      else if (result && result.redownloading) $('#update-note').textContent = 'The downloaded update was removed — getting it again.';
    }
  } catch (err) {
    $('#update-note').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

$('#update-download').addEventListener('click', runUpdateAction);
$('#settings-update').addEventListener('click', runUpdateAction);

$('#check-updates').addEventListener('click', async () => {
  const button = $('#check-updates');
  button.disabled = true;
  bannerDismissedFor = '';
  try {
    applyUpdateStatus(await window.api.checkUpdates());
  } catch (err) {
    $('#update-note').textContent = `Update check failed: ${err.message}`;
  } finally {
    button.disabled = false;
  }
});

$('#update-later').addEventListener('click', () => {
  bannerDismissedFor = updateState.latestVersion || '';
  $('#update-banner').hidden = true;
});

/* ---------- engine install ---------- */

$('#install-btn').addEventListener('click', async () => {
  const action = $('#setup-card').dataset.action;
  if (action === 'reinstall') {
    window.api.openExternal(RELEASES_URL);
    return;
  }
  if (action === 'restart') {
    // A crash is not a missing file: just start the downloader again.
    showSetup('installing');
    $('#setup-title').textContent = 'Waking Dung up…';
    $('#setup-text').textContent = 'Starting the downloader again.';
    try {
      const result = await window.api.restartEngine();
      if (!result.ok) showSetup('broken');
    } catch (err) {
      $('#setup-raw').textContent = `Details: ${err.message}`;
      showSetup('broken');
    }
    return;
  }
  showSetup('installing');
  try {
    const result = await window.api.installEngine();
    if (result.ok) {
      $('#setup-card').hidden = true;
      $('.app').classList.remove('needs-setup');
    } else {
      $('#setup-raw').textContent = result.error ? `Details: ${result.error}` : '';
      showSetup(['reinstall', 'unsupported'].includes(result.reason) ? result.reason : 'failed');
    }
  } catch (err) {
    $('#setup-raw').textContent = `Details: ${err.message}`;
    showSetup('failed');
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !conflictModal.hidden) {
    event.preventDefault();
    resolveConflict('cancel');
    return;
  }

  if (!conflictModal.hidden) return;

  // preventDefault marks the key as used: one Escape closes one thing.
  if (event.key === 'Escape' && !$('#modal').hidden) {
    event.preventDefault();
    hideModal();
    return;
  }

  if (event.key === 'Escape' && !settingsModal.hidden) {
    event.preventDefault();
    closeSettings();
    return;
  }

  if ((event.metaKey || event.ctrlKey) && event.key === ',') {
    event.preventDefault();
    openSettings();
  }
});

$('#set-conn').addEventListener('input', updateConnHint);
$('#set-split').addEventListener('input', updateConnHint);

$('#browse-btn').addEventListener('click', async () => {
  const dir = await window.api.chooseDir();
  if (dir) {
    state.settings.dir = dir;
    await save({ dir });
    fillSettingsForm();
    render();
  }
});

async function save(patch) {
  try {
    state.settings = await window.api.updateSettings(patch);
    render();
  } catch (err) {
    showError(err.message);
  }
}

$('#set-conn').addEventListener('change', (event) => save({ connections: Number(event.target.value) }));
$('#set-split').addEventListener('change', (event) => save({ split: Number(event.target.value) }));
// Speed limit: accept what people actually type — "5", "5 MB/s", "500k",
// "2.5M", "1g", "0" or nothing — and turn it into aria2's form (K/M/G).
// Anything else is refused inline and not saved.
function parseSpeedLimit(text) {
  const raw = String(text || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!raw || raw === '0' || /^(no|none|nolimit|unlimited|off)$/.test(raw)) return '0';
  const m = raw.match(/^(\d+(?:[.,]\d+)?)(k|m|g)?(?:i?b)?(?:\/s|ps)?$/);
  if (!m) return null;
  const value = Number(m[1].replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return value === 0 ? '0' : null;
  // A bare number means MB/s: "5" as 5 bytes/s would stall every download.
  const unit = m[2] || 'm';
  // aria2 wants an integer: step down a unit when there is a fraction.
  if (Number.isInteger(value)) return `${value}${unit.toUpperCase()}`;
  const down = { g: ['M', 1024], m: ['K', 1024], k: ['', 1024], '': ['', 1] }[unit];
  return `${Math.round(value * down[1])}${down[0]}`;
}

function formatSpeedLimit(limit) {
  const m = String(limit || '').match(/^(\d+)([KMG]?)$/i);
  if (!m || m[1] === '0') return '';
  return m[2] ? `${m[1]} ${m[2].toUpperCase()}B/s` : `${m[1]} B/s`;
}

$('#set-limit').addEventListener('input', () => {
  $('#set-limit').classList.remove('invalid');
  $('#limit-error').hidden = true;
});

$('#set-limit').addEventListener('change', async (event) => {
  const field = event.target;
  const parsed = parseSpeedLimit(field.value);
  if (parsed === null) {
    field.classList.add('invalid');
    $('#limit-error').hidden = false;
    return;
  }
  await save({ globalLimit: parsed });
  field.value = formatSpeedLimit(parsed);
});
$('#set-verify').addEventListener('change', (event) => save({ verifyDmg: event.target.checked }));
$('#set-clip').addEventListener('change', (event) => save({ suggestClipboard: event.target.checked }));
$('#set-trackers').addEventListener('change', (event) => save({ publicTrackers: event.target.checked }));
async function saveToolPath(input, key) {
  await save({ [key]: input.value.trim() });
  input.value = state.settings[key] || '';
  refreshToolStatus();
}
$('#set-binary').addEventListener('change', (event) => saveToolPath(event.target, 'aria2Path'));
$('#set-ytdlp').addEventListener('change', (event) => saveToolPath(event.target, 'ytdlpPath'));


/* ---------- engine wiring ---------- */

// aria2 is asked for active and stopped downloads at the same moment, so a
// download that finishes in between is in neither list for one update. Keep
// the last copy of a running item for a short grace period instead of letting
// Home flash to idle and the beetle replay its climb. Items the user removed
// are let go immediately.
const GRACE_MS = 2500;
const lastSeen = new Map(); // gid -> { item, at }
const userRemoved = new Set();

function withGrace(items) {
  const now = Date.now();
  const present = new Set(items.map((item) => item.gid));
  for (const item of items) lastSeen.set(item.gid, { item, at: now });
  // Not gone but carried on under a new id (a magnet's info, a slow link's
  // "sniffing" row): keeping both would show one download as two.
  for (const item of items) if (item.from && !present.has(item.from)) lastSeen.delete(item.from);
  const kept = [];
  for (const [gid, seen] of lastSeen) {
    if (present.has(gid)) continue;
    const recent = now - seen.at < GRACE_MS;
    if (recent && !userRemoved.has(gid) && RUNNING.includes(seen.item.status)) kept.push(seen.item);
    else if (!recent || userRemoved.has(gid)) lastSeen.delete(gid);
  }
  for (const gid of [...userRemoved]) if (!present.has(gid)) userRemoved.delete(gid);
  return kept.length ? [...items, ...kept] : items;
}

window.api.onUpdate((payload) => {
  state.items = withGrace(payload.items || []);
  trackItems(state.items);
  state.history = payload.history || [];
  state.global = payload.global || state.global;
  render();
});

window.api.onStatus((status) => {
  state.engine = status.info || state.engine;
  setEngine(status);
});

// Changed by an AI agent.
window.api.onSettings((settings) => {
  state.settings = settings;
  if (!settingsModal.hidden) fillSettingsForm();
});

window.api.onUpdateStatus(applyUpdateStatus);

window.api.onOpenSettings(openSettings);
window.api.onView(showView);
window.api.onConflict(queueConflict);

window.api.onVerify((result) => {
  state.verification.set(result.gid, { ok: result.ok, detail: result.detail });
  render();
});

const logNode = $('#log');
window.api.onLog((line) => {
  logNode.textContent += `${line}\n`;
  if (logNode.textContent.length > 8000) {
    logNode.textContent = logNode.textContent.slice(-6000);
  }
});

function showView(view) {
  state.ui.historyOpen = view === 'history';
  render();
}

/* ---------- the wardrobe door ----------
   History slides over Home like a sliding wardrobe door. Click the bar handle
   to open/close, or drag it: the door follows the pointer and snaps to
   whichever side it is nearer (or the way it was flung). */

const door = $('#history-view');
const handle = $('#door-handle');

function setDoor(open) {
  const app = $('.app');
  app.classList.toggle('door-open', open);
  $('#door-body').inert = !open;
  door.style.top = `${$('.titlebar').offsetHeight}px`;
  $('#main-view').inert = open;
  handle.setAttribute('aria-expanded', String(open));
  handle.setAttribute('aria-label', open ? 'Back to Home' : 'Open History');
  handle.querySelector('.door-label').textContent = open ? 'Home' : 'History';
}

let doorDrag = null;

handle.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  doorDrag = { x: event.clientX, t: performance.now(), moved: false, width: door.getBoundingClientRect().width, open: state.ui.historyOpen, lastX: event.clientX, lastT: performance.now(), v: 0 };
  handle.setPointerCapture(event.pointerId);
});

handle.addEventListener('pointermove', (event) => {
  if (!doorDrag) return;
  const dx = event.clientX - doorDrag.x;
  if (!doorDrag.moved && Math.abs(dx) < 4) return;
  doorDrag.moved = true;
  const now = performance.now();
  doorDrag.v = (event.clientX - doorDrag.lastX) / Math.max(1, now - doorDrag.lastT);
  doorDrag.lastX = event.clientX;
  doorDrag.lastT = now;
  // 0 = shut (off to the right), 1 = fully open
  const base = doorDrag.open ? 1 : 0;
  doorDrag.progress = Math.min(1, Math.max(0, base - dx / doorDrag.width));
  $('.app').classList.add('door-dragging');
  door.style.setProperty('--door-open', doorDrag.progress.toFixed(4));
});

function endDoorDrag(event) {
  if (!doorDrag) return;
  const d = doorDrag;
  doorDrag = null;
  $('.app').classList.remove('door-dragging');
  door.style.removeProperty('--door-open');
  if (handle.hasPointerCapture && event.pointerId !== undefined && handle.hasPointerCapture(event.pointerId)) {
    handle.releasePointerCapture(event.pointerId);
  }
  if (!d.moved) {
    showView(state.ui.historyOpen ? 'home' : 'history');
    return;
  }
  // A quick fling decides; otherwise whichever side is nearer.
  const open = Math.abs(d.v) > 0.5 ? d.v < 0 : d.progress > 0.5;
  showView(open ? 'history' : 'home');
}

handle.addEventListener('pointerup', endDoorDrag);
handle.addEventListener('pointercancel', endDoorDrag);
// Keyboard: Enter/Space come through as click with no pointer drag.
handle.addEventListener('click', (event) => {
  if (event.detail === 0) showView(state.ui.historyOpen ? 'home' : 'history');
});

document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return;
  const mod = event.metaKey || event.ctrlKey;
  if (mod && event.key === ']') {
    event.preventDefault();
    showView('history');
  } else if (mod && event.key === '[') {
    event.preventDefault();
    showView('home');
  } else if (event.key === 'Escape' && state.ui.historyOpen && !openDialog()) {
    showView('home');
  }
});

$('#others-link').addEventListener('click', () => showView('history'));

/* ---------- boot ---------- */

(async function boot() {
  document.body.dataset.platform = window.api.platform || 'unknown';
  if (window.api.platform !== 'darwin') $('#paste-key').textContent = 'Ctrl V';
  if (window.api.platform !== 'darwin') {
    $('#verify-field').hidden = true;
  }

  try {
    const snapshot = await window.api.getState();
    $('#app-version').textContent = snapshot.version || '';
    if (snapshot.update) applyUpdateStatus(snapshot.update);
    state.settings = snapshot.settings;
    state.history = snapshot.history || [];
    state.engine = snapshot.engine || state.engine;
    if (snapshot.status) setEngine(snapshot.status);
    fillSettingsForm();
    render();
  } catch (err) {
    showError(err.message);
  }
})();
