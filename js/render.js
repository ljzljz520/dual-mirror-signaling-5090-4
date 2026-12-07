/* Canvas 渲染器：同一世界模型，三种相机视图
 * chart 海图总览 / mast 桅顶机位 / deck 甲板机位。
 * 全部绘制使用世界坐标 + 相机变换；线宽按相机缩放换算以保持屏幕观感。 */
(function (root, factory) {
  const World = (typeof window !== 'undefined' && window.World) ? window.World
    : (typeof require === 'function' ? require('./world.js') : root.World);
  const Geo = (typeof window !== 'undefined' && window.Geo) ? window.Geo
    : (typeof require === 'function' ? require('./geo.js') : root.Geo);
  root.Render = factory(World, Geo);
})(typeof self !== 'undefined' ? self : globalThis, function (World, Geo) {
  'use strict';

  const COL = {
    seaTop: '#1b4d63', seaBottom: '#0c2736',
    grid: 'rgba(159,216,232,0.10)',
    land1: '#c3a877', land2: '#8a7448',
    rock: '#46574e', rockDark: '#2c3a34', leaf: '#3f6b46', leaf2: '#2c4f36',
    hull: '#6b4a2e', hullDark: '#2e1f13', deck: '#9a7448',
    lamp: '#fff3c4', m1: '#ffd166', m2: '#7ef9ff',
    sail: '#f4f1de', sailShade: '#d9d2b4',
    decoy: '#d95f4b',
    trail: '#ffd166',
    good: '#7CFFB2', bad: '#ff6b6b', warn: '#ffb454', port: '#ffd166'
  };

  /* 装饰性波浪（世界坐标，确定性） */
  const WAVES = (function () {
    const rnd = Geo.rng(99);
    const arr = [];
    for (let i = 0; i < 90; i++) {
      arr.push({ x: rnd() * World.W, y: rnd() * World.H, w: 14 + rnd() * 26, p: rnd() * 6.28 });
    }
    return arr;
  })();

  function fitCanvas(canvas) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 320, h = canvas.clientHeight || 200;
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h, dpr };
  }

  function cameraFor(view, s, w, h) {
    const tr = s.lastTrace || World.traceChain(s);
    if (view === 'chart') {
      return { cx: World.W / 2, cy: World.H / 2, scale: Math.min(w / World.W, h / World.H) * 0.99 };
    }
    if (view === 'mast') {
      const cx = (tr.L.x + tr.M1.x + tr.M2.x) / 3 + 6;
      const cy = (tr.L.y + tr.M1.y + tr.M2.y) / 3 - 6;
      return { cx, cy, scale: Math.min(w / 380, h / 300) };
    }
    /* deck：以 M2→目标走廊为中心 */
    const aim = (tr.spot || World.sailPosAt(s.t));
    const cx = (tr.M2.x + aim.x) / 2;
    const cy = (tr.M2.y + aim.y) / 2;
    const spanX = Math.abs(aim.x - tr.M2.x) + 300;
    const spanY = 560;
    return { cx: Geo.clamp(cx, 360, 900), cy: Geo.clamp(cy, 300, 520),
      scale: Math.min(w / spanX, h / spanY) };
  }

  function renderView(canvas, s, view, opts) {
    opts = opts || {};
    const { ctx, w, h } = fitCanvas(canvas);
    const cam = cameraFor(view, s, w, h);
    const u = 1 / cam.scale; // 屏幕像素 → 世界单位 的线宽换算

    /* 屏幕空间海色底 */
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    if (view === 'deck') { bg.addColorStop(0, '#16425a'); bg.addColorStop(1, '#0a2230'); }
    else if (view === 'mast') { bg.addColorStop(0, '#1a4a60'); bg.addColorStop(1, '#0c2838'); }
    else { bg.addColorStop(0, '#173f52'); bg.addColorStop(1, '#0b2433'); }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(cam.scale, cam.scale);
    ctx.translate(-cam.cx, -cam.cy);

    drawSea(ctx, s, view, u);
    if (view === 'chart') drawChartGrid(ctx, u);
    drawShore(ctx, s, u, view);
    if (window.Migrate) drawBeacons(ctx, s, u, view, opts);
    drawTracks(ctx, s, u);
    drawIslands(ctx, s, u);
    if (opts.trail !== false) drawTrail(ctx, s, u);
    drawMarkers(ctx, s, u);
    drawTargets(ctx, s, u);
    drawShip(ctx, s, u);
    drawBeam(ctx, s, u);
    drawMirrors(ctx, s, u);
    drawLabels(ctx, s, view, u, opts);

    ctx.restore();

    drawViewFrame(ctx, w, h, view, s, opts);
    return cam;
  }

  /* ---------- 图层 ---------- */

  function drawSea(ctx, s, view, u) {
    ctx.fillStyle = '#123c4f';
    ctx.fillRect(-100, -100, World.W + 200, World.H + 200);
    ctx.strokeStyle = 'rgba(159,216,232,0.16)';
    ctx.lineWidth = 1.6 * u;
    ctx.lineCap = 'round';
    const t = s.t;
    for (const wv of WAVES) {
      if (wv.x < cam_left() - 80 || wv.x > cam_right() + 80) continue;
      const ph = Math.sin(t * 0.8 + wv.p) * 3;
      ctx.beginPath();
      ctx.moveTo(wv.x - wv.w / 2, wv.y + ph);
      ctx.quadraticCurveTo(wv.x, wv.y - 6 + ph, wv.x + wv.w / 2, wv.y + ph);
      ctx.stroke();
    }
  }
  /* 当前相机范围由外层闭包不可得，用宽松裁剪：波浪全画（数量小） */
  function cam_left() { return -9999; }
  function cam_right() { return 9999; }

  function drawChartGrid(ctx, u) {
    ctx.strokeStyle = COL.grid;
    ctx.lineWidth = 1 * u;
    ctx.font = `${10 * u}px "IBM Plex Mono", monospace`;
    ctx.fillStyle = 'rgba(159,216,232,0.35)';
    ctx.textAlign = 'left';
    for (let x = 0; x <= World.W; x += 80) {
      ctx.beginPath(); ctx.lineTo(x, 0); ctx.lineTo(x, World.H); ctx.stroke();
      if (x % 160 === 0 && x > 0) ctx.fillText(String(x), x + 3 * u, 16 * u);
    }
    for (let y = 0; y <= World.H; y += 80) {
      ctx.beginPath(); ctx.lineTo(0, y); ctx.lineTo(World.W, y); ctx.stroke();
      if (y % 160 === 0 && y > 0) ctx.fillText(String(y), 4 * u, y - 3 * u);
    }
    /* 海图边框 */
    ctx.strokeStyle = 'rgba(232,220,184,0.5)';
    ctx.lineWidth = 2 * u;
    ctx.strokeRect(0, 0, World.W, World.H);
  }

  function polyPath(ctx, poly) {
    ctx.beginPath();
    ctx.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i].x, poly[i].y);
    ctx.closePath();
  }

  function drawShore(ctx, s, u, view) {
    const g = ctx.createLinearGradient(1000, 0, 1280, 0);
    g.addColorStop(0, COL.land1); g.addColorStop(1, COL.land2);
    polyPath(ctx, World.SHORE);
    ctx.fillStyle = g; ctx.fill();
    ctx.strokeStyle = '#5d4c30'; ctx.lineWidth = 2.5 * u; ctx.stroke();
    /* 滩涂亮边 */
    ctx.beginPath();
    const coast = World.SHORE.slice(0, 11);
    ctx.moveTo(coast[0].x, coast[0].y);
    for (let i = 1; i < coast.length; i++) ctx.lineTo(coast[i].x, coast[i].y);
    ctx.strokeStyle = 'rgba(239,224,184,0.5)'; ctx.lineWidth = 9 * u; ctx.stroke();
    ctx.strokeStyle = 'rgba(122,98,56,0.9)'; ctx.lineWidth = 1.6 * u;
    ctx.setLineDash([12 * u, 9 * u]); ctx.stroke(); ctx.setLineDash([]);

    /* 港口：揭开前只有雾中虚线港汊；揭开后金色港池与航道 */
    const p = World.PORT;
    if (s.portRevealed) {
      const pulse = 0.5 + 0.5 * Math.sin(s.t * 2.4);
      ctx.save();
      ctx.globalAlpha = 0.25 + 0.2 * pulse;
      ctx.fillStyle = COL.port;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 18 + pulse * 8, 0, Geo.TAU); ctx.fill();
      ctx.restore();
      /* 航道 */
      ctx.beginPath();
      ctx.moveTo(1036, 168);
      ctx.quadraticCurveTo(1090, 150, p.x - 10, p.y);
      ctx.strokeStyle = 'rgba(255,209,102,0.85)'; ctx.lineWidth = 7 * u;
      ctx.setLineDash([16 * u, 10 * u]); ctx.lineDashOffset = -s.t * 24 * u; ctx.stroke();
      ctx.setLineDash([]);
      /* 港池 */
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 0.62, 0, Geo.TAU);
      ctx.fillStyle = '#173f52'; ctx.fill();
      ctx.strokeStyle = COL.port; ctx.lineWidth = 3.5 * u; ctx.stroke();
      drawAnchor(ctx, p.x, p.y, 16 * u, COL.port);
    } else if (view === 'chart') {
      ctx.save();
      ctx.globalAlpha = 0.5;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 0.62, 0, Geo.TAU);
      ctx.setLineDash([8 * u, 8 * u]);
      ctx.strokeStyle = 'rgba(232,220,184,0.7)'; ctx.lineWidth = 2 * u; ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(232,220,184,0.8)';
      ctx.font = `${26 * u}px serif`; ctx.textAlign = 'center';
      ctx.fillText('?', p.x, p.y + 9 * u);
      ctx.restore();
    }
  }

  function drawAnchor(ctx, x, y, size, color) {
    ctx.save();
    ctx.strokeStyle = color; ctx.lineWidth = 3; ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(x, y - size * 0.55, size * 0.22, 0, Geo.TAU);
    ctx.moveTo(x, y - size * 0.33); ctx.lineTo(x, y + size * 0.6);
    ctx.moveTo(x - size * 0.4, y - size * 0.05); ctx.lineTo(x + size * 0.4, y - size * 0.05);
    ctx.moveTo(x - size * 0.55, y + size * 0.25);
    ctx.quadraticCurveTo(x, y + size * 0.85, x + size * 0.55, y + size * 0.25);
    ctx.stroke();
    ctx.restore();
  }

  /* 岸灯标记：固定世界坐标，迁移换算的视角旁证来源 */
  function drawBeacons(ctx, s, u, view, opts) {
    const showName = view === 'chart' || opts.labels !== false;
    for (const b of window.Migrate.BEACONS) {
      const pulse = 0.6 + 0.4 * Math.sin(s.t * 2 + b.x);
      ctx.save();
      const glow = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, 26 * u);
      glow.addColorStop(0, b.color);
      glow.addColorStop(1, b.color + '00');
      ctx.globalAlpha = 0.55 + 0.3 * pulse;
      ctx.fillStyle = glow;
      ctx.beginPath(); ctx.arc(b.x, b.y, 26 * u, 0, Geo.TAU); ctx.fill();
      ctx.globalAlpha = 1;
      /* 灯桩 */
      ctx.strokeStyle = '#3a2817'; ctx.lineWidth = 3.4 * u;
      ctx.beginPath(); ctx.moveTo(b.x, b.y + 14 * u); ctx.lineTo(b.x, b.y); ctx.stroke();
      ctx.beginPath(); ctx.arc(b.x, b.y, 4.6 * u, 0, Geo.TAU);
      ctx.fillStyle = b.color; ctx.fill();
      ctx.strokeStyle = '#fff6d8'; ctx.lineWidth = 1.2 * u; ctx.stroke();
      if (showName) {
        const name = b.name || b.id;
        ctx.font = `${12 * u}px "Noto Sans SC", sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(7,20,30,0.72)';
        const tw = ctx.measureText(name).width;
        roundRect(ctx, b.x - tw / 2 - 6 * u, b.y - 30 * u, tw + 12 * u, 17 * u, 4 * u);
        ctx.fill();
        ctx.fillStyle = b.color;
        ctx.fillText(name, b.x, b.y - 18 * u);
      }
      ctx.restore();
    }
  }

  function drawTracks(ctx, s, u) {
    /* 真帆滑行轨 */
    ctx.strokeStyle = 'rgba(244,241,222,0.35)';
    ctx.lineWidth = 2 * u; ctx.setLineDash([5 * u, 9 * u]);
    ctx.beginPath(); ctx.moveTo(World.SAIL.x, World.SAIL.y0 - World.SAIL.amp - 14);
    ctx.lineTo(World.SAIL.x, World.SAIL.y0 + World.SAIL.amp + 14); ctx.stroke();
    ctx.setLineDash([]);
    /* 诱饵位标 */
    const d = World.decoyPosAt(s.t);
    ctx.strokeStyle = 'rgba(217,95,75,0.4)';
    ctx.lineWidth = 1.6 * u; ctx.setLineDash([4 * u, 8 * u]);
    ctx.beginPath(); ctx.moveTo(d.x, d.y - 46); ctx.lineTo(d.x, d.y + 46); ctx.stroke();
    ctx.setLineDash([]);
  }

  function drawIslands(ctx, s, u) {
    const polys = World.islandPolygons(s, s.t);
    for (const isl of polys) {
      const veil = isl.id === 'veil';
      polyPath(ctx, isl.poly);
      const g = ctx.createLinearGradient(0, isl.poly[0].y - 100, 0, isl.poly[0].y + 120);
      g.addColorStop(0, veil ? '#5a4a44' : COL.rock);
      g.addColorStop(1, COL.rockDark);
      ctx.fillStyle = g; ctx.fill();
      ctx.strokeStyle = veil ? 'rgba(255,180,84,0.9)' : '#202c26';
      ctx.lineWidth = (veil ? 3 : 2.5) * u;
      if (veil) ctx.setLineDash([10 * u, 6 * u]);
      ctx.stroke(); ctx.setLineDash([]);
      /* 绿色岛顶（内缩多边形） */
      const c = centroid(isl.poly);
      const inner = isl.poly.map(p => ({ x: c.x + (p.x - c.x) * 0.72, y: c.y + (p.y - c.y) * 0.72 }));
      polyPath(ctx, inner);
      ctx.fillStyle = veil ? '#4a5548' : COL.leaf; ctx.fill();
      ctx.strokeStyle = 'rgba(20,40,28,0.6)'; ctx.lineWidth = 1.5 * u; ctx.stroke();
      if (!veil) drawPalm(ctx, c.x, c.y - 6 * u, 26 * u, u);
      if (veil) {
        ctx.fillStyle = 'rgba(255,180,84,0.95)';
        ctx.font = `bold ${15 * u}px "Noto Sans SC", sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText('遮流浮岛', c.x, c.y - 96 * u);
      }
    }
  }

  function centroid(poly) {
    let x = 0, y = 0;
    for (const p of poly) { x += p.x; y += p.y; }
    return { x: x / poly.length, y: y / poly.length };
  }

  function drawPalm(ctx, x, y, size, u) {
    ctx.save();
    ctx.strokeStyle = '#5b4326'; ctx.lineWidth = 4 * u; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(x, y + size * 0.5); ctx.quadraticCurveTo(x + 4 * u, y, x, y - size * 0.4); ctx.stroke();
    const ty = y - size * 0.4;
    ctx.fillStyle = COL.leaf2;
    for (let i = 0; i < 5; i++) {
      const a = -Math.PI * 0.9 + i * (Math.PI * 0.45);
      ctx.beginPath();
      ctx.ellipse(x + Math.cos(a) * size * 0.32, ty + Math.sin(a) * size * 0.2,
        size * 0.42, size * 0.13, a, 0, Geo.TAU);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawTrail(ctx, s, u) {
    const pts = s.trail;
    if (pts.length > 1) {
      ctx.save();
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.strokeStyle = 'rgba(255,209,102,0.16)'; ctx.lineWidth = 11 * u; ctx.stroke();
      ctx.strokeStyle = 'rgba(255,209,102,0.55)'; ctx.lineWidth = 4.5 * u; ctx.stroke();
      ctx.strokeStyle = 'rgba(255,244,200,0.9)'; ctx.lineWidth = 1.6 * u; ctx.stroke();
      /* 轨迹起点标记 */
      const p0 = pts[0];
      ctx.beginPath(); ctx.arc(p0.x, p0.y, 4 * u, 0, Geo.TAU);
      ctx.fillStyle = COL.trail; ctx.fill();
      ctx.restore();
    }
    /* 回放轨迹 */
    if (s.replay && s.replay.trace.length > 1) {
      const color = s.mode === 'replayA' ? '#7ec8ff' : '#ffd166';
      ctx.save(); ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.beginPath();
      let started = false;
      for (const p of s.replay.trace) {
        if (p.x == null || p.y == null || p.y < 0 || p.y > World.H) { started = false; continue; }
        if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = color + '33'; ctx.lineWidth = 10 * u; ctx.stroke();
      ctx.strokeStyle = color; ctx.lineWidth = 2.6 * u; ctx.stroke();
      ctx.restore();
    }
  }

  function drawMarkers(ctx, s, u) {
    for (const m of s.markers) {
      const age = s.t - m.born;
      const pulse = 0.6 + 0.4 * Math.sin(s.t * 5);
      const fade = m.ttl < 9000 ? Geo.clamp(1 - age / m.ttl, 0, 1) : 1;
      ctx.save();
      ctx.globalAlpha = fade;
      ctx.beginPath(); ctx.arc(m.x, m.y, (10 + pulse * 5) * u, 0, Geo.TAU);
      ctx.strokeStyle = m.color; ctx.lineWidth = 2.5 * u; ctx.stroke();
      ctx.beginPath(); ctx.arc(m.x, m.y, 4 * u, 0, Geo.TAU);
      ctx.fillStyle = m.color; ctx.fill();
      if (m.text) {
        ctx.font = `bold ${14 * u}px "Noto Sans SC", sans-serif`;
        ctx.textAlign = 'center';
        const tw = ctx.measureText(m.text).width;
        ctx.fillStyle = 'rgba(8,22,32,0.72)';
        roundRect(ctx, m.x - tw / 2 - 8 * u, m.y - 34 * u, tw + 16 * u, 22 * u, 6 * u); ctx.fill();
        ctx.fillStyle = m.color;
        ctx.fillText(m.text, m.x, m.y - 18 * u);
      }
      ctx.restore();
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /* 岸上目标：真帆小车 + 诱饵假帆 */
  function drawTargets(ctx, s, u) {
    const tr = s.lastTrace;
    const litSail = tr && tr.kind === 'sail';
    const litDecoy = tr && tr.kind === 'decoy';

    /* 真帆 */
    const sp = World.sailPosAt(s.t);
    drawSailCart(ctx, sp.x, sp.y, u, s.t, true, litSail, tr && tr.spot);

    /* 诱饵 */
    const dp = World.decoyPosAt(s.t);
    drawDecoy(ctx, dp.x, dp.y, u, s.t, litDecoy);
  }

  function drawSailCart(ctx, x, y, u, t, real, lit, spot) {
    ctx.save();
    ctx.translate(x, y);
    /* 轮与车（世界单位） */
    ctx.fillStyle = COL.hullDark;
    roundRect(ctx, -30, 14, 60, 13, 5);
    ctx.fill();
    ctx.fillStyle = '#241710';
    ctx.beginPath(); ctx.arc(-19, 30, 9, 0, Geo.TAU); ctx.fill();
    ctx.beginPath(); ctx.arc(19, 30, 9, 0, Geo.TAU); ctx.fill();
    ctx.fillStyle = '#b89a68';
    ctx.beginPath(); ctx.arc(-19, 30, 3.5, 0, Geo.TAU); ctx.fill();
    ctx.beginPath(); ctx.arc(19, 30, 3.5, 0, Geo.TAU); ctx.fill();
    /* 桅杆 */
    ctx.strokeStyle = '#4a3320'; ctx.lineWidth = 5 * u; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(0, 16); ctx.lineTo(0, -74); ctx.stroke();
    /* 主帆 */
    const clothGrad = ctx.createLinearGradient(0, -70, 50, 0);
    clothGrad.addColorStop(0, lit ? '#fffbe8' : COL.sail);
    clothGrad.addColorStop(1, lit ? '#ffe9a8' : COL.sailShade);
    ctx.beginPath();
    ctx.moveTo(4, -70); ctx.lineTo(4, -4); ctx.lineTo(58, -10); ctx.closePath();
    ctx.fillStyle = clothGrad; ctx.fill();
    ctx.strokeStyle = '#8a7f5c'; ctx.lineWidth = 2 * u; ctx.stroke();
    ctx.strokeStyle = 'rgba(138,127,92,0.6)'; ctx.lineWidth = 1.2 * u;
    ctx.beginPath(); ctx.moveTo(4, -48); ctx.lineTo(44, -14); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(4, -26); ctx.lineTo(30, -11); ctx.stroke();
    /* 前小帆 */
    ctx.beginPath(); ctx.moveTo(-4, -62); ctx.lineTo(-4, -6); ctx.lineTo(-38, -12); ctx.closePath();
    ctx.fillStyle = lit ? '#fff6d8' : '#e3dcc0'; ctx.fill();
    ctx.strokeStyle = '#8a7f5c'; ctx.lineWidth = 1.8 * u; ctx.stroke();
    if (lit && spot) {
      const g = ctx.createRadialGradient(spot.x - x, spot.y - y, 0, spot.x - x, spot.y - y, 46);
      g.addColorStop(0, 'rgba(255,244,200,0.9)');
      g.addColorStop(0.4, 'rgba(255,209,102,0.35)');
      g.addColorStop(1, 'rgba(255,209,102,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(spot.x - x, spot.y - y, 46, 0, Geo.TAU); ctx.fill();
    }
    ctx.restore();
  }

  function drawDecoy(ctx, x, y, u, t, lit) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-0.05 + 0.02 * Math.sin(t * 0.7));
    ctx.fillStyle = '#5a3d2b';
    roundRect(ctx, -20, 12, 40, 10, 5); ctx.fill();
    ctx.fillStyle = '#241710';
    ctx.beginPath(); ctx.arc(-13, 25, 6.5, 0, Geo.TAU); ctx.fill();
    ctx.beginPath(); ctx.arc(13, 25, 6.5, 0, Geo.TAU); ctx.fill();
    ctx.strokeStyle = '#4a3320'; ctx.lineWidth = 4 * u;
    ctx.beginPath(); ctx.moveTo(0, 12); ctx.lineTo(0, -48); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(3, -44); ctx.lineTo(3, -4); ctx.lineTo(36, -8); ctx.closePath();
    ctx.fillStyle = lit ? '#ff8a75' : COL.decoy; ctx.fill();
    ctx.strokeStyle = '#6e2f22'; ctx.lineWidth = 2 * u; ctx.stroke();
    if (lit) {
      const pulse = 0.6 + 0.4 * Math.sin(t * 8);
      ctx.strokeStyle = `rgba(255,107,107,${0.5 + 0.4 * pulse})`;
      ctx.lineWidth = 3 * u;
      ctx.beginPath(); ctx.arc(0, -20, 40 + pulse * 8, 0, Geo.TAU); ctx.stroke();
    }
    ctx.restore();
  }

  /* 船体（顶视 stylized） */
  function drawShip(ctx, s, u) {
    const att = World.hullAttitude(s, s.t);
    ctx.save();
    ctx.translate(s.ship.x, s.ship.y);
    ctx.rotate(att);
    /* 船影 */
    ctx.save(); ctx.translate(6, 10);
    shipHullPath(ctx); ctx.fillStyle = 'rgba(0,0,0,0.28)'; ctx.fill(); ctx.restore();
    shipHullPath(ctx);
    const hg = ctx.createLinearGradient(0, -40, 0, 46);
    hg.addColorStop(0, '#7d5836'); hg.addColorStop(0.5, COL.hull); hg.addColorStop(1, '#4a311d');
    ctx.fillStyle = hg; ctx.fill();
    ctx.strokeStyle = COL.hullDark; ctx.lineWidth = 3 * u; ctx.stroke();
    /* 甲板 */
    ctx.beginPath();
    ctx.moveTo(-118, -4); ctx.quadraticCurveTo(0, -24, 118, -4);
    ctx.lineTo(110, 12); ctx.quadraticCurveTo(0, 26, -110, 12); ctx.closePath();
    ctx.fillStyle = COL.deck; ctx.fill();
    ctx.strokeStyle = 'rgba(46,31,19,0.7)'; ctx.lineWidth = 1.4 * u; ctx.stroke();
    /* 甲板板缝 */
    ctx.strokeStyle = 'rgba(46,31,19,0.35)'; ctx.lineWidth = 1 * u;
    for (let lx = -90; lx <= 90; lx += 30) {
      ctx.beginPath(); ctx.moveTo(lx, -14); ctx.lineTo(lx + 6, 18); ctx.stroke();
    }
    /* 舱室 */
    roundRect(ctx, -70, -16, 44, 30, 5); ctx.fillStyle = '#8a6238'; ctx.fill();
    ctx.strokeStyle = COL.hullDark; ctx.lineWidth = 2 * u; ctx.stroke();
    /* 桅杆基座 */
    ctx.beginPath(); ctx.arc(World.LOC.L.x + 6, World.LOC.L.y, 11, 0, Geo.TAU);
    ctx.fillStyle = '#3a2817'; ctx.fill();
    ctx.strokeStyle = '#c9b184'; ctx.lineWidth = 2 * u; ctx.stroke();
    /* 桅横桁 */
    ctx.strokeStyle = '#4a3320'; ctx.lineWidth = 4 * u;
    ctx.beginPath(); ctx.moveTo(World.LOC.L.x + 6 - 34, World.LOC.L.y);
    ctx.lineTo(World.LOC.L.x + 6 + 34, World.LOC.L.y); ctx.stroke();
    /* 锚 / 船首饰 */
    ctx.fillStyle = '#c9b184';
    ctx.beginPath(); ctx.arc(140, 0, 5, 0, Geo.TAU); ctx.fill();
    ctx.restore();
  }

  function shipHullPath(ctx) {
    ctx.beginPath();
    ctx.moveTo(-150, 0);
    ctx.quadraticCurveTo(-120, 46, 0, 44);
    ctx.quadraticCurveTo(120, 42, 150, 0);
    ctx.quadraticCurveTo(110, -34, 0, -36);
    ctx.quadraticCurveTo(-110, -34, -150, 0);
    ctx.closePath();
  }

  /* 光束（沿实际逐次相交线段） */
  function drawBeam(ctx, s, u) {
    const tr = s.lastTrace;
    if (!tr) return;
    const colors = { 'lamp-m1': COL.lamp, 'm1-m2': COL.m1, 'm2-target': COL.m2 };
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    tr.hops.forEach((hop, i) => {
      const color = colors[hop.stage] || '#ffffff';
      const passes = [[15, 0.10], [7, 0.22], [3, 0.55], [1.4, 0.95]];
      for (const [pw, alpha] of passes) {
        ctx.beginPath(); ctx.moveTo(hop.from.x, hop.from.y); ctx.lineTo(hop.to.x, hop.to.y);
        ctx.strokeStyle = color; ctx.globalAlpha = alpha;
        ctx.lineWidth = pw * u; ctx.lineCap = 'round'; ctx.stroke();
      }
      /* 能量脉冲 */
      const f = (s.t * 0.55 + i * 0.33) % 1;
      const px = Geo.lerp(hop.from.x, hop.to.x, f), py = Geo.lerp(hop.from.y, hop.to.y, f);
      ctx.globalAlpha = 0.9;
      ctx.beginPath(); ctx.arc(px, py, 3.2 * u, 0, Geo.TAU);
      ctx.fillStyle = '#ffffff'; ctx.fill();
    });
    ctx.globalAlpha = 1;
    /* 终点光斑 */
    if (tr.spot) {
      const kindColor = tr.kind === 'sail' ? '#fff3c4' : tr.kind === 'decoy' ? COL.bad
        : tr.kind === 'island' ? COL.warn : COL.m2;
      const r = 26 * u;
      const g = ctx.createRadialGradient(tr.spot.x, tr.spot.y, 0, tr.spot.x, tr.spot.y, r * 2.2);
      g.addColorStop(0, kindColor); g.addColorStop(0.35, kindColor + 'aa'); g.addColorStop(1, kindColor + '00');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(tr.spot.x, tr.spot.y, r * 2.2, 0, Geo.TAU); ctx.fill();
      ctx.beginPath(); ctx.arc(tr.spot.x, tr.spot.y, 4.5 * u, 0, Geo.TAU);
      ctx.fillStyle = '#ffffff'; ctx.fill();
    }
    ctx.restore();
  }

  /* 两面真实有限镜段 + 桅灯 */
  function drawMirrors(ctx, s, u) {
    const tr = s.lastTrace;
    if (!tr) return;
    /* 桅灯 */
    const L = tr.L;
    ctx.save();
    const lg = ctx.createRadialGradient(L.x, L.y, 0, L.x, L.y, 30 * u);
    lg.addColorStop(0, 'rgba(255,243,196,0.95)'); lg.addColorStop(1, 'rgba(255,209,102,0)');
    ctx.fillStyle = lg; ctx.beginPath(); ctx.arc(L.x, L.y, 30 * u, 0, Geo.TAU); ctx.fill();
    ctx.beginPath(); ctx.arc(L.x, L.y, 7 * u, 0, Geo.TAU);
    ctx.fillStyle = COL.lamp; ctx.fill();
    ctx.strokeStyle = '#7a5a2e'; ctx.lineWidth = 2 * u; ctx.stroke();
    ctx.restore();

    drawMirrorSegment(ctx, tr.seg1, tr.a1, World.MIRROR_HALF.M1, COL.m1, u, 'M1');
    drawMirrorSegment(ctx, tr.seg2, tr.a2, World.MIRROR_HALF.M2, COL.m2, u, 'M2');

    /* 实际反射交点 */
    for (const m of tr.marks) {
      ctx.save();
      ctx.beginPath(); ctx.arc(m.point.x, m.point.y, 6 * u, 0, Geo.TAU);
      ctx.fillStyle = '#ffffff'; ctx.fill();
      ctx.strokeStyle = m.device === 'M1' ? COL.m1 : COL.m2;
      ctx.lineWidth = 2.5 * u; ctx.stroke();
      ctx.restore();
    }
  }

  function drawMirrorSegment(ctx, seg, angle, half, color, u, tag) {
    const cx = (seg.a.x + seg.b.x) / 2, cy = (seg.a.y + seg.b.y) / 2;
    /* 镜架立柱 */
    ctx.strokeStyle = '#3a2817'; ctx.lineWidth = 5 * u; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + 6 * u, cy + 16 * u); ctx.stroke();
    /* 背板 */
    ctx.beginPath(); ctx.moveTo(seg.a.x, seg.a.y); ctx.lineTo(seg.b.x, seg.b.y);
    ctx.strokeStyle = '#241710'; ctx.lineWidth = 11 * u; ctx.stroke();
    /* 镜面 */
    ctx.beginPath(); ctx.moveTo(seg.a.x, seg.a.y); ctx.lineTo(seg.b.x, seg.b.y);
    ctx.strokeStyle = color; ctx.lineWidth = 6 * u; ctx.stroke();
    ctx.beginPath(); ctx.moveTo(seg.a.x, seg.a.y); ctx.lineTo(seg.b.x, seg.b.y);
    ctx.strokeStyle = 'rgba(255,255,255,0.85)'; ctx.lineWidth = 1.8 * u; ctx.stroke();
    /* 端点 */
    for (const p of [seg.a, seg.b]) {
      ctx.beginPath(); ctx.arc(p.x, p.y, 3.4 * u, 0, Geo.TAU);
      ctx.fillStyle = '#e8dcb8'; ctx.fill();
    }
  }

  function drawLabels(ctx, s, view, u, opts) {
    if (opts.labels === false) return;
    const tr = s.lastTrace;
    if (!tr) return;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.font = `${bold(13) * u}px "Noto Sans SC", "Microsoft YaHei", sans-serif`;
    const label = (x, y, text, color, dy) => {
      const yy = y + (dy || -16) * u;
      const tw = ctx.measureText(text).width;
      ctx.fillStyle = 'rgba(7,20,30,0.72)';
      roundRect(ctx, x - tw / 2 - 7 * u, yy - 11 * u, tw + 14 * u, 20 * u, 5 * u); ctx.fill();
      ctx.fillStyle = color;
      ctx.fillText(text, x, yy + 3 * u);
    };
    label(tr.L.x, tr.L.y - 10 * u, '桅灯 L', COL.lamp);
    label((tr.seg1.a.x + tr.seg1.b.x) / 2, (tr.seg1.a.y + tr.seg1.b.y) / 2, '中继镜 M1', COL.m1, -26);
    label((tr.seg2.a.x + tr.seg2.b.x) / 2, (tr.seg2.a.y + tr.seg2.b.y) / 2, '甲板镜 M2', COL.m2, 26);
    const sp = World.sailPosAt(s.t);
    label(sp.x, sp.y - 92 * u, '岸上滑行小帆', '#f4f1de', 0);
    const dp = World.decoyPosAt(s.t);
    label(dp.x, dp.y - 58 * u, '诱饵假帆', COL.bad, 0);
    if (view === 'chart') {
      for (const isl of World.ISLANDS) {
        const c = centroid(isl.poly);
        label(c.x, c.y + 96 * u, isl.name, 'rgba(220,235,225,0.85)', 0);
      }
      if (s.portRevealed) label(World.PORT.x, World.PORT.y - 70 * u, '真港 · 可驶入', COL.port, 0);
    }
    ctx.restore();
  }
  function bold(px) { return px; }

  /* 屏幕空间视图边框装饰 */
  function drawViewFrame(ctx, w, h, view, s, opts) {
    ctx.save();
    /* 四角取景框 */
    ctx.strokeStyle = view === 'deck' ? 'rgba(126,249,255,0.5)' : view === 'mast' ? 'rgba(255,209,102,0.5)' : 'rgba(232,220,184,0.55)';
    ctx.lineWidth = 2;
    const m = 10, L = 22;
    const corners = [[m, m, 1, 1], [w - m, m, -1, 1], [m, h - m, 1, -1], [w - m, h - m, -1, -1]];
    for (const [x, y, sx, sy] of corners) {
      ctx.beginPath();
      ctx.moveTo(x + sx * L, y); ctx.lineTo(x, y); ctx.lineTo(x, y + sy * L);
      ctx.stroke();
    }
    /* 甲板视图中央准星（仅在链路有效时淡显） */
    if (view === 'deck' && opts.reticle !== false) {
      const tr = s.lastTrace;
      const hitSail = tr && tr.kind === 'sail';
      const cx = w / 2, cy = h / 2;
      ctx.strokeStyle = hitSail ? 'rgba(124,255,178,0.8)' : 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(cx, cy, 16, 0, Geo.TAU); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 24, cy); ctx.lineTo(cx - 8, cy);
      ctx.moveTo(cx + 8, cy); ctx.lineTo(cx + 24, cy);
      ctx.moveTo(cx, cy - 24); ctx.lineTo(cx, cy - 8);
      ctx.moveTo(cx, cy + 8); ctx.lineTo(cx, cy + 24);
      ctx.stroke();
    }
    ctx.restore();
  }

  /* 回放对照用的落点时序小图 */
  function drawTraceChart(canvas, series, duration) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = canvas.clientWidth || 400, h = canvas.clientHeight || 140;
    if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(6,18,28,0.9)'; ctx.fillRect(0, 0, w, h);
    const padL = 34, padR = 10, padT = 10, padB = 18;
    const iw = w - padL - padR, ih = h - padT - padB;
    /* Y 轴：世界 y 200..700 映射 */
    const yMin = 200, yMax = 700;
    const X = t => padL + (t / duration) * iw;
    const Y = y => padT + (1 - (y - yMin) / (yMax - yMin)) * ih;
    ctx.strokeStyle = 'rgba(159,216,232,0.18)'; ctx.lineWidth = 1;
    ctx.font = '10px monospace'; ctx.fillStyle = 'rgba(159,216,232,0.6)';
    for (const yv of [250, 400, 550, 700]) {
      ctx.beginPath(); ctx.moveTo(padL, Y(yv)); ctx.lineTo(w - padR, Y(yv)); ctx.stroke();
      ctx.fillText(String(yv), 4, Y(yv) + 3);
    }
    for (let t = 0; t <= duration; t += 4) {
      ctx.beginPath(); ctx.moveTo(X(t), padT); ctx.lineTo(X(t), h - padB); ctx.stroke();
      ctx.fillText(t + 's', X(t) - 8, h - 5);
    }
    for (const ser of series) {
      ctx.strokeStyle = ser.color; ctx.lineWidth = 2; ctx.beginPath();
      let started = false;
      for (const p of ser.points) {
        if (p.y == null || p.y < yMin - 40 || p.y > yMax + 40) { started = false; continue; }
        if (!started) { ctx.moveTo(X(p.t), Y(p.y)); started = true; }
        else ctx.lineTo(X(p.t), Y(p.y));
      }
      ctx.stroke();
    }
  }

  return { renderView, cameraFor, drawTraceChart, fitCanvas, COL };
});
