/* 迁移样片生成器：随仓提供两段「只存两枚屏幕刻度」的旧格式样片。
 *  甲 clip-calm-01：海面平稳，两座岸灯全程可见 → 允许自动换算。
 *  乙 clip-turn-02：船体掉头、观察窗转动，中段北岸灯被桅杆挡住 →
 *    同一旧刻度对应两根反射方向，须在试放视图补选参照。
 * 样片与旧带同构：samples 每帧只放两根指针读数 + 屏幕岸标方位观察；
 * groundTruth 仅供测试核验，转换器不读取它。
 * 运行：node tools/gen_migration_samples.js */
const fs = require('fs');
const path = require('path');
const Geo = require('../js/geo.js');
const World = require('../js/world.js');

const outDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });

const DURATION = 48;
const HZ = 10;
const SHIP_POS = { x: 250, y: 430 };

const BEACONS = [
  { id: 'beacon-north', x: 1038, y: 132 },
  { id: 'beacon-south', x: 1078, y: 736 }
];
const MAST_HALF_FOV = 0.12;
const rng = mulberry32(20261207);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function smooth(x) { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); }
function roundDeg(degValue) { return Math.round(degValue * 10) / 10; }

/* 该时刻若要让光束咬住真帆，M1/M2 的船体局部轴应为多少（求解器真值） */
function solvedLocals(t, heading) {
  const st = {
    mode: 'tape', t,
    ship: { x: SHIP_POS.x, y: SHIP_POS.y, heading, cruise: 0 },
    cmd: { lampRel: 0, m1Rel: 0, m2Rel: 0 },
    outage: null, forceVeil: false
  };
  const sol = World.solveCommands(st, t, World.sailPosAt(t));
  return { m1Local: sol.m1Rel, m2Local: sol.m2Rel };
}

/* 屏幕方位 = 世界方位 − 船首向（观察窗随船体转动）；桅杆半角内不可见 */
function observedMarks(t, heading) {
  const marks = [];
  for (const b of BEACONS) {
    const worldBearing = Geo.angleOf(Geo.sub(b, SHIP_POS));
    const masted = Math.abs(Geo.angleDiff(worldBearing, heading)) <= MAST_HALF_FOV;
    if (!masted) {
      marks.push({
        beaconId: b.id,
        bearing: Math.round(Geo.rad2deg(Geo.wrapAngle(worldBearing - heading)) * 100) / 100
      });
    }
  }
  return marks;
}

function buildClip(meta, headingFn, roughFn) {
  const samples = [];
  const groundTruth = [];
  const N = DURATION * HZ;
  for (let i = 0; i <= N; i++) {
    const t = i / HZ;
    const heading = headingFn(t);
    const rough = roughFn(t);
    const sol = solvedLocals(t, heading);
    /* 旧指针：局部轴真值（度）+ 镜架摇摆（度，掉头段略强）+ 量化噪声。
     * 摇摆幅度保持在帆面半宽可容忍范围内，使正确船首向候选能取得连续旁证。 */
    const wobScale = rough ? 1.2 : 1;
    const noise = rough ? 0.3 : 0.25;
    const mastDeg = Geo.rad2deg(sol.m1Local) +
      wobScale * (0.9 * Math.sin(t * 2.2 + 0.6) + 0.4 * Math.sin(t * 4.3)) +
      (rng() - 0.5) * noise;
    const deckDeg = Geo.rad2deg(sol.m2Local) +
      wobScale * (0.7 * Math.sin(t * 1.7 + 2.4) + 0.3 * Math.sin(t * 3.9)) +
      (rng() - 0.5) * noise;
    const marks = observedMarks(t, heading);
    samples.push([
      Math.round(t * 100) / 100,
      roundDeg(mastDeg),
      roundDeg(deckDeg),
      { rough: !!rough, marks }
    ]);
    groundTruth.push({
      t: Math.round(t * 100) / 100,
      headingDeg: Math.round(Geo.rad2deg(heading) * 1000) / 1000,
      m1LocalDeg: Math.round(Geo.rad2deg(sol.m1Local) * 1000) / 1000,
      m2LocalDeg: Math.round(Geo.rad2deg(sol.m2Local) * 1000) / 1000,
      visibleBeacons: marks.map(m => m.beaconId)
    });
  }
  return { meta: Object.assign({
    schema: 'legacy-pointer-tape-v1',
    sampleHz: HZ,
    durationSec: DURATION,
    unit: 'degree',
    shipPos: SHIP_POS
  }, meta), samples, groundTruth };
}

/* 甲段：平稳海面，船首仅基线微摆（幅度 0.045 rad ≈ 2.6°），岸灯全程可见 */
const clipCalm = buildClip(
  {
    id: 'clip-calm-01',
    title: '样片甲 · 平稳海面（岸标全程可见）',
    vessel: '鹭号',
    scenario: 'calm'
  },
  t => World.SHIP0.heading + 0.045 * Math.sin(t * 0.03),
  () => false
);

/* 乙段：12s–36s 缓慢掉头共 0.42 rad（约 24°），掉头段海面不平稳；
 * 掉头过程中观察窗扫过桅杆方向，南岸灯在中段被桅杆挡住，
 * 两座岸灯同时可见只剩段首与段尾。 */
function turnHeading(t) {
  const base = World.SHIP0.heading + 0.045 * Math.sin(t * 0.03);
  const p = smooth((t - 12) / 24);
  return base + 0.42 * p;
}
const clipTurn = buildClip(
  {
    id: 'clip-turn-02',
    title: '样片乙 · 船体掉头（岸标中段被桅杆挡住）',
    vessel: '鹭号',
    scenario: 'turn'
  },
  turnHeading,
  t => t >= 12 && t <= 36
);

/* 落盘 JSON + 页面直引 JS（含连字符的 id 用方括号属性，避免非法标识符） */
for (const clip of [clipCalm, clipTurn]) {
  const json = JSON.stringify(clip, null, 2);
  fs.writeFileSync(path.join(outDir, clip.meta.id + '.json'), json);
  const varName = clip.meta.id.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
  fs.writeFileSync(
    path.join(outDir, clip.meta.id + '.js'),
    `/* 自动生成：迁移样片（旧双指针格式）。生成器 tools/gen_migration_samples.js */\n` +
    `window['${clip.meta.id}'] = window.${varName} = ${json};\n`
  );
  const mastedFrames = clip.groundTruth.filter(g => g.visibleBeacons.length < 2).length;
  console.log(`wrote ${clip.meta.id}.{js,json}: ${clip.samples.length} 帧, 双岸标可见 ${clip.samples.length - mastedFrames} 帧, 单/零岸标 ${mastedFrames} 帧`);
}
