/*
 * PackPulse — small dependency-free SVG charts.
 *   lineChart: time series, one y-axis, crosshair + tooltip listing every series.
 *   barChart:  one bar per category (cells, causes), per-bar tooltip.
 * Labels are always inserted with textContent.
 */
(function (root) {
  'use strict';
  const PP = (root.PP = root.PP || {});
  const NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function niceTicks(lo, hi, n) {
    if (lo === hi) { lo -= 1; hi += 1; }
    const span = hi - lo;
    const step0 = span / (n || 4);
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) || step0;
    const t0 = Math.floor(lo / step) * step, t1 = Math.ceil(hi / step) * step;
    const ticks = [];
    for (let v = t0; v <= t1 + step / 2; v += step) ticks.push(+v.toFixed(10));
    return { ticks, lo: t0, hi: t1 };
  }
  function fmtTime(t, span) {
    const d = new Date(t);
    const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return span > 36 * 3.6e6 ? d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + hm : hm;
  }
  function fmt(v, d) {
    return v == null || !isFinite(v) ? '—' : (+v).toFixed(d == null ? 1 : d);
  }

  function tooltip(container) {
    let tip = container.querySelector(':scope > .viz-tip');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'viz-tip';
      tip.setAttribute('role', 'status');
      container.appendChild(tip);
    }
    return tip;
  }

  /**
   * series: [{name, color: 'var(--series-1)', points: [[t, v], ...]}]
   * opts: {unit, decimals, height, zero: true to include 0, yMin, yMax}
   */
  function lineChart(container, series, opts) {
    const o = opts || {};
    container.classList.add('viz');
    container.querySelectorAll(':scope > svg, :scope > .viz-empty').forEach((n) => n.remove());
    const all = series.flatMap((s) => s.points).filter((p) => p[1] != null && isFinite(p[1]));
    if (all.length < 2) {
      const e = document.createElement('div');
      e.className = 'viz-empty';
      e.textContent = o.empty || 'No data yet';
      container.appendChild(e);
      return;
    }
    const W = Math.max(280, container.clientWidth || 600), H = o.height || 180;
    const m = { l: 44, r: series.length > 1 ? 46 : 14, t: 10, b: 24 };
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'img', 'aria-label': o.label || series.map((s) => s.name).join(', ') });
    container.insertBefore(svg, container.firstChild);
    const t0 = Math.min(...all.map((p) => p[0])), t1 = Math.max(...all.map((p) => p[0]));
    let lo = o.yMin != null ? o.yMin : Math.min(...all.map((p) => p[1]));
    let hi = o.yMax != null ? o.yMax : Math.max(...all.map((p) => p[1]));
    if (o.zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    const yt = niceTicks(lo, hi, 4);
    const x = (t) => m.l + ((t - t0) / Math.max(1, t1 - t0)) * (W - m.l - m.r);
    const y = (v) => H - m.b - ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (H - m.t - m.b);
    const grid = el('g', { class: 'viz-grid' }, svg);
    for (const v of yt.ticks) {
      el('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0 && yt.lo < 0 ? 'viz-zero' : '' }, grid);
      const tx = el('text', { x: m.l - 6, y: y(v) + 3.5, 'text-anchor': 'end', class: 'viz-axis' }, grid);
      tx.textContent = fmt(v, Math.abs(yt.ticks[1] - yt.ticks[0]) < 1 ? 2 : 0);
    }
    const nx = Math.max(2, Math.floor((W - m.l - m.r) / 110));
    for (let i = 0; i <= nx; i++) {
      const t = t0 + ((t1 - t0) * i) / nx;
      const tx = el('text', { x: x(t), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === nx ? 'end' : 'middle', class: 'viz-axis' }, grid);
      tx.textContent = fmtTime(t, t1 - t0);
    }
    if (o.unit) {
      const u = el('text', { x: 4, y: m.t + 4, class: 'viz-axis' }, grid);
      u.textContent = o.unit;
    }
    const endLabels = [];
    for (const s of series) {
      const pts = s.points.filter((p) => p[1] != null && isFinite(p[1]));
      if (!pts.length) continue;
      let d = '';
      let prevT = null;
      for (const p of pts) {
        const gap = prevT != null && p[0] - prevT > (o.gapMs || 5 * 60e3);
        d += (d && !gap ? 'L' : 'M') + x(p[0]).toFixed(1) + ' ' + y(p[1]).toFixed(1);
        prevT = p[0];
      }
      el('path', { d, fill: 'none', stroke: s.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
      if (series.length > 1) endLabels.push({ y: y(pts[pts.length - 1][1]), text: s.short || s.name });
    }
    // End-of-line names, pushed apart so they never overlap.
    endLabels.sort((a, b) => a.y - b.y);
    for (let i = 1; i < endLabels.length; i++) if (endLabels[i].y - endLabels[i - 1].y < 14) endLabels[i].y = endLabels[i - 1].y + 14;
    for (const l of endLabels) {
      const lab = el('text', { x: W - m.r + 4, y: l.y + 4, class: 'viz-label' }, svg);
      lab.textContent = l.text;
    }
    // crosshair + tooltip
    const hair = el('line', { y1: m.t, y2: H - m.b, class: 'viz-hair', visibility: 'hidden' }, svg);
    const dots = series.map((s) => el('circle', { r: 4, fill: s.color, stroke: 'var(--surface-1)', 'stroke-width': 2, visibility: 'hidden' }, svg));
    const hit = el('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, fill: 'transparent', tabindex: 0 }, svg);
    const tip = tooltip(container);
    const nearest = (pts, t) => {
      let best = null;
      for (const p of pts) if (p[1] != null && (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t))) best = p;
      return best;
    };
    const show = (clientX) => {
      const r = svg.getBoundingClientRect();
      const px = ((clientX - r.left) / r.width) * W;
      const t = t0 + ((px - m.l) / (W - m.l - m.r)) * (t1 - t0);
      const anchor = nearest(series[0].points.length ? series[0].points : all, t);
      if (!anchor) return;
      const tx = x(anchor[0]);
      hair.setAttribute('x1', tx); hair.setAttribute('x2', tx); hair.setAttribute('visibility', 'visible');
      tip.replaceChildren();
      const head = document.createElement('div');
      head.className = 'viz-tip-head';
      head.textContent = new Date(anchor[0]).toLocaleString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', day: 'numeric', month: 'short' });
      tip.appendChild(head);
      series.forEach((s, i) => {
        const p = nearest(s.points, anchor[0]);
        if (!p || Math.abs(p[0] - anchor[0]) > 120e3) { dots[i].setAttribute('visibility', 'hidden'); return; }
        dots[i].setAttribute('cx', x(p[0])); dots[i].setAttribute('cy', y(p[1])); dots[i].setAttribute('visibility', 'visible');
        const row = document.createElement('div');
        row.className = 'viz-tip-row';
        const key = document.createElement('span');
        key.className = 'viz-key';
        key.style.background = s.color;
        const val = document.createElement('strong');
        val.textContent = fmt(p[1], o.decimals) + (o.unitShort ? ' ' + o.unitShort : '');
        const nm = document.createElement('span');
        nm.textContent = s.name;
        row.append(key, val, nm);
        tip.appendChild(row);
      });
      tip.style.display = 'block';
      const cw = container.clientWidth;
      const left = (tx / W) * r.width;
      tip.style.left = Math.min(cw - tip.offsetWidth - 4, Math.max(4, left + 12)) + 'px';
      tip.style.top = '8px';
    };
    const hide = () => {
      hair.setAttribute('visibility', 'hidden');
      dots.forEach((d) => d.setAttribute('visibility', 'hidden'));
      tip.style.display = 'none';
    };
    hit.addEventListener('pointermove', (e) => show(e.clientX));
    hit.addEventListener('pointerdown', (e) => show(e.clientX));
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('blur', hide);
    hit.addEventListener('focus', () => { const r = svg.getBoundingClientRect(); show(r.right - 20); });
  }

  /**
   * bars: [{label, value, color?, note?}]; horizontal when opts.horizontal.
   * Vertical mode is for many thin bars (cell voltages); values may be negative.
   */
  function barChart(container, bars, opts) {
    const o = opts || {};
    container.classList.add('viz');
    container.querySelectorAll(':scope > svg, :scope > .viz-empty').forEach((n) => n.remove());
    if (!bars.length) {
      const e = document.createElement('div');
      e.className = 'viz-empty';
      e.textContent = o.empty || 'No data';
      container.appendChild(e);
      return;
    }
    const tip = tooltip(container);
    const W = Math.max(280, container.clientWidth || 600);
    const fmtV = (v) => fmt(v, o.decimals == null ? 1 : o.decimals) + (o.unitShort ? ' ' + o.unitShort : '');
    const showTip = (b, ev) => {
      tip.replaceChildren();
      const v = document.createElement('strong');
      v.textContent = fmtV(b.value);
      const l = document.createElement('div');
      l.textContent = b.label + (b.note ? ' — ' + b.note : '');
      tip.append(v, l);
      tip.style.display = 'block';
      const r = container.getBoundingClientRect();
      tip.style.left = Math.min(r.width - tip.offsetWidth - 4, Math.max(4, ev.clientX - r.left + 10)) + 'px';
      tip.style.top = Math.max(4, ev.clientY - r.top - 40) + 'px';
    };
    const hideTip = () => (tip.style.display = 'none');
    if (o.horizontal) {
      // Wide: label column on the left. Narrow (phones): label on its own line above each bar.
      const narrow = W < 560;
      const rowH = narrow ? 42 : 30, labelW = narrow ? 0 : Math.min(300, W * 0.42), H = bars.length * rowH + 8;
      const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'img', 'aria-label': o.label || '' });
      container.insertBefore(svg, container.firstChild);
      const max = Math.max(...bars.map((b) => Math.abs(b.value)), 0.0001);
      const span = W - labelW - 70;
      const maxChars = narrow ? Math.floor(W / 6.6) : Math.floor(labelW / 6.4);
      bars.forEach((b, i) => {
        const yy = 4 + i * rowH;
        const barY = narrow ? yy + 18 : yy + 6;
        const t = el('text', narrow ? { x: 0, y: yy + 12, class: 'viz-label' } : { x: labelW - 8, y: yy + 18, 'text-anchor': 'end', class: 'viz-label' }, svg);
        t.textContent = b.label.length > maxChars ? b.label.slice(0, maxChars - 1) + '…' : b.label;
        const w = Math.max(2, (Math.abs(b.value) / max) * span);
        const rect = el('rect', { x: labelW, y: barY, width: w, height: 16, rx: 4, fill: b.color || 'var(--series-1)', class: 'viz-bar', tabindex: 0 }, svg);
        const v = el('text', { x: labelW + w + 6, y: barY + 12, class: 'viz-value' }, svg);
        v.textContent = fmtV(b.value);
        const ttl = el('title', {}, rect);
        ttl.textContent = `${b.label}: ${fmtV(b.value)}${b.note ? ' — ' + b.note : ''}`;
        rect.addEventListener('pointermove', (e) => showTip(b, e));
        rect.addEventListener('pointerleave', hideTip);
      });
      return;
    }
    const H = o.height || 170, m = { l: 44, r: 8, t: 10, b: 22 };
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'img', 'aria-label': o.label || '' });
    container.insertBefore(svg, container.firstChild);
    const vals = bars.map((b) => b.value);
    const yt = niceTicks(Math.min(0, ...vals), Math.max(0, ...vals), 4);
    const y = (v) => H - m.b - ((v - yt.lo) / (yt.hi - yt.lo || 1)) * (H - m.t - m.b);
    for (const v of yt.ticks) {
      el('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: v === 0 ? 'viz-zero' : 'viz-gridline' }, svg);
      const t = el('text', { x: m.l - 6, y: y(v) + 3.5, 'text-anchor': 'end', class: 'viz-axis' }, svg);
      t.textContent = fmt(v, 0);
    }
    const bw = (W - m.l - m.r) / bars.length;
    const gap = bw > 6 ? 2 : bw > 3 ? 1 : 0;
    bars.forEach((b, i) => {
      const y0 = y(0), y1 = y(b.value);
      const rect = el('rect', { x: m.l + i * bw + gap / 2, y: Math.min(y0, y1), width: Math.max(1, bw - gap), height: Math.max(1, Math.abs(y1 - y0)), rx: bw > 8 ? 2 : 0, fill: b.color || 'var(--series-1)', class: 'viz-bar' }, svg);
      const hitR = el('rect', { x: m.l + i * bw, y: m.t, width: bw, height: H - m.t - m.b, fill: 'transparent' }, svg);
      hitR.addEventListener('pointermove', (e) => { rect.classList.add('hover'); showTip(b, e); });
      hitR.addEventListener('pointerleave', () => { rect.classList.remove('hover'); hideTip(); });
      if (b.mark) {
        const t = el('text', { x: m.l + i * bw + bw / 2, y: b.value >= 0 ? y1 - 4 : y1 + 12, 'text-anchor': 'middle', class: 'viz-label' }, svg);
        t.textContent = b.mark;
      }
    });
    if (o.unit) {
      const u = el('text', { x: 4, y: m.t + 4, class: 'viz-axis' }, svg);
      u.textContent = o.unit;
    }
  }

  PP.charts = { lineChart, barChart };
})(typeof window !== 'undefined' ? window : globalThis);
