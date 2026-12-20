<script lang="ts">
  import uPlot from 'uplot';
  import { onDestroy } from 'svelte';
  import type { ChartDef, LineDef } from '../lib/charts';
  import type { SeriesField } from '../lib/types';
  import { alpha } from '../lib/color';
  import { clockTime, absTime } from '../lib/format';
  import { dash } from '../lib/store.svelte';
  import { cssVar, theme } from '../lib/theme.svelte';

  let { def }: { def: ChartDef } = $props();

  let plotEl: HTMLDivElement;
  let u: uPlot | null = null;
  let width = 0;
  let height = 0;
  /** Cursor index, or null for the latest value. */
  let idx = $state<number | null>(null);

  interface Drawn {
    line: LineDef;
    max: boolean;
  }
  let drawn: Drawn[] = [];

  function lines(rollup: boolean): Drawn[] {
    const out: Drawn[] = [];
    for (const l of def.lines) {
      out.push({ line: l, max: false });
      if (rollup && l.maxOf) out.push({ line: l, max: true });
    }
    return out;
  }

  function data(): uPlot.AlignedData {
    const b = dash.chartBuf;
    const cols = drawn.map((d) => b.cols[d.max && d.line.maxOf ? d.line.maxOf : d.line.field]);
    return [b.t, ...cols] as uPlot.AlignedData;
  }

  const hm = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  const md = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

  /** One-line time tick. Shows the date at midnight and for steps of a day or more. */
  function xTick(v: number, incr: number): string {
    const d = new Date(v);
    if (incr >= 86_400_000) return md.format(d);
    if (incr >= 60_000 && d.getHours() === 0 && d.getMinutes() === 0) return md.format(d);
    if (incr < 60_000) {
      const sec = d.getSeconds();
      return sec === 0 ? hm.format(d) : `:${String(sec).padStart(2, '0')}`;
    }
    return hm.format(d);
  }

  function niceCeil(v: number): number {
    if (v <= 0) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / p;
    const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
    return m * p;
  }

  /** Round up to 1, 2, 2.5, 5 or 10 times a power of 1024. */
  function binaryCeil(v: number): number {
    if (v <= 0) return 1024;
    const p = Math.pow(1024, Math.max(0, Math.floor(Math.log(v) / Math.log(1024))));
    return niceCeil(v / p) * p;
  }

  /** Tick steps for byte axes: 1/4, 1/2, 1, 2, 5, 10 ... 500 of each binary unit. */
  const BINARY_INCRS = [1, 1024, 1024 ** 2, 1024 ** 3, 1024 ** 4].flatMap((p) =>
    [0.25, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].map((m) => m * p),
  );

  function build(): void {
    u?.destroy();
    u = null;
    if (!plotEl || width < 10 || height < 10) return;
    const rollup = dash.source === 'rollup';
    drawn = lines(rollup);
    const font = `12px ${cssVar('--font') || 'sans-serif'}`;
    const faint = cssVar('--faint');
    const grid = cssVar('--grid');
    const line = cssVar('--line');

    const series: uPlot.Series[] = [{}];
    const bands: uPlot.Band[] = [];
    drawn.forEach((d, i) => {
      if (!d.max) return;
      const meanIdx = drawn.findIndex((o) => !o.max && o.line.field === d.line.field);
      if (meanIdx >= 0) bands.push({ series: [i + 1, meanIdx + 1], fill: alpha(cssVar(d.line.color), 0.2) });
    });
    for (const d of drawn) {
      const color = cssVar(d.line.color);
      const s: uPlot.Series = {
        label: d.max ? `${d.line.label} max` : d.line.label,
        scale: d.line.scale,
        stroke: d.max ? alpha(color, 0.35) : color,
        width: d.max ? 1 : 1.6,
        spanGaps: false,
        points: { show: false },
      };
      if (d.line.stepped) s.paths = uPlot.paths.stepped!({ align: 1 });
      if (d.line.fill && !d.max && !rollup) {
        s.fill = (pl: uPlot) => {
          const g = pl.ctx.createLinearGradient(0, pl.bbox.top, 0, pl.bbox.top + pl.bbox.height);
          g.addColorStop(0, alpha(color, 0.22));
          g.addColorStop(1, alpha(color, 0.01));
          return g;
        };
      }
      series.push(s);
    }

    const scales: uPlot.Scales = {
      x: { time: true, range: () => [dash.xFrom, dash.xTo] },
    };
    const axes: uPlot.Axis[] = [
      {
        stroke: faint,
        font,
        size: 26,
        gap: 4,
        // A wide chart needs more space per time label, or it shows a label every 15 s.
        space: def.wide ? 110 : 52,
        grid: { stroke: grid, width: 1 },
        ticks: { stroke: line, width: 1, size: 4 },
        values: (_u, splits, _ax, _space, incr) => splits.map((v) => xTick(v, incr)),
      },
    ];
    for (const a of def.axes) {
      scales[a.scale] = {
        range: (_u, _min, max) => {
          if (a.range) return a.range;
          let hi = Math.max(a.minMax ?? 0, Number.isFinite(max) ? max : 0);
          if (a.unit === '%') hi = Math.ceil(hi * 1.04 * 10) / 10;
          else if (a.binary) hi = binaryCeil(hi * 1.08);
          else hi = a.integer ? Math.max(1, Math.ceil(hi * 1.1)) : niceCeil(hi * 1.08);
          return [0, hi];
        },
      };
      axes.push({
        scale: a.scale,
        side: a.side === 'left' ? 3 : 1,
        stroke: faint,
        font,
        size: 50,
        gap: 4,
        grid: a.side === 'left' ? { stroke: grid, width: 1 } : { show: false },
        ticks: { show: false },
        values: (_u, splits) => splits.map((v) => a.tick(v)),
        incrs: a.integer ? [1, 2, 5, 10, 20, 50, 100] : a.binary ? BINARY_INCRS : undefined,
      });
    }

    const opts: uPlot.Options = {
      width,
      height,
      ms: 1,
      pxAlign: 0,
      legend: { show: false },
      padding: [8, def.axes.some((a) => a.side === 'right') ? 4 : 14, 0, 0],
      cursor: {
        sync: { key: 'halogen', setSeries: false },
        y: false,
        // Drag across a chart to zoom every chart to that stretch; the store fetches finer data for it.
        drag: { x: true, y: false, setScale: false },
        points: { size: 6, width: 1.5 },
        focus: { prox: -1 },
      },
      scales,
      axes,
      series,
      bands,
      hooks: {
        drawClear: [drawBands],
        draw: [drawRestarts],
        setSelect: [
          (pl) => {
            const s = pl.select;
            if (s.width < 8) return;
            const a = pl.posToVal(s.left, 'x');
            const b = pl.posToVal(s.left + s.width, 'x');
            pl.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
            dash.zoomTo(a, b);
          },
        ],
        setCursor: [
          (pl) => {
            const i = pl.cursor.idx;
            idx = i === undefined || i === null ? null : i;
          },
        ],
      },
    };
    u = new uPlot(opts, data(), plotEl);
  }

  function drawBands(pl: uPlot): void {
    const { left, top, width: w, height: h } = pl.bbox;
    const ctx = pl.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, w, h);
    ctx.clip();
    const paint = (list: { from: number; to: number }[], color: string) => {
      ctx.fillStyle = color;
      for (const b of list) {
        const x0 = pl.valToPos(b.from, 'x', true);
        const x1 = pl.valToPos(b.to, 'x', true);
        if (x1 < left || x0 > left + w) continue;
        ctx.fillRect(x0, top, Math.max(3 * (devicePixelRatio || 1), x1 - x0), h);
      }
    };
    paint(dash.bands.degraded, cssVar('--band-degraded'));
    paint(dash.bands.outage, cssVar('--band-outage'));
    ctx.restore();
  }

  function drawRestarts(pl: uPlot): void {
    if (!dash.restarts.length) return;
    const { left, top, width: w, height: h } = pl.bbox;
    const ctx = pl.ctx;
    const dpr = devicePixelRatio || 1;
    ctx.save();
    ctx.strokeStyle = cssVar('--marker');
    ctx.fillStyle = cssVar('--marker');
    ctx.lineWidth = dpr;
    ctx.setLineDash([4 * dpr, 3 * dpr]);
    for (const t of dash.restarts) {
      const x = Math.round(pl.valToPos(t, 'x', true)) + 0.5;
      if (x < left || x > left + w) continue;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, top + h);
      ctx.stroke();
      ctx.beginPath();
      const s = 4 * dpr;
      ctx.moveTo(x - s, top);
      ctx.lineTo(x + s, top);
      ctx.lineTo(x, top + s * 1.4);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // Rebuild on theme change, on raw/rollup change, and on first size.
  $effect(() => {
    void theme.resolved;
    void dash.source;
    build();
  });

  // Redraw on new data.
  $effect(() => {
    void dash.version;
    if (u) u.setData(data(), true);
  });

  $effect(() => {
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (!r) return;
      const w = Math.floor(r.width);
      const h = Math.floor(r.height);
      if (w === width && h === height) return;
      width = w;
      height = h;
      if (u) u.setSize({ width, height });
      else build();
    });
    ro.observe(plotEl);
    document.fonts?.ready.then(() => u?.redraw(false, true));
    return () => ro.disconnect();
  });

  // Zoom by gesture:
  //  - trackpad pinch (the browser sends it as ctrl+wheel) or Ctrl+mouse wheel: zoom around the pointer;
  //    Shift+wheel: move earlier / later. A plain wheel still scrolls the page.
  //  - touch: two fingers pinch to zoom and slide to move; one finger still scrolls the page.
  // Gestures add up and are applied once they pause, so the data is fetched once, not on every step.
  let pend = { f: 1, shift: 0, c: 0 };
  let pendTimer: ReturnType<typeof setTimeout> | undefined;
  function flush(): void {
    const p = pend;
    pend = { f: 1, shift: 0, c: 0 };
    const [a, b] = dash.view();
    const c = p.c || (a + b) / 2;
    const na = c - (c - a) * p.f + p.shift;
    const nb = c + (b - c) * p.f + p.shift;
    if (Math.abs(p.f - 1) > 0.01 || Math.abs(p.shift) > 1000) dash.zoomTo(na, nb);
  }
  function later(): void {
    clearTimeout(pendTimer);
    pendTimer = setTimeout(flush, 250);
  }
  function xVal(clientX: number): number {
    if (!u) return 0;
    const r = u.over.getBoundingClientRect();
    return u.posToVal(clientX - r.left, 'x');
  }
  function onWheel(e: WheelEvent): void {
    if (!u || !(e.ctrlKey || e.shiftKey)) return;
    e.preventDefault();
    const [a, b] = dash.view();
    if (e.shiftKey && !e.ctrlKey) {
      pend.shift += ((e.deltaY || e.deltaX) / 500) * (b - a);
    } else {
      pend.f *= Math.exp(e.deltaY / 200);
      pend.c = xVal(e.clientX);
    }
    later();
  }
  let t0: { d: number; cx: number; c: number } | null = null;
  function tdist(e: TouchEvent): { d: number; cx: number } {
    const [p, q] = [e.touches[0]!, e.touches[1]!];
    return { d: Math.hypot(p.clientX - q.clientX, p.clientY - q.clientY), cx: (p.clientX + q.clientX) / 2 };
  }
  function onTouchStart(e: TouchEvent): void {
    if (e.touches.length !== 2 || !u) return;
    const m = tdist(e);
    t0 = { ...m, c: xVal(m.cx) };
  }
  function onTouchMove(e: TouchEvent): void {
    if (e.touches.length !== 2 || !t0 || !u) return;
    e.preventDefault();
    const m = tdist(e);
    const [a, b] = dash.view();
    const perPx = (b - a) / Math.max(1, u.over.clientWidth);
    pend = { f: t0.d / Math.max(10, m.d), shift: (t0.cx - m.cx) * perPx, c: t0.c };
  }
  function onTouchEnd(e: TouchEvent): void {
    if (!t0 || e.touches.length > 0) return;
    t0 = null;
    later();
  }
  $effect(() => {
    const el = plotEl;
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
    };
  });

  onDestroy(() => {
    clearTimeout(pendTimer);
    u?.destroy();
  });

  function valueAt(f: SeriesField, i: number | null): number | null {
    void dash.version;
    const b = dash.chartBuf;
    const col = b.cols[f];
    // Without a cursor, show the newest row. It is null during an Outage, so the legend does not show stale values.
    return col[i ?? col.length - 1] ?? null;
  }

  const rollup = $derived(dash.source === 'rollup');

  const cursorTime = $derived.by(() => {
    void dash.version;
    if (idx === null) return null;
    return dash.chartBuf.t[idx] ?? null;
  });

  const hasData = $derived.by(() => {
    void dash.version;
    const b = dash.chartBuf;
    return def.lines.some((l) => b.cols[l.field].some((v) => v !== null));
  });

  const longRange = $derived.by(() => {
    const z = dash.zoom;
    return (z ? z.to - z.from : dash.rangeDef.ms) > 24 * 3600_000;
  });
</script>

<figure class="chart card" class:wide={def.wide} aria-labelledby="title-{def.id}">
  <figcaption class="head">
    <h2 id="title-{def.id}">{def.title}</h2>
    <span class="when num">
      {#if cursorTime !== null}
        {longRange ? absTime(cursorTime) : clockTime(cursorTime)}
      {:else}
        Latest
      {/if}
    </span>
  </figcaption>
  <ul class="legend">
    {#each def.lines as l (l.field)}
      <li>
        <span class="sw" style="--c: var({l.color})" aria-hidden="true"></span>
        <span class="lbl">{l.label}</span>
        {#if l.estimated}
          <span
            class="est"
            title="Halogen credits a request's tokens when it finishes. The Collector spreads them back over the run time, so this line is an estimate.">estimated</span
          >
        {/if}
        <span class="val num">{l.fmt(valueAt(l.field, idx))}</span>
        {#if rollup && l.maxOf}
          <span class="mx num"><span class="sw band" style="--c: var({l.color})" aria-hidden="true"></span>max {l.fmt(valueAt(l.maxOf, idx))}</span>
        {/if}
      </li>
    {/each}
  </ul>
  <div class="plot" bind:this={plotEl} aria-hidden="true"></div>
  {#if !hasData}
    <p class="empty">
      {#if dash.loading}Loading data for {dash.viewName.toLowerCase()}…{:else if dash.isLive}Waiting for Samples from the Collector…{:else}No Samples in this range. Select a shorter range or check the Collector.{/if}
    </p>
  {/if}
</figure>

<style>
  .chart {
    position: relative;
    margin: 0;
    padding: var(--sp-3) var(--sp-3) var(--sp-2);
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .wide {
    grid-column: 1 / -1;
  }
  .head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-3);
    padding: 0 var(--sp-1);
  }
  h2 {
    font-size: var(--fs-sm);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .when {
    font-size: var(--fs-xs);
    color: var(--faint);
    white-space: nowrap;
  }
  .legend {
    list-style: none;
    margin: var(--sp-1) 0 var(--sp-2);
    padding: 0 var(--sp-1);
    display: flex;
    flex-wrap: wrap;
    gap: 2px var(--sp-4);
    font-size: var(--fs-xs);
    min-height: 1.2rem;
  }
  .legend li {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
  }
  .est {
    color: var(--faint);
    font-style: italic;
    cursor: help;
  }
  .mx {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
  }
  .sw {
    width: 12px;
    height: 3px;
    border-radius: 2px;
    background: var(--c);
    flex: none;
  }
  .sw.band {
    width: 8px;
    height: 8px;
    opacity: 0.4;
  }
  .val {
    color: var(--text);
    font-weight: 500;
    min-width: 6ch;
  }
  @media (max-width: 720px) {
    /* One chart per row: let a long title wrap instead of cutting it. */
    h2 {
      white-space: normal;
    }
  }
  .plot {
    /* one finger scrolls the page; two-finger pinch and slide are the chart's own (zoom) */
    touch-action: pan-y;
    height: var(--plot-h, 210px);
    width: 100%;
    min-width: 0;
  }
  .empty {
    position: absolute;
    inset: 64px var(--sp-4) var(--sp-5);
    display: grid;
    place-items: center;
    text-align: center;
    color: var(--muted);
    font-size: var(--fs-sm);
    pointer-events: none;
  }
</style>
