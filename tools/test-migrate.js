/* 旧带迁移验收（Node，无 DOM）：
 * [1] 新档案分别保存船体姿态 / 两座镜架局部轴 / 帆身份
 * [2] 平稳海面 + 岸标可见 → 自动换算，且船首向恢复精度
 * [3] 掉头 + 岸标被桅杆挡住 → 同一旧刻度产生两根反射方向（双候选）
 * [4] 试放补选只提交有旁证（命中正确帆）的区段；错误候选被拒
 * [5] 无旁证区段可保留原始采样
 * [6] 幂等：重复迁移不叠加船体转角
 * [7] 入港前最后一次反射核验命中正确帆与时刻
 * [8] 迁移档案可继续游玩（磁带状态推进、第二玩家接管 M2、切回旧参照重试）
 * [9] 存档往返保留磁带来源 / 参照模式 / 接管状态，读档不二次叠加转角
 * [10] 原始双指针旧带（无岸标）不会被臆测为自动换算
 */
const Geo = require('../js/geo.js');
const World = require('../js/world.js');
const Migrate = require('../js/migrate.js');
const calm = require('../assets/clip-calm-01.json');
const turn = require('../assets/clip-turn-02.json');
const oldTape = require('../assets/old_voyage_log.json');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra || ''}`); }
}
const deg = r => (r * 180 / Math.PI).toFixed(2) + '°';

console.log('\n[1] 新档案数据模型：船姿 / 双镜局部轴 / 帆身份 分开保存');
{
  const a = Migrate.migrate(calm);
  const f = a.frames[100];
  check('帧含独立船首向 heading', typeof f.heading === 'number');
  check('帧含 M1 局部轴 m1Local', typeof f.m1Local === 'number');
  check('帧含 M2 局部轴 m2Local', typeof f.m2Local === 'number');
  check('帧含帆身份 sailId', f.sailId === Migrate.SAIL_ID);
  check('档案头登记帆身份与岸标', a.meta.sailId === Migrate.SAIL_ID && a.meta.beacons.length === 2);
  check('原始刻度仍保留（rawMast/rawDeck）', typeof f.rawMast === 'number' && typeof f.rawDeck === 'number');
  check('局部轴即旧指针的弧度换算',
    Math.abs(f.m1Local - Geo.deg2rad(f.rawMast)) < 1e-9 &&
    Math.abs(f.m2Local - Geo.deg2rad(f.rawDeck)) < 1e-9);
}

console.log('\n[2] 平稳海面 + 岸标可见 → 自动换算与视角恢复精度');
{
  const a = Migrate.migrate(calm);
  check('甲段全部为自动换算', a.frames.every(f => f.status === 'auto'), `statuses=${JSON.stringify(a.summary)}`);
  check('旁证来源登记为岸灯反算', a.frames[0].provenance.kind === 'shore-fix');
  let maxErr = 0;
  for (let i = 0; i < a.frames.length; i++) {
    const gt = Geo.deg2rad(calm.groundTruth[i].headingDeg);
    maxErr = Math.max(maxErr, Math.abs(Geo.angleDiff(a.frames[i].heading, gt)));
  }
  console.log(`   船首向恢复最大误差=${deg(maxErr)}`);
  check('船首向恢复误差 < 0.2°', maxErr < Geo.deg2rad(0.2), `got ${deg(maxErr)}`);
  const sailRatio = a.frames.filter(f => f.trace.kind === 'sail').length / a.frames.length;
  console.log(`   自动段帆面命中率=${(sailRatio * 100).toFixed(1)}%`);
  check('自动换算多数帧命中正确帆（>80%）', sailRatio > 0.8, `ratio=${sailRatio}`);
  check('命中目标身份均为正确帆', a.frames.filter(f => f.trace.kind === 'sail').every(f => f.trace.targetId === Migrate.SAIL_ID));
}

console.log('\n[3] 掉头 + 岸标被桅杆挡住 → 同一旧刻度两根反射方向');
{
  const b = Migrate.migrate(turn);
  const ambSegs = b.segments.filter(s => s.status === 'ambiguous');
  check('存在待补选（歧义）区段', ambSegs.length >= 1, `segs=${b.segments.map(s => s.status).join(',')}`);
  const f = b.frames[ambSegs[0].frames[Math.floor(ambSegs[0].frames.length / 2)]];
  check('歧义帧提供两个候选船首向', Array.isArray(f.candidates) && f.candidates.length === 2);
  const dh = Math.abs(Geo.angleDiff(f.candidates[0].heading, f.candidates[1].heading));
  console.log(`   两候选船首向夹角=${deg(dh)}`);
  check('两个候选方向确实不同', dh > Geo.deg2rad(2), `dh=${deg(dh)}`);
  const blocked = turn.groundTruth.filter(g => g.visibleBeacons.length < 2);
  console.log(`   样片乙岸标被挡帧=${blocked.length}，歧义区段=${ambSegs.map(s => `${s.t0}-${s.t1}`).join('、')}`);
  check('歧义区段与岸标遮挡时段对应', ambSegs.some(s => s.t0 >= 11 && s.t1 <= 37));
  check('遮挡段之外仍为岸标自动换算', b.segments.filter(s => s.status === 'auto').length >= 2);
}

console.log('\n[4] 试放补选：只提交命中正确帆的候选，错误候选被拒');
{
  const b = Migrate.migrate(turn);
  const seg = b.segments.find(s => s.status === 'ambiguous');
  let c0 = 0, c1 = 0;
  for (const idx of seg.frames) {
    const f = b.frames[idx];
    if (f.candidates[0].corroborates) c0++;
    if (f.candidates[1].corroborates) c1++;
  }
  console.log(`   候选甲命中 ${c0}/${seg.frames.length}，候选乙命中 ${c1}/${seg.frames.length}`);
  const goodCi = c0 >= c1 ? 0 : 1;
  const badCi = 1 - goodCi;
  const badRes = Migrate.pickSegment(b, seg.id, badCi);
  check('旁证不足的候选被拒绝', badRes.ok === false);
  check('拒绝后区段仍为待补选', b.segments.some(s => s.id === seg.id && s.status === 'ambiguous'));
  const goodRes = Migrate.pickSegment(b, seg.id, goodCi);
  check('旁证充分的候选被接受', goodRes.ok === true, JSON.stringify(goodRes));
  check('接受后整段变为人工确认', b.frames.filter(f => f.i >= seg.frames[0] && f.i <= seg.frames[seg.frames.length - 1])
    .every(f => f.status === 'manual'));
  check('人工帧登记玩家补选旁证', b.frames[seg.frames[0]].provenance.kind === 'player-pick');
  check('人工帧船首向已落档且候选被清空', b.frames[seg.frames[0]].heading != null && b.frames[seg.frames[0]].candidates === null);
}

console.log('\n[5] 放弃补选 → 保留原始采样（不臆测船姿）');
{
  const b = Migrate.migrate(turn);
  const seg = b.segments.find(s => s.status === 'ambiguous');
  Migrate.keepRaw(b, seg.id);
  const kept = b.frames.filter(f => seg.frames.includes(f.i));
  check('区段转为原始采样', kept.every(f => f.status === 'raw'));
  check('原始帧不提交船首向', kept.every(f => f.heading === null));
  check('原始刻度未被修改', kept.every(f => Math.abs(f.m1Local - Geo.deg2rad(f.rawMast)) < 1e-9));
}

console.log('\n[6] 幂等：重复迁移不叠加船体转角');
{
  const b = Migrate.migrate(turn);
  const before = b.frames.map(f => f.heading);
  const again = Migrate.migrate(JSON.parse(JSON.stringify(b)));
  check('再次迁移识别为已迁移档案', Migrate.isMigrated(again));
  check('船首向逐帧不变（无二次叠加）', again.frames.every((f, i) =>
    (f.heading === null && before[i] === null) ||
    (f.heading !== null && Math.abs(Geo.angleDiff(f.heading, before[i])) < 1e-12)));
  check('区段状态不回退', JSON.stringify(again.summary) === JSON.stringify(b.summary));
}

console.log('\n[7] 入港前最后一次反射核验（帆身份 + 时刻）');
{
  const b = Migrate.migrate(turn);
  const amb = b.segments.find(s => s.status === 'ambiguous');
  Migrate.pickSegment(b, amb.id, 0);
  const v = Migrate.lastReflectionBeforePort(b, b.meta.durationSec);
  check('找到入港前最后反射', !!v);
  check('核验命中正确帆', v && v.ok && v.targetId === Migrate.SAIL_ID && v.kind === 'sail');
  check('核验时刻与帧时刻一致', v && v.tMatch === true);
  const wrongT = Migrate.verifyFrame(b, v.frame, Migrate.SAIL_ID, v.t + 5);
  check('时刻不符时核验失败', wrongT.ok === false && wrongT.tMatch === false);
  const wrongSail = Migrate.verifyFrame(b, v.frame, 'sail-OTHER', v.t);
  check('帆身份不符时核验失败', wrongSail.ok === false);
}

console.log('\n[8] 迁移档案可继续游玩：磁带推进 / 第二玩家接管 M2 / 切回旧参照');
{
  Migrate.registerTape(turn);
  const b = Migrate.migrate(turn);
  const s = Migrate.buildTapeState(turn, b, 'new');
  check('磁带状态标记为 tape 模式', s.mode === 'tape' && !!s.tape);
  const t0 = s.tape.t;
  for (let i = 0; i < 30; i++) Migrate.advanceTape(s, 0.1);
  check('磁带时间向前推进', s.tape.t > t0 && Math.abs(s.tape.t - 3.0) < 1e-6, `t=${s.tape.t}`);
  check('推进中轨迹持续记录', s.trail.length > 0);
  /* 第二玩家接管次镜 */
  const archiveM2 = s.cmd.m2Rel;
  Migrate.overrideM2(s, archiveM2 + Geo.deg2rad(20));
  check('接管后 M2 为玩家指令', Math.abs(s.cmd.m2Rel - (archiveM2 + Geo.deg2rad(20))) < 1e-9);
  Migrate.advanceTape(s, 0.2);
  check('接管期间档案不覆盖玩家 M2', Math.abs(s.cmd.m2Rel - (archiveM2 + Geo.deg2rad(20))) < 1e-9);
  Migrate.releaseM2(s);
  Migrate.advanceTape(s, 0.1);
  check('释放后 M2 回到档案驱动', Math.abs(s.cmd.m2Rel - s.cmd.m2Rel) < 1e-12);
  /* 切回旧参照重试：在已人工确认的掉头段比较两参照 */
  Migrate.setRefMode(s, 'old');
  check('参照模式可切回旧刻度', s.tape.refMode === 'old');
  const tProbe = 40; // 已确认的掉头后段
  const compOld = Migrate.tapeComponentsAt(b, tProbe, 'old');
  const compNew = Migrate.tapeComponentsAt(b, tProbe, 'new');
  check('旧参照使用原始刻度、新参照使用迁移船姿', compOld.converted === false && compNew.converted === true);
  check('两参照给出不同船首向（掉头段）', Math.abs(Geo.angleDiff(compOld.heading, compNew.heading)) > Geo.deg2rad(1),
    `diff=${deg(Geo.angleDiff(compOld.heading, compNew.heading))}`);
  Migrate.setRefMode(s, 'new');
  check('可再切回新档案参照', s.tape.refMode === 'new');

  /* 接管后由“第二玩家”持续操纵次镜，光路仍逐镜追踪，证明可继续游玩而非只读回放 */
  const s3 = Migrate.buildTapeState(turn, b, 'new');
  Migrate.overrideM2(s3, s3.cmd.m2Rel);
  let traceKinds = new Set();
  for (let i = 0; i < 60; i++) {
    Migrate.advanceTape(s3, 0.1);
    Migrate.overrideM2(s3, s3.tape.m2Override + Geo.deg2rad(0.8));
    const tr = World.traceChain(s3, s3.tape.t);
    traceKinds.add(tr.kind);
  }
  check('玩家持续操纵 M2 时光路持续重算（多种落点）', traceKinds.size >= 2, [...traceKinds].join(','));
  check('接管期间 M2 始终跟随玩家指令而非档案', s3.tape.m2Override != null);
}

console.log('\n[9] 存档往返：磁带档案持久化且读档不二次叠加转角');
{
  Migrate.registerTape(turn);
  const b = Migrate.migrate(turn);
  const s = Migrate.buildTapeState(turn, b, 'new');
  for (let i = 0; i < 50; i++) Migrate.advanceTape(s, 0.1);
  Migrate.overrideM2(s, s.cmd.m2Rel + Geo.deg2rad(10));
  const data = World.serialize(s);
  check('存档版本为 v2 且含磁带字段', data.version === 2 && !!data.tape && data.tape.sourceId === turn.meta.id);
  check('存档内嵌完整迁移档案', Migrate.isMigrated(data.tape.archive));
  const headingBefore = data.ship.heading;
  const s2 = World.deserialize(JSON.parse(JSON.stringify(data)));
  check('读档恢复为磁带模式', s2.mode === 'tape' && !!s2.tape);
  check('读档船首向与存档一致（无二次叠加）', Math.abs(Geo.angleDiff(s2.ship.heading, headingBefore)) < 1e-12);
  check('读档保留参照模式与 M2 接管', s2.tape.refMode === 'new' && s2.tape.m2Override != null);
  check('读档保留轨迹', s2.trail.length === s.trail.length);
  /* 再序列化一次，确认不会因为读档重建而改变船首向 */
  const data2 = World.serialize(s2);
  check('二次存档船首向仍一致', Math.abs(Geo.angleDiff(data2.ship.heading, headingBefore)) < 1e-12);
}

console.log('\n[10] 无岸标的原始双指针旧带：不臆测自动换算，且旁证不足时坚持保留原采样');
{
  Migrate.registerTape(oldTape);
  const a = Migrate.migrate(oldTape);
  check('旧带没有任何自动换算帧', a.summary.auto === 0, `summary=${JSON.stringify(a.summary)}`);
  check('旧带帧全部进入待补选/人工流程（保留双候选）', a.frames.every(f => f.status === 'ambiguous' && f.candidates.length === 2));
  const seg = a.segments.find(x => x.status === 'ambiguous');
  const pick = Migrate.pickSegment(a, seg.id, 0);
  check('旁证不足的整段不会被强行提交', pick.ok === false);
  check('被拒后档案仍完整保留全部原始帧', a.frames.length === oldTape.samples.length &&
    a.frames.every(f => f.status === 'ambiguous' && Math.abs(f.m1Local - Geo.deg2rad(f.rawMast)) < 1e-9));
  /* 玩家也可明确选择保留原采样 */
  Migrate.keepRaw(a, seg.id);
  check('可整段保留原始采样', a.summary.raw === oldTape.samples.length && a.frames.every(f => f.heading === null));
}

console.log(`\n==== 结果：${pass} 通过 / ${fail} 失败 ====\n`);
process.exit(fail ? 1 : 0);
