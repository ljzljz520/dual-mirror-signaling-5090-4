/* 几何核心：2D 射线 / 有限镜段 / 反射 / 多边形遮挡。
 * 坐标约定：Canvas 风格，y 向下；角度以 +x 为 0，顺时针为正（atan2(dy,dx)）。
 * 本文件不依赖 DOM，可在浏览器与 Node 中运行。 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Geo = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const TAU = Math.PI * 2;
  const EPS = 1e-9;

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function rad2deg(r) { return r * 180 / Math.PI; }
  function deg2rad(d) { return d * Math.PI / 180; }

  /* 归一化角度到 [-PI, PI) */
  function wrapAngle(a) {
    let r = (a + Math.PI) % TAU;
    if (r < 0) r += TAU;
    return r - Math.PI;
  }
  function angleDiff(a, b) { return wrapAngle(a - b); }

  function add(a, b) { return { x: a.x + b.x, y: a.y + b.y }; }
  function sub(a, b) { return { x: a.x - b.x, y: a.y - b.y }; }
  function scale(a, s) { return { x: a.x * s, y: a.y * s }; }
  function dot(a, b) { return a.x * b.x + a.y * b.y; }
  function cross(a, b) { return a.x * b.y - a.y * b.x; }
  function len(a) { return Math.hypot(a.x, a.y); }
  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function norm(a) {
    const l = Math.hypot(a.x, a.y);
    return l < EPS ? { x: 0, y: 0 } : { x: a.x / l, y: a.y / l };
  }
  function fromAngle(a, l) { return { x: Math.cos(a) * l, y: Math.sin(a) * l }; }
  function angleOf(a) { return Math.atan2(a.y, a.x); }

  function rotate(p, a) {
    const c = Math.cos(a), s = Math.sin(a);
    return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
  }

  /* 射线 O + t*D (D 单位向量) 与有限线段 A-B 求交。
   * 返回 { t, u, point } 或 null。t 为射线上参数（>eps），u 为线段上 [0,1] 参数。 */
  function raySegment(o, d, a, b) {
    const sx = b.x - a.x, sy = b.y - a.y;
    const denom = cross(d, { x: sx, y: sy });
    if (Math.abs(denom) < 1e-12) return null; // 平行
    const ao = sub(a, o);
    const t = cross(ao, { x: sx, y: sy }) / denom;
    const u = cross(ao, d) / denom;
    if (t <= EPS || u < -1e-6 || u > 1 + 1e-6) return null;
    return { t: t, u: clamp(u, 0, 1), point: { x: o.x + d.x * t, y: o.y + d.y * t } };
  }

  /* 线段-线段相交（用于遮挡边检测），返回交点参数或 null */
  function segmentSegment(p1, p2, p3, p4) {
    const d1 = sub(p2, p1), d2 = sub(p4, p3);
    const denom = cross(d1, d2);
    if (Math.abs(denom) < 1e-12) return null;
    const p31 = sub(p3, p1);
    const t = cross(p31, d2) / denom;
    const u = cross(p31, d1) / denom;
    if (t < -1e-6 || t > 1 + 1e-6 || u < -1e-6 || u > 1 + 1e-6) return null;
    return { t: clamp(t, 0, 1), u: clamp(u, 0, 1), point: lerpPoint(p1, p2, t) };
  }

  function lerpPoint(a, b, t) { return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) }; }

  /* 射线与多边形求最近交点（检测每条边）。返回 { t, point, edge } 或 null */
  function rayPolygon(o, d, poly) {
    let best = null;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const h = raySegment(o, d, a, b);
      if (h && (!best || h.t < best.t)) best = { t: h.t, point: h.point, edge: i };
    }
    return best;
  }

  /* 线段 A-B 是否被多边形遮挡（任一边与该线段相交，或端点在多边形内） */
  function segmentBlockedByPolygon(a, b, poly) {
    for (let i = 0; i < poly.length; i++) {
      if (segmentSegment(a, b, poly[i], poly[(i + 1) % poly.length])) return true;
    }
    return pointInPolygon(a, poly) || pointInPolygon(b, poly);
  }

  function pointInPolygon(p, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x, yi = poly[i].y;
      const xj = poly[j].x, yj = poly[j].y;
      const intersect = ((yi > p.y) !== (yj > p.y)) &&
        (p.x < (xj - xi) * (p.y - yi) / ((yj - yi) || EPS) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  /* 镜面反射：d 为入射传播方向（单位），mirrorAngle 为镜段切线方向角。
   * 反射结果关于镜面切线对称：r = 2(d·t)t - d。 */
  function reflectAcrossMirror(d, mirrorAngle) {
    const t = fromAngle(mirrorAngle, 1);
    const k = 2 * dot(d, t);
    return norm({ x: k * t.x - d.x, y: k * t.y - d.y });
  }

  /* 给定入射方向 d 与期望出射方向 q，求镜面切线角（mod PI）。
   * 由 d - q 平行于法线，切线与法线垂直。 */
  function mirrorAngleFor(d, q) {
    const n = norm(sub(d, q)); // 法线方向（正负均可）
    let a = angleOf(n) + Math.PI / 2;
    a = a % Math.PI;
    if (a < 0) a += Math.PI;
    return a;
  }

  /* 确定性伪随机（mulberry32），保证回放与资产数据可复现 */
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* 平滑阻尼趋近：current 以速率 rate 逼近 target（帧率无关） */
  function approach(current, target, rate, dt) {
    const k = 1 - Math.exp(-rate * dt);
    return current + (target - current) * k;
  }
  function approachAngle(current, target, rate, dt) {
    return current + wrapAngle(target - current) * (1 - Math.exp(-rate * dt));
  }

  return {
    TAU, EPS, clamp, lerp, rad2deg, deg2rad, wrapAngle, angleDiff,
    add, sub, scale, dot, cross, len, dist, norm, fromAngle, angleOf, rotate,
    raySegment, segmentSegment, lerpPoint, rayPolygon,
    segmentBlockedByPolygon, pointInPolygon,
    reflectAcrossMirror, mirrorAngleFor, rng, approach, approachAngle
  };
});
