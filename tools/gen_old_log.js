/* 生成「旧船录像」原始记录：整段录像只包含屏幕上两根指针的读数。
 * 产物：assets/old_voyage_log.js（页面直接引用）、.json、.csv（原始读数存档）。
 * 运行：node tools/gen_old_log.js */
const fs = require('fs');
const path = require('path');

const outDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });

function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = rng(20261207);

const DURATION = 96;
const HZ = 10;
const N = DURATION * HZ;

function smooth(x) { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); }

/* 通道一：桅顶中继镜指针。开局与新关初始镜角相近；
 * 中段有一次缓慢转镜（对应“只转镜身”的旧操作），其余为摇摆微调。 */
function chMast(t) {
  let v = -24.6;                       // 开头镜角读数（度）
  v += 6.5 * Math.sin(t * 0.18 + 0.4);
  v += 1.8 * Math.sin(t * 1.7);        // 船体摇摆抖针
  const turn = smooth((t - 40) / 18);  // 40s 起转镜
  v += -13.2 * turn;
  v += 1.1 * Math.sin(t * 0.9 + 2.0) * (0.4 + 0.6 * turn);
  v += (rnd() - 0.5) * 0.7;
  return Math.round(v * 10) / 10;
}

/* 通道二：甲板第二镜指针。跟踪岸上小帆的往复；
 * 28–38s 有一段“保持镜架角度”的平台，之后重新追帆。 */
function chDeck(t) {
  let v = 18.2;
  v += 21.0 * Math.sin(t * 0.11 - 0.7);
  v += 2.4 * Math.sin(t * 1.9 + 1.2);
  const hold = smooth((t - 28) / 1.2) * (1 - smooth((t - 37) / 1.6));
  const held = 14.0 + 1.2 * Math.sin(28 * 1.9 + 1.2);
  v = v * (1 - hold) + held * hold;
  v += (rnd() - 0.5) * 0.8;
  return Math.round(v * 10) / 10;
}

const samples = [];
const csvLines = ['t_s,mast_pointer_deg,deck_pointer_deg'];
for (let i = 0; i <= N; i++) {
  const t = Math.round((i / HZ) * 100) / 100;
  const a = chMast(t);
  const b = chDeck(t);
  samples.push([t, a, b]);
  csvLines.push(`${t.toFixed(1)},${a.toFixed(1)},${b.toFixed(1)}`);
}

const log = {
  meta: {
    id: 'OLD-TAPE-07',
    title: '旧船录像 · 双指针读数带',
    vessel: '鹭号',
    archivedAt: '2026-11-02',
    durationSec: DURATION,
    sampleHz: HZ,
    unit: 'degree',
    note: '本录像只记录协作舱屏幕上两根指针的读数，不含岸景画面；原始岸景另存为 shore_original.svg 供比对。',
    channels: [
      { key: 'mast', label: '桅顶 · 中继镜指针', color: '#ffd166', min: -180, max: 180 },
      { key: 'deck', label: '甲板 · 第二镜指针', color: '#7ef9ff', min: -180, max: 180 }
    ]
  },
  samples
};

const json = JSON.stringify(log, null, 2);
fs.writeFileSync(path.join(outDir, 'old_voyage_log.json'), json);
fs.writeFileSync(path.join(outDir, 'old_voyage_log.csv'), csvLines.join('\n') + '\n');
fs.writeFileSync(
  path.join(outDir, 'old_voyage_log.js'),
  '/* 自动生成：旧船录像两根指针读数（请勿手改）。生成器 tools/gen_old_log.js */\n' +
  'window.OLD_VOYAGE_LOG = ' + json + ';\n'
);
console.log(`wrote old_voyage_log.{js,json,csv}: ${samples.length} samples, ${DURATION}s @ ${HZ}Hz`);
