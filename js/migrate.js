/* 旧带迁移核心：把只含两根屏幕指针读数的旧录像，换算成新档案——
 * 新档案分别保存船体姿态（heading/seaState）、两座镜架的局部轴（m1Local/m2Local）
 * 与帆的身份（sailId）。
 *
 * 证据规则：
 *  - 海面平稳且岸灯标记可见时，由岸标方位反算船首向，自动换算（status='auto'）。
 *  - 船体掉头、观察窗转动且岸标被桅杆挡住的区段，同一旧刻度对应两根反射方向，
 *    生成两个候选船首向，由玩家在试放视图补选；只有候选光束真正命中正确帆的帧
 *    才作为旁证（status='manual'）。
 *  - 得不到旁证的帧保留原始采样（status='raw'），不臆测船姿。
 * 本模块不依赖 DOM，可在浏览器与 Node 中运行。 */
(function (root, factory) {
  const Geo = (typeof window !== 'undefined' && window.Geo) ? window.Geo
    : (typeof require === 'function' ? require('./geo.js') : root.Geo);
  const World = (typeof window !== 'undefined' && window.World) ? window.World
    : (typeof require === 'function' ? require('./world.js') : root.World);
  const api = factory(Geo, World);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Migrate = api;
})(typeof self !== 'undefined' ? self : globalThis, function (Geo, World) {
  'use strict';

  const ARCHIVE_VERSION = 2;
  const HZ = 10;
  const FIX_SPREAD_TOL = 0.05;          // 多个岸标反算船首向的一致性容差（弧度）
  const CAND_HIT_RATIO = 0.6;           // 人工候选段允许的旁证命中率门槛（错误候选通常 <0.25）
  const CALIB_SPREAD = 0.16;            // 无岸标旧带的船首向不确定半幅（弧度）
  const MAST_HALF_FOV = 0.12;           // 桅杆遮挡半角（弧度，约 7°）

  /* 岸灯标记：世界坐标固定，存档坐标与海图一致（1280×820） */
  const BEACONS = [
    { id: 'beacon-north', name: '北岸灯', x: 1038, y: 132, color: '#fff3c4' },
    { id: 'beacon-south', name: '南岸灯', x: 1078, y: 736, color: '#7ef9ff' }
  ];
  const SAIL_ID = 'sail-A1';            // 岸上滑行小帆的身份
  const SAIL_NAME = '岸上滑行小帆';

  const TAPE_REGISTRY = {};             // id -> 旧带/样片原始数据，供读档重建
  function registerTape(tape) { if (tape && tape.meta && tape.meta.id) TAPE_REGISTRY[tape.meta.id] = tape; }

  function isMigrated(d) {
    return !!(d && d.meta && d.meta.schema === 'migrated-archive-v2' && Array.isArray(d.frames));
  }

  /* 旧指针读数（度，屏幕框架）→ 镜架局部轴（弧度，船体框架）。
   * 旧表盘与新表盘同为 0° 朝上、顺时针为正，仅做单位换算。 */
  function needleToLocal(deg) { return Geo.wrapAngle(Geo.deg2rad(deg)); }

  function baselineHeading(t) {
    return World.SHIP0.heading + 0.045 * Math.sin(t * 0.03);
  }

  /* 由一帧可见岸标方位（屏幕框架，弧度）反算船首向。
   * 屏幕方位是世界方位减去船首向（观察窗随船转动）。 */
  function headingFromFix(shipPos, marks, t) {
    const est = [];
    for (const mk of marks) {
      const b = BEACONS.find(x => x.id === mk.beaconId);
      if (!b) continue;
      const worldBearing = Geo.angleOf(Geo.sub(b, shipPos));
      est.push(Geo.wrapAngle(worldBearing - mk.bearing));
    }
    if (!est.length) return null;
    let mean = 0;
    for (const a of est) mean += a;
    mean /= est.length;
    let spread = 0;
    for (const a of est) spread = Math.max(spread, Math.abs(Geo.angleDiff(a, mean)));
    return { heading: Geo.wrapAngle(mean), spread, n: est.length };
  }

  /* 岸标是否被桅杆挡住：岸标世界方位落入桅顶观察轴 ±半角。 */
  function beaconMasted(shipPos, heading, b) {
    const worldBearing = Geo.angleOf(Geo.sub(b, shipPos));
    return Math.abs(Geo.angleDiff(worldBearing, heading)) <= MAST_HALF_FOV;
  }

  /* 重建一帧的临时世界状态（不含灯头，灯头由光路反解补上）。 */
  function frameState(shipPos, heading, m1Local, m2Local, t) {
    return {
      mode: 'tape', t,
      ship: { x: shipPos.x, y: shipPos.y, heading, cruise: 0 },
      cmd: { lampRel: 0, m1Rel: m1Local, m2Rel: m2Local, holdM2: false, chaseM2: false },
      outage: null, forceVeil: false
    };
  }

  /* 由 L→M1 的几何反解灯头指令角，使灯光始终落在 M1 镜段。 */
  function solveLamp(st, t) {
    const L = World.devicePos(st, World.LOC.L, t);
    const M1 = World.devicePos(st, World.LOC.M1, t);
    const d0 = Geo.norm(Geo.sub(M1, L));
    const att = World.hullAttitude(st, t);
    st.cmd.lampRel = Geo.wrapAngle(Geo.angleOf(d0) - att - World.wobMast(t));
  }

  function traceFrame(shipPos, heading, m1Local, m2Local, t) {
    const st = frameState(shipPos, heading, m1Local, m2Local, t);
    solveLamp(st, t);
    return { st, tr: World.traceChain(st, t) };
  }

  /* 找遮挡段两侧最近的自动换算帧（岸标旁证支架）。 */
  function bracketFix(frames, i) {
    let pre = null, post = null;
    for (let k = i - 1; k >= 0; k--) if (frames[k].status === 'auto') { pre = frames[k]; break; }
    for (let k = i + 1; k < frames.length; k++) if (frames[k].status === 'auto') { post = frames[k]; break; }
    return { pre, post };
  }

  /* 两个候选船首向：
   * 候选 A=两侧岸标支架的线性插值（掉头平滑假设）；
   * 候选 B=支架前值保持（观察窗未跟随掉头的另一种解释）。
   * 无支架时退回基线航向 ± 不确定半幅。 */
  function candidateHeadings(frames, i, baseline) {
    const { pre, post } = bracketFix(frames, i);
    if (pre && post) {
      const p = (frames[i].t - pre.t) / (post.t - pre.t);
      return [
        Geo.wrapAngle(pre.heading + Geo.angleDiff(post.heading, pre.heading) * Geo.clamp(p, 0, 1)),
        pre.heading
      ];
    }
    if (pre) return [pre.heading, baseline];
    if (post) return [post.heading, baseline];
    return [Geo.wrapAngle(baseline + CALIB_SPREAD), Geo.wrapAngle(baseline - CALIB_SPREAD)];
  }

  function makeFrame(sm, idx, tape) {
    const t = sm[0];
    const rawMast = sm[1], rawDeck = sm[2];
    const marks = (sm[3] && sm[3].marks) || [];
    const seaCalm = !(sm[3] && sm[3].rough);
    const shipPos = (tape.meta && tape.meta.shipPos) || { x: World.SHIP0.x, y: World.SHIP0.y };
    return {
      i: idx, t,
      rawMast, rawDeck,
      m1Local: needleToLocal(rawMast),
      m2Local: needleToLocal(rawDeck),
      sailId: SAIL_ID,
      seaCalm,
      marks: marks.map(m => ({ beaconId: m.beaconId, bearing: Geo.deg2rad(m.bearing) })),
      status: 'raw',
      provenance: null,
      heading: null,
      candidates: null,
      chosen: null,
      trace: null
    };
  }

  /* 主入口：迁移一条旧带 / 样片。对已是新档案的输入幂等——直接返回不重复换算。 */
  function migrate(tape) {
    if (isMigrated(tape)) return tape;
    if (!tape || !tape.meta || !Array.isArray(tape.samples)) {
      throw new Error('migrate: 输入不是有效的旧带数据');
    }

    const shipPos = tape.meta.shipPos || { x: World.SHIP0.x, y: World.SHIP0.y };
    const frames = tape.samples.map((sm, i) => makeFrame(sm, i, tape));

    /* 第一遍：自动换算（平稳海面 + 岸标旁证），并预跑光路 */
    for (const f of frames) {
      const fix = f.seaCalm && f.marks.length
        ? headingFromFix(shipPos, f.marks, f.t) : null;
      if (fix && fix.spread <= FIX_SPREAD_TOL) {
        f.heading = fix.heading;
        f.status = 'auto';
        f.provenance = { kind: 'shore-fix', beacons: f.marks.map(m => m.beaconId), spread: fix.spread };
      }
      const { tr } = traceFrame(shipPos, f.heading == null ? baselineHeading(f.t) : f.heading,
        f.m1Local, f.m2Local, f.t);
      f.trace = summarizeTrace(tr);
    }

    /* 第二遍：未自动换算的帧生成两个候选，供试放视图补选 */
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f.status === 'auto') continue;
      const cands = candidateHeadings(frames, i, baselineHeading(f.t));
      f.candidates = cands.map((heading, ci) => {
        const { tr } = traceFrame(shipPos, heading, f.m1Local, f.m2Local, f.t);
        const sum = summarizeTrace(tr);
        return { ci, heading, trace: sum, corroborates: sum.kind === 'sail' && sum.targetId === SAIL_ID };
      });
      f.status = 'ambiguous';
      f.provenance = { kind: 'turn-veil' };
    }

    const segments = buildSegments(frames);
    const archive = {
      meta: {
        schema: 'migrated-archive-v2',
        version: ARCHIVE_VERSION,
        sourceId: tape.meta.id,
        sourceTitle: tape.meta.title,
        migratedAt: new Date().toISOString(),
        durationSec: tape.meta.durationSec,
        sampleHz: tape.meta.sampleHz || HZ,
        sailId: SAIL_ID,
        sailName: SAIL_NAME,
        beacons: BEACONS.map(b => ({ id: b.id, name: b.name, x: b.x, y: b.y, color: b.color })),
        shipPos
      },
      frames,
      segments,
      picks: [],
      summary: summarize(frames)
    };
    return archive;
  }

  function summarizeTrace(tr) {
    return {
      kind: tr.kind,
      chainOk: tr.chainOk,
      targetId: tr.kind === 'sail' ? SAIL_ID : tr.kind === 'decoy' ? 'decoy-0' : null,
      targetName: tr.targetName,
      spot: tr.spot ? { x: tr.spot.x, y: tr.spot.y } : null
    };
  }

  function buildSegments(frames) {
    const segs = [];
    let cur = null;
    for (const f of frames) {
      if (!cur || cur.status !== f.status) {
        cur = { id: segs.length, status: f.status, t0: f.t, t1: f.t, frames: [] };
        segs.push(cur);
      }
      cur.t1 = f.t;
      cur.frames.push(f.i);
    }
    return segs;
  }

  function recomputeSegments(archive) {
    archive.segments = buildSegments(archive.frames);
    archive.summary = summarize(archive.frames);
  }

  function summarize(frames) {
    const s = { auto: 0, manual: 0, raw: 0, ambiguous: 0, sailHits: 0, total: frames.length };
    for (const f of frames) {
      s[f.status] = (s[f.status] || 0) + 1;
      if (f.trace && f.trace.kind === 'sail') s.sailHits++;
    }
    return s;
  }

  /* 试放视图补选：对一个歧义段选择候选（ci 0/1）。
   * 只有该候选在整段上得到足够旁证（命中正确帆）才提交，逐帧落档。 */
  function pickSegment(archive, segId, ci) {
    const seg = archive.segments.find(x => x.id === segId && x.status === 'ambiguous');
    if (!seg) return { ok: false, reason: '该段不是待补选区段' };
    const shipPos = archive.meta.shipPos;
    let hits = 0;
    const planned = [];
    for (const idx of seg.frames) {
      const f = archive.frames[idx];
      const cand = f.candidates[ci];
      if (!cand) return { ok: false, reason: '候选不存在' };
      const corroborates = cand.corroborates;
      if (corroborates) hits++;
      planned.push({ f, cand, corroborates });
    }
    const ratio = hits / seg.frames.length;
    if (ratio < CAND_HIT_RATIO) {
      return { ok: false, reason: `候选光束仅在 ${(ratio * 100).toFixed(0)}% 的帧命中正确帆，旁证不足`, ratio };
    }
    for (const { f, cand } of planned) {
      f.status = 'manual';
      f.heading = cand.heading;
      f.chosen = ci;
      f.trace = cand.trace;
      f.provenance = { kind: 'player-pick', ci, segmentId: segId };
      f.candidates = null;
    }
    archive.picks.push({ segmentId: segId, ci, at: new Date().toISOString(), ratio });
    recomputeSegments(archive);
    return { ok: true, ratio, segment: segId };
  }

  /* 放弃补选：整段保留原始采样。 */
  function keepRaw(archive, segId) {
    const seg = archive.segments.find(x => x.id === segId);
    if (!seg) return { ok: false };
    for (const idx of seg.frames) {
      const f = archive.frames[idx];
      f.status = 'raw';
      f.heading = null;
      f.chosen = null;
      f.candidates = null;
      f.provenance = { kind: 'raw-retained' };
      const { tr } = traceFrame(archive.meta.shipPos, baselineHeading(f.t), f.m1Local, f.m2Local, f.t);
      f.trace = summarizeTrace(tr);
    }
    recomputeSegments(archive);
    return { ok: true };
  }

  /* 核验一帧：光斑是否命中指定帆、时刻是否一致。 */
  function verifyFrame(archive, frameIdx, expectSailId, expectT) {
    const f = archive.frames[frameIdx];
    if (!f) return { ok: false, reason: '帧不存在' };
    const tMatch = expectT == null || Math.abs(f.t - expectT) < 1.5 / HZ + 1e-6;
    const sailHit = f.trace && f.trace.kind === 'sail' && f.trace.targetId === (expectSailId || SAIL_ID);
    return {
      ok: !!(sailHit && tMatch),
      frame: frameIdx, t: f.t,
      kind: f.trace && f.trace.kind,
      targetId: f.trace && f.trace.targetId,
      targetName: f.trace && f.trace.targetName,
      spot: f.trace && f.trace.spot,
      status: f.status,
      sailHit, tMatch
    };
  }

  /* 入港前最后一次反射：截止时刻 beforeT 之前最后一个命中正确帆的已换算帧。 */
  function lastReflectionBeforePort(archive, beforeT) {
    let best = null;
    for (const f of archive.frames) {
      if (f.status === 'raw' || f.status === 'ambiguous') continue;
      if (beforeT != null && f.t > beforeT) continue;
      if (f.trace && f.trace.kind === 'sail' && f.trace.targetId === SAIL_ID) best = f;
    }
    return best ? verifyFrame(archive, best.i, SAIL_ID, best.t) : null;
  }

  /* ---------- 磁带回放：把新档案（或未迁移旧带）接回可游玩的 World 状态 ---------- */

  function interp(a, b, p) { return a + (b - a) * p; }

  /* 按时间取一帧的回放分量。refMode：
   * 'new' 用迁移后的船姿/局部轴；raw 帧自动退回旧刻度。
   * 'old' 一律用旧刻度 + 基线船首向（切回旧参照重试）。 */
  function tapeComponentsAt(archive, t, refMode) {
    const frames = archive.frames;
    const hz = archive.meta.sampleHz || HZ;
    const tt = Geo.clamp(t, 0, archive.meta.durationSec);
    const pos = tt * hz;
    const i0 = Math.min(frames.length - 1, Math.floor(pos));
    const i1 = Math.min(frames.length - 1, i0 + 1);
    const p = pos - i0;
    const a = frames[i0], b = frames[i1];
    const useNew = refMode === 'new' && a.status !== 'raw' && a.status !== 'ambiguous'
      && b.status !== 'raw' && b.status !== 'ambiguous';
    if (useNew) {
      return {
        heading: Geo.wrapAngle(a.heading + Geo.angleDiff(b.heading, a.heading) * p),
        m1Local: interp(a.m1Local, b.m1Local, p),
        m2Local: interp(a.m2Local, b.m2Local, p),
        frameIdx: i0, refMode: 'new', converted: true
      };
    }
    return {
      heading: baselineHeading(tt),
      m1Local: needleToLocal(interp(a.rawMast, b.rawMast, p)),
      m2Local: needleToLocal(interp(a.rawDeck, b.rawDeck, p)),
      frameIdx: i0, refMode: 'old', converted: false
    };
  }

  function buildTapeState(source, archive, refMode) {
    const s = World.createState('main');
    s.mode = 'tape';
    s.tape = {
      sourceId: source.meta.id,
      source,
      archive: archive || null,
      refMode: refMode || 'new',
      t: 0,
      frameIdx: 0,
      m2Override: null
    };
    const shipPos = (archive && archive.meta.shipPos) || source.meta.shipPos ||
      { x: World.SHIP0.x, y: World.SHIP0.y };
    s.ship.x = shipPos.x;
    s.ship.y = shipPos.y;
    s.trail = [];
    applyTapeFrame(s, 0);
    return s;
  }

  function applyTapeFrame(s, t) {
    const tp = s.tape;
    let comp;
    if (tp.archive) {
      comp = tapeComponentsAt(tp.archive, t, tp.refMode);
    } else {
      const hz = tp.source.meta.sampleHz || HZ;
      const idx = Math.min(tp.source.samples.length - 1, Math.round(t * hz));
      const sm = tp.source.samples[idx];
      comp = {
        heading: baselineHeading(t),
        m1Local: needleToLocal(sm[1]),
        m2Local: needleToLocal(sm[2]),
        frameIdx: idx, refMode: 'old', converted: false
      };
    }
    tp.frameIdx = comp.frameIdx;
    s.t = t;
    s.ship.heading = comp.heading;
    s.cmd.m1Rel = Geo.wrapAngle(comp.m1Local);
    if (tp.m2Override == null) s.cmd.m2Rel = Geo.wrapAngle(comp.m2Local);
    const st = frameState(s.ship, comp.heading, s.cmd.m1Rel, s.cmd.m2Rel, t);
    st.cmd.lampRel = s.cmd.lampRel;
    solveLamp(st, t);
    s.cmd.lampRel = st.cmd.lampRel;
    return comp;
  }

  /* 推进磁带回放一帧（不走主航程的航行/遮断/事件逻辑，只重放光路与轨迹）。 */
  function advanceTape(s, dt) {
    const tp = s.tape;
    tp.t = Math.min(tp.archive ? tp.archive.meta.durationSec : tp.source.meta.durationSec, tp.t + dt);
    applyTapeFrame(s, tp.t);
    const tr = World.traceChain(s, tp.t);
    s.lastTrace = tr;
    if (tr.kind === 'sail' && tr.chainOk) {
      s.lastSailSpot = { x: tr.spot.x, y: tr.spot.y };
      const last = s.trail[s.trail.length - 1];
      if (!last || Geo.dist(last, tr.spot) > 2.5 || tp.t - last.t > 0.12) {
        s.trail.push({ x: tr.spot.x, y: tr.spot.y, t: tp.t });
        if (s.trail.length > World.TRAIL_MAX) s.trail.shift();
      }
    }
    return tr;
  }

  /* 第二玩家接管次镜：之后 M2 由玩家控制；可清除接管回到带中指令。 */
  function overrideM2(s, rad) {
    if (!s.tape) return;
    s.tape.m2Override = Geo.wrapAngle(rad);
    s.cmd.m2Rel = s.tape.m2Override;
  }
  function releaseM2(s) {
    if (!s.tape) return;
    s.tape.m2Override = null;
  }

  function setRefMode(s, mode) {
    if (!s.tape || (mode !== 'new' && mode !== 'old')) return;
    s.tape.refMode = mode;
    releaseM2(s);
    applyTapeFrame(s, s.tape.t);
  }

  /* 存档兼容：序列化磁带来源标识，读档时从注册表重建。
   * 新档案本身随存档 JSON 一起持久化（data.migratedArchive），不依赖内存注册表。 */
  function tapeSaveFields(s) {
    if (!s.tape) return null;
    return {
      sourceId: s.tape.sourceId,
      archive: s.tape.archive || null,
      refMode: s.tape.refMode,
      tapeT: s.tape.t,
      m2Override: s.tape.m2Override
    };
  }
  function restoreTapeState(data) {
    if (!data || !data.tape) return null;
    const tf = data.tape;
    const source = TAPE_REGISTRY[tf.sourceId];
    if (!source) return null;
    const archive = tf.archive && isMigrated(tf.archive) ? tf.archive : null;
    const s = buildTapeState(source, archive, tf.refMode);
    s.trail = Array.isArray(data.trail) ? data.trail : [];
    if (tf.m2Override != null) overrideM2(s, tf.m2Override);
    applyTapeFrame(s, tf.tapeT || 0);
    s.tape.t = tf.tapeT || 0;
    return s;
  }

  return {
    ARCHIVE_VERSION, HZ, BEACONS, SAIL_ID, SAIL_NAME,
    FIX_SPREAD_TOL, CAND_HIT_RATIO, MAST_HALF_FOV,
    registerTape, isMigrated, needleToLocal, baselineHeading, headingFromFix, beaconMasted,
    migrate, pickSegment, keepRaw, verifyFrame, lastReflectionBeforePort,
    tapeComponentsAt, buildTapeState, applyTapeFrame, advanceTape,
    overrideM2, releaseM2, setRefMode, tapeSaveFields, restoreTapeState,
    traceFrame
  };
});
