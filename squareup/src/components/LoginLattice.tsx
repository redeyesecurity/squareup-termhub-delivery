'use client';

import { useEffect, useRef } from 'react';

/**
 * The login backdrop: a sparse vector lattice, drawn on a 2D canvas.
 *
 * Deliberately NOT the turbulent mesh-gradient shader the CRM uses. Two reasons:
 * that look is already spoken for on this domain, and a cloud says nothing about
 * this product. The mark is circuit traces converging into an arrow, so the
 * backdrop is circuit traces: thin orthogonal routes with rounded corners,
 * small junction nodes, and a pulse that occasionally walks one route.
 *
 * It stays quiet on purpose. Lines are hairline, alpha is low, the drift is
 * about a pixel a second, and only a couple of pulses are alive at a time.
 * Movement you have to notice is movement that gets in the way of signing in.
 */

interface Node { x: number; y: number; vx: number; vy: number }
interface Trace { pts: Array<[number, number]>; len: number }
interface Edge { a: number; b: number; style: number }
interface Pulse { trace: number; t: number; speed: number }

const GOLDEN = 0.618033988749895;

function palette() {
  const explicit = document.documentElement.getAttribute('data-theme');
  const dark = explicit
    ? explicit === 'dark'
    : !window.matchMedia?.('(prefers-color-scheme: light)').matches;
  return dark
    ? { line: '150, 205, 240', node: '120, 200, 245', pulse: '190, 235, 255', lineA: 0.16, nodeA: 0.5, glow: 0.85 }
    : { line: '40, 110, 180', node: '20, 95, 170', pulse: '14, 99, 198', lineA: 0.13, nodeA: 0.38, glow: 0.55 };
}

export function LoginLattice() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const canvas: HTMLCanvasElement = el;
    const context = canvas.getContext('2d');
    if (!context) { canvas.style.display = 'none'; return; }
    const ctx: CanvasRenderingContext2D = context;

    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let colors = palette();
    let nodes: Node[] = [];
    let edges: Edge[] = [];
    let traces: Trace[] = [];
    let pads: boolean[] = [];
    let pulses: Pulse[] = [];
    let w = 0;
    let h = 0;
    let dpr = 1;

    // Deterministic layout: the same viewport always draws the same lattice, so
    // a reload does not reshuffle the page behind the form.
    let seed = 0.5;
    const rnd = () => (seed = (seed + GOLDEN) % 1);

    /**
     * Route the way a PCB trace is routed: axis-aligned segments meeting at
     * right angles. Short offsets take a single corner; longer ones take two,
     * jogging halfway, which is what stops the field reading as a staircase.
     */
    function route(ax: number, ay: number, bx: number, by: number, style: number): Array<[number, number]> {
      const dx = Math.abs(bx - ax);
      const dy = Math.abs(by - ay);
      if (dx < 6) return [[ax, ay], [ax, by], [bx, by]];
      if (dy < 6) return [[ax, ay], [bx, ay], [bx, by]];
      if (style < 0.45) {
        return dx > dy ? [[ax, ay], [bx, ay], [bx, by]] : [[ax, ay], [ax, by], [bx, by]];
      }
      // Two corners: out, across, in.
      if (dx > dy) {
        const mid = ax + (bx - ax) * 0.5;
        return [[ax, ay], [mid, ay], [mid, by], [bx, by]];
      }
      const mid = ay + (by - ay) * 0.5;
      return [[ax, ay], [ax, mid], [bx, mid], [bx, by]];
    }

    function traceLength(pts: Array<[number, number]>) {
      let len = 0;
      for (let i = 1; i < pts.length; i++) {
        len += Math.abs(pts[i][0] - pts[i - 1][0]) + Math.abs(pts[i][1] - pts[i - 1][1]);
      }
      return len;
    }

    /**
     * Nodes sit on a jittered grid rather than at random. Pure random clusters,
     * and clusters plus nearest-neighbour edges collapse into one long chain,
     * which is how this first came out: two staircases crossing an empty page
     * instead of a network.
     */
    function build() {
      seed = 0.5;
      const target = Math.max(12, Math.min(40, Math.round((w * h) / 34000)));
      const cols = Math.max(3, Math.round(Math.sqrt(target * (w / h))));
      const rows = Math.max(3, Math.round(target / cols));
      const cw = w / cols;
      const ch = h / rows;

      nodes = [];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          // Leave gaps: a lattice with every cell filled is a mesh, not a circuit.
          if (rnd() < 0.22) continue;
          nodes.push({
            x: (c + 0.18 + rnd() * 0.64) * cw,
            y: (r + 0.18 + rnd() * 0.64) * ch,
            vx: (rnd() - 0.5) * 0.07,
            vy: (rnd() - 0.5) * 0.07,
          });
        }
      }

      // Edges by radius, capped per node, so junctions form and branches happen.
      const reach = Math.max(cw, ch) * 1.45;
      const degree = new Array(nodes.length).fill(0);
      edges = [];
      const seen = new Set<string>();
      for (let i = 0; i < nodes.length; i++) {
        const near = nodes
          .map((m, j) => ({ j, d: Math.hypot(m.x - nodes[i].x, m.y - nodes[i].y) }))
          .filter((c) => c.j !== i && c.d < reach)
          .sort((a, b) => a.d - b.d);
        for (const c of near) {
          if (degree[i] >= 3 || degree[c.j] >= 3) continue;
          const key = i < c.j ? `${i}-${c.j}` : `${c.j}-${i}`;
          if (seen.has(key)) continue;
          seen.add(key);
          edges.push({ a: i, b: c.j, style: rnd() });
          degree[i]++;
          degree[c.j]++;
        }
      }
      // Pads mark a few endpoints, the way a board does.
      pads = nodes.map(() => rnd() < 0.18);
      geometry();
      pulses = [];
    }

    /** Recompute only the geometry; the topology is fixed once, so it is stable. */
    function geometry() {
      traces = edges.map((e) => {
        const pts = route(nodes[e.a].x, nodes[e.a].y, nodes[e.b].x, nodes[e.b].y, e.style);
        return { pts, len: traceLength(pts) };
      });
    }

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (canvas.width === Math.round(cw * dpr) && canvas.height === Math.round(ch * dpr)) return;
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
      w = cw;
      h = ch;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      build();
    }

    /** Rounded corners, so the routes read as drawn rather than plotted. */
    function strokeTrace(pts: Array<[number, number]>, r = 12) {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length - 1; i++) {
        ctx.arcTo(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], r);
      }
      ctx.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
      ctx.stroke();
    }

    function pointAt(trace: Trace, t: number): [number, number] {
      let d = t * trace.len;
      const pts = trace.pts;
      for (let i = 1; i < pts.length; i++) {
        const seg = Math.abs(pts[i][0] - pts[i - 1][0]) + Math.abs(pts[i][1] - pts[i - 1][1]);
        if (d <= seg || i === pts.length - 1) {
          const k = seg === 0 ? 0 : Math.min(d / seg, 1);
          return [
            pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k,
            pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k,
          ];
        }
        d -= seg;
      }
      return pts[pts.length - 1];
    }

    let raf = 0;
    let running = true;
    let last = performance.now();

    function frame(now: number) {
      if (!running) return;
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      resize();

      ctx.clearRect(0, 0, w, h);

      if (!reduce) {
        for (const n of nodes) {
          n.x += n.vx * dt * 60;
          n.y += n.vy * dt * 60;
          // Turn at the edges instead of wrapping: a node teleporting across the
          // page would snap every trace attached to it.
          if (n.x < 8 || n.x > w - 8) n.vx *= -1;
          if (n.y < 8 || n.y > h - 8) n.vy *= -1;
        }
        geometry();
      }

      ctx.lineWidth = 1;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = `rgba(${colors.line}, ${colors.lineA})`;
      for (const tr of traces) strokeTrace(tr.pts);

      nodes.forEach((n, i) => {
        ctx.fillStyle = `rgba(${colors.node}, ${colors.nodeA})`;
        if (pads[i]) {
          // A pad: the square land a trace terminates on.
          ctx.fillRect(n.x - 2.5, n.y - 2.5, 5, 5);
          ctx.strokeStyle = `rgba(${colors.node}, ${colors.nodeA * 0.5})`;
          ctx.strokeRect(n.x - 4.5, n.y - 4.5, 9, 9);
          ctx.strokeStyle = `rgba(${colors.line}, ${colors.lineA})`;
        } else {
          ctx.beginPath();
          ctx.arc(n.x, n.y, 1.7, 0, Math.PI * 2);
          ctx.fill();
        }
      });

      if (!reduce) {
        // At most three pulses alive, seeded rarely. This is the only thing on
        // the page that moves quickly, and it should feel like an event.
        if (pulses.length < 3 && Math.random() < 0.012 && traces.length) {
          pulses.push({ trace: Math.floor(Math.random() * traces.length), t: 0, speed: 0.1 + Math.random() * 0.14 });
        }
        for (const p of pulses) p.t += p.speed * dt;
        pulses = pulses.filter((p) => p.t < 1);

        for (const p of pulses) {
          const tr = traces[p.trace];
          if (!tr) continue;
          const [px, py] = pointAt(tr, p.t);
          // Fade in and out so it never pops at the ends of a route.
          const fade = Math.sin(Math.PI * p.t);
          const g = ctx.createRadialGradient(px, py, 0, px, py, 16);
          g.addColorStop(0, `rgba(${colors.pulse}, ${0.55 * fade * colors.glow})`);
          g.addColorStop(1, `rgba(${colors.pulse}, 0)`);
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(px, py, 16, 0, Math.PI * 2);
          ctx.fill();

          ctx.beginPath();
          ctx.arc(px, py, 2, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${colors.pulse}, ${0.9 * fade})`;
          ctx.fill();
        }
      }

      raf = requestAnimationFrame(frame);
    }

    resize();
    raf = requestAnimationFrame(frame);

    const onVisibility = () => {
      if (document.hidden) { running = false; cancelAnimationFrame(raf); }
      else if (!running) { running = true; last = performance.now(); raf = requestAnimationFrame(frame); }
    };
    const onResize = () => resize();
    const repaint = () => { colors = palette(); };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('resize', onResize);
    const scheme = window.matchMedia?.('(prefers-color-scheme: dark)');
    scheme?.addEventListener?.('change', repaint);
    const observer = new MutationObserver(repaint);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    return () => {
      running = false;
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('resize', onResize);
      scheme?.removeEventListener?.('change', repaint);
      observer.disconnect();
    };
  }, []);

  return (
    <div aria-hidden className="pointer-events-none fixed inset-0" style={{ zIndex: -1 }}>
      {/* A calm wash under the lattice: light and simple, no turbulence. */}
      <div className="absolute inset-0" style={{ background: 'var(--login-wash)' }} />
      <canvas ref={ref} className="absolute inset-0 h-full w-full" />
    </div>
  );
}
