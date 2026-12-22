// Client-side Pokémon Card Grading Estimator (100% browser HTML5 Canvas — zero server memory overhead)
(() => {
  const $ = s => document.querySelector(s);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const roundHalf = v => Math.round(clamp(v, 1, 10) * 2) / 2;
  const fmtRatio = p => {
    const a = Math.round(clamp(p, 1, 99));
    const b = 100 - a;
    return a >= b ? `${a}/${b}` : `${b}/${a}`;
  };
  const worstPct = p => Math.max(p, 100 - p);

  // Per-side state: image, offscreen canvas, normalized guides [0..1], analysis result
  const sides = {
    front: { img: null, canvas: null, ctx: null, w: 0, h: 0, guides: null, drag: null, metrics: null },
    back: { img: null, canvas: null, ctx: null, w: 0, h: 0, guides: null, drag: null, metrics: null },
  };
  let activeCamSide = null, camStream = null;

  const DEFECTS = [
    { id: 'printLines', label: 'Faint print lines / factory holo lines', desc: 'Common factory foil lines visible under angled light', surfPen: 0.5, cap: null },
    { id: 'lightScratches', label: 'Light holo / surface scratches', desc: 'Fine hairline scratches on holofoil or gloss', surfPen: 1.0, cap: 9 },
    { id: 'heavyScratches', label: 'Noticeable scratches, scuffs, or clouding', desc: 'Visible wear across the card face or back', surfPen: 2.5, cap: 7.5 },
    { id: 'dent', label: 'Minor dent, dimple, or binder ding', desc: 'Small indentation (PSA/CGC typically cap at 6)', surfPen: 3.5, cap: 6 },
    { id: 'crease', label: 'Crease or fold line', desc: 'Paper fiber break or bend line (caps grade around 4–5)', surfPen: 5.0, cap: 4.5 },
    { id: 'stain', label: 'Stain, wax, or water/moisture damage', desc: 'Discoloration, spotting, or warping', surfPen: 4.0, cap: 5 },
    { id: 'altered', label: 'Ink / writing, trimming, or re-coloring', desc: 'Triggers MK qualifier or Authentic / Ungradable rejection', surfPen: 6.0, cap: 0, altered: true },
  ];

  // ---------- Auto-detect card outer box & inner artwork/frame border ----------
  function autoDetectGuides(ctx, w, h, sideName) {
    const data = ctx.getImageData(0, 0, w, h).data;
    // Sample background color from the 4 outer image corners (5x5 patches)
    const bgSamples = [];
    const samplePatch = (sx, sy) => {
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = sy; y < sy + 5 && y < h; y++) {
        for (let x = sx; x < sx + 5 && x < w; x++) {
          const i = (y * w + x) * 4;
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
        }
      }
      if (n) bgSamples.push([r / n, g / n, b / n]);
    };
    samplePatch(2, 2); samplePatch(w - 7, 2); samplePatch(2, h - 7); samplePatch(w - 7, h - 7);
    const bg = [0, 1, 2].map(c => bgSamples.reduce((a, s) => a + s[c], 0) / bgSamples.length);

    const diffBg = (x, y) => {
      const i = (y * w + x) * 4;
      return Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
    };

    // Scan inward from each edge along central 60% band to find card outer edges
    const thresh = 42;
    const findEdge = (axis, fromStart) => {
      const maxLen = axis === 'x' ? w : h;
      const otherLen = axis === 'x' ? h : w;
      const o0 = Math.floor(otherLen * 0.2), o1 = Math.floor(otherLen * 0.8);
      const step = Math.max(1, Math.floor((o1 - o0) / 40));
      const limit = Math.floor(maxLen * 0.35);
      for (let d = 2; d < limit; d++) {
        const pos = fromStart ? d : maxLen - 1 - d;
        let hits = 0, total = 0;
        for (let o = o0; o < o1; o += step) {
          total++;
          const val = axis === 'x' ? diffBg(pos, o) : diffBg(o, pos);
          if (val > thresh) hits++;
        }
        if (hits / total > 0.55) return pos / maxLen;
      }
      return fromStart ? 0.06 : 0.94;
    };

    let oL = findEdge('x', true), oR = findEdge('x', false);
    let oT = findEdge('y', true), oB = findEdge('y', false);
    if (oR - oL < 0.35) { oL = 0.06; oR = 0.94; }
    if (oB - oT < 0.35) { oT = 0.05; oB = 0.95; }

    // Detect inner border/frame transition (Pokémon borders are ~5-9% of card width on each side)
    const cw = (oR - oL) * w, ch = (oB - oT) * h;
    const px = (x, y) => {
      const cx = clamp(Math.round(x), 0, w - 1), cy = clamp(Math.round(y), 0, h - 1);
      const i = (cy * w + cx) * 4;
      return [data[i], data[i + 1], data[i + 2]];
    };
    const colDist = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);

    const detectInner = (edge) => {
      const minFrac = 0.035, maxFrac = 0.14;
      const samples = 24;
      let bestGrad = -1, bestFrac = sideName === 'back' ? 0.085 : 0.065;
      // Sample border reference color near 2% inside outer edge
      const refColors = [];
      for (let s = 0; s < samples; s++) {
        const t = 0.22 + (0.56 * s) / (samples - 1);
        if (edge === 'L') refColors.push(px(oL * w + cw * 0.022, oT * h + ch * t));
        if (edge === 'R') refColors.push(px(oR * w - cw * 0.022, oT * h + ch * t));
        if (edge === 'T') refColors.push(px(oL * w + cw * t, oT * h + ch * 0.022));
        if (edge === 'B') refColors.push(px(oL * w + cw * t, oB * h - ch * 0.022));
      }
      const ref = [0, 1, 2].map(c => refColors.reduce((a, b) => a + b[c], 0) / refColors.length);

      for (let f = minFrac; f <= maxFrac; f += 0.004) {
        let gradSum = 0;
        for (let s = 0; s < samples; s++) {
          const t = 0.22 + (0.56 * s) / (samples - 1);
          let p1, p2;
          if (edge === 'L') { p1 = px(oL * w + cw * (f - 0.008), oT * h + ch * t); p2 = px(oL * w + cw * (f + 0.008), oT * h + ch * t); }
          if (edge === 'R') { p1 = px(oR * w - cw * (f - 0.008), oT * h + ch * t); p2 = px(oR * w - cw * (f + 0.008), oT * h + ch * t); }
          if (edge === 'T') { p1 = px(oL * w + cw * t, oT * h + ch * (f - 0.008)); p2 = px(oL * w + cw * t, oT * h + ch * (f + 0.008)); }
          if (edge === 'B') { p1 = px(oL * w + cw * t, oB * h - ch * (f - 0.008)); p2 = px(oL * w + cw * t, oB * h - ch * (f + 0.008)); }
          const g = colDist(p1, p2) + colDist(p2, ref) * 0.35;
          gradSum += g;
        }
        if (gradSum > bestGrad) { bestGrad = gradSum; bestFrac = f; }
      }
      return bestFrac;
    };

    const fL = detectInner('L'), fR = detectInner('R'), fT = detectInner('T'), fB = detectInner('B');
    return {
      oL, oR, oT, oB,
      iL: oL + (oR - oL) * fL,
      iR: oR - (oR - oL) * fR,
      iT: oT + (oB - oT) * fT,
      iB: oB - (oB - oT) * fB,
    };
  }

  // ---------- Pixel-level analysis for Centering, Corners, Edges, Surface ----------
  function analyzeSide(sideName) {
    const st = sides[sideName];
    if (!st.ctx || !st.guides) return null;
    const { ctx, w, h, guides: g } = st;
    const data = ctx.getImageData(0, 0, w, h).data;

    // 1. Centering ratios from guides
    const leftBorder = Math.max(0.001, g.iL - g.oL);
    const rightBorder = Math.max(0.001, g.oR - g.iR);
    const topBorder = Math.max(0.001, g.iT - g.oT);
    const botBorder = Math.max(0.001, g.oB - g.iB);
    const lrPct = (leftBorder / (leftBorder + rightBorder)) * 100;
    const tbPct = (topBorder / (topBorder + botBorder)) * 100;
    const worst = Math.max(worstPct(lrPct), worstPct(tbPct));

    // Helper: inspect pixel (x, y) -> { r, g, b, lum, sat }
    const pix = (x, y) => {
      const cx = clamp(Math.round(x), 0, w - 1), cy = clamp(Math.round(y), 0, h - 1);
      const i = (cy * w + cx) * 4;
      const r = data[i], gr = data[i + 1], b = data[i + 2];
      const max = Math.max(r, gr, b), min = Math.min(r, gr, b);
      const lum = 0.299 * r + 0.587 * gr + 0.114 * b;
      const sat = max === 0 ? 0 : (max - min) / max;
      return { r, g: gr, b, lum, sat };
    };

    const ox0 = g.oL * w, ox1 = g.oR * w, oy0 = g.oT * h, oy1 = g.oB * h;
    const cw = Math.max(20, ox1 - ox0), ch = Math.max(20, oy1 - oy0);

    // Estimate average border luminance inside the outer border band (to detect whitening spikes against it)
    let bLumSum = 0, bCount = 0;
    for (let k = 0; k < 40; k++) {
      const t = 0.15 + 0.7 * (k / 39);
      bLumSum += pix(ox0 + cw * 0.025, oy0 + ch * t).lum;
      bLumSum += pix(ox1 - cw * 0.025, oy0 + ch * t).lum;
      bLumSum += pix(ox0 + cw * t, oy0 + ch * 0.025).lum;
      bLumSum += pix(ox0 + cw * t, oy1 - ch * 0.025).lum;
      bCount += 4;
    }
    const borderLum = bLumSum / bCount;
    // On darker borders (blue Pokémon back, dark Japanese border, silver/yellow border), whitening shows as bright low-sat pixels
    const whiteThresh = Math.max(198, Math.min(238, borderLum + 48));

    // 2. Corners analysis (4 corners: TL, TR, BL, BR)
    const cornerSize = Math.max(14, Math.round(Math.min(cw, ch) * 0.085));
    const cornerDefs = [
      { key: 'TL', label: 'Top-Left', x: ox0, y: oy0, dx: 1, dy: 1 },
      { key: 'TR', label: 'Top-Right', x: ox1 - cornerSize, y: oy0, dx: -1, dy: 1 },
      { key: 'BL', label: 'Bottom-Left', x: ox0, y: oy1 - cornerSize, dx: 1, dy: -1 },
      { key: 'BR', label: 'Bottom-Right', x: ox1 - cornerSize, y: oy1 - cornerSize, dx: -1, dy: -1 },
    ];
    const corners = cornerDefs.map(cd => {
      let whitePx = 0, frayedPx = 0, totalPx = 0;
      const sx = clamp(Math.round(cd.x), 0, w - cornerSize);
      const sy = clamp(Math.round(cd.y), 0, h - cornerSize);
      // Inspect rim arc (2..cornerSize*0.65 from corner vertex)
      for (let yy = 0; yy < cornerSize; yy++) {
        for (let xx = 0; xx < cornerSize; xx++) {
          // Local coords relative to outer corner tip
          const rx = cd.dx === 1 ? xx : (cornerSize - 1 - xx);
          const ry = cd.dy === 1 ? yy : (cornerSize - 1 - yy);
          const dist = Math.hypot(rx, ry);
          if (dist < cornerSize * 0.16 || dist > cornerSize * 0.85) continue;
          // Only inspect near the outer rim of the corner
          if (rx > cornerSize * 0.35 && ry > cornerSize * 0.35) continue;
          totalPx++;
          const p = pix(sx + xx, sy + yy);
          const isWhite = p.lum > whiteThresh && p.sat < 0.24;
          if (isWhite) whitePx++;
          // Check abrupt pixel-to-neighbor roughness (chipping/fraying)
          const pn = pix(sx + xx + cd.dx, sy + yy + cd.dy);
          if (Math.abs(p.lum - pn.lum) > 48 && p.lum > borderLum + 25) frayedPx++;
        }
      }
      const whiteRatio = totalPx ? whitePx / totalPx : 0;
      const frayRatio = totalPx ? frayedPx / totalPx : 0;
      // Score 1..10
      const penalty = whiteRatio * 22 + frayRatio * 14;
      const score = roundHalf(10 - penalty);
      // Create zoomed thumbnail dataURL
      const tc = document.createElement('canvas');
      tc.width = 76; tc.height = 76;
      const tctx = tc.getContext('2d');
      tctx.imageSmoothingEnabled = false;
      tctx.drawImage(st.canvas, sx, sy, cornerSize, cornerSize, 0, 0, 76, 76);
      return {
        key: cd.key, label: cd.label, score,
        whitePct: +(whiteRatio * 100).toFixed(1),
        thumb: tc.toDataURL('image/jpeg', 0.85),
        note: score >= 9.5 ? 'Sharp' : score >= 8.5 ? 'Minor speck' : score >= 7 ? 'Light whitening' : 'Visible wear',
      };
    });
    const cornerAvg = corners.reduce((a, c) => a + c.score, 0) / 4;
    const cornerMin = Math.min(...corners.map(c => c.score));
    // Grading companies weight the worst corner heavily
    const cornersScore = roundHalf(cornerMin * 0.65 + cornerAvg * 0.35);

    // 3. Edges analysis (4 edges: Top, Right, Bottom, Left)
    const stripThick = Math.max(3, Math.round(Math.min(cw, ch) * 0.018));
    const edgeDefs = [
      { key: 'Top', horiz: true, x0: ox0 + cornerSize, y0: oy0 + 1, len: cw - cornerSize * 2 },
      { key: 'Bottom', horiz: true, x0: ox0 + cornerSize, y0: oy1 - stripThick - 1, len: cw - cornerSize * 2 },
      { key: 'Left', horiz: false, x0: ox0 + 1, y0: oy0 + cornerSize, len: ch - cornerSize * 2 },
      { key: 'Right', horiz: false, x0: ox1 - stripThick - 1, y0: oy0 + cornerSize, len: ch - cornerSize * 2 },
    ];
    const edges = edgeDefs.map(ed => {
      let whitePx = 0, nickPx = 0, totalPx = 0;
      const steps = Math.max(40, Math.min(180, Math.round(ed.len)));
      for (let s = 0; s < steps; s++) {
        const pos = (ed.len * s) / steps;
        let prevLum = null;
        for (let t = 0; t < stripThick; t++) {
          const x = ed.horiz ? ed.x0 + pos : ed.x0 + t;
          const y = ed.horiz ? ed.y0 + t : ed.y0 + pos;
          const p = pix(x, y);
          totalPx++;
          if (p.lum > whiteThresh && p.sat < 0.24) whitePx++;
          if (prevLum !== null && Math.abs(p.lum - prevLum) > 52 && p.lum > borderLum + 25) nickPx++;
          prevLum = p.lum;
        }
      }
      const whiteRatio = totalPx ? whitePx / totalPx : 0;
      const nickRatio = totalPx ? nickPx / totalPx : 0;
      const score = roundHalf(10 - (whiteRatio * 20 + nickRatio * 14));
      return { key: ed.key, score, whitePct: +(whiteRatio * 100).toFixed(1) };
    });
    const edgeAvg = edges.reduce((a, e) => a + e.score, 0) / 4;
    const edgeMin = Math.min(...edges.map(e => e.score));
    const edgesScore = roundHalf(edgeMin * 0.6 + edgeAvg * 0.4);

    // 4. Surface analysis (interior region inside inner guides)
    const ix0 = Math.round(g.iL * w), ix1 = Math.round(g.iR * w);
    const iy0 = Math.round(g.iT * h), iy1 = Math.round(g.iB * h);
    const step = Math.max(2, Math.round(Math.min(ix1 - ix0, iy1 - iy0) / 90));
    let glarePx = 0, spotPx = 0, totalS = 0;
    for (let y = iy0 + step; y < iy1 - step; y += step) {
      for (let x = ix0 + step; x < ix1 - step; x += step) {
        const p = pix(x, y);
        totalS++;
        if (p.lum > 246 && p.sat < 0.08) glarePx++;
        // Isolated anomaly compared to 4-neighbors (spot / sharp scratch)
        const nAvg = (pix(x - step, y).lum + pix(x + step, y).lum + pix(x, y - step).lum + pix(x, y + step).lum) / 4;
        if (Math.abs(p.lum - nAvg) > 62) spotPx++;
      }
    }
    const glarePct = totalS ? (glarePx / totalS) * 100 : 0;
    const anomPct = totalS ? (spotPx / totalS) * 100 : 0;
    // Note: artwork naturally has edges/contrast, so calibrate anomaly penalty gently and warn on glare
    const surfPenalty = Math.max(0, (anomPct - 3.2) * 0.35) + (glarePct > 8 ? 0.5 : 0);
    const surfaceScore = roundHalf(clamp(9.8 - surfPenalty, 5.5, 10));

    return {
      centering: { lrPct, tbPct, lrText: fmtRatio(lrPct), tbText: fmtRatio(tbPct), worst },
      corners, cornersScore,
      edges, edgesScore,
      surfaceScore, glarePct: +glarePct.toFixed(1), anomPct: +anomPct.toFixed(1),
    };
  }

  // ---------- Published Grading Standards Mapping (PSA, BGS, CGC, SGC) ----------
  function bgsCenteringSubgrade(frontWorst, backWorst, frontLR, frontTB) {
    // BGS official standards:
    // 10 = 50/50 front & <=55/45 back
    // 9.5 = 50/50 one way & <=55/45 other way, <=60/40 back
    // 9 = <=55/45 front & <=70/30 back
    // 8 = <=60/40 front & <=80/20 back
    // 7 = <=65/35 front & <=90/10 back
    // 6 = <=70/30 front & <=95/5 back
    const fMin = Math.min(worstPct(frontLR), worstPct(frontTB));
    const fMax = Math.max(worstPct(frontLR), worstPct(frontTB));
    const b = backWorst ?? 55;
    if (fMax <= 51.2 && b <= 55.5) return 10;
    if (fMin <= 51.2 && fMax <= 55.5 && b <= 60.5) return 9.5;
    if (fMax <= 55.5 && b <= 70.5) return 9;
    if (fMax <= 58.0 && b <= 75.5) return 8.5;
    if (fMax <= 60.5 && b <= 80.5) return 8;
    if (fMax <= 63.0 && b <= 85.5) return 7.5;
    if (fMax <= 65.5 && b <= 90.5) return 7;
    if (fMax <= 70.5 && b <= 95.5) return 6;
    if (fMax <= 75.5) return 5;
    if (fMax <= 80.5) return 4;
    if (fMax <= 85.5) return 3;
    return 2;
  }

  function psaCenteringCap(frontWorst, backWorst) {
    const f = frontWorst, b = backWorst ?? 60;
    if (f <= 55.5 && b <= 75.5) return 10;
    if (f <= 60.5 && b <= 90.5) return 9;
    if (f <= 65.5 && b <= 90.5) return 8;
    if (f <= 70.5 && b <= 90.5) return 7;
    if (f <= 80.5 && b <= 90.5) return 6;
    if (f <= 85.5 && b <= 90.5) return 5;
    return 4;
  }

  function cgcCenteringCap(frontWorst, backWorst) {
    const f = frontWorst, b = backWorst ?? 60;
    if (f <= 51.2 && b <= 55.5) return 10.5; // eligible for Pristine 10
    if (f <= 55.5 && b <= 75.5) return 10;   // eligible for Gem Mint 10
    if (f <= 57.5 && b <= 80.5) return 9.5;
    if (f <= 60.5 && b <= 90.5) return 9;
    if (f <= 65.5 && b <= 90.5) return 8;
    if (f <= 70.5 && b <= 90.5) return 7;
    return 6;
  }

  function sgcCenteringCap(frontWorst) {
    const f = frontWorst;
    if (f <= 51.2) return 10.5; // Gold Label 10 Pristine eligible
    if (f <= 55.5) return 10;   // Gem Mint 10
    if (f <= 58.0) return 9.5;
    if (f <= 60.5) return 9;
    if (f <= 65.5) return 8.5;
    if (f <= 70.5) return 7.5;
    if (f <= 75.5) return 6;
    if (f <= 80.5) return 5;
    return 4;
  }

  function computeCompanyGrades() {
    const f = sides.front.metrics;
    const b = sides.back.metrics;
    if (!f && !b) return null;

    // Collect checked defects
    const activeDefects = DEFECTS.filter(d => $(`#def_${d.id}`)?.checked);
    const surfDefectPen = activeDefects.reduce((s, d) => s + d.surfPen, 0);
    const defectCaps = activeDefects.filter(d => d.cap !== null).map(d => d.cap);
    const hardCap = defectCaps.length ? Math.min(...defectCaps) : 10;
    const isAltered = activeDefects.some(d => d.altered);

    // Combine front & back subgrades
    const frontWorst = f ? f.centering.worst : b.centering.worst;
    const backWorst = b ? b.centering.worst : null;
    const frontLR = f ? f.centering.lrPct : 50;
    const frontTB = f ? f.centering.tbPct : 50;

    // Corners & Edges: back whitening on Pokémon blue backs is critical, so weight both heavily + worst side
    const cornersRaw = f && b
      ? Math.min(f.cornersScore, b.cornersScore) * 0.6 + ((f.cornersScore + b.cornersScore) / 2) * 0.4
      : (f ? f.cornersScore : b.cornersScore);
    const edgesRaw = f && b
      ? Math.min(f.edgesScore, b.edgesScore) * 0.6 + ((f.edgesScore + b.edgesScore) / 2) * 0.4
      : (f ? f.edgesScore : b.edgesScore);
    const surfBase = f && b ? (f.surfaceScore * 0.65 + b.surfaceScore * 0.35) : (f ? f.surfaceScore : b.surfaceScore);

    const cornersSub = roundHalf(cornersRaw);
    const edgesSub = roundHalf(edgesRaw);
    const surfaceSub = roundHalf(clamp(surfBase - surfDefectPen, 1, 10));
    const bgsCentSub = bgsCenteringSubgrade(frontWorst, backWorst, frontLR, frontTB);
    // General centering subgrade (1..10)
    const generalCentSub = roundHalf(frontWorst <= 51.2 ? 10 : frontWorst <= 55.5 ? 9.5 : frontWorst <= 60.5 ? 9 : frontWorst <= 65.5 ? 8 : frontWorst <= 70.5 ? 7 : 6);

    // --- 1. PSA (1–10 whole grades, no 9.5) ---
    let psaNum, psaLabel, psaNote;
    if (isAltered) {
      psaNum = 'AUTH / N/A'; psaLabel = 'Altered / MK Qualifier';
      psaNote = 'Writing/ink receives an MK qualifier; trimming or re-coloring is rejected as Ungradable (N1/N4).';
    } else {
      const cCap = psaCenteringCap(frontWorst, backWorst);
      const minPhys = Math.min(cornersSub, edgesSub, surfaceSub);
      const avgPhys = (cornersSub + edgesSub + surfaceSub) / 3;
      let est = Math.min(cCap, hardCap);
      if (minPhys >= 9.5 && avgPhys >= 9.65 && cCap >= 10) est = Math.min(est, 10);
      else if (minPhys >= 8.5 && avgPhys >= 8.9) est = Math.min(est, 9);
      else if (minPhys >= 7.5 && avgPhys >= 8.0) est = Math.min(est, 8);
      else if (minPhys >= 6.5 && avgPhys >= 7.0) est = Math.min(est, 7);
      else est = Math.min(est, Math.max(1, Math.floor(minPhys)));
      psaNum = Math.max(1, Math.min(10, Math.round(est)));
      const PSA_NAMES = { 10: 'Gem Mint', 9: 'Mint', 8: 'NM-MT', 7: 'Near Mint', 6: 'EX-MT', 5: 'Excellent', 4: 'VG-EX', 3: 'Very Good', 2: 'Good', 1: 'Poor' };
      psaLabel = `PSA ${psaNum} ${PSA_NAMES[psaNum] || ''}`;
      psaNote = cCap < 10 ? `Front centering (${f ? f.centering.lrText + ' / ' + f.centering.tbText : 'back only'}) caps PSA at ${cCap}.` : 'Meets PSA 10 centering tolerance (≤55/45 front, ≤75/25 back).';
    }

    // --- 2. BGS / Beckett (real subgrade weighting rule) ---
    let bgsNum, bgsLabel, bgsNote;
    const bgsSubs = { centering: bgsCentSub, corners: cornersSub, edges: edgesSub, surface: surfaceSub };
    if (isAltered) {
      bgsNum = 'N/A'; bgsLabel = 'Altered / Ungradable';
      bgsNote = 'Beckett does not assign a numeric grade to trimmed or altered cards.';
    } else {
      const vals = [bgsSubs.centering, bgsSubs.corners, bgsSubs.edges, bgsSubs.surface].sort((a, b) => a - b);
      const minSub = vals[0];
      const avgSub = vals.reduce((a, b) => a + b, 0) / 4;
      let est;
      if (vals.every(v => v === 10)) {
        est = 10; bgsLabel = 'BGS 10 Black Label';
      } else if (vals[0] === 9.5 && vals[1] === 10 && vals[2] === 10 && vals[3] === 10) {
        est = 10; bgsLabel = 'BGS 10 Pristine';
      } else {
        // Real Beckett rule: final grade cannot exceed lowest subgrade + 0.5 (and +0.5 requires strong other subgrades)
        const maxAllowed = Math.min(9.5, minSub + 0.5);
        est = roundHalf(Math.min(maxAllowed, avgSub, hardCap));
        if (est === 9.5 && vals.filter(v => v >= 9.5).length < 3) est = 9;
        const BGS_NAMES = { 9.5: 'Gem Mint', 9: 'Mint', 8.5: 'NM-MT+', 8: 'NM-MT', 7.5: 'Near Mint+', 7: 'Near Mint', 6.5: 'EX-MT+', 6: 'EX-MT' };
        bgsLabel = `BGS ${est} ${BGS_NAMES[est] || ''}`.trim();
      }
      bgsNum = est;
      const lowestName = Object.entries(bgsSubs).sort((a, b) => a[1] - b[1])[0][0];
      bgsNote = `Subgrades: C ${bgsSubs.centering} · Co ${bgsSubs.corners} · E ${bgsSubs.edges} · S ${bgsSubs.surface}. Lowest subgrade (${lowestName}) governs BGS cap.`;
    }

    // --- 3. CGC Cards (Pristine 10, Gem Mint 10, Mint+ 9.5, Mint 9...) ---
    let cgcNum, cgcLabel, cgcNote;
    if (isAltered) {
      cgcNum = 'N/A'; cgcLabel = 'Altered / Qualified';
      cgcNote = 'CGC rejects trimmed/re-colored cards and uses green Qualified labels for severe ink/marks.';
    } else {
      const cCap = cgcCenteringCap(frontWorst, backWorst);
      const minPhys = Math.min(cornersSub, edgesSub, surfaceSub);
      const avgPhys = (cornersSub + edgesSub + surfaceSub) / 3;
      if (cCap >= 10.5 && minPhys === 10 && hardCap >= 10) {
        cgcNum = '10P'; cgcLabel = 'CGC Pristine 10';
        cgcNote = '50/50 centering and virtually flawless under 10× magnification.';
      } else if (cCap >= 10 && minPhys >= 9.5 && avgPhys >= 9.65 && hardCap >= 10) {
        cgcNum = '10'; cgcLabel = 'CGC Gem Mint 10';
        cgcNote = 'Meets CGC Gem Mint 10 (≤55/45 front, ≤75/25 back, near-perfect surface/corners).';
      } else {
        let est = roundHalf(Math.min(cCap, hardCap, minPhys + 0.5, avgPhys));
        if (est >= 10) est = 9.5;
        cgcNum = String(est);
        const CGC_NAMES = { 9.5: 'Mint+', 9: 'Mint', 8.5: 'NM/Mint+', 8: 'NM/Mint', 7.5: 'NM+', 7: 'NM', 6.5: 'EX/NM+', 6: 'EX/NM' };
        cgcLabel = `CGC ${est} ${CGC_NAMES[est] || ''}`.trim();
        cgcNote = cCap < 10 ? `Centering limits CGC to ${cCap} max.` : `Physical subgrades (min ${minPhys}) set the CGC estimate.`;
      }
    }

    // --- 4. SGC (Gold Label 10 Pristine, 10 Gem Mint, 9.5 Mint+, 9 Mint...) ---
    let sgcNum, sgcLabel, sgcNote;
    if (isAltered) {
      sgcNum = 'A'; sgcLabel = 'Authentic / Altered';
      sgcNote = 'SGC encapsulates altered/trimmed cards as Authentic only or declines grading.';
    } else {
      const cCap = sgcCenteringCap(frontWorst);
      const minPhys = Math.min(cornersSub, edgesSub, surfaceSub);
      const avgPhys = (cornersSub + edgesSub + surfaceSub) / 3;
      if (cCap >= 10.5 && minPhys === 10 && hardCap >= 10) {
        sgcNum = '10P'; sgcLabel = 'SGC 10 Pristine (Gold)';
        sgcNote = 'Meets SGC Gold Label 10 Pristine (50/50 centering + flawless card).';
      } else if (cCap >= 10 && minPhys >= 9.5 && avgPhys >= 9.6 && hardCap >= 10) {
        sgcNum = '10'; sgcLabel = 'SGC 10 Gem Mint';
        sgcNote = 'Meets SGC 10 Gem Mint (≤55/45 front centering, sharp corners/edges).';
      } else {
        let est = roundHalf(Math.min(cCap, hardCap, minPhys + 0.5, avgPhys));
        if (est >= 10) est = 9.5;
        sgcNum = String(est);
        const SGC_NAMES = { 9.5: 'Mint+', 9: 'Mint', 8.5: 'NM-MT+', 8: 'NM-MT', 7.5: 'NM+', 7: 'NM', 6.5: 'EX-NM+', 6: 'EX-NM' };
        sgcLabel = `SGC ${est} ${SGC_NAMES[est] || ''}`.trim();
        sgcNote = cCap < 10 ? `Front centering caps SGC at ${cCap}.` : `Corners/edges/surface (min ${minPhys}) determine the SGC estimate.`;
      }
    }

    // Factors: what helped vs what lowered the grade
    const helped = [], lowered = [];
    if (frontWorst <= 52) helped.push(`Near-perfect front centering (${f ? f.centering.lrText + ' L/R, ' + f.centering.tbText + ' T/B' : 'estimated'})`);
    else if (frontWorst <= 55.5) helped.push(`Front centering is within Gem Mint 55/45 tolerance (${f ? f.centering.lrText + ' L/R, ' + f.centering.tbText + ' T/B' : ''})`);
    else lowered.push(`Off-center front (${f ? f.centering.lrText + ' L/R, ' + f.centering.tbText + ' T/B' : ''}) exceeds the 55/45 Gem Mint threshold`);

    if (b) {
      if (backWorst <= 60) helped.push(`Strong back centering (${b.centering.lrText} L/R, ${b.centering.tbText} T/B)`);
      else if (backWorst > 75.5) lowered.push(`Back centering (${b.centering.lrText} L/R, ${b.centering.tbText} T/B) exceeds PSA/CGC 75/25 Gem Mint limit`);
    } else {
      lowered.push('Back photo not uploaded yet — upload the back of the card to check blue-border whitening and back centering');
    }

    if (cornersSub >= 9.5) helped.push(`Clean, sharp corners (${cornersSub}/10)`);
    else lowered.push(`Corner whitening or wear detected (${cornersSub}/10)`);

    if (edgesSub >= 9.5) helped.push(`Clean edges with minimal whitening/silvering (${edgesSub}/10)`);
    else lowered.push(`Edge whitening or chipping detected (${edgesSub}/10)`);

    if (surfaceSub >= 9.5) helped.push(`Clean surface scan (${surfaceSub}/10)`);
    else lowered.push(`Surface flaws or reported defects lowered surface subgrade (${surfaceSub}/10)`);

    for (const d of activeDefects) lowered.push(`Reported defect: ${d.label}`);
    if ((f && f.glarePct > 8) || (b && b.glarePct > 8)) lowered.push('Strong lighting glare detected on photo — re-shooting under diffuse light improves accuracy');

    return {
      subgrades: { centering: generalCentSub, bgsCentering: bgsCentSub, corners: cornersSub, edges: edgesSub, surface: surfaceSub },
      companies: [
        { co: 'PSA', badge: psaNum, label: psaLabel, note: psaNote, cls: 'co-psa' },
        { co: 'BGS / Beckett', badge: bgsNum, label: bgsLabel, note: bgsNote, cls: 'co-bgs' },
        { co: 'CGC Cards', badge: cgcNum, label: cgcLabel, note: cgcNote, cls: 'co-cgc' },
        { co: 'SGC', badge: sgcNum, label: sgcLabel, note: sgcNote, cls: 'co-sgc' },
      ],
      helped, lowered,
      bothSides: Boolean(f && b),
    };
  }

  // ---------- Interactive Canvas Rendering & Guide Dragging ----------
  function drawSideCanvas(sideName) {
    const st = sides[sideName];
    const vis = $(`#gCanvas_${sideName}`);
    if (!vis || !st.canvas) return;
    vis.width = st.w; vis.height = st.h;
    const ctx = vis.getContext('2d');
    ctx.drawImage(st.canvas, 0, 0);

    const g = st.guides;
    if (!g) return;
    const x0 = g.oL * st.w, x1 = g.oR * st.w, y0 = g.oT * st.h, y1 = g.oB * st.h;
    const ix0 = g.iL * st.w, ix1 = g.iR * st.w, iy0 = g.iT * st.h, iy1 = g.iB * st.h;

    // Dim outside card slightly
    ctx.fillStyle = 'rgba(0,0,0,0.38)';
    ctx.fillRect(0, 0, st.w, y0);
    ctx.fillRect(0, y1, st.w, st.h - y1);
    ctx.fillRect(0, y0, x0, y1 - y0);
    ctx.fillRect(x1, y0, st.w - x1, y1 - y0);

    // Outer card boundary (cyan)
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = Math.max(2, st.w / 220);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);

    // Inner artwork/border frame (amber dashed)
    ctx.save();
    ctx.strokeStyle = '#facc15';
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = Math.max(2, st.w / 240);
    ctx.strokeRect(ix0, iy0, ix1 - ix0, iy1 - iy0);
    ctx.restore();

    // Draw draggable handle knobs on each of the 8 lines
    const r = Math.max(6, Math.min(11, st.w / 55));
    const handles = getHandles(st);
    for (const h of handles) {
      ctx.beginPath();
      ctx.arc(h.px, h.py, r, 0, Math.PI * 2);
      ctx.fillStyle = h.outer ? '#38bdf8' : '#facc15';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#0b0d14';
      ctx.stroke();
    }
  }

  function getHandles(st) {
    const g = st.guides, w = st.w, h = st.h;
    const midX = ((g.oL + g.oR) / 2) * w, midY = ((g.oT + g.oB) / 2) * h;
    return [
      { key: 'oL', axis: 'x', outer: true, px: g.oL * w, py: midY },
      { key: 'oR', axis: 'x', outer: true, px: g.oR * w, py: midY },
      { key: 'oT', axis: 'y', outer: true, px: midX, py: g.oT * h },
      { key: 'oB', axis: 'y', outer: true, px: midX, py: g.oB * h },
      { key: 'iL', axis: 'x', outer: false, px: g.iL * w, py: midY - (g.oB - g.oT) * h * 0.18 },
      { key: 'iR', axis: 'x', outer: false, px: g.iR * w, py: midY - (g.oB - g.oT) * h * 0.18 },
      { key: 'iT', axis: 'y', outer: false, px: midX + (g.oR - g.oL) * w * 0.18, py: g.iT * h },
      { key: 'iB', axis: 'y', outer: false, px: midX + (g.oR - g.oL) * w * 0.18, py: g.iB * h },
    ];
  }

  function bindCanvasDrag(sideName) {
    const vis = $(`#gCanvas_${sideName}`);
    if (!vis || vis.dataset.bound) return;
    vis.dataset.bound = '1';

    const pt = e => {
      const rect = vis.getBoundingClientRect();
      const src = e.touches ? e.touches[0] : e;
      return {
        x: ((src.clientX - rect.left) / rect.width) * vis.width,
        y: ((src.clientY - rect.top) / rect.height) * vis.height,
      };
    };

    const onDown = e => {
      const st = sides[sideName];
      if (!st.guides) return;
      const p = pt(e);
      const handles = getHandles(st);
      const hitR = Math.max(18, st.w * 0.045);
      let best = null, bestD = hitR;
      for (const h of handles) {
        const d = Math.hypot(p.x - h.px, p.y - h.py);
        if (d < bestD) { bestD = d; best = h; }
      }
      if (best) { st.drag = best; e.preventDefault(); }
    };

    const onMove = e => {
      const st = sides[sideName];
      if (!st.drag || !st.guides) return;
      e.preventDefault();
      const p = pt(e);
      const g = st.guides;
      const nx = clamp(p.x / st.w, 0.005, 0.995);
      const ny = clamp(p.y / st.h, 0.005, 0.995);
      const k = st.drag.key;
      if (k === 'oL') g.oL = Math.min(nx, g.iL - 0.01);
      if (k === 'oR') g.oR = Math.max(nx, g.iR + 0.01);
      if (k === 'oT') g.oT = Math.min(ny, g.iT - 0.01);
      if (k === 'oB') g.oB = Math.max(ny, g.iB + 0.01);
      if (k === 'iL') g.iL = clamp(nx, g.oL + 0.01, g.iR - 0.08);
      if (k === 'iR') g.iR = clamp(nx, g.iL + 0.08, g.oR - 0.01);
      if (k === 'iT') g.iT = clamp(ny, g.oT + 0.01, g.iB - 0.08);
      if (k === 'iB') g.iB = clamp(ny, g.iT + 0.08, g.oB - 0.01);
      drawSideCanvas(sideName);
      st.metrics = analyzeSide(sideName);
      renderSideReadout(sideName);
      renderResults();
    };

    const onUp = () => { sides[sideName].drag = null; };
    vis.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    vis.addEventListener('touchstart', onDown, { passive: false });
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('touchend', onUp);
  }

  function loadImageToSide(sideName, img) {
    const st = sides[sideName];
    const maxDim = 680;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
    const w = Math.max(120, Math.round((img.naturalWidth || img.width) * scale));
    const h = Math.max(120, Math.round((img.naturalHeight || img.height) * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    st.img = img; st.canvas = c; st.ctx = ctx; st.w = w; st.h = h;
    st.guides = autoDetectGuides(ctx, w, h, sideName);
    st.metrics = analyzeSide(sideName);

    $(`#gDrop_${sideName}`).hidden = true;
    $(`#gCanvasWrap_${sideName}`).hidden = false;
    bindCanvasDrag(sideName);
    drawSideCanvas(sideName);
    renderSideReadout(sideName);
    renderResults();
  }

  function handleFile(sideName, file) {
    if (!file || !file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); loadImageToSide(sideName, img); };
    img.src = url;
  }

  function renderSideReadout(sideName) {
    const m = sides[sideName].metrics;
    const box = $(`#gReadout_${sideName}`);
    if (!box) return;
    if (!m) { box.innerHTML = ''; return; }
    box.innerHTML = `
      <div class="g-metrics-row">
        <div><span class="muted small">L / R Centering</span><b>${m.centering.lrText}</b></div>
        <div><span class="muted small">T / B Centering</span><b>${m.centering.tbText}</b></div>
        <div><span class="muted small">Corners</span><b>${m.cornersScore}/10</b></div>
        <div><span class="muted small">Edges</span><b>${m.edgesScore}/10</b></div>
        <div><span class="muted small">Surface</span><b>${m.surfaceScore}/10</b></div>
      </div>
      <div class="g-corners">
        ${m.corners.map(c => `
          <div class="g-corner">
            <img src="${c.thumb}" alt="${c.label}">
            <div class="small"><b>${c.key}</b> · ${c.score}</div>
            <div class="muted tiny">${c.note}</div>
          </div>`).join('')}
      </div>
      <div class="g-edges-row muted small">
        Edges: ${m.edges.map(e => `<span>${e.key} <b>${e.score}</b></span>`).join(' · ')}
        ${m.glarePct > 8 ? ` · <span class="warn-txt">Glare ${m.glarePct}%</span>` : ''}
      </div>`;
  }

  function renderResults() {
    const res = computeCompanyGrades();
    const wrap = $('#gResults');
    if (!wrap) return;
    if (!res) { wrap.hidden = true; return; }
    wrap.hidden = false;

    $('#gSubgrades').innerHTML = [
      ['Centering', res.subgrades.centering, `BGS strict: ${res.subgrades.bgsCentering}`],
      ['Corners', res.subgrades.corners, 'Front & back 4-corner scan'],
      ['Edges', res.subgrades.edges, 'Whitening & chipping check'],
      ['Surface', res.subgrades.surface, 'Scan + defect checklist'],
    ].map(([k, v, d]) => `
      <div class="stat">
        <div class="k">${k}</div>
        <div class="v">${v}<span class="muted" style="font-size:14px">/10</span></div>
        <div class="d">${d}</div>
      </div>`).join('');

    $('#gCompanyGrid').innerHTML = res.companies.map(c => `
      <div class="g-co-card ${c.cls}">
        <div class="g-co-head">
          <span class="g-co-name">${c.co}</span>
          <span class="g-co-badge">${c.badge}</span>
        </div>
        <div class="g-co-label">${c.label}</div>
        <div class="muted small">${c.note}</div>
      </div>`).join('');

    $('#gFactors').innerHTML = `
      <div class="box">
        <h4>What helped this estimate</h4>
        <ul class="g-list good">${res.helped.map(x => `<li>${x}</li>`).join('') || '<li>Upload crisp front &amp; back photos for full breakdown.</li>'}</ul>
      </div>
      <div class="box">
        <h4>What lowered this estimate</h4>
        <ul class="g-list warn">${res.lowered.map(x => `<li>${x}</li>`).join('') || '<li>No major flaws detected from scan or checklist.</li>'}</ul>
      </div>`;
  }

  // ---------- Live Camera Modal (Desktop & Mobile) ----------
  async function openCamera(sideName) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $(`#gCamFile_${sideName}`).click();
      return;
    }
    activeCamSide = sideName;
    $('#gCamTitle').textContent = `Scan card ${sideName}`;
    $('#gCamModal').hidden = false;
    try {
      camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
      $('#gCamVideo').srcObject = camStream;
    } catch {
      closeCamera();
      $(`#gCamFile_${sideName}`).click();
    }
  }
  function closeCamera() {
    if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
    $('#gCamVideo').srcObject = null;
    $('#gCamModal').hidden = true;
  }
  function snapCamera() {
    const v = $('#gCamVideo');
    if (!v.videoWidth || !activeCamSide) return;
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    const img = new Image();
    img.onload = () => loadImageToSide(activeCamSide, img);
    img.src = c.toDataURL('image/jpeg', 0.92);
    closeCamera();
  }

  // ---------- Synthetic Demo Card Generator (lets users test immediately) ----------
  function loadDemoCard() {
    const makeCard = (isBack) => {
      const c = document.createElement('canvas');
      c.width = 480; c.height = 660;
      const ctx = c.getContext('2d');
      // Dark desk background
      ctx.fillStyle = '#1b1f2b';
      ctx.fillRect(0, 0, 480, 660);
      // Card body (slightly off-center front ~53/47 L/R, 52/48 T/B)
      const cx = 42, cy = 36, cw = 396, ch = 588;
      ctx.fillStyle = isBack ? '#1c3b7a' : '#d6d9e0';
      ctx.beginPath(); ctx.roundRect(cx, cy, cw, ch, 18); ctx.fill();
      if (isBack) {
        // Inner blue border & Poké Ball motif
        ctx.fillStyle = '#2957a8';
        ctx.fillRect(cx + 28, cy + 32, cw - 54, ch - 62);
        ctx.fillStyle = '#facc15';
        ctx.beginPath(); ctx.arc(cx + cw / 2, cy + ch / 2, 72, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#ef4444';
        ctx.beginPath(); ctx.arc(cx + cw / 2, cy + ch / 2, 54, Math.PI, 0); ctx.fill();
        ctx.fillStyle = '#f8fafc';
        ctx.beginPath(); ctx.arc(cx + cw / 2, cy + ch / 2, 54, 0, Math.PI); ctx.fill();
        ctx.fillStyle = '#111827';
        ctx.fillRect(cx + cw / 2 - 54, cy + ch / 2 - 6, 108, 12);
        // One tiny corner speck on BR for realism
        ctx.fillStyle = '#f1f5f9';
        ctx.fillRect(cx + cw - 10, cy + ch - 10, 5, 5);
      } else {
        // Inner artwork area (53/47 L/R, 52/48 T/B)
        const bxL = 29, bxR = 25, byT = 30, byB = 28;
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(cx + bxL, cy + byT, cw - bxL - bxR, ch - byT - byB);
        const grad = ctx.createLinearGradient(cx + bxL, cy + byT, cx + cw - bxR, cy + 300);
        grad.addColorStop(0, '#f97316'); grad.addColorStop(0.5, '#ef4444'); grad.addColorStop(1, '#facc15');
        ctx.fillStyle = grad;
        ctx.fillRect(cx + bxL + 14, cy + byT + 44, cw - bxL - bxR - 28, 220);
        ctx.fillStyle = '#f8fafc';
        ctx.font = 'bold 24px system-ui';
        ctx.fillText('Charizard ex', cx + bxL + 16, cy + byT + 30);
        ctx.fillStyle = '#facc15';
        ctx.fillText('HP 330', cx + cw - bxR - 98, cy + byT + 30);
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '15px system-ui';
        ctx.fillText('Burning Darkness · 180+', cx + bxL + 18, cy + byT + 320);
        ctx.fillText('Sample synthetic card for testing', cx + bxL + 18, cy + byT + 360);
      }
      const img = new Image();
      img.onload = () => loadImageToSide(isBack ? 'back' : 'front', img);
      img.src = c.toDataURL('image/png');
    };
    makeCard(false);
    makeCard(true);
  }

  // ---------- Init UI ----------
  function initGrader() {
    const defWrap = $('#gDefects');
    if (defWrap) {
      defWrap.innerHTML = DEFECTS.map(d => `
        <label class="g-defect">
          <input type="checkbox" id="def_${d.id}">
          <span><b>${d.label}</b><small class="muted">${d.desc}</small></span>
        </label>`).join('');
      defWrap.addEventListener('change', renderResults);
    }

    for (const side of ['front', 'back']) {
      const fileInput = $(`#gFile_${side}`);
      const camFile = $(`#gCamFile_${side}`);
      const drop = $(`#gDrop_${side}`);
      fileInput?.addEventListener('change', e => handleFile(side, e.target.files[0]));
      camFile?.addEventListener('change', e => handleFile(side, e.target.files[0]));
      $(`#gCamBtn_${side}`)?.addEventListener('click', () => openCamera(side));
      $(`#gReset_${side}`)?.addEventListener('click', () => {
        const st = sides[side];
        if (!st.ctx) return;
        st.guides = autoDetectGuides(st.ctx, st.w, st.h, side);
        drawSideCanvas(side);
        st.metrics = analyzeSide(side);
        renderSideReadout(side);
        renderResults();
      });
      $(`#gClear_${side}`)?.addEventListener('click', () => {
        sides[side] = { img: null, canvas: null, ctx: null, w: 0, h: 0, guides: null, drag: null, metrics: null };
        $(`#gCanvasWrap_${side}`).hidden = true;
        $(`#gDrop_${side}`).hidden = false;
        $(`#gReadout_${side}`).innerHTML = '';
        fileInput.value = '';
        renderResults();
      });
      if (drop) {
        drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag'); });
        drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
        drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('drag'); handleFile(side, e.dataTransfer.files[0]); });
      }
    }

    $('#gDemoBtn')?.addEventListener('click', loadDemoCard);
    $('#gCamSnap')?.addEventListener('click', snapCamera);
    $('#gCamClose')?.addEventListener('click', closeCamera);
  }

  document.addEventListener('DOMContentLoaded', initGrader);
})();
