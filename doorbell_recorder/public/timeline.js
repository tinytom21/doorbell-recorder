// Timeline view: scroll back and forth through the days, like the Ring app.
// Snapshots fill the quiet times; doorbell presses and motion show as coloured
// blocks that play their video when you stop on them.

const HOUR = 3_600_000;
/** Quiet time: pixels per hour. */
const PX_PER_HOUR = 120;
/** Every event gets at least this much room, however short, so it can be seen and tapped. */
const MIN_EVENT_PX = 96;
/** How far from a picture the timeline still shows it. */
const NEAR_MS = 2 * HOUR;
/** Snapshot slideshow speed when playing through a quiet time. */
const SLIDE_MS = 700;

const fmtHour = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtShortDay = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function isoDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** When the event's video starts (the first full picture), in ms. */
export const videoStart = (ev) => ev.eventAt + (ev.startDelay || 0) * 1000;

/** When the event ends on the timeline. */
export function eventEnd(ev, now = Date.now()) {
  if (ev.status === 'recording' || ev.status === 'processing') return Math.max(now, ev.eventAt + 1000);
  if (ev.duration) return videoStart(ev) + ev.duration * 1000;
  return ev.eventAt + 30_000;
}

/**
 * Maps time to position: quiet time at a steady scale, and each event widened
 * to at least MIN_EVENT_PX. Built from (time, x) anchor points.
 * @param {number} start
 * @param {number} end
 * @param {{ start: number, end: number }[]} spans  In time order, not overlapping.
 */
export function buildScale(start, end, spans) {
  const k = PX_PER_HOUR / HOUR;
  const ts = [start];
  const xs = [0];
  let t = start;
  let x = 0;
  for (const s of spans) {
    const a = Math.max(s.start, t);
    const b = Math.max(s.end, a + 1);
    x += (a - t) * k;
    ts.push(a);
    xs.push(x);
    x += Math.max((b - a) * k, MIN_EVENT_PX);
    ts.push(b);
    xs.push(x);
    t = b;
  }
  x += Math.max(0, end - t) * k;
  ts.push(Math.max(end, t + 1));
  xs.push(x);
  const find = (arr, v) => {
    let lo = 0;
    let hi = arr.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] <= v) lo = mid;
      else hi = mid;
    }
    return lo;
  };
  return {
    width: x,
    start,
    end: ts[ts.length - 1],
    xOf(time) {
      if (time <= ts[0]) return 0;
      if (time >= ts[ts.length - 1]) return x;
      const i = find(ts, time);
      const span = ts[i + 1] - ts[i];
      return span > 0 ? xs[i] + ((time - ts[i]) / span) * (xs[i + 1] - xs[i]) : xs[i];
    },
    tOf(pos) {
      if (pos <= 0) return ts[0];
      if (pos >= x) return ts[ts.length - 1];
      const i = find(xs, pos);
      const w = xs[i + 1] - xs[i];
      return w > 0 ? ts[i] + ((pos - xs[i]) / w) * (ts[i + 1] - ts[i]) : ts[i];
    },
  };
}

/**
 * Lays events out as non-overlapping spans: an event that starts before the
 * one before it ends is moved along (it's very rare: one clip covers a burst).
 */
export function eventSpans(events, now = Date.now()) {
  const spans = [];
  let last = -Infinity;
  for (const ev of [...events].sort((a, b) => a.eventAt - b.eventAt)) {
    const start = Math.max(ev.eventAt, last + 1);
    const end = Math.max(eventEnd(ev, now), start + 1000);
    spans.push({ ev, start, end });
    last = end;
  }
  return spans;
}

export class Timeline {
  /**
   * @param {HTMLElement} el
   * @param {{
   *   api: (path: string, opts?: any) => Promise<any>,
   *   icon: (name: string, cls?: string) => string,
   *   esc: (s: unknown) => string,
   *   dayLabel: (ms: number) => string,
   *   fmtTimeSec: Intl.DateTimeFormat,
   *   label: (ev: any) => string,
   *   toast: (text: string) => void,
   *   openViewer: (id: string) => void,
   * }} h
   */
  constructor(el, h) {
    this.el = el;
    this.h = h;
    /** @type {Map<string, any>} */
    this.events = new Map();
    /** @type {{ at: number, url: string, cameraId: number }[]} */
    this.snaps = [];
    this.loaded = false;
    this.loading = false;
    this.visible = false;
    /** The time under the playhead. */
    this.t = Date.now();
    /** Sitting at the latest moment: stay there as time goes on. */
    this.followLive = true;
    this.playing = false;
    /** @type {any} The event under the playhead, if any. */
    this.current = null;
    this.muted = true;
    this.picUrl = '';
    this.spans = [];
    this.scale = buildScale(Date.now() - HOUR, Date.now(), []);
    this.pad = 0;
    this.settleTimer = undefined;
    this.slideTimer = undefined;
    this.layoutQueued = false;
    this.skeleton();
    setInterval(() => {
      if (this.visible && this.loaded) this.queueLayout();
    }, 60_000);
  }

  skeleton() {
    const { icon } = this.h;
    this.el.innerHTML = `
      <div class="tl-picture">
        <img class="tl-img" alt="" hidden>
        <video class="tl-video" playsinline muted preload="auto" hidden></video>
        <div class="tl-empty" hidden></div>
        <span class="tl-badge" hidden></span>
        <button type="button" class="tl-sound" data-act="sound" aria-label="Sound on" hidden>${icon('soundOff')}</button>
      </div>
      <div class="tl-when" aria-live="polite"><b></b> <span></span></div>
      <div class="tl-track-wrap">
        <div class="tl-track" tabindex="0" aria-label="Timeline. Scroll sideways to go back in time."><div class="tl-content"></div></div>
        <div class="tl-playhead" aria-hidden="true"></div>
      </div>
      <div class="tl-controls">
        <label class="tl-btn tl-cal" aria-label="Pick a day">${icon('calendar')}<input type="date" class="tl-date" tabindex="-1"></label>
        <button type="button" class="tl-btn" data-act="prev" aria-label="Previous event">${icon('skipPrev')}</button>
        <button type="button" class="tl-btn tl-play" data-act="play" aria-label="Play">${icon('play')}</button>
        <button type="button" class="tl-btn" data-act="next" aria-label="Next event">${icon('skipNext')}</button>
        <button type="button" class="tl-btn tl-now" data-act="now" aria-label="Latest">Latest</button>
      </div>
      <div class="tl-detail"></div>`;
    const q = (s) => this.el.querySelector(s);
    this.img = q('.tl-img');
    this.video = q('.tl-video');
    this.emptyEl = q('.tl-empty');
    this.badge = q('.tl-badge');
    this.soundBtn = q('.tl-sound');
    this.whenDay = q('.tl-when b');
    this.whenTime = q('.tl-when span');
    this.track = q('.tl-track');
    this.content = q('.tl-content');
    this.playBtn = q('.tl-play');
    this.dateInput = q('.tl-date');
    this.detail = q('.tl-detail');

    this.track.addEventListener('scroll', () => this.onScroll(), { passive: true });
    for (const type of ['pointerdown', 'touchstart', 'wheel', 'keydown']) {
      this.track.addEventListener(type, () => this.userTook(), { passive: true });
    }
    // Mouse: wheel scrolls sideways, and the timeline can be dragged.
    this.track.addEventListener(
      'wheel',
      (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          this.track.scrollLeft += e.deltaY;
          e.preventDefault();
        }
      },
      { passive: false },
    );
    let drag = null;
    this.track.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse') return;
      drag = { x: e.clientX, left: this.track.scrollLeft, moved: false };
    });
    window.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) > 3) drag.moved = true;
      this.track.scrollLeft = drag.left - dx;
    });
    window.addEventListener('pointerup', () => {
      if (drag?.moved) this.suppressClick = true;
      drag = null;
    });
    this.track.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        this.track.scrollLeft += (e.key === 'ArrowLeft' ? -1 : 1) * (PX_PER_HOUR / 4);
        e.preventDefault();
      }
    });

    this.el.addEventListener('click', (e) => {
      const target = /** @type {HTMLElement} */ (e.target);
      const pill = target.closest('.tl-event');
      if (pill) {
        if (this.suppressClick) {
          this.suppressClick = false;
          return;
        }
        const ev = this.events.get(pill.dataset.id);
        if (ev) {
          this.goTo(videoStart(ev) + 1);
          this.play();
        }
        return;
      }
      const btn = target.closest('button');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'play') this.playing ? this.pause() : this.play();
      else if (act === 'prev' || act === 'next') this.skip(act === 'next' ? 1 : -1);
      else if (act === 'now') this.goLatest();
      else if (act === 'sound') this.toggleSound();
      else if (act === 'open' && btn.dataset.id) {
        this.pause();
        this.h.openViewer(btn.dataset.id);
      }
    });
    this.el.querySelector('.tl-cal').addEventListener('click', (e) => {
      // Open the date picker where the browser lets us.
      if (typeof this.dateInput.showPicker === 'function') {
        e.preventDefault();
        try {
          this.dateInput.showPicker();
        } catch {
          this.dateInput.focus();
        }
      }
    });
    this.dateInput.addEventListener('change', () => this.goToDay(this.dateInput.value));

    this.video.addEventListener('timeupdate', () => this.onVideoTime());
    this.video.addEventListener('ended', () => this.onVideoEnded());
    this.video.addEventListener('pause', () => {
      if (this.playing && !this.video.ended && this.current && !this.switching) this.pause();
    });
    window.addEventListener('resize', () => this.visible && this.queueLayout());
  }

  /* ---------- Data ---------- */

  async show() {
    this.visible = true;
    if (!this.loaded && !this.loading) await this.load();
    else this.layout();
  }

  hide() {
    this.visible = false;
    this.pause();
  }

  /** Fetches everything again, staying where the playhead is. */
  reload() {
    if (!this.visible || this.loading || this.playing) return;
    this.load(!this.loaded || this.followLive);
  }

  async load(toLatest = true) {
    this.loading = true;
    try {
      const data = await this.h.api('api/timeline');
      this.events = new Map(data.events.map((e) => [e.id, e]));
      this.snaps = data.snapshots;
      this.snapshotMinutes = data.snapshotMinutes;
      this.loaded = true;
      this.layout();
      if (toLatest) this.goLatest();
    } catch (e) {
      if (!e.needPin) this.h.toast(e.message);
    } finally {
      this.loading = false;
    }
  }

  upsertEvent(ev) {
    if (!this.loaded) return;
    this.events.set(ev.id, ev);
    this.queueLayout();
  }

  removeEvent(id) {
    if (!this.loaded) return;
    this.events.delete(id);
    this.queueLayout();
  }

  addSnapshot(s) {
    if (!this.loaded || this.snaps.some((x) => x.url === s.url)) return;
    let i = this.snaps.length;
    while (i > 0 && this.snaps[i - 1].at > s.at) i--;
    this.snaps.splice(i, 0, s);
    this.queueLayout();
  }

  /* ---------- Layout ---------- */

  queueLayout() {
    if (this.layoutQueued) return;
    this.layoutQueued = true;
    requestAnimationFrame(() => {
      this.layoutQueued = false;
      if (this.visible) this.layout();
    });
  }

  layout() {
    const { esc, icon, label } = this.h;
    const now = Date.now();
    const events = [...this.events.values()];
    this.spans = eventSpans(events, now);
    const earliest = Math.min(now - 24 * HOUR, this.spans[0]?.start ?? Infinity, this.snaps[0]?.at ?? Infinity);
    const start = startOfDay(earliest);
    const end = Math.max(now, this.spans.length ? this.spans[this.spans.length - 1].end : 0);
    this.scale = buildScale(start, end, this.spans);
    const s = this.scale;
    this.pad = Math.round(this.track.clientWidth / 2);
    const parts = [];
    for (let hr = Math.ceil(start / HOUR) * HOUR; hr <= end; hr += HOUR) {
      const d = new Date(hr);
      // Hours on the local clock (whole hours in the UK; skip any that don't line up).
      if (d.getMinutes() !== 0) continue;
      const midnight = d.getHours() === 0;
      const x = this.pad + s.xOf(hr);
      parts.push(
        `<span class="tl-tick${midnight ? ' day' : ''}" style="left:${x.toFixed(1)}px"><i></i><em>${esc(midnight ? fmtShortDay.format(d) : fmtHour.format(d))}</em></span>`,
      );
    }
    for (const snap of this.snaps) {
      if (snap.at < start) continue;
      parts.push(`<span class="tl-snap" style="left:${(this.pad + s.xOf(snap.at)).toFixed(1)}px"></span>`);
    }
    for (const span of this.spans) {
      const ev = span.ev;
      const x0 = this.pad + s.xOf(span.start);
      const x1 = this.pad + s.xOf(span.end);
      const busy = ev.status === 'recording' || ev.status === 'processing';
      const cls = `tl-event ${ev.kind}${ev.status === 'failed' ? ' failed' : ''}${busy ? ' busy' : ''}`;
      const text = busy ? 'Recording' : ev.kind === 'ding' ? 'Doorbell' : 'Motion';
      parts.push(
        `<button type="button" class="${cls}" data-id="${esc(ev.id)}" style="left:${x0.toFixed(1)}px;width:${Math.max(8, x1 - x0 - 2).toFixed(1)}px" aria-label="${esc(label(ev))}, ${esc(this.h.fmtTimeSec.format(new Date(ev.eventAt)))}">${icon(ev.kind === 'ding' ? 'bell' : 'walk')}<span>${text}</span></button>`,
      );
    }
    this.content.style.width = `${Math.ceil(s.width + this.pad * 2)}px`;
    this.content.innerHTML = parts.join('');
    this.dateInput.min = isoDay(start);
    this.dateInput.max = isoDay(now);
    if (this.followLive && !this.playing) this.setScroll(s.width);
    else this.setScroll(s.xOf(this.t));
    this.showAt(this.t, false);
  }

  setScroll(x) {
    this.track.scrollLeft = x;
    // Read back: the browser may round, or clamp at the ends.
    this.lastScroll = this.track.scrollLeft;
  }

  /* ---------- Scrubbing ---------- */

  userTook() {
    if (this.playing) this.pause();
  }

  onScroll() {
    const left = this.track.scrollLeft;
    if (this.playing || Math.abs(left - (this.lastScroll ?? -1)) < 0.5) return;
    this.lastScroll = left;
    const max = this.track.scrollWidth - this.track.clientWidth;
    this.followLive = left >= max - 4;
    this.t = this.followLive ? this.scale.end : this.scale.tOf(left);
    this.showAt(this.t, false);
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.settled(), 260);
  }

  /** The timeline has stopped moving: on an event with video, play it, as Ring does. */
  settled() {
    if (this.playing || !this.visible) return;
    const ev = this.eventAt(this.t);
    if (ev && ev.videoUrl) this.play();
  }

  /** The event whose block is under time t. */
  eventAt(t) {
    for (const span of this.spans) {
      if (span.start > t) break;
      if (t <= span.end) return span.ev;
    }
    return null;
  }

  /** The nearest picture to time t: a snapshot or an event's thumbnail. */
  pictureNear(t) {
    let best = null;
    let bestGap = NEAR_MS;
    // Snapshots are in time order: look either side of t.
    let lo = 0;
    let hi = this.snaps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.snaps[mid].at < t) lo = mid + 1;
      else hi = mid;
    }
    for (const i of [lo - 1, lo]) {
      const s = this.snaps[i];
      if (s && Math.abs(s.at - t) < bestGap) {
        best = { url: s.url, at: s.at, ev: null };
        bestGap = Math.abs(s.at - t);
      }
    }
    for (const span of this.spans) {
      const ev = span.ev;
      if (!ev.thumbUrl) continue;
      const gap = t < span.start ? span.start - t : t - span.end;
      if (gap > 0 && gap < bestGap) {
        best = { url: ev.thumbUrl, at: videoStart(ev), ev };
        bestGap = gap;
      }
    }
    return best;
  }

  /** Shows what's at time t: the event's picture, or the nearest snapshot. */
  showAt(t, fromVideo) {
    const { esc, label, dayLabel, fmtTimeSec, icon } = this.h;
    this.whenDay.textContent = this.followLive && !this.playing ? 'Latest' : dayLabel(t);
    this.whenTime.textContent = this.followLive && !this.playing ? '' : fmtTimeSec.format(new Date(t));
    const ev = this.eventAt(t);
    const changed = ev !== this.current;
    this.current = ev;
    if (ev) {
      if (!fromVideo) {
        this.showVideo(false);
        if (ev.thumbUrl) this.setPicture(ev.thumbUrl);
        else this.setEmpty(ev.status === 'failed' ? ev.error || 'No video was saved for this event.' : 'Recording now…');
      }
      this.setBadge(label(ev), ev.kind);
    } else {
      this.showVideo(false);
      const pic = this.pictureNear(t);
      if (pic) {
        this.setPicture(pic.url);
        const at = this.h.fmtTimeSec.format(new Date(pic.at)).replace(/:\d\d(?=\D*$)/, '');
        this.setBadge(pic.ev ? `${label(pic.ev)} · ${at}` : `Snapshot · ${at}`, pic.ev ? pic.ev.kind : 'snap');
      } else {
        const none = this.snaps.length || this.events.size
          ? 'No picture near this time.'
          : this.snapshotMinutes
            ? 'Pictures will appear here as they’re taken, and videos when someone comes to the door.'
            : 'Videos will appear here when someone comes to the door.';
        this.setEmpty(none);
        this.badge.hidden = true;
      }
    }
    if (changed) {
      this.detail.innerHTML = ev
        ? `<span class="kind ${ev.kind}">${icon(ev.kind === 'ding' ? 'bell' : 'walk')}${esc(label(ev))}</span>
           <span class="sub">${esc(fmtTimeSec.format(new Date(ev.eventAt)))}${ev.duration ? ` · ${Math.round(ev.duration)} s` : ''}</span>
           <button type="button" class="tl-open" data-act="open" data-id="${esc(ev.id)}">Keep, share or delete</button>`
        : '';
    }
  }

  setPicture(url) {
    this.emptyEl.hidden = true;
    if (url === this.picUrl) {
      this.img.hidden = false;
      return;
    }
    this.picUrl = url;
    // Swap once loaded, so scrubbing doesn't flash blank.
    const loader = new Image();
    loader.onload = () => {
      if (this.picUrl !== url) return;
      this.img.src = url;
      this.img.hidden = !this.video.hidden;
    };
    loader.onerror = () => {
      if (this.picUrl === url) this.setEmpty('This picture has been deleted.');
    };
    loader.src = url;
    if (this.img.hidden && this.video.hidden && this.img.src) this.img.hidden = false;
  }

  setEmpty(text) {
    this.picUrl = '';
    this.img.hidden = true;
    this.emptyEl.hidden = false;
    this.emptyEl.textContent = text;
  }

  setBadge(text, kind) {
    this.badge.hidden = false;
    this.badge.className = `tl-badge ${kind}`;
    this.badge.textContent = text;
  }

  showVideo(on) {
    this.video.hidden = !on;
    this.soundBtn.hidden = !on;
    if (on) {
      this.img.hidden = true;
      this.emptyEl.hidden = true;
    } else if (!this.video.paused) {
      this.switching = true;
      this.video.pause();
      this.switching = false;
    }
  }

  /* ---------- Moving ---------- */

  goTo(t) {
    this.pause();
    this.followLive = false;
    this.t = Math.min(Math.max(t, this.scale.start), this.scale.end);
    this.setScroll(this.scale.xOf(this.t));
    this.showAt(this.t, false);
  }

  goLatest() {
    this.pause();
    this.followLive = true;
    this.t = this.scale.end;
    this.setScroll(this.scale.width);
    this.showAt(this.t, false);
  }

  goToDay(iso) {
    if (!iso) return;
    const [y, m, d] = iso.split('-').map(Number);
    const from = new Date(y, m - 1, d).getTime();
    const to = from + 24 * HOUR;
    const inDay = this.spans.filter((s) => s.start >= from && s.start < to);
    if (inDay.length) this.goTo(videoStart(inDay[inDay.length - 1].ev) + 1);
    else this.goTo(from + 12 * HOUR);
  }

  /** Previous or next event from where the playhead is. */
  skip(dir) {
    const cur = this.eventAt(this.t);
    let target = null;
    if (dir > 0) target = this.spans.find((s) => s.start > this.t && s.ev !== cur);
    else {
      for (let i = this.spans.length - 1; i >= 0; i--) {
        const s = this.spans[i];
        if (s.end < this.t && s.ev !== cur) {
          target = s;
          break;
        }
      }
    }
    if (!target) {
      this.h.toast(dir > 0 ? 'No later events' : 'No earlier events');
      return;
    }
    this.goTo(videoStart(target.ev) + 1);
    if (target.ev.videoUrl) this.play();
  }

  /* ---------- Playing ---------- */

  play() {
    if (this.followLive) {
      this.h.toast('Scroll back to see earlier pictures and videos');
      return;
    }
    this.playing = true;
    this.playBtn.innerHTML = this.h.icon('pause');
    this.playBtn.setAttribute('aria-label', 'Pause');
    this.step();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    clearTimeout(this.slideTimer);
    this.playBtn.innerHTML = this.h.icon('play');
    this.playBtn.setAttribute('aria-label', 'Play');
    if (!this.video.paused) {
      this.switching = true;
      this.video.pause();
      this.switching = false;
    }
    this.lastScroll = this.track.scrollLeft;
  }

  /** Plays what's at the playhead: the event's video, or a slideshow of snapshots up to the next event. */
  step() {
    if (!this.playing) return;
    const ev = this.eventAt(this.t);
    if (ev && ev.videoUrl) {
      this.playVideo(ev);
      return;
    }
    if (ev) {
      // An event with no video: move past it.
      this.moveTo(this.spans.find((s) => s.ev === ev).end + 1);
      this.slideTimer = setTimeout(() => this.step(), SLIDE_MS);
      return;
    }
    const nextSnap = this.snaps.find((s) => s.at > this.t + 1000);
    const nextSpan = this.spans.find((s) => s.start > this.t);
    const candidates = [nextSnap?.at, nextSpan ? videoStart(nextSpan.ev) + 1 : undefined].filter((x) => x !== undefined);
    if (!candidates.length) {
      this.pause();
      this.goLatest();
      return;
    }
    this.slideTimer = setTimeout(() => {
      if (!this.playing) return;
      this.moveTo(Math.min(...candidates));
      this.step();
    }, SLIDE_MS);
  }

  /** Moves the playhead while playing. */
  moveTo(t) {
    this.t = t;
    this.setScroll(this.scale.xOf(t));
    this.showAt(t, true);
  }

  playVideo(ev) {
    const v = this.video;
    const offset = Math.max(0, (this.t - videoStart(ev)) / 1000);
    const start = () => {
      if (!this.playing) return;
      if (Number.isFinite(v.duration) && offset >= v.duration - 0.3) {
        this.onVideoEnded();
        return;
      }
      if (Math.abs(v.currentTime - offset) > 0.5) v.currentTime = offset;
      this.showVideo(true);
      v.muted = this.muted;
      v.play().catch(() => {
        // Not allowed to play with sound until the page has been tapped.
        v.muted = true;
        this.muted = true;
        this.updateSound();
        v.play().catch(() => this.pause());
      });
    };
    if (v.dataset.id !== ev.id) {
      v.dataset.id = ev.id;
      v.src = ev.videoUrl;
      if (ev.thumbUrl) v.poster = ev.thumbUrl;
      v.addEventListener('loadedmetadata', start, { once: true });
      v.load();
    } else {
      start();
    }
    this.updateSound();
  }

  onVideoTime() {
    if (!this.playing || this.video.hidden) return;
    const ev = this.events.get(this.video.dataset.id);
    if (!ev) return;
    this.moveTo(videoStart(ev) + this.video.currentTime * 1000);
  }

  onVideoEnded() {
    if (!this.playing) return;
    const ev = this.events.get(this.video.dataset.id);
    const span = ev && this.spans.find((s) => s.ev === ev);
    this.showVideo(false);
    if (span) this.moveTo(span.end + 1);
    this.step();
  }

  toggleSound() {
    this.muted = !this.muted;
    this.video.muted = this.muted;
    this.updateSound();
  }

  updateSound() {
    this.soundBtn.innerHTML = this.h.icon(this.muted ? 'soundOff' : 'soundOn');
    this.soundBtn.setAttribute('aria-label', this.muted ? 'Sound on' : 'Sound off');
  }
}
