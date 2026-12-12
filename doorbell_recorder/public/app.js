// Doorbell history page. Plain JavaScript, no build step.
// All URLs are relative so the page also works inside Home Assistant's sidebar.

import { Timeline } from './timeline.js';

const ICONS = {
  bell: 'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.89 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z',
  walk: 'M13.5 5.5c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zM9.8 8.9L7 23h2.1l1.8-8 2.1 2v6h2v-7.5l-2.1-2 .6-3C14.8 12 16.8 13 19 13v-2c-1.9 0-3.5-1-4.3-2.4l-1-1.6c-.4-.6-1-1-1.7-1-.3 0-.5.1-.8.1L6 8.3V13h2V9.6l1.8-.7',
  star: 'M22 9.24l-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z',
  starOn: 'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
  share: 'M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z',
  download: 'M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z',
  trash: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
  gear: 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z',
  back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
  left: 'M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z',
  right: 'M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z',
  noVideo: 'M21 6.5l-4 4V7c0-.55-.45-1-1-1H9.82L21 17.18V6.5zM3.27 2L2 3.27 4.73 6H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.21 0 .39-.08.54-.18L19.73 21 21 19.73 3.27 2z',
  warn: 'M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z',
  calendar: 'M19 4h-1V2h-2v2H8V2H6v2H5c-1.11 0-1.99.9-1.99 2L3 20a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 16H5V10h14v10zM9 14H7v-2h2v2zm4 0h-2v-2h2v2zm4 0h-2v-2h2v2zm-8 4H7v-2h2v2zm4 0h-2v-2h2v2zm4 0h-2v-2h2v2z',
  play: 'M8 5v14l11-7z',
  pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
  skipPrev: 'M6 6h2v12H6zm3.5 6l8.5 6V6z',
  skipNext: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
  soundOn: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
  soundOff: 'M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z',
};
const icon = (name, cls = 'i') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const $ = (sel) => document.querySelector(sel);

const fmtTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtTimeSec = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const fmtDay = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
const fmtDayYear = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (dayKey(ts) === dayKey(today.getTime())) return 'Today';
  if (dayKey(ts) === dayKey(yesterday.getTime())) return 'Yesterday';
  return (d.getFullYear() === today.getFullYear() ? fmtDay : fmtDayYear).format(d);
}
function clock(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '';
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function sizeText(bytes) {
  if (!bytes) return '0 MB';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}
function label(ev) {
  if (ev.kind === 'ding') {
    return ev.markers.length > 1 && ev.markers[0].kind === 'motion' ? 'Motion, then doorbell' : 'Doorbell pressed';
  }
  const n = ev.markers.length;
  return n > 1 ? `Motion ×${n}` : 'Motion';
}

async function api(path, options = {}) {
  const init = { ...options, headers: { ...(options.headers || {}) } };
  if (options.json !== undefined) {
    init.method = init.method || 'POST';
    init.body = JSON.stringify(options.json);
    init.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, init);
  let body = null;
  try {
    body = await res.json();
  } catch {
    // no body
  }
  if (res.status === 401 && body?.needPin) {
    showPin();
    throw Object.assign(new Error(body.error), { needPin: true });
  }
  if (!res.ok) throw new Error(body?.error || `Request failed (${res.status})`);
  return body;
}

let toastTimer;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

/* ---------------- State ---------------- */

const state = {
  filter: 'all',
  events: new Map(),
  more: true,
  loading: false,
  status: null,
  viewerId: null,
  viewerPushed: false,
  view: localStorage.getItem('doorbell-view') === 'list' ? 'list' : 'timeline',
};
/** @type {EventSource | undefined} Live updates from the recorder. */
let source;

function matchesFilter(ev) {
  if (state.filter === 'starred') return ev.starred;
  if (state.filter === 'ding' || state.filter === 'motion') return ev.kind === state.filter;
  return true;
}
function sortedEvents() {
  return [...state.events.values()].filter(matchesFilter).sort((a, b) => b.eventAt - a.eventAt);
}

async function loadMore() {
  if (state.loading || !state.more) return;
  state.loading = true;
  renderList();
  try {
    const list = sortedEvents();
    const before = list.length ? list[list.length - 1].eventAt : '';
    const data = await api(`api/events?kind=${state.filter}&limit=40&before=${before}`);
    for (const ev of data.events) state.events.set(ev.id, ev);
    state.more = data.more;
  } catch (e) {
    if (!e.needPin) toast(e.message);
  } finally {
    state.loading = false;
    renderList();
  }
}

function setFilter(filter) {
  if (filter === state.filter) return;
  state.filter = filter;
  state.more = true;
  for (const b of document.querySelectorAll('.chip')) b.setAttribute('aria-pressed', String(b.dataset.filter === filter));
  window.scrollTo({ top: 0 });
  renderList();
  loadMore();
}

/* ---------------- Status / header ---------------- */

function renderStatus() {
  const s = state.status;
  if (!s) return;
  const ring = s.ring;
  const cams = ring.cameras || [];
  $('#title').textContent = cams.length === 1 ? cams[0].name : 'Doorbell';
  document.title = cams.length === 1 ? `${cams[0].name} · Doorbell` : 'Doorbell';

  const line = $('#statusLine');
  line.className = 'status-line';
  let text;
  const recording = cams.some((c) => c.recording);
  if (ring.state === 'connected') {
    if (recording) {
      line.classList.add('rec');
      text = 'Recording now';
    } else {
      line.classList.add('ok');
      text = 'Ready';
    }
    const cam = cams[0];
    if (cam && cam.battery != null) text += ` · Battery ${cam.battery}%`;
    if (cam && cam.offline) {
      line.className = 'status-line bad';
      text = 'Doorbell is offline';
    }
  } else if (ring.state === 'connecting') {
    line.classList.add('busy');
    text = 'Connecting to Ring…';
  } else if (ring.state === 'needs-login') {
    line.classList.add('bad');
    text = 'Not signed in to Ring';
  } else {
    line.classList.add('bad');
    text = 'Not connected, retrying';
  }
  line.querySelector('.status-text').textContent = text;

  const banners = [];
  if (s.demo) {
    banners.push(`<div class="banner demo"><span class="grow"><b>Demo mode.</b> This is a simulated doorbell, not Ring.</span>
      <button type="button" data-demo="ding">Ring the bell</button><button type="button" data-demo="motion">Motion</button></div>`);
  }
  for (const c of cams) {
    if (c.warning) banners.push(`<div class="banner">${icon('warn')}<span>${esc(c.warning)}</span></div>`);
    if (c.liveViewDisabled) {
      banners.push(`<div class="banner">${icon('warn')}<span>Live view is turned off for ${esc(c.name)} by a Ring mode setting, so nothing can be recorded. Turn it on in the Ring app.</span></div>`);
    }
  }
  if (ring.state === 'error' && ring.message) banners.push(`<div class="banner">${icon('warn')}<span>${esc(ring.message)}</span></div>`);
  $('#banners').innerHTML = banners.join('');

  const login = $('#login');
  const wasHidden = login.hidden;
  login.hidden = ring.state !== 'needs-login';
  // Only draw the form when it first appears, so typing isn't wiped by status updates.
  if (ring.state === 'needs-login' && (wasHidden || !login.innerHTML)) renderLogin();
  if (!$('#sheet').hidden) renderSheet();
}

/* ---------------- List ---------------- */

function rowHtml(ev) {
  let thumb;
  if (ev.status === 'recording' || ev.status === 'processing') {
    thumb = `<span class="live"><span class="dot"></span>${ev.status === 'recording' ? 'Recording' : 'Saving'}</span>`;
  } else if (ev.thumbUrl) {
    thumb = `<img src="${esc(ev.thumbUrl)}" alt="" loading="lazy" decoding="async">${ev.duration ? `<span class="len">${clock(ev.duration)}</span>` : ''}`;
  } else {
    thumb = icon('noVideo');
  }
  const time = fmtTime.format(new Date(ev.eventAt));
  let sub = esc(time);
  let subClass = 'sub';
  if (ev.status === 'failed') {
    sub += ' · No video';
    subClass = 'sub err';
  } else if (state.status && (state.status.ring.cameras || []).length > 1) {
    sub += ` · ${esc(ev.cameraName)}`;
  }
  return `<button type="button" class="row" data-id="${esc(ev.id)}">
    <span class="thumb">${thumb}</span>
    <span class="row-text">
      <span class="kind ${ev.kind}">${icon(ev.kind === 'ding' ? 'bell' : 'walk')}${esc(label(ev))}</span>
      <div class="${subClass}">${sub}</div>
    </span>
    ${ev.starred ? `<span class="star-mark" aria-label="Kept">${icon('starOn')}</span>` : ''}
  </button>`;
}

function renderList() {
  const list = sortedEvents();
  const main = $('#list');
  if (!list.length) {
    if (state.loading) {
      main.innerHTML = '<div class="more-row">Loading…</div>';
      return;
    }
    const msgs = {
      all: ['No visitors yet', 'Doorbell presses and motion will show up here, with video.'],
      ding: ['No doorbell presses yet', 'When someone rings the bell, the video will be here.'],
      motion: ['No motion yet', 'Motion at the door will show up here.'],
      starred: ['Nothing kept yet', 'Open a video and tap Keep to stop it being deleted automatically.'],
    };
    const [h, p] = msgs[state.filter];
    main.innerHTML = `<div class="empty"><h2>${h}</h2><p>${p}</p></div>`;
    return;
  }
  const groups = [];
  for (const ev of list) {
    const key = dayKey(ev.eventAt);
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) {
      g = { key, label: dayLabel(ev.eventAt), items: [] };
      groups.push(g);
    }
    g.items.push(ev);
  }
  const html = groups
    .map((g) => {
      const n = g.items.length;
      return `<section class="day"><div class="day-head"><h2>${esc(g.label)}</h2><span>${n} ${n === 1 ? 'event' : 'events'}</span></div>
        <div class="day-card">${g.items.map(rowHtml).join('')}</div></section>`;
    })
    .join('');
  const tail = state.loading ? '<div class="more-row">Loading…</div>' : state.more ? '' : '<div class="more-row">That’s everything saved.</div>';
  main.innerHTML = html + tail;
}

/* ---------------- Viewer ---------------- */

/** An event from the list or the timeline (which holds every event, not just the pages loaded). */
function findEvent(id) {
  return state.events.get(id) || timeline.events.get(id);
}
/** The events the viewer's Newer/Older buttons step through. */
function viewerList() {
  if (state.view === 'timeline') return [...timeline.events.values()].sort((a, b) => b.eventAt - a.eventAt);
  return sortedEvents();
}

function neighbours(id) {
  const list = viewerList();
  const i = list.findIndex((e) => e.id === id);
  return { newer: i > 0 ? list[i - 1] : null, older: i >= 0 && i < list.length - 1 ? list[i + 1] : null };
}

function openViewer(id, push = true) {
  const ev = findEvent(id);
  if (!ev) return;
  state.viewerId = id;
  if (push) {
    history.pushState({ viewer: id }, '', `#e=${id}`);
    state.viewerPushed = true;
  } else {
    history.replaceState({ viewer: id }, '', `#e=${id}`);
  }
  renderViewer(true);
  document.body.style.overflow = 'hidden';
}

function closeViewer(fromPop = false) {
  const v = $('#viewer');
  const video = v.querySelector('video');
  if (video) video.pause();
  v.hidden = true;
  v.innerHTML = '';
  state.viewerId = null;
  document.body.style.overflow = '';
  if (!fromPop) {
    if (state.viewerPushed) history.back();
    else history.replaceState(null, '', location.pathname + location.search);
  }
  state.viewerPushed = false;
}

const canShareFiles = () => window.isSecureContext && typeof navigator.canShare === 'function';

function renderViewer(fresh = false) {
  const ev = findEvent(state.viewerId);
  const v = $('#viewer');
  if (!ev) {
    closeViewer();
    return;
  }
  const video = v.querySelector('video');
  if (!fresh && video && video.dataset.id === ev.id && ev.videoUrl) {
    // Same video already playing: refresh the controls only.
    v.querySelector('.viewer-info').outerHTML = infoHtml(ev);
    return;
  }
  const when = `${dayLabel(ev.eventAt)}, ${fmtTime.format(new Date(ev.eventAt))}`;
  let media;
  if (ev.videoUrl && /\.mp4$/.test(ev.videoUrl)) {
    media = `<video data-id="${esc(ev.id)}" src="${esc(ev.videoUrl)}" ${ev.thumbUrl ? `poster="${esc(ev.thumbUrl)}"` : ''} controls autoplay playsinline preload="auto"></video>`;
  } else if (ev.status === 'recording' || ev.status === 'processing') {
    media = `<div class="novideo">${icon('bell')}<div>${ev.status === 'recording' ? 'Recording now…' : 'Saving the video…'}<br>It will appear here when it’s done.</div></div>`;
  } else {
    media = `<div class="novideo">${icon('noVideo')}<div>${esc(ev.error || 'No video was saved for this event.')}</div></div>`;
  }
  v.innerHTML = `
    <div class="viewer-bar">
      <button type="button" class="icon-btn" data-act="close" aria-label="Back">${icon('back')}</button>
      <div class="t"><h2 id="viewerTitle">${esc(label(ev))}</h2><p>${esc(when)}${(state.status?.ring.cameras || []).length > 1 ? ` · ${esc(ev.cameraName)}` : ''}</p></div>
    </div>
    <div class="video-wrap">${media}</div>
    ${infoHtml(ev)}`;
  v.hidden = false;
}

function infoHtml(ev) {
  const marks = ev.markers
    .map((m) => {
      const t = m.offset == null ? fmtTimeSec.format(new Date(m.at)) : m.offset <= 0 ? '0:00' : clock(m.offset);
      const name = m.kind === 'ding' ? 'Doorbell pressed' : 'Motion';
      return `<button type="button" class="mark ${m.kind}" data-seek="${Math.max(0, m.offset ?? 0)}">${icon(m.kind === 'ding' ? 'bell' : 'walk')}${t} ${name}</button>`;
    })
    .join('');
  const notes = [];
  if (ev.startDelay != null && ev.status === 'complete') {
    notes.push(`Video starts ${ev.startDelay.toFixed(1)} s after the first alert.`);
  }
  if (ev.status === 'complete' && ev.error) notes.push(esc(ev.error));
  const { newer, older } = neighbours(ev.id);
  const shareLabel = canShareFiles() ? 'Share' : 'Download';
  const busy = ev.status === 'recording' || ev.status === 'processing';
  return `<div class="viewer-info">
    <div class="marks">${marks}</div>
    ${notes.length ? `<p class="note">${notes.join(' ')}</p>` : ''}
    <div class="actions">
      <button type="button" class="action ${ev.starred ? 'on' : ''}" data-act="star" aria-pressed="${ev.starred}">${icon(ev.starred ? 'starOn' : 'star')}${ev.starred ? 'Kept' : 'Keep'}</button>
      <button type="button" class="action" data-act="share" ${ev.videoUrl ? '' : 'disabled'}>${icon(canShareFiles() ? 'share' : 'download')}${shareLabel}</button>
      <button type="button" class="action danger" data-act="delete" ${busy ? 'disabled' : ''}>${icon('trash')}Delete</button>
    </div>
    <div class="nav">
      <button type="button" data-act="newer" ${newer ? '' : 'disabled'}>${icon('left')}Newer</button>
      <button type="button" data-act="older" ${older ? '' : 'disabled'}>Older${icon('right')}</button>
    </div>
  </div>`;
}

async function toggleStar(ev) {
  try {
    const updated = await api(`api/events/${ev.id}/star`, { json: { starred: !ev.starred } });
    if (state.events.has(updated.id) || matchesFilter(updated)) state.events.set(updated.id, updated);
    timeline.upsertEvent(updated);
    renderViewer();
    renderList();
    toast(updated.starred ? 'Kept: it won’t be deleted automatically' : 'No longer kept');
  } catch (e) {
    toast(e.message);
  }
}

async function shareEvent(ev) {
  if (!ev.videoUrl) return;
  const ext = ev.videoUrl.split('.').pop();
  const d = new Date(ev.eventAt);
  const name = `${ev.cameraName} ${ev.kind === 'ding' ? 'doorbell' : 'motion'} ${d.toISOString().slice(0, 10)} ${fmtTime.format(d).replace(':', '.')}.${ext}`;
  if (canShareFiles()) {
    try {
      toast('Preparing video…');
      const blob = await (await fetch(ev.videoUrl)).blob();
      const file = new File([blob], name, { type: blob.type || 'video/mp4' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: label(ev) });
        return;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = `${ev.videoUrl}?download=1`;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function deleteEvent(ev) {
  if (!confirm('Delete this video? This can’t be undone.')) return;
  try {
    const { newer, older } = neighbours(ev.id);
    await api(`api/events/${ev.id}`, { method: 'DELETE', headers: { 'X-Requested-With': 'doorbell' } });
    state.events.delete(ev.id);
    timeline.removeEvent(ev.id);
    renderList();
    const next = older || newer;
    if (next) openViewer(next.id, false);
    else closeViewer();
    toast('Deleted');
  } catch (e) {
    toast(e.message);
  }
}

$('#viewer').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const ev = findEvent(state.viewerId);
  if (btn.dataset.seek !== undefined) {
    const video = $('#viewer video');
    if (video) {
      video.currentTime = Number(btn.dataset.seek);
      video.play().catch(() => {});
    }
    return;
  }
  const act = btn.dataset.act;
  if (act === 'close') closeViewer();
  else if (!ev) return;
  else if (act === 'star') toggleStar(ev);
  else if (act === 'share') shareEvent(ev);
  else if (act === 'delete') deleteEvent(ev);
  else if (act === 'newer' || act === 'older') {
    const n = neighbours(ev.id)[act];
    if (n) openViewer(n.id, false);
    if (act === 'older' && !neighbours(ev.id).older && state.more) loadMore();
  }
});

/* ---------------- Settings sheet ---------------- */

function renderSheet() {
  const s = state.status;
  const sheet = $('#sheet');
  if (!s) return;
  const ring = s.ring;
  const stateText = {
    connected: 'Connected',
    connecting: 'Connecting…',
    'needs-login': 'Not signed in',
    error: 'Not connected (retrying)',
  }[ring.state] || ring.state;
  const cams = (ring.cameras || [])
    .map(
      (c) => `<div class="kv"><span>${esc(c.name)}</span><span>${esc(c.model)}${c.battery != null ? ` · ${c.battery}%` : ''}${c.offline ? ' · offline' : ''}</span></div>`,
    )
    .join('');
  const st = s.storage;
  const snapBytes = st.snapshots?.bytes || 0;
  const pct = Math.min(100, Math.round(((st.bytes + snapBytes) / st.maxBytes) * 100));
  const set = s.settings;
  const cam0 = (ring.cameras || [])[0];
  let snapText = 'Off';
  if (set.snapshotMinutes) {
    snapText = set.snapshotMinutes === 60 ? 'Every hour' : `Every ${set.snapshotMinutes} min`;
    if (set.sharpSnapshots) snapText += ', sharper';
    if (cam0?.lastSnapshotAt) snapText += ` · last ${fmtTime.format(new Date(cam0.lastSnapshotAt))}`;
    else if (cam0?.snapshotError) snapText += ' · last one failed';
  }
  sheet.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Settings and status">
    <div class="grabber"></div>
    <h2>Status</h2>
    <h3>Ring</h3>
    <div class="panel">
      <div class="kv"><span>Connection</span><span>${esc(stateText)}</span></div>
      ${cams}
    </div>
    <h3>Storage</h3>
    <div class="panel">
      <div class="kv"><span>Saved videos</span><span>${st.events}${st.kept ? ` (${st.kept} kept)` : ''}</span></div>
      <div class="kv"><span>Space used</span><span>${sizeText(st.bytes + snapBytes)} of ${sizeText(st.maxBytes)}</span></div>
      ${st.snapshots?.count ? `<div class="kv"><span>Snapshots</span><span>${st.snapshots.count} (${sizeText(snapBytes)})</span></div>` : ''}
      <div class="bar"><div style="width:${pct}%"></div></div>
      <div class="kv"><span>Deleted after</span><span>${st.retentionDays} days (unless kept)</span></div>
    </div>
    <h3>Recording</h3>
    <div class="panel">
      <div class="kv"><span>Doorbell presses</span><span>${set.dingClipSeconds} s clips</span></div>
      <div class="kv"><span>Motion</span><span>${set.recordMotion ? `${set.motionClipSeconds} s clips` : 'Off'}</span></div>
      <div class="kv"><span>Sound</span><span>${set.recordAudio ? 'On' : 'Off'}</span></div>
      <div class="kv"><span>Snapshots</span><span>${snapText}</span></div>
    </div>
    ${set.snapshotMinutes && ring.state === 'connected' ? '<button type="button" class="wide-btn" data-act="snapshot">Take a snapshot now</button>' : ''}
    <p class="small">Change these in Home Assistant: Settings → Apps → Doorbell Recorder → Configuration. Version ${esc(s.version)}.</p>
    ${ring.state === 'needs-login' ? '' : '<button type="button" class="wide-btn danger" data-act="logout">Sign out of Ring</button>'}
    <button type="button" class="wide-btn" data-act="close-sheet">Done</button>
  </div>`;
}

function openSheet() {
  renderSheet();
  $('#sheet').hidden = false;
}
$('#settingsBtn').innerHTML = icon('gear');
$('#settingsBtn').addEventListener('click', openSheet);
$('#sheet').addEventListener('click', async (e) => {
  if (e.target === $('#sheet')) {
    $('#sheet').hidden = true;
    return;
  }
  const btn = e.target.closest('button');
  const act = btn?.dataset.act;
  if (act === 'close-sheet') $('#sheet').hidden = true;
  if (act === 'snapshot') {
    btn.disabled = true;
    btn.textContent = 'Taking a snapshot…';
    try {
      await api('api/snapshot', { json: {}, headers: { 'X-Requested-With': 'doorbell' } });
      toast('Snapshot saved');
      $('#sheet').hidden = true;
      setView('timeline');
      timeline.goLatest();
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
      btn.textContent = 'Take a snapshot now';
    }
  }
  if (act === 'logout') {
    if (!confirm('Sign out of Ring? Recording stops until someone signs in again.')) return;
    try {
      await api('api/logout', { json: {} });
      $('#sheet').hidden = true;
    } catch (err) {
      toast(err.message);
    }
  }
});

/* ---------------- Sign-in ---------------- */

let loginStep = 'password';
let loginPrompt = '';
function renderLogin(error = '') {
  const el = $('#login');
  if (loginStep === 'password') {
    el.innerHTML = `<form class="login-card" id="loginForm" autocomplete="on">
      <img src="icon.svg" alt="">
      <h2>Connect your Ring account</h2>
      <p>Sign in once so this recorder can save your doorbell’s videos. Your password goes straight to Ring and isn’t stored here.</p>
      <label class="field">Ring email<input name="email" type="email" autocomplete="username" required></label>
      <label class="field">Ring password<input name="password" type="password" autocomplete="current-password" required></label>
      <p class="form-error">${esc(error)}</p>
      <button class="wide-btn primary">Sign in</button>
      <p class="small">If you didn’t set this up, ask the person who did.</p>
    </form>`;
  } else {
    el.innerHTML = `<form class="login-card" id="codeForm">
      <img src="icon.svg" alt="">
      <h2>Enter your code</h2>
      <p>${esc(loginPrompt || 'Ring has sent you a verification code.')}</p>
      <label class="field">Verification code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" required></label>
      <p class="form-error">${esc(error)}</p>
      <button class="wide-btn primary">Continue</button>
      <button type="button" class="wide-btn" data-act="restart">Start again</button>
    </form>`;
  }
}
$('#login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const formEl = e.target;
  const button = formEl.querySelector('button.primary');
  const errorEl = formEl.querySelector('.form-error');
  if (!button || button.disabled) return;
  const form = new FormData(formEl);
  const idle = button.textContent;
  button.disabled = true;
  button.textContent = loginStep === 'password' ? 'Signing in…' : 'Checking…';
  errorEl.textContent = '';
  try {
    if (loginStep === 'password') {
      const r = await api('api/login', { json: { email: form.get('email'), password: form.get('password') } });
      if (r.needs2fa) {
        loginStep = 'code';
        loginPrompt = r.prompt;
        renderLogin();
        $('#login input[name=code]')?.focus();
      }
    } else {
      await api('api/login/code', { json: { code: form.get('code') } });
      loginStep = 'password';
      renderLogin();
    }
  } catch (err) {
    button.disabled = false;
    button.textContent = idle;
    errorEl.textContent = err.message;
    const retry = formEl.querySelector(loginStep === 'password' ? 'input[name=password]' : 'input[name=code]');
    if (retry) {
      if (loginStep === 'password') retry.value = '';
      retry.focus();
      retry.select?.();
    }
  }
});
$('#login').addEventListener('click', (e) => {
  if (e.target.closest('button')?.dataset.act === 'restart') {
    loginStep = 'password';
    renderLogin();
  }
});

/* ---------------- PIN ---------------- */

function showPin(error = '') {
  const el = $('#pin');
  source?.close();
  if (el.hidden || !el.innerHTML) {
    el.innerHTML = `<form class="login-card" id="pinForm">
      <img src="icon.svg" alt="">
      <h2>Enter the PIN</h2>
      <p>This page shows your doorbell’s videos, so it has a PIN. You only need to enter it once on this phone.</p>
      <label class="field">PIN<input name="pin" type="password" inputmode="numeric" autocomplete="current-password" required></label>
      <p class="form-error"></p>
      <button class="wide-btn primary">Continue</button>
      <p class="small">If you don’t know it, ask the person who set up the doorbell recorder.</p>
    </form>`;
  }
  el.hidden = false;
  if (error) el.querySelector('.form-error').textContent = error;
}
$('#pin').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const button = form.querySelector('button.primary');
  const errorEl = form.querySelector('.form-error');
  const input = form.querySelector('input[name=pin]');
  button.disabled = true;
  errorEl.textContent = '';
  try {
    const res = await fetch('api/pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: input.value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Something went wrong. Try again.');
    $('#pin').hidden = true;
    $('#pin').innerHTML = '';
    if (await sync()) openFromLink();
  } catch (err) {
    errorEl.textContent = err.message;
    input.value = '';
    input.focus();
  } finally {
    button.disabled = false;
  }
});

/* ---------------- Timeline / list ---------------- */

const timeline = new Timeline($('#timeline'), {
  api,
  icon,
  esc,
  dayLabel,
  fmtTimeSec,
  label,
  toast,
  openViewer: (id) => openViewer(id),
});

function setView(view) {
  state.view = view;
  localStorage.setItem('doorbell-view', view);
  for (const b of document.querySelectorAll('.view-tab')) b.setAttribute('aria-selected', String(b.dataset.view === view));
  const isList = view === 'list';
  $('#list').hidden = !isList;
  $('#sentinel').hidden = !isList;
  $('#filters').hidden = !isList;
  $('#timeline').hidden = isList;
  document.body.classList.toggle('timeline-view', !isList);
  if (isList) {
    timeline.hide();
    renderList();
    loadMore();
  } else {
    timeline.show();
  }
}
for (const b of document.querySelectorAll('.view-tab')) b.addEventListener('click', () => setView(b.dataset.view));

/* ---------------- Wiring ---------------- */

for (const b of document.querySelectorAll('.chip')) b.addEventListener('click', () => setFilter(b.dataset.filter));
$('#list').addEventListener('click', (e) => {
  const row = e.target.closest('.row');
  if (row) openViewer(row.dataset.id);
});
$('#banners').addEventListener('click', async (e) => {
  const kind = e.target.closest('button')?.dataset.demo;
  if (!kind) return;
  try {
    await api('api/demo/trigger', { json: { kind } });
    toast(kind === 'ding' ? 'Doorbell pressed (simulated)' : 'Motion (simulated)');
  } catch (err) {
    toast(err.message);
  }
});
window.addEventListener('popstate', () => {
  const m = /^#e=(.+)$/.exec(location.hash);
  if (m && findEvent(m[1])) openViewer(m[1], false);
  else if (state.viewerId) closeViewer(true);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('#sheet').hidden) $('#sheet').hidden = true;
    else if (state.viewerId) closeViewer();
  }
});
new IntersectionObserver((entries) => {
  if (entries.some((x) => x.isIntersecting)) loadMore();
}, { rootMargin: '600px' }).observe($('#sentinel'));

function applyEvent(ev) {
  const isNew = !state.events.has(ev.id) && !timeline.events.has(ev.id);
  state.events.set(ev.id, ev);
  timeline.upsertEvent(ev);
  renderList();
  if (state.viewerId === ev.id) renderViewer();
  if (isNew && document.visibilityState === 'visible' && ev.status === 'recording') {
    toast(ev.kind === 'ding' ? 'Someone’s at the door. Recording.' : 'Motion. Recording.');
  }
}

function connectStream() {
  source?.close();
  source = new EventSource('api/stream');
  source.addEventListener('status', (e) => {
    state.status = JSON.parse(e.data);
    renderStatus();
  });
  source.addEventListener('event', (e) => applyEvent(JSON.parse(e.data)));
  source.addEventListener('snapshot', (e) => timeline.addSnapshot(JSON.parse(e.data)));
  source.addEventListener('removed', (e) => {
    const { id } = JSON.parse(e.data);
    state.events.delete(id);
    timeline.removeEvent(id);
    renderList();
    if (state.viewerId === id) closeViewer();
  });
}

async function refresh() {
  try {
    state.status = await api('api/status');
    renderStatus();
    const data = await api(`api/events?kind=${state.filter}&limit=40`);
    for (const ev of data.events) state.events.set(ev.id, ev);
    if (!state.events.size || data.events.length < 40) state.more = data.more;
    renderList();
    return true;
  } catch (e) {
    if (!e.needPin) {
      const line = $('#statusLine');
      line.className = 'status-line bad';
      line.querySelector('.status-text').textContent = 'Can’t reach the recorder';
    }
    return false;
  }
}

/** Fetches the latest, and (re)opens the live-update stream if it isn't running. */
async function sync() {
  const ok = await refresh();
  // Catch up on anything missed while the phone was asleep.
  if (ok && state.view === 'timeline') timeline.reload();
  if (ok && (!source || source.readyState === EventSource.CLOSED)) connectStream();
  return ok;
}

/** Opens the event in a shared link (…#e=<id>). */
async function openFromLink() {
  const m = /^#e=(.+)$/.exec(location.hash);
  if (!m) return;
  if (!findEvent(m[1])) {
    try {
      const ev = await api(`api/events/${m[1]}`);
      timeline.events.set(ev.id, ev);
    } catch {
      // gone
    }
  }
  if (findEvent(m[1])) openViewer(m[1], false);
}

// Phones pause pages in the background: catch up when it comes back.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && $('#pin').hidden) sync();
});
setInterval(() => {
  if (document.visibilityState === 'visible' && $('#pin').hidden && (!source || source.readyState !== EventSource.OPEN)) sync();
}, 30_000);

(async () => {
  setView(state.view);
  if (await sync()) openFromLink();
})();
