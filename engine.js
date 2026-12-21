/*
  Moteur de reconnaissance visuelle, sans dépendance.
  - Points d'intérêt FAST-9 sur une pyramide d'échelles
  - Descripteurs binaires orientés (type ORB : orientation par centroïde + BRIEF tourné)
  - Appariement par distance de Hamming + test du ratio + unicité
  - Homographie par RANSAC (vérifie que les points correspondent dans la même géométrie)
  Le résultat : « ce lieu est celui-là » + la transformation qui permet d'ancrer
  l'histoire au bon endroit dans l'image (réalité augmentée).
*/
(function () {
  'use strict';
  const LEVELS = 4, SF = 1.3, EDGE = 20, R = 15;
  const CX = [0, 1, 2, 3, 3, 3, 2, 1, 0, -1, -2, -3, -3, -3, -2, -1];
  const CY = [-3, -3, -2, -1, 0, 1, 2, 3, 3, 3, 2, 1, 0, -1, -2, -3];

  // Motif de comparaisons BRIEF (fixe, pseudo-aléatoire, gaussien)
  const PAT = new Int8Array(1024);
  {
    let s = 987654321;
    const r = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
    const g = () => { let v = 0; for (let i = 0; i < 4; i++) v += r(); v = (v - 2) * 10; return Math.max(-13, Math.min(13, Math.round(v))); };
    for (let i = 0; i < 1024; i++) PAT[i] = g();
  }
  const UMAX = [];
  for (let v = 0; v <= R; v++) UMAX[v] = Math.floor(Math.sqrt(R * R - v * v));

  // Table : 16 bits contenant un arc de 9 bits consécutifs
  const ARC = new Uint8Array(65536);
  for (let m = 0; m < 65536; m++) {
    const mm = m | (m << 16);
    for (let s = 0; s < 16; s++) if (((mm >>> s) & 0x1ff) === 0x1ff) { ARC[m] = 1; break; }
  }

  let cvs = null;
  function toGray(src, maxDim) {
    const sw = src.videoWidth || src.naturalWidth || src.width;
    const sh = src.videoHeight || src.naturalHeight || src.height;
    const s = Math.min(1, maxDim / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * s)), h = Math.max(1, Math.round(sh * s));
    if (!cvs) cvs = document.createElement('canvas');
    cvs.width = w; cvs.height = h;
    const ctx = cvs.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(src, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const g = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
    return { g, w, h, scale: w / sw };
  }

  // Égalisation d'histogramme : aide quand la lumière change (ombre, soir, hiver)
  function equalize(g) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < g.length; i++) hist[g[i]]++;
    const lut = new Uint8Array(256);
    let c = 0, min = 0;
    for (let i = 0; i < 256; i++) if (hist[i]) { min = hist[i]; break; }
    const den = Math.max(1, g.length - min);
    for (let i = 0; i < 256; i++) { c += hist[i]; lut[i] = Math.max(0, Math.round(((c - min) / den) * 255)); }
    for (let i = 0; i < g.length; i++) g[i] = lut[g[i]];
  }

  function resize(src, w, h, nw, nh) {
    const out = new Uint8Array(nw * nh);
    const sx = w / nw, sy = h / nh;
    for (let y = 0; y < nh; y++) {
      const fy = Math.min(h - 1.001, (y + 0.5) * sy - 0.5), y0 = Math.max(0, fy | 0), ty = Math.max(0, fy - y0);
      for (let x = 0; x < nw; x++) {
        const fx = Math.min(w - 1.001, (x + 0.5) * sx - 0.5), x0 = Math.max(0, fx | 0), tx = Math.max(0, fx - x0);
        const p = y0 * w + x0;
        const a = src[p] + (src[p + 1] - src[p]) * tx;
        const b = src[p + w] + (src[p + w + 1] - src[p + w]) * tx;
        out[y * nw + x] = a + (b - a) * ty;
      }
    }
    return out;
  }

  function blur(src, w, h) {
    const tmp = new Uint16Array(w * h), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let k = -2; k <= 2; k++) s += src[o + Math.min(w - 1, Math.max(0, x + k))];
        tmp[o + x] = s;
      }
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = -2; k <= 2; k++) s += tmp[Math.min(h - 1, Math.max(0, y + k)) * w + x];
      out[y * w + x] = s / 25;
    }
    return out;
  }

  function fast(img, w, h, t, b) {
    const off = CX.map((x, i) => x + CY[i] * w);
    const score = new Float32Array(w * h);
    const cand = [];
    for (let y = b; y < h - b; y++) {
      for (let x = b; x < w - b; x++) {
        const p = y * w + x, v = img[p], hi = v + t, lo = v - t;
        const a0 = img[p + off[0]], a4 = img[p + off[4]], a8 = img[p + off[8]], a12 = img[p + off[12]];
        const nb = (a0 > hi) + (a4 > hi) + (a8 > hi) + (a12 > hi);
        const nd = (a0 < lo) + (a4 < lo) + (a8 < lo) + (a12 < lo);
        if (nb < 2 && nd < 2) continue;
        let mb = 0, md = 0;
        for (let i = 0; i < 16; i++) {
          const q = img[p + off[i]];
          if (q > hi) mb |= 1 << i; else if (q < lo) md |= 1 << i;
        }
        if (!ARC[mb] && !ARC[md]) continue;
        let s = 0;
        for (let i = 0; i < 16; i++) { const dd = img[p + off[i]] - v; const ad = dd < 0 ? -dd : dd; if (ad > t) s += ad - t; }
        score[p] = s;
        cand.push(p);
      }
    }
    const pts = [];
    for (const p of cand) {
      const s = score[p];
      if (s >= score[p - 1] && s > score[p + 1] && s >= score[p - w - 1] && s >= score[p - w] && s >= score[p - w + 1] &&
          s > score[p + w - 1] && s > score[p + w] && s > score[p + w + 1]) pts.push(p);
    }
    return { pts, score };
  }

  // Garde les meilleurs points en les répartissant sur toute l'image
  function selectGrid(pts, score, w, h, want) {
    pts.sort((a, b) => score[b] - score[a]);
    const G = 6, cap = Math.ceil(want / (G * G)) * 2, cnt = new Uint16Array(G * G);
    const taken = new Uint8Array(pts.length), out = [];
    for (let i = 0; i < pts.length && out.length < want; i++) {
      const p = pts[i], x = p % w, y = (p / w) | 0;
      const c = Math.min(G - 1, (y * G / h) | 0) * G + Math.min(G - 1, (x * G / w) | 0);
      if (cnt[c] < cap) { cnt[c]++; out.push(p); taken[i] = 1; }
    }
    for (let i = 0; i < pts.length && out.length < want; i++) if (!taken[i]) out.push(pts[i]);
    return out;
  }

  function angle(img, w, x, y) {
    let m01 = 0, m10 = 0;
    const c = y * w + x;
    for (let u = -R; u <= R; u++) m10 += u * img[c + u];
    for (let v = 1; v <= R; v++) {
      let vs = 0;
      const d = UMAX[v];
      for (let u = -d; u <= d; u++) {
        const a = img[c + u + v * w], b = img[c + u - v * w];
        vs += a - b;
        m10 += u * (a + b);
      }
      m01 += v * vs;
    }
    return Math.atan2(m01, m10);
  }

  function describe(img, w, x, y, a, out, o) {
    const c = Math.cos(a), s = Math.sin(a), base = y * w + x;
    for (let k = 0; k < 8; k++) {
      let word = 0;
      for (let b = 0; b < 32; b++) {
        const i = (k * 32 + b) * 4;
        const x1 = PAT[i], y1 = PAT[i + 1], x2 = PAT[i + 2], y2 = PAT[i + 3];
        const p1 = base + Math.round(x1 * c - y1 * s) + Math.round(x1 * s + y1 * c) * w;
        const p2 = base + Math.round(x2 * c - y2 * s) + Math.round(x2 * s + y2 * c) * w;
        if (img[p1] < img[p2]) word |= 1 << b;
      }
      out[o + k] = word;
    }
  }

  /** Extrait les repères visuels d'une image, d'une vidéo ou d'un canvas. */
  function extract(src, maxDim, n) {
    maxDim = maxDim || 480; n = n || 500;
    const base = toGray(src, maxDim);
    equalize(base.g);
    const weights = [];
    for (let l = 0; l < LEVELS; l++) weights.push(Math.pow(1 / (SF * SF), l));
    const wsum = weights.reduce((a, b) => a + b, 0);
    const xs = [], ys = [], descs = [];
    let scale = 1;
    for (let l = 0; l < LEVELS; l++, scale *= SF) {
      const w = Math.round(base.w / scale), h = Math.round(base.h / scale);
      if (w < 2 * EDGE + 16 || h < 2 * EDGE + 16) break;
      const g = l === 0 ? base.g : resize(base.g, base.w, base.h, w, h);
      const want = Math.round(n * weights[l] / wsum);
      let t = 20, f = fast(g, w, h, t, EDGE);
      while (f.pts.length < want * 1.5 && t > 6) { t = Math.round(t / 1.6); f = fast(g, w, h, t, EDGE); }
      const sel = selectGrid(f.pts, f.score, w, h, want);
      const bl = blur(g, w, h);
      const d = new Uint32Array(sel.length * 8);
      sel.forEach((p, i) => {
        const x = p % w, y = (p / w) | 0;
        describe(bl, w, x, y, angle(bl, w, x, y), d, i * 8);
        xs.push(x * scale); ys.push(y * scale);
      });
      descs.push(d);
    }
    const N = xs.length, D = new Uint32Array(N * 8);
    let o = 0;
    for (const d of descs) { D.set(d, o); o += d.length; }
    return { n: N, x: Float32Array.from(xs), y: Float32Array.from(ys), d: D, w: base.w, h: base.h, scale: base.scale };
  }

  function pc(v) {
    v = v - ((v >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101)) >>> 24;
  }

  /** Paires (iRef, iQuery) fiables entre deux jeux de repères. */
  function match(q, r) {
    const best = new Int32Array(r.n).fill(-1), bestD = new Uint16Array(r.n).fill(999);
    const qd = q.d, rd = r.d;
    for (let i = 0; i < q.n; i++) {
      const o = i * 8;
      const a0 = qd[o], a1 = qd[o + 1], a2 = qd[o + 2], a3 = qd[o + 3], a4 = qd[o + 4], a5 = qd[o + 5], a6 = qd[o + 6], a7 = qd[o + 7];
      let b1 = 999, b2 = 999, bj = -1;
      for (let j = 0, p = 0; j < r.n; j++, p += 8) {
        let dd = pc(a0 ^ rd[p]) + pc(a1 ^ rd[p + 1]) + pc(a2 ^ rd[p + 2]) + pc(a3 ^ rd[p + 3]);
        if (dd >= b2) continue;
        dd += pc(a4 ^ rd[p + 4]) + pc(a5 ^ rd[p + 5]) + pc(a6 ^ rd[p + 6]) + pc(a7 ^ rd[p + 7]);
        if (dd < b1) { b2 = b1; b1 = dd; bj = j; } else if (dd < b2) b2 = dd;
      }
      if (bj >= 0 && b1 < 70 && b1 < 0.82 * b2 && b1 < bestD[bj]) { bestD[bj] = b1; best[bj] = i; }
    }
    const pairs = [];
    for (let j = 0; j < r.n; j++) if (best[j] >= 0) pairs.push([j, best[j]]);
    return pairs;
  }

  function solve(A, b, n) {
    for (let c = 0; c < n; c++) {
      let piv = c, mx = Math.abs(A[c * n + c]);
      for (let r = c + 1; r < n; r++) { const v = Math.abs(A[r * n + c]); if (v > mx) { mx = v; piv = r; } }
      if (mx < 1e-10) return null;
      if (piv !== c) {
        for (let k = 0; k < n; k++) { const t = A[c * n + k]; A[c * n + k] = A[piv * n + k]; A[piv * n + k] = t; }
        const t = b[c]; b[c] = b[piv]; b[piv] = t;
      }
      for (let r = c + 1; r < n; r++) {
        const f = A[r * n + c] / A[c * n + c];
        if (!f) continue;
        for (let k = c; k < n; k++) A[r * n + k] -= f * A[c * n + k];
        b[r] -= f * b[c];
      }
    }
    const x = new Float64Array(n);
    for (let r = n - 1; r >= 0; r--) {
      let s = b[r];
      for (let k = r + 1; k < n; k++) s -= A[r * n + k] * x[k];
      x[r] = s / A[r * n + r];
    }
    return x;
  }

  function norm(xs, ys, idx) {
    let mx = 0, my = 0;
    for (const i of idx) { mx += xs[i]; my += ys[i]; }
    mx /= idx.length; my /= idx.length;
    let d = 0;
    for (const i of idx) d += Math.hypot(xs[i] - mx, ys[i] - my);
    d /= idx.length;
    const s = d > 1e-9 ? Math.SQRT2 / d : 1;
    return { mx, my, s };
  }

  /** Homographie (moindres carrés normalisés) qui envoie (sx,sy) sur (dx,dy). */
  function homFit(sx, sy, dx, dy, idx) {
    const ns = norm(sx, sy, idx), nd = norm(dx, dy, idx);
    const A = new Float64Array(64), b = new Float64Array(8);
    const row = new Float64Array(8);
    const add = (val) => { for (let r = 0; r < 8; r++) { if (!row[r]) continue; b[r] += row[r] * val; for (let c = 0; c < 8; c++) A[r * 8 + c] += row[r] * row[c]; } };
    for (const i of idx) {
      const x = (sx[i] - ns.mx) * ns.s, y = (sy[i] - ns.my) * ns.s;
      const u = (dx[i] - nd.mx) * nd.s, v = (dy[i] - nd.my) * nd.s;
      row.set([x, y, 1, 0, 0, 0, -u * x, -u * y]); add(u);
      row.set([0, 0, 0, x, y, 1, -v * x, -v * y]); add(v);
    }
    const h = solve(A, b, 8);
    if (!h) return null;
    // H = Td^-1 * Hn * Ts
    const Hn = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
    const Ts = [ns.s, 0, -ns.s * ns.mx, 0, ns.s, -ns.s * ns.my, 0, 0, 1];
    const Tdi = [1 / nd.s, 0, nd.mx, 0, 1 / nd.s, nd.my, 0, 0, 1];
    const H = mul(Tdi, mul(Hn, Ts));
    const k = H[8];
    if (!isFinite(k) || Math.abs(k) < 1e-12) return null;
    for (let i = 0; i < 9; i++) H[i] /= k;
    return H;
  }

  function mul(A, B) {
    const C = new Array(9);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    return C;
  }

  function applyH(H, x, y) {
    const w = H[6] * x + H[7] * y + H[8];
    return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
  }

  /** Homographie à partir de 4 coins (pour le lissage en direct). */
  function fromCorners(src, dst) {
    return homFit(src.map(p => p[0]), src.map(p => p[1]), dst.map(p => p[0]), dst.map(p => p[1]), [0, 1, 2, 3]);
  }

  // La transformation doit rester plausible : quadrilatère convexe, taille raisonnable
  function plausible(H, w, h, qw, qh) {
    const c = [[0, 0], [w, 0], [w, h], [0, h]];
    for (const [x, y] of c) if (H[6] * x + H[7] * y + H[8] <= 0.05) return false;
    const p = c.map(([x, y]) => applyH(H, x, y));
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = p[i], b = p[(i + 1) % 4], d = p[(i + 2) % 4];
      const cr = (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]);
      const s = Math.sign(cr);
      if (!s || (sign && s !== sign)) return false;
      sign = s;
    }
    let area = 0;
    for (let i = 0; i < 4; i++) { const a = p[i], b = p[(i + 1) % 4]; area += a[0] * b[1] - b[0] * a[1]; }
    const ratio = Math.abs(area / 2) / (w * h);
    const qr = (w * h) / (qw * qh);
    return ratio * qr > 0.01 && ratio < 40;
  }

  function ransac(r, q, pairs, thr, iters) {
    const n = pairs.length;
    if (n < 8) return null;
    const sx = new Float64Array(n), sy = new Float64Array(n), dx = new Float64Array(n), dy = new Float64Array(n);
    pairs.forEach(([j, i], k) => { sx[k] = r.x[j]; sy[k] = r.y[j]; dx[k] = q.x[i]; dy[k] = q.y[i]; });
    const t2 = thr * thr;
    const count = (H, keep) => {
      let c = 0;
      for (let k = 0; k < n; k++) {
        const w = H[6] * sx[k] + H[7] * sy[k] + H[8];
        if (w <= 0) continue;
        const ex = (H[0] * sx[k] + H[1] * sy[k] + H[2]) / w - dx[k], ey = (H[3] * sx[k] + H[4] * sy[k] + H[5]) / w - dy[k];
        if (ex * ex + ey * ey < t2) { c++; if (keep) keep.push(k); }
      }
      return c;
    };
    let best = null, bestC = 0, maxIt = iters;
    for (let it = 0; it < maxIt; it++) {
      const s = [];
      let guard = 0;
      while (s.length < 4 && guard++ < 50) {
        const k = (Math.random() * n) | 0;
        if (s.includes(k)) continue;
        if (s.some(m => Math.hypot(sx[m] - sx[k], sy[m] - sy[k]) < 8 || Math.hypot(dx[m] - dx[k], dy[m] - dy[k]) < 4)) continue;
        s.push(k);
      }
      if (s.length < 4) continue;
      const H = homFit(sx, sy, dx, dy, s);
      if (!H || !plausible(H, r.w, r.h, q.w, q.h)) continue;
      const c = count(H);
      if (c > bestC) {
        bestC = c; best = H;
        const wr = c / n;
        maxIt = Math.min(iters, Math.ceil(Math.log(0.005) / Math.log(1 - Math.pow(wr, 4) + 1e-12)) + 10);
      }
    }
    if (!best || bestC < 8) return null;
    let H = best, inl = [];
    count(H, inl);
    for (let k = 0; k < 2; k++) {
      const H2 = homFit(sx, sy, dx, dy, inl);
      if (!H2 || !plausible(H2, r.w, r.h, q.w, q.h)) break;
      const inl2 = [];
      count(H2, inl2);
      if (inl2.length < inl.length) break;
      H = H2; inl = inl2;
    }
    // Les repères concordants doivent couvrir une vraie surface (pas un seul petit coin)
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
    for (const k of inl) { x0 = Math.min(x0, dx[k]); x1 = Math.max(x1, dx[k]); y0 = Math.min(y0, dy[k]); y1 = Math.max(y1, dy[k]); }
    const spread = ((x1 - x0) * (y1 - y0)) / (q.w * q.h);
    return { H, inl: inl.length, spread };
  }

  /**
   * Compare une vue à une liste de candidats {feats, ...}.
   * Renvoie, du meilleur au moins bon : {c, inl, matches, H, conf, ok}
   */
  function recognize(q, cands) {
    const out = [];
    const thr = Math.max(3, Math.max(q.w, q.h) / 110);
    for (const c of cands) {
      const pairs = match(q, c.feats);
      let res = null;
      if (pairs.length >= 8) res = ransac(c.feats, q, pairs, thr, 600);
      const inl = res ? res.inl : 0;
      const ratio = pairs.length ? inl / pairs.length : 0;
      const conf = res ? Math.max(0, Math.min(1, (inl - 10) / 35)) * Math.min(1, ratio * 3) : 0;
      const ok = !!res && inl >= 15 && ratio >= 0.12 && res.spread > 0.004;
      out.push({ c, inl, matches: pairs.length, H: res && res.H, conf, ok });
    }
    out.sort((a, b) => (b.ok - a.ok) || (b.inl - a.inl));
    return out;
  }

  window.Vision = { extract, match, recognize, applyH, fromCorners, homFit };
})();
