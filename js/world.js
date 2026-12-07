/* 世界模型：海图坐标系（1280×820，y 向下）。
 * 光路：桅灯 L → 中继镜 M1 → 甲板第二镜 M2 → 岸上小帆/诱饵。
 * 所有角度均为弧度；指令角 cmd.* 是相对船体框架的角度，实际世界角由
 * 船首向 + 摇摆/镜架扰动 + 指令角合成。 */
(function (root, factory) {
  const Geo = (typeof window !== 'undefined' && window.Geo) ? window.Geo
    : (typeof require === 'function' ? require('./geo.js') : root.Geo);
  /* Migrate 惰性取用：migrate.js 依赖本模块，顶层 require 会形成循环依赖 */
  const getMigrate = () => (typeof window !== 'undefined' && window.Migrate)
    ? window.Migrate
    : (typeof require === 'function' ? require('./migrate.js') : root.Migrate);
  const api = factory(Geo, getMigrate);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.World = api;
})(typeof self !== 'undefined' ? self : globalThis, function (Geo, getMigrate) {
  'use strict';

  const W = 1280, H = 820;
  const ILLUM_NEED = 12;          // 揭开真港所需累计照射秒数
  const TRAIL_MAX = 1600;

  /* 船体局部坐标：+x 为船首方向，单位与海图一致 */
  const LOC = {
    L: { x: -30, y: -6 },         // 桅顶灯
    M1: { x: 34, y: -30 },        // 中继镜（桅顶架）
    M2: { x: 78, y: 26 }          // 甲板第二镜
  };
  const MIRROR_HALF = { L: 0, M1: 28, M2: 40 };
  const LAMP_RANGE = 1800;

  const SHIP0 = { x: 250, y: 430, heading: 0.05, cruise: 2.6 };

  const SAIL = { x: 1040, y0: 400, amp: 150, w: 0.11, half: 42 };
  const DECOY = { x: 1058, y0: 600, half: 30, angle: Math.PI / 2 - 0.05 };
  const PORT = { x: 1162, y: 148, r: 52 };

  /* 静态浮岛多边形（不规则） */
  function makeIsland(cx, cy, r, seed, n) {
    const rnd = Geo.rng(seed);
    const pts = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Geo.TAU;
      const rr = r * (0.78 + rnd() * 0.38);
      pts.push({ x: cx + Math.cos(a) * rr, y: cy + Math.sin(a) * rr * (0.82 + rnd() * 0.3) });
    }
    return pts;
  }

  const ISLANDS = [
    { id: 'isleA', name: '浮岛·螺', poly: makeIsland(648, 232, 62, 11, 9) },
    { id: 'isleB', name: '浮岛·礁', poly: makeIsland(852, 690, 72, 23, 10) },
    { id: 'isleC', name: '浮岛·菱', poly: makeIsland(560, 648, 48, 37, 8) },
    { id: 'isleD', name: '游浮岛', poly: makeIsland(906, 208, 42, 51, 9), drift: true }
  ];

  /* 岸线与陆地（右侧），锯齿岸线 */
  const SHORE = [
    { x: 1006, y: -20 }, { x: 1052, y: 54 }, { x: 1024, y: 132 },
    { x: 1072, y: 214 }, { x: 1038, y: 300 }, { x: 1082, y: 392 },
    { x: 1046, y: 470 }, { x: 1086, y: 556 }, { x: 1050, y: 648 },
    { x: 1078, y: 736 }, { x: 1062, y: 840 }, { x: 1300, y: 840 },
    { x: 1300, y: -20 }
  ];

  /* 遮断事件时间表（主航程）：浮岛横过 M2→帆 走廊 */
  const OUTAGES = [
    { start: 18, end: 25 },
    { start: 56, end: 63 }
  ];
  const VEIL_PARK = { x: 520, y: 736 };
  const VEIL_SHAPE = makeIsland(0, 0, 96, 77, 11);

  function smoothstep(x) { x = Geo.clamp(x, 0, 1); return x * x * (3 - 2 * x); }

  /* ---------- 运动学：所有随时间变化的物体位置 ---------- */

  function rockHull(t) {
    return 0.016 * Math.sin(t * 1.8) + 0.007 * Math.sin(t * 3.3 + 1.2);
  }
  /* 桅顶镜架/灯架的摇摆（与甲板不同相，制造中继段持续微调需求） */
  function wobMast(t) {
    return 0.022 * Math.sin(t * 2.2 + 0.6) + 0.008 * Math.sin(t * 4.3 + 2.0);
  }
  /* 甲板第二镜镜架摇摆 */
  function wobDeck(t) {
    return 0.013 * Math.sin(t * 1.7 + 2.4) + 0.006 * Math.sin(t * 3.9);
  }

  function hullAttitude(s, t) { return s.ship.heading + rockHull(t); }

  function devicePos(s, local, t) {
    return Geo.add(s.ship, Geo.rotate(local, hullAttitude(s, t)));
  }

  function mirrorWorldAngle(s, which, t) {
    const att = hullAttitude(s, t);
    if (which === 'L') return att + wobMast(t) + s.cmd.lampRel;
    if (which === 'M1') return att + wobMast(t) + s.cmd.m1Rel;
    return att + wobDeck(t) + s.cmd.m2Rel;
  }

  function sailPosAt(t) {
    return { x: SAIL.x, y: SAIL.y0 + SAIL.amp * Math.sin(t * SAIL.w) };
  }
  function sailSegmentAt(t) {
    const c = sailPosAt(t);
    return { center: c, a: Math.PI / 2, half: SAIL.half,
      a0: { x: c.x, y: c.y - SAIL.half }, b1: { x: c.x, y: c.y + SAIL.half } };
  }
  function decoyPosAt(t) {
    return { x: DECOY.x, y: DECOY.y0 + 10 * Math.sin(t * 0.21) };
  }
  function decoySegmentAt(t) {
    const c = decoyPosAt(t);
    const a = DECOY.angle;
    const e = Geo.fromAngle(a, DECOY.half);
    return { center: c, a, half: DECOY.half,
      a0: { x: c.x - e.x, y: c.y - e.y }, b1: { x: c.x + e.x, y: c.y + e.y } };
  }

  function islandPolygons(s, t) {
    const list = [];
    for (const isl of ISLANDS) {
      if (isl.drift) {
        const dx = 30 * Math.sin(t * 0.05);
        const dy = 20 * Math.cos(t * 0.04);
        list.push({ id: isl.id, name: isl.name, poly: isl.poly.map(p => ({ x: p.x + dx, y: p.y + dy })) });
      } else {
        list.push({ id: isl.id, name: isl.name, poly: isl.poly });
      }
    }
    const veil = veilPolygon(s, t);
    if (veil) list.push({ id: 'veil', name: '遮流浮岛', poly: veil });
    return list;
  }

  /* 遮流浮岛中心关键帧：事件前停在远处，事件中横在走廊中点 */
  function veilCenter(s, t) {
    const og = s.outage;
    if (!og) return VEIL_PARK;
    const a = og.anchor;
    if (t < og.start - 2.5) return VEIL_PARK;
    if (t < og.start) return Geo.lerpPoint(VEIL_PARK, a, smoothstep((t - (og.start - 2.5)) / 2.5));
    if (t <= og.end) return { x: a.x + 10 * Math.sin(t * 0.9), y: a.y + 8 * Math.cos(t * 1.1) };
    if (t < og.end + 3) return Geo.lerpPoint(a, VEIL_PARK, smoothstep((t - og.end) / 3));
    return VEIL_PARK;
  }
  function veilPolygon(s, t) {
    if (s.mode !== 'main' && !s.forceVeil) return null;
    const c = veilCenter(s, t);
    return VEIL_SHAPE.map(p => ({ x: c.x + p.x, y: c.y + p.y }));
  }

  /* ---------- 指令求解（自动追帆 / 初始对齐 / 测试自动驾驶） ---------- */

  /* 给定目标点，求三个指令角（相对船体框架，含当前摇摆补偿） */
  function solveCommands(s, t, target) {
    const att = hullAttitude(s, t);
    const L = devicePos(s, LOC.L, t);
    const M1 = devicePos(s, LOC.M1, t);
    const M2 = devicePos(s, LOC.M2, t);
    const d0 = Geo.norm(Geo.sub(M1, L));
    const d1 = Geo.norm(Geo.sub(M2, M1));
    const a1 = Geo.mirrorAngleFor(d0, d1);
    const a2 = Geo.mirrorAngleFor(d1, Geo.norm(Geo.sub(target, M2)));
    return {
      lampRel: Geo.wrapAngle(Geo.angleOf(d0) - att - wobMast(t)),
      m1Rel: Geo.wrapAngle(a1 - att - wobMast(t)),
      m2Rel: Geo.wrapAngle(a2 - att - wobDeck(t))
    };
  }

  /* ---------- 光路追踪：逐镜、沿真实有限镜段相交 ---------- */

  function segAround(center, angle, half) {
    const e = Geo.fromAngle(angle, half);
    return { a: { x: center.x - e.x, y: center.y - e.y }, b: { x: center.x + e.x, y: center.y + e.y } };
  }

  function traceChain(s, t) {
    t = (t === undefined) ? s.t : t;
    const L = devicePos(s, LOC.L, t);
    const M1 = devicePos(s, LOC.M1, t);
    const M2 = devicePos(s, LOC.M2, t);
    const aL = mirrorWorldAngle(s, 'L', t);
    const a1 = mirrorWorldAngle(s, 'M1', t);
    const a2 = mirrorWorldAngle(s, 'M2', t);
    const seg1 = segAround(M1, a1, MIRROR_HALF.M1);
    const seg2 = segAround(M2, a2, MIRROR_HALF.M2);

    const hops = [];
    const marks = [];
    const result = {
      okLamp: false, okM1: false, chainOk: false,
      L, M1, M2, aL, a1, a2, seg1, seg2,
      hops, marks, spot: null, kind: 'none', blocker: null, targetName: '',
      d0: null, d1: null, d2: null
    };

    const d0 = Geo.fromAngle(aL, 1);
    result.d0 = d0;
    const h0 = Geo.raySegment(L, d0, seg1.a, seg1.b);
    if (!h0) {
      const end = Geo.add(L, Geo.scale(d0, LAMP_RANGE));
      hops.push({ from: L, to: end, stage: 'lamp-m1' });
      result.end = end;
      result.kind = 'lamp-miss';
      result.targetName = '灯光未落在中继镜 M1 镜段上';
      return result;
    }
    result.okLamp = true;
    hops.push({ from: L, to: h0.point, stage: 'lamp-m1' });
    marks.push({ device: 'M1', point: h0.point, u: h0.u });

    const d1 = Geo.reflectAcrossMirror(d0, a1);
    result.d1 = d1;
    const h1 = Geo.raySegment(h0.point, d1, seg2.a, seg2.b);
    if (!h1) {
      const end = Geo.add(h0.point, Geo.scale(d1, LAMP_RANGE));
      hops.push({ from: h0.point, to: end, stage: 'm1-m2' });
      result.end = end;
      result.kind = 'm1-miss';
      result.targetName = '中继反射光未落在第二镜 M2 镜段上';
      return result;
    }
    result.okM1 = true;
    result.chainOk = true;
    hops.push({ from: h0.point, to: h1.point, stage: 'm1-m2' });
    marks.push({ device: 'M2', point: h1.point, u: h1.u });

    const d2 = Geo.reflectAcrossMirror(d1, a2);
    result.d2 = d2;
    const origin = h1.point;

    /* 末段：在 真帆 / 诱饵 / 浮岛 / 岸线 中取最近相交 */
    const sailSeg = sailSegmentAt(t);
    const decoySeg = decoySegmentAt(t);
    const candidates = [];
    const hs = Geo.raySegment(origin, d2, sailSeg.a0, sailSeg.b1);
    if (hs) candidates.push({ t: hs.t, point: hs.point, kind: 'sail', name: '岸上小帆' });
    const hd = Geo.raySegment(origin, d2, decoySeg.a0, decoySeg.b1);
    if (hd) candidates.push({ t: hd.t, point: hd.point, kind: 'decoy', name: '岸边诱饵' });
    for (const isl of islandPolygons(s, t)) {
      const hp = Geo.rayPolygon(origin, d2, isl.poly);
      if (hp) candidates.push({ t: hp.t, point: hp.point, kind: 'island', name: isl.name, islandId: isl.id });
    }
    const hshore = Geo.rayPolygon(origin, d2, SHORE);
    if (hshore) candidates.push({ t: hshore.t, point: hshore.point, kind: 'shore', name: '岸线陆地' });

    candidates.sort((p, q) => p.t - q.t);
    const best = candidates[0];
    if (best && best.t <= LAMP_RANGE) {
      hops.push({ from: origin, to: best.point, stage: 'm2-target' });
      result.spot = best.point;
      result.end = best.point;
      result.kind = best.kind;
      result.targetName = best.name;
      if (best.kind === 'island') result.blocker = { id: best.islandId, name: best.name };
    } else {
      const end = Geo.add(origin, Geo.scale(d2, LAMP_RANGE));
      hops.push({ from: origin, to: end, stage: 'm2-target' });
      result.end = end;
      result.kind = 'none';
      result.targetName = '光束逸出海图';
    }
    return result;
  }

  /* ---------- 状态工厂 ---------- */

  function createState(mode) {
    const s = {
      mode: mode || 'main',
      t: 0,
      ship: { x: SHIP0.x, y: SHIP0.y, heading: SHIP0.heading, cruise: SHIP0.cruise },
      cmd: { lampRel: 0, m1Rel: 0, m2Rel: 0, holdM2: false, chaseM2: false },
      illumTotal: 0,
      streak: 0,
      bestStreak: 0,
      portRevealed: false,
      portRevealT: null,
      trail: [],
      decoyTime: 0,
      decoyHits: 0,
      sailHits: 0,
      events: [],
      cooldowns: {},
      markers: [],
      reports: [],
      lastReport: null,
      outage: null,
      outageIndex: 0,
      lastSailSpot: null,
      lastTrace: null,
      replay: null,
      savedAt: null
    };
    const target = sailPosAt(0);
    const c = solveCommands(s, 0, target);
    s.cmd.lampRel = c.lampRel;
    s.cmd.m1Rel = c.m1Rel;
    s.cmd.m2Rel = c.m2Rel;
    if (s.mode === 'replayA' || s.mode === 'replayB') {
      s.replay = {
        kind: s.mode, h0: s.ship.heading,
        cmd0: { lampRel: c.lampRel, m1Rel: c.m1Rel, m2Rel: c.m2Rel },
        trace: [], duration: 16
      };
    }
    return s;
  }

  function emit(s, text, kind, key, cd) {
    if (key) {
      const last = s.cooldowns[key] || -999;
      if (s.t - last < (cd || 3)) return;
      s.cooldowns[key] = s.t;
    }
    s.events.push({ t: s.t, text, kind: kind || 'info' });
    if (s.events.length > 48) s.events.shift();
  }

  /* 主航程：遮断事件状态机。
   * start→end 浮岛压住走廊；end 后浮岛撤离，等光路第一次真正恢复
   * （或超时）才采集“重新入光”落点并出复盘。 */
  function updateOutage(s) {
    const i = s.outageIndex;
    const o = OUTAGES[i];
    if (!o) return;
    if (s.t >= o.start && !s.outage) {
      const tr = s.lastTrace;
      const anchor = tr && tr.chainOk && tr.spot ? tr.spot : sailPosAt(s.t);
      s.outage = {
        index: i, start: o.start, end: o.end,
        anchor: { x: anchor.x, y: anchor.y },
        frozenCmd: { lampRel: s.cmd.lampRel, m1Rel: s.cmd.m1Rel, m2Rel: s.cmd.m2Rel },
        preSpot: s.lastSailSpot ? { x: s.lastSailSpot.x, y: s.lastSailSpot.y } : null,
        touch: { lamp: false, m1: false, m2: false },
        finalized: false
      };
      emit(s, `浮岛遮断光路（约 ${o.end - o.start} 秒）：可锁定镜架，或主动追帆`, 'warn', 'outage-start', 0);
    }
    if (s.outage && s.outage.index === i && !s.outage.finalized && s.t >= o.end) {
      const tr = s.lastTrace;
      const stillVeiled = tr && tr.kind === 'island' && tr.blocker && tr.blocker.id === 'veil';
      const cleared = tr && tr.chainOk && !stillVeiled && tr.kind !== 'island';
      if (cleared || s.t >= o.end + 3.5) {
        finalizeOutage(s);
        s.outage = null;
        s.outageIndex = i + 1;
      }
    }
  }

  function finalizeOutage(s) {
    const og = s.outage;
    const actual = s.lastTrace;
    const ghostState = {
      mode: 'main', t: s.t, ship: s.ship, cmd: og.frozenCmd,
      outage: null
    };
    const ghost = traceChain(ghostState, s.t);
    const sailNow = sailPosAt(s.t);
    const decoyNow = decoyPosAt(s.t);
    const report = {
      index: og.index,
      start: og.start, end: og.end,
      pre: og.preSpot,
      actual: actual && actual.spot ? { x: actual.spot.x, y: actual.spot.y, kind: actual.kind, name: actual.targetName } : null,
      holdGhost: ghost.spot ? { x: ghost.spot.x, y: ghost.spot.y, kind: ghost.kind, name: ghost.targetName } : null,
      sailNow: { x: sailNow.x, y: sailNow.y },
      decoyNow: { x: decoyNow.x, y: decoyNow.y },
      touched: Object.assign({}, og.touch),
      deltaActualPre: (og.preSpot && actual && actual.spot) ? Geo.dist(og.preSpot, actual.spot) : null,
      deltaHoldActual: (ghost.spot && actual && actual.spot) ? Geo.dist(ghost.spot, actual.spot) : null
    };
    s.reports.push(report);
    if (s.reports.length > 6) s.reports.shift();
    s.lastReport = report;
    if (report.actual && report.actual.kind === 'decoy') {
      emit(s, '重新入光后落点在诱饵上——错误接力照亮了旁边的假帆！', 'bad', 'decoy-after-outage', 0);
      s.markers.push({ x: report.actual.x, y: report.actual.y, text: '诱饵受光', color: '#ff6b6b', born: s.t, ttl: 6 });
    } else if (report.actual && report.actual.kind === 'sail') {
      emit(s, '遮断结束，光束重新咬住真帆', 'good', 'outage-good', 0);
      s.markers.push({ x: report.actual.x, y: report.actual.y, text: '重新入光', color: '#7CFFB2', born: s.t, ttl: 5 });
    }
  }

  /* 推进一帧。调用前由控制层写好 s.cmd / s.ship.heading；
   * dt 秒（已做上限钳制）。 */
  function simulate(s, dt) {
    s.t += dt;

    if (s.mode === 'main') {
      /* 船沿航道缓慢航行，船首有轻微自动偏摆 */
      s.ship.heading = SHIP0.heading + 0.045 * Math.sin(s.t * 0.03);
      s.ship.x += Math.cos(s.ship.heading) * s.ship.cruise * dt;
      s.ship.y += Math.sin(s.ship.heading) * s.ship.cruise * dt;
      updateOutage(s);
    }

    const tr = traceChain(s, s.t);
    s.lastTrace = tr;

    if (s.mode === 'replayA' || s.mode === 'replayB') {
      s.replay.trace.push({
        t: s.t, x: tr.spot ? tr.spot.x : (tr.end ? tr.end.x : null),
        y: tr.spot ? tr.spot.y : (tr.end ? tr.end.y : null),
        kind: tr.kind, chainOk: tr.chainOk
      });
      if (s.replay.trace.length > 1200) s.replay.trace.shift();
      return tr;
    }

    /* ---- 主航程：照射累积与轨迹投影 ---- */
    if (tr.kind === 'sail' && tr.chainOk) {
      s.illumTotal += dt;
      s.streak += dt;
      if (s.streak > s.bestStreak) s.bestStreak = s.streak;
      s.sailHits += dt;
      s.lastSailSpot = { x: tr.spot.x, y: tr.spot.y };
      const last = s.trail[s.trail.length - 1];
      if (!last || Geo.dist(last, tr.spot) > 2.5 || s.t - last.t > 0.12) {
        s.trail.push({ x: tr.spot.x, y: tr.spot.y, t: s.t });
        if (s.trail.length > TRAIL_MAX) s.trail.shift();
      }
      if (!s.sailAnnounced) {
        s.sailAnnounced = true;
        emit(s, '光束稳定落在小帆上，光斑轨迹开始投回海图', 'good');
      }
      if (!s.portRevealed && s.illumTotal >= ILLUM_NEED) {
        s.portRevealed = true;
        s.portRevealT = s.t;
        emit(s, '照射时长足够——海图尽头露出真正可驶入的港口！', 'port', 0);
        s.markers.push({ x: PORT.x, y: PORT.y, text: '真港显露', color: '#ffd166', born: s.t, ttl: 9999 });
      }
    } else {
      s.streak = 0;
      if (tr.kind === 'decoy') {
        s.decoyTime += dt;
        if (s.decoyHits === 0 || (s.t - (s._lastDecoyEmit || -99)) > 2.5) {
          s.decoyHits += 1;
          s._lastDecoyEmit = s.t;
          emit(s, '光束照到了岸边诱饵（假帆），请修正接力镜角', 'bad', 'decoy', 2.5);
          s.markers.push({ x: tr.spot.x, y: tr.spot.y, text: '诱饵', color: '#ff6b6b', born: s.t, ttl: 4 });
        }
      } else if (tr.kind === 'island') {
        if (tr.blocker && tr.blocker.id === 'veil') {
          emit(s, '浮岛挡住末段光路，等待遮断过去', 'warn', 'veil-block', 4);
        }
      } else if (!tr.chainOk) {
        const key = tr.kind;
        emit(s, tr.targetName, 'warn', key, 4);
      }
    }

    /* 标记生命周期 */
    for (const m of s.markers) if (m.ttl < 9000 && s.t - m.born > m.ttl) m.dead = true;
    s.markers = s.markers.filter(m => !m.dead);

    return tr;
  }

  /* 供控制层记录失光期间的操作 */
  function noteControlTouch(s, channel) {
    if (s.outage && s.outage.touch) s.outage.touch[channel] = true;
  }

  /* ---------- 两段安排好的对照回放：起始镜角完全相同 ---------- */

  function clamp01(x) { return Geo.clamp(x, 0, 1); }

  function makeReplayControl(kind) {
    return function (s) {
      const t = s.t;
      const p = smoothstep(clamp01((t - 1.2) / 12));
      const c0 = s.replay.cmd0;
      if (kind === 'replayA') {
        /* 甲段：舵手带船转向（镜角指令不动，整船镜架随船首转） */
        s.ship.heading = s.replay.h0 + 0.20 * p;
        s.cmd.lampRel = c0.lampRel;
        s.cmd.m1Rel = c0.m1Rel;
        s.cmd.m2Rel = c0.m2Rel;
        s.replay.rudder = Geo.rad2deg(0.20 * p); // 舵轮转角读数（度）
      } else {
        /* 乙段：船姿不变，桅顶玩家只转中继镜身。
         * 反射定律：镜转 δ，反射光转 2δ；经 M2 后末段方向相对 M1 转角为 -2δ。
         * 幅度取 -0.075p（镜身仅转约 4.3°，末段光路扫约 8.6°），
         * 控制在 M2 有限镜段的接收孔径内，保证回放全程逐镜相交。 */
        s.ship.heading = s.replay.h0;
        s.cmd.lampRel = c0.lampRel;
        s.cmd.m1Rel = Geo.wrapAngle(c0.m1Rel - 0.075 * p);
        s.cmd.m2Rel = c0.m2Rel;
        s.replay.m1Turn = -0.075 * p;
      }
    };
  }

  /* 固定步长推进回放（便于拖动时间轴重建） */
  function advanceReplay(state, targetT, dt) {
    const control = makeReplayControl(state.mode);
    let guard = 0;
    while (state.t < targetT - 1e-9 && guard < 4000) {
      const h = Math.min(dt, targetT - state.t);
      control(state);
      simulate(state, h);
      guard++;
    }
  }

  /* ---------- 存档 ---------- */

  function serialize(s) {
    const data = {
      version: 2,
      savedAt: new Date().toISOString(),
      t: s.t,
      mode: s.mode === 'tape' ? 'tape' : 'main',
      ship: { x: s.ship.x, y: s.ship.y, heading: s.ship.heading },
      cmd: {
        lampRel: s.cmd.lampRel, m1Rel: s.cmd.m1Rel, m2Rel: s.cmd.m2Rel,
        holdM2: !!s.cmd.holdM2, chaseM2: !!s.cmd.chaseM2
      },
      illumTotal: s.illumTotal,
      streak: s.streak,
      bestStreak: s.bestStreak,
      portRevealed: s.portRevealed,
      portRevealT: s.portRevealT,
      trail: s.trail.slice(-TRAIL_MAX),
      decoyTime: s.decoyTime,
      decoyHits: s.decoyHits,
      sailHits: s.sailHits,
      outageIndex: s.outageIndex,
      reports: s.reports,
      events: s.events.slice(-48),
      markers: s.markers.filter(m => m.ttl >= 9000)
    };
    if (s.mode === 'tape') {
      const Migrate = getMigrate();
      if (Migrate) data.tape = Migrate.tapeSaveFields(s);
    }
    return data;
  }

  function deserialize(data) {
    /* v2 磁带（迁移回放）存档：由迁移模块从存档内嵌的新档案重建 */
    if (data && data.version >= 2 && data.tape) {
      const Migrate = getMigrate();
      if (Migrate) {
        const restored = Migrate.restoreTapeState(data);
        if (restored) return restored;
      }
    }
    const s = createState('main');
    if (!data || (data.version !== 1 && data.version !== 2)) return s;
    s.t = data.t || 0;
    if (data.ship) Object.assign(s.ship, data.ship);
    if (data.cmd) Object.assign(s.cmd, data.cmd);
    s.illumTotal = data.illumTotal || 0;
    s.streak = data.streak || 0;
    s.bestStreak = data.bestStreak || 0;
    s.portRevealed = !!data.portRevealed;
    s.portRevealT = data.portRevealT || null;
    s.trail = Array.isArray(data.trail) ? data.trail : [];
    s.decoyTime = data.decoyTime || 0;
    s.decoyHits = data.decoyHits || 0;
    s.sailHits = data.sailHits || 0;
    /* 跳过存档时刻已经结束的遮断段，防止读档后补发过期事件 */
    s.outageIndex = OUTAGES.filter(o => s.t >= o.end).length;
    s.reports = Array.isArray(data.reports) ? data.reports : [];
    s.events = Array.isArray(data.events) ? data.events : [];
    s.markers = Array.isArray(data.markers) ? data.markers : [];
    s.savedAt = data.savedAt || null;
    /* 用存档时间重建遮断状态机位置（进行中的遮断不续期，避免卡住） */
    s.outage = null;
    return s;
  }

  return {
    W, H, ILLUM_NEED, TRAIL_MAX, LOC, MIRROR_HALF, SHIP0, SAIL, DECOY, PORT,
    ISLANDS, SHORE, OUTAGES, VEIL_PARK, VEIL_SHAPE,
    rockHull, wobMast, wobDeck, hullAttitude, devicePos, mirrorWorldAngle,
    sailPosAt, sailSegmentAt, decoyPosAt, decoySegmentAt,
    islandPolygons, veilCenter, veilPolygon, smoothstep,
    solveCommands, segAround, traceChain,
    createState, simulate, noteControlTouch,
    makeReplayControl, advanceReplay,
    serialize, deserialize
  };
});
