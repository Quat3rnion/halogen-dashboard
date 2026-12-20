// The dashboard state: one SSE connection for live values, and one series
// buffer for the selected time range.

import { fetchEvents, fetchSeries } from './api';
import { mergeIntervals, TimeBuffer, type Interval } from './buffer';
import type { Amend, CacheInfo, HEvent, Info, Sample, Series, Snapshot, Totals } from './types';

export type RangeId = 'live' | '15m' | '1h' | '6h' | '24h' | '7d' | '30d';

export interface RangeDef {
  id: RangeId;
  label: string;
  /** Accessible name. */
  name: string;
  ms: number;
  /** Re-fetch interval for historical ranges, ms. */
  refresh: number;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const RANGES: RangeDef[] = [
  { id: 'live', label: 'Live 5m', name: 'Live, last 5 minutes', ms: 5 * MIN, refresh: 30_000 },
  { id: '15m', label: '15m', name: 'Last 15 minutes', ms: 15 * MIN, refresh: 5_000 },
  { id: '1h', label: '1h', name: 'Last hour', ms: HOUR, refresh: 10_000 },
  { id: '6h', label: '6h', name: 'Last 6 hours', ms: 6 * HOUR, refresh: 20_000 },
  { id: '24h', label: '24h', name: 'Last 24 hours', ms: DAY, refresh: 30_000 },
  { id: '7d', label: '7d', name: 'Last 7 days', ms: 7 * DAY, refresh: 60_000 },
  { id: '30d', label: '30d', name: 'Last 30 days', ms: 30 * DAY, refresh: 120_000 },
];

/** Window of the sparklines and of Live mode. */
const LIVE_MS = 5 * MIN;

export type Conn = 'connecting' | 'live' | 'reconnecting';

const TOTAL_KEYS: (keyof Totals)[] = [
  'requests',
  'prompt_tokens',
  'predicted_tokens',
  'cached_tokens',
  'draft_tokens',
  'draft_accepted',
  'structured_requests',
  'cache_hits',
  'cache_misses',
  'cache_evicted',
  'cache_rewrites',
  'cache_disk_hits',
  'cache_disk_cut_backs',
];

function addDelta(base: Totals, now: Totals | null, then: Totals | null): Totals {
  if (!now || !then) return base;
  const out = { ...base };
  // An older Collector does not send the newer keys. Count them as 0, not NaN.
  for (const k of TOTAL_KEYS) out[k] = (base[k] ?? 0) + Math.max(0, (now[k] ?? 0) - (then[k] ?? 0));
  return out;
}

/** Zoom window from the address (?from=&to=, ms), so a zoomed view can be bookmarked or shared. */
function readZoom(): { from: number; to: number } | null {
  const q = new URLSearchParams(location.search);
  const f = Number(q.get('from')), t = Number(q.get('to'));
  return f > 0 && t > f ? { from: f, to: t } : null;
}

function readRange(): RangeId {
  const q = new URLSearchParams(location.search).get('range');
  return RANGES.some((r) => r.id === q) ? (q as RangeId) : 'live';
}

class Dashboard {
  info = $state.raw<Info | null>(null);
  cache = $state.raw<CacheInfo | null>(null);
  latest = $state.raw<Sample | null>(null);
  /** Newest events, oldest first, from the snapshot and the stream. */
  events = $state.raw<HEvent[]>([]);
  conn = $state<Conn>('connecting');
  /** Time of the last message on the stream. */
  lastMessage = $state(0);
  range = $state<RangeId>(readRange());
  /** A zoomed window inside a historical view. null = the range's own window, ending now. */
  zoom = $state.raw<{ from: number; to: number } | null>(readZoom());
  /** Bumped when chart data changes. Charts and sparklines redraw on it. */
  version = $state(0);
  /** Bumped when the live 5-minute buffer changes. */
  liveVersion = $state(0);
  source = $state<'raw' | 'rollup'>('raw');
  rangeTotals = $state.raw<Totals | null>(null);
  loading = $state(false);
  error = $state<string | null>(null);
  /** 1 Hz clock for ages and Uptime. */
  now = $state(Date.now());

  /** Last 5 minutes from the stream. Drives sparklines and Live mode charts. */
  readonly live = new TimeBuffer();
  /** Data of a historical range. */
  readonly hist = new TimeBuffer();
  /** Events of a historical range, oldest first. */
  histEvents = $state.raw<HEvent[]>([]);

  /** Current chart x domain. */
  xFrom = 0;
  xTo = 0;
  bands: { outage: Interval[]; degraded: Interval[] } = { outage: [], degraded: [] };
  restarts: number[] = [];

  private es: EventSource | null = null;
  private everConnected = false;
  private retryMs = 1000;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private clockTimer: ReturnType<typeof setInterval> | undefined;
  private abort: AbortController | null = null;
  private liveAbort: AbortController | null = null;
  private liveLoading = false;
  private pending: Sample[] = [];
  private liveTotalsBase: Totals | null = null;
  private liveTotalsAt: Totals | null = null;
  private frame = 0;

  get rangeDef(): RangeDef {
    return RANGES.find((r) => r.id === this.range) ?? RANGES[0]!;
  }

  /** Name of what is shown: the range, or the zoomed window ("Sat 01:00-07:00"). */
  get viewName(): string {
    const z = this.zoom;
    if (!z || this.isLive) return this.rangeDef.name;
    const f = new Date(z.from), t = new Date(z.to);
    const hm = (d: Date) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    const day = (d: Date) => d.toLocaleDateString([], { weekday: 'short' });
    return f.toDateString() === t.toDateString() ? `${day(f)} ${hm(f)}-${hm(t)}` : `${day(f)} ${hm(f)} to ${day(t)} ${hm(t)}`;
  }

  get isLive(): boolean {
    return this.range === 'live';
  }

  /** Events for the event log, newest first. */
  get logEvents(): HEvent[] {
    return [...(this.isLive ? this.events : this.histEvents)].reverse();
  }

  /** Buffer that the charts draw. */
  get chartBuf(): TimeBuffer {
    return this.isLive ? this.live : this.hist;
  }

  start(): void {
    this.connect();
    this.loadLive();
    this.applyRange();
    this.clockTimer = setInterval(() => {
      this.now = Date.now();
      // The stream sends a keepalive every 15 s. Silence for longer means a dead connection.
      if (this.conn === 'live' && this.now - this.lastMessage > 20_000) this.reconnect();
    }, 1000);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  stop(): void {
    this.es?.close();
    clearTimeout(this.retryTimer);
    clearInterval(this.refreshTimer);
    clearInterval(this.clockTimer);
    document.removeEventListener('visibilitychange', this.onVisible);
  }

  setRange(id: RangeId): void {
    if (id === this.range && !this.zoom) return;
    this.range = id;
    this.zoom = null;
    this.writeUrl();
    this.applyRange();
  }

  private writeUrl(): void {
    const u = new URL(location.href);
    if (this.range === 'live') u.searchParams.delete('range');
    else u.searchParams.set('range', this.range);
    if (this.zoom) {
      u.searchParams.set('from', String(this.zoom.from));
      u.searchParams.set('to', String(this.zoom.to));
    } else {
      u.searchParams.delete('from');
      u.searchParams.delete('to');
    }
    history.replaceState(null, '', u);
  }

  /** The window the charts show now, [from, to] in ms. */
  view(): [number, number] {
    const now = Date.now();
    if (this.zoom) return [this.zoom.from, this.zoom.to];
    if (this.isLive) return [now - LIVE_MS, now];
    return [this.xFrom || now - this.rangeDef.ms, this.xTo || now];
  }

  /** Show exactly [from, to] (at least 5 minutes, never past now); every chart follows and the data is fetched again
   *  at the detail that window allows. From Live it switches to a historical view. */
  zoomTo(from: number, to: number): void {
    const now = Date.now();
    if (to > now) {
      from -= to - now;
      to = now;
    }
    if (to - from < 5 * MIN) {
      const c = (from + to) / 2;
      from = c - 2.5 * MIN;
      to = Math.min(now, c + 2.5 * MIN);
    }
    if (to - from > 365 * DAY) from = to - 365 * DAY;
    if (this.isLive) this.range = to - from > 6 * HOUR ? '24h' : '6h';
    this.zoom = { from: Math.round(from), to: Math.round(to) };
    this.writeUrl();
    this.applyRange();
  }

  /** factor < 1 zooms in, > 1 out, around `center` (ms; default the middle). */
  zoomBy(factor: number, center?: number): void {
    const [a, b] = this.view();
    const c = center ?? (a + b) / 2;
    this.zoomTo(c - (c - a) * factor, c + (b - c) * factor);
  }

  /** Move the window by a fraction of its width (negative = earlier). */
  pan(frac: number): void {
    const [a, b] = this.view();
    const d = (b - a) * frac;
    this.zoomTo(a + d, b + d);
  }

  /** Last night, 21:00 to 08:00 (a morning look at the overnight load); before 08:00 or after 21:00, that night so far. */
  lastNight(): void {
    const d = new Date();
    const start = new Date(d);
    start.setHours(21, 0, 0, 0);
    if (d.getHours() < 21) start.setDate(start.getDate() - 1);
    // still in that night (evening, or before 08:00): from 21:00 to now, not a window slid back from now
    this.zoomTo(start.getTime(), Math.min(start.getTime() + 11 * HOUR, Date.now()));
  }

  resetZoom(): void {
    if (!this.zoom) return;
    this.zoom = null;
    this.writeUrl();
    this.applyRange();
  }

  private onVisible = (): void => {
    if (document.visibilityState === 'visible') {
      if (!this.isLive) void this.loadHist();
      else this.scheduleDraw();
    }
  };

  // ---------------------------------------------------------------- stream

  private connect(): void {
    this.es?.close();
    const es = new EventSource('/api/stream');
    this.es = es;
    es.onopen = () => {
      this.conn = 'live';
      this.lastMessage = Date.now();
      this.retryMs = 1000;
      if (this.everConnected) {
        // Samples were lost while the stream was down. Fetch them again.
        void this.loadLive();
        if (!this.isLive) void this.loadHist();
      }
      this.everConnected = true;
    };
    es.onerror = () => {
      this.conn = this.everConnected ? 'reconnecting' : 'connecting';
      if (es.readyState === EventSource.CLOSED) this.scheduleRetry();
    };
    es.onmessage = () => {
      this.lastMessage = Date.now();
    };
    es.addEventListener('snapshot', (e) => this.onSnapshot(parse<Snapshot>(e)));
    es.addEventListener('sample', (e) => this.onSample(parse<Sample>(e)));
    es.addEventListener('amend', (e) => {
      this.lastMessage = Date.now();
      // The Collector amended a past Sample: redraw the chart with the estimate.
      const v = parse<Amend>(e);
      if (v && this.live.amend(v)) this.scheduleDraw();
    });
    es.addEventListener('info', (e) => {
      this.lastMessage = Date.now();
      const v = parse<Info>(e);
      if (v) this.info = v;
    });
    es.addEventListener('cache', (e) => {
      this.lastMessage = Date.now();
      const v = parse<CacheInfo>(e);
      if (v) this.cache = v;
    });
    es.addEventListener('event', (e) => {
      this.lastMessage = Date.now();
      const v = parse<HEvent>(e);
      if (v) this.addEvents([v]);
    });
  }

  private reconnect(): void {
    this.conn = 'reconnecting';
    this.es?.close();
    this.es = null;
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 15_000);
  }

  private onSnapshot(s: Snapshot | null): void {
    this.lastMessage = Date.now();
    if (!s) return;
    this.info = s.info;
    this.cache = s.cache;
    this.events = [...s.events].sort((a, b) => a.t - b.t);
    if (s.latest) this.onSample(s.latest);
  }

  private onSample(x: Sample | null): void {
    this.lastMessage = Date.now();
    if (!x) return;
    this.latest = x;
    if (this.liveLoading) {
      this.pending.push(x);
      return;
    }
    if (this.live.append(x, this.info?.kv_pool ?? null)) {
      this.live.trim(x.t - LIVE_MS - this.live.step);
      this.updateLiveTotals();
      this.scheduleDraw();
    }
  }

  private addEvents(list: HEvent[]): void {
    const all = [...this.events, ...list].sort((a, b) => a.t - b.t);
    this.events = all.slice(-200);
    this.scheduleDraw();
  }

  // ---------------------------------------------------------------- data

  /** Fetch the last 5 minutes for the live buffer, then add Samples that came during the fetch. */
  private async loadLive(): Promise<void> {
    this.liveAbort?.abort();
    const ac = new AbortController();
    this.liveAbort = ac;
    this.liveLoading = true;
    const to = Date.now();
    try {
      const s = await fetchSeries(to - LIVE_MS, to, 1000, ac.signal);
      if (ac.signal.aborted) return;
      this.live.load(s);
      this.liveTotalsBase = s.totals_in_range;
      this.liveTotalsAt = this.latest?.totals ?? null;
      if (this.isLive) {
        this.source = s.source;
        this.error = null;
      }
    } catch (err) {
      if (ac.signal.aborted) return;
      if (this.isLive) this.error = errText(err);
    } finally {
      if (this.liveAbort === ac) {
        this.liveLoading = false;
        const kv = this.info?.kv_pool ?? null;
        for (const p of this.pending) this.live.append(p, kv);
        this.pending = [];
        const last = this.live.lastT();
        if (last !== null) this.live.trim(last - LIVE_MS - this.live.step);
        this.updateLiveTotals();
        this.scheduleDraw();
      }
    }
  }

  private updateLiveTotals(): void {
    if (!this.isLive || !this.liveTotalsBase) return;
    this.rangeTotals = addDelta(this.liveTotalsBase, this.latest?.totals ?? null, this.liveTotalsAt);
  }

  private async loadHist(): Promise<void> {
    const def = this.rangeDef;
    if (def.id === 'live') return;
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    this.loading = true;
    const z = this.zoom;
    const to = z ? z.to : Date.now();
    const from = z ? z.from : to - def.ms;
    try {
      const [s, ev] = await Promise.all([
        fetchSeries(from, to, undefined, ac.signal),
        fetchEvents(from, to, ac.signal),
      ]);
      if (ac.signal.aborted || this.range !== def.id || this.zoom !== z) return;
      this.hist.load(s as Series);
      this.histEvents = [...ev].sort((a, b) => a.t - b.t);
      this.source = s.source;
      this.rangeTotals = s.totals_in_range;
      this.xFrom = z ? from : s.from || from;
      this.xTo = z ? to : s.to || to;
      this.error = null;
      this.scheduleDraw();
    } catch (err) {
      if (!ac.signal.aborted) this.error = errText(err);
    } finally {
      if (this.abort === ac) this.loading = false;
    }
  }

  private applyRange(): void {
    clearInterval(this.refreshTimer);
    this.abort?.abort();
    this.error = null;
    if (this.isLive) {
      this.loading = false;
      this.source = this.live.source;
      this.rangeTotals = null;
      this.updateLiveTotals();
      // Resynchronise the live buffer and totals now and then.
      this.refreshTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && this.conn === 'live') void this.loadLive();
      }, this.rangeDef.refresh);
      this.scheduleDraw();
    } else {
      this.hist.clear();
      this.histEvents = [];
      this.rangeTotals = null;
      this.scheduleDraw();
      void this.loadHist();
      // A zoomed window that ended in the past does not change: no need to fetch it again and again.
      if (!this.zoom || this.zoom.to > Date.now() - 2 * MIN)
        this.refreshTimer = setInterval(() => {
          if (document.visibilityState === 'visible') void this.loadHist();
        }, this.rangeDef.refresh);
    }
  }

  // ---------------------------------------------------------------- draw

  /** Coalesce redraws to one per animation frame. */
  private scheduleDraw(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.prepare();
      this.liveVersion++;
      this.version++;
    });
  }

  private prepare(): void {
    const buf = this.chartBuf;
    if (this.isLive) {
      const end = this.live.lastT() ?? Date.now();
      this.xTo = end;
      this.xFrom = end - LIVE_MS;
    }
    const events = this.isLive ? this.events : this.histEvents;
    const outage = buf.runs('down');
    let open: number | null = null;
    for (const e of events) {
      if (e.kind === 'outage_start') open = e.t;
      else if (e.kind === 'outage_end') {
        outage.push({ from: open ?? this.xFrom, to: e.t });
        open = null;
      }
    }
    if (open !== null && this.latest?.status === 'down') outage.push({ from: open, to: this.xTo });
    this.bands = { outage: mergeIntervals(outage), degraded: buf.runs('degraded') };
    this.restarts = events
      .filter((e) => e.kind === 'restart' && e.t >= this.xFrom && e.t <= this.xTo)
      .map((e) => e.t);
  }
}

function parse<T>(e: Event): T | null {
  try {
    return JSON.parse((e as MessageEvent<string>).data) as T;
  } catch {
    return null;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const dash = new Dashboard();
