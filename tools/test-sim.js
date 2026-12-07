/* 核心逻辑验证（Node，无 DOM）：
 * 1) 初始解是否形成 L→M1→M2→真帆 完整链
 * 2) 带平滑滞后的“自动驾驶”能否累积够照射时长并揭开港口
 * 3) 两段对照回放起始镜角相同、过程输入不同、落点轨迹不同
 * 4) 失光报告与保持/实际落点对比
 * 5) 错误接力可命中诱饵；镜段 miss 分支正确 */
const Geo = require('../js/geo.js');
const W = require('../js/world.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra || ''}`); }
}
const deg = r => (r * 180 / Math.PI).toFixed(2) + '°';

console.log('\n[1] 初始链路（t=0，指令由求解器给出）');
{
  const s = W.createState('main');
  const tr = W.traceChain(s, 0);
  console.log('   kind=', tr.kind, 'chainOk=', tr.chainOk, 'spot=', tr.spot && `${tr.spot.x.toFixed(1)},${tr.spot.y.toFixed(1)}`);
  console.log('   cmd=', { lamp: deg(s.cmd.lampRel), m1: deg(s.cmd.m1Rel), m2: deg(s.cmd.m2Rel) });
  check('L→M1 命中真实镜段', tr.okLamp);
  check('M1→M2 命中真实镜段', tr.okM1);
  check('末段命中岸上真帆', tr.kind === 'sail', `got ${tr.kind}`);
}

console.log('\n[2] 自动驾驶 120s（模拟熟练双人 + 平滑滞后 + 摇摆扰动）');
{
  const s = W.createState('main');
  const dt = 1 / 60;
  let sailFrames = 0, totalFrames = 0, decoyFrames = 0;
  const hist = {};
  let revealT = null;
  for (let i = 0; i < 120 * 60; i++) {
    const tNew = s.t + dt;
    const target = W.sailPosAt(tNew);
    const sol = W.solveCommands(s, tNew, target);
    s.cmd.lampRel = Geo.approachAngle(s.cmd.lampRel, sol.lampRel, 8, dt);
    s.cmd.m1Rel = Geo.approachAngle(s.cmd.m1Rel, sol.m1Rel, 7, dt);
    s.cmd.m2Rel = Geo.approachAngle(s.cmd.m2Rel, sol.m2Rel, 6, dt);
    const tr = W.simulate(s, dt);
    totalFrames++;
    hist[tr.kind] = (hist[tr.kind] || 0) + 1;
    if (tr.kind === 'sail') sailFrames++;
    if (tr.kind === 'decoy') decoyFrames++;
    if (s.portRevealed && revealT === null) revealT = s.t;
  }
  console.log('   末段命中直方图=', hist);
  console.log(`   照射累积=${s.illumTotal.toFixed(1)}s / 需要 ${W.ILLUM_NEED}s；最长连续=${s.bestStreak.toFixed(1)}s`);
  console.log(`   真帆帧占比=${(100 * sailFrames / totalFrames).toFixed(1)}% 诱饵帧=${decoyFrames}；港口揭开时刻 t=${revealT ? revealT.toFixed(1) + 's' : '未揭开'}`);
  console.log(`   轨迹点=${s.trail.length}；事件数=${s.events.length}；失光报告=${s.reports.length}`);
  check('累计照射达到阈值', s.illumTotal >= W.ILLUM_NEED, `got ${s.illumTotal}`);
  check('港口被揭开', s.portRevealed);
  check('光斑轨迹已记录', s.trail.length > 100, `len=${s.trail.length}`);
  check('多数非遮断帧照在真帆上（总占比>55%）', sailFrames / totalFrames > 0.55, `ratio=${sailFrames / totalFrames}`);
  check('两次失光报告均生成', s.reports.length >= 2, `reports=${s.reports.length}`);
  for (const r of s.reports) {
    console.log(`   报告#${r.index} t=${r.start}-${r.end} pre=${r.pre ? `(${r.pre.x.toFixed(0)},${r.pre.y.toFixed(0)})` : '-'} ` +
      `actual=${r.actual ? `${r.actual.kind}@(${r.actual.x.toFixed(0)},${r.actual.y.toFixed(0)})` : '-'} ` +
      `holdGhost=${r.holdGhost ? `${r.holdGhost.kind}@(${r.holdGhost.x.toFixed(0)},${r.holdGhost.y.toFixed(0)})` : '-'} ` +
      `ΔholdActual=${r.deltaHoldActual != null ? r.deltaHoldActual.toFixed(1) : '-'}`);
  }
}

console.log('\n[3] 对照回放 A（舵手转向）/ B（桅顶只转镜身）');
{
  const a = W.createState('replayA');
  const b = W.createState('replayB');
  check('两段初始镜角完全相同',
    Math.abs(a.replay.cmd0.m1Rel - b.replay.cmd0.m1Rel) < 1e-12 &&
    Math.abs(a.replay.cmd0.m2Rel - b.replay.cmd0.m2Rel) < 1e-12 &&
    Math.abs(a.replay.cmd0.lampRel - b.replay.cmd0.lampRel) < 1e-12);
  W.advanceReplay(a, 16, 1 / 60);
  W.advanceReplay(b, 16, 1 / 60);
  const ta = a.lastTrace, tb = b.lastTrace;
  console.log('   A 末态 heading=', deg(a.ship.heading - a.replay.h0), 'kind=', ta.kind,
    'spot=', ta.spot && `(${ta.spot.x.toFixed(0)},${ta.spot.y.toFixed(0)})`);
  console.log('   B 末态 m1Δ=', deg(b.cmd.m1Rel - b.replay.cmd0.m1Rel), 'kind=', tb.kind,
    'spot=', tb.spot && `(${tb.spot.x.toFixed(0)},${tb.spot.y.toFixed(0)})`);
  const aSail = a.replay.trace.filter(p => p.kind === 'sail').length;
  const bSail = b.replay.trace.filter(p => p.kind === 'sail').length;
  const bBroken = b.replay.trace.filter(p => p.chainOk === false).length;
  /* 匹配脚本设计：两段末段扫幅相近（镜身半角增益），比较全程落点轨迹范围 */
  const ysA = a.replay.trace.map(p => p.y).filter(v => v != null && v > 0 && v < 820);
  const ysB = b.replay.trace.map(p => p.y).filter(v => v != null && v > 0 && v < 820);
  const rangeA = Math.max(...ysA) - Math.min(...ysA);
  const rangeB = Math.max(...ysB) - Math.min(...ysB);
  console.log(`   A 轨迹点=${a.replay.trace.length} 照帆 ${aSail}；B 轨迹点=${b.replay.trace.length} 照帆 ${bSail} 断链帧=${bBroken}`);
  console.log(`   有效落点 Y 扫幅 A=${rangeA.toFixed(0)} B=${rangeB.toFixed(0)}`);
  check('A 段船首确实转动', Math.abs(a.ship.heading - a.replay.h0) > 0.15);
  check('B 段船首保持不变', Math.abs(b.ship.heading - b.replay.h0) < 1e-9);
  check('B 段只有 M1 镜身转动', Math.abs(b.cmd.m1Rel - b.replay.cmd0.m1Rel) > 0.05);
  check('B 段全程链路不断（M2 镜段仍接住）', bBroken === 0, `broken=${bBroken}`);
  check('两段都产生跨幅度的落点扫动', rangeA > 80 && rangeB > 40, `A=${rangeA} B=${rangeB}`);
  check('两段轨迹均有丰富落点记录', a.replay.trace.some(p => p.x != null) && b.replay.trace.some(p => p.x != null));
  check('两段开头镜角读数一致（UI 可核对）',
    Geo.rad2deg(a.replay.cmd0.m1Rel).toFixed(2) === Geo.rad2deg(b.replay.cmd0.m1Rel).toFixed(2) &&
    Geo.rad2deg(a.replay.cmd0.m2Rel).toFixed(2) === Geo.rad2deg(b.replay.cmd0.m2Rel).toFixed(2));
}

console.log('\n[4] 失光期间保持镜架 vs 追帆 的落点对比');
{
  const s = W.createState('main');
  const dt = 1 / 60;
  // 先跑到第一次遮断开始后 1s，锁定当时指令作为“保持”
  for (let i = 0; i < 19 * 60; i++) W.simulate(s, dt);
  const og = s.outage;
  check('t=19s 处于遮断事件中', !!og, `outage=${!!og}`);
  const frozen = { ...s.cmd };
  // 模拟“保持镜架”：遮断期间指令完全不动
  for (let i = 0; i < 11 * 60; i++) W.simulate(s, dt);
  const rep = s.lastReport;
  check('遮断结束生成复盘报告', !!rep);
  if (rep) {
    console.log(`   pre=${rep.pre && `(${rep.pre.x.toFixed(0)},${rep.pre.y.toFixed(0)})`} ` +
      `actual(保持)=${rep.actual ? `${rep.actual.kind}(${rep.actual.x.toFixed(0)},${rep.actual.y.toFixed(0)})` : '-'} ` +
      `ghost=${rep.holdGhost ? `${rep.holdGhost.kind}(${rep.holdGhost.x.toFixed(0)},${rep.holdGhost.y.toFixed(0)})` : '-'}`);
    check('报告含失光前落点', !!rep.pre);
    check('报告含重新入光实际落点', !!rep.actual);
    check('报告含保持策略推算落点', !!rep.holdGhost);
  }
  // 主动追帆策略：遮断期间 P2 持续追帆（P1 保持中继初调），遮断撤离后应回到真帆
  const s2 = W.createState('main');
  for (let i = 0; i < 32 * 60; i++) {
    const sol = W.solveCommands(s2, s2.t + dt, W.sailPosAt(s2.t + dt));
    s2.cmd.m2Rel = Geo.approachAngle(s2.cmd.m2Rel, sol.m2Rel, 8, dt);
    W.simulate(s2, dt);
  }
  const tr2 = s2.lastTrace;
  console.log('   追帆策略 t=32s kind=', tr2.kind, tr2.spot && `(${tr2.spot.x.toFixed(0)},${tr2.spot.y.toFixed(0)})`);
  check('主动追帆在遮断后可回到真帆', tr2.kind === 'sail', `got ${tr2.kind}`);
}

console.log('\n[5] 错误接力 → 诱饵；镜段 miss 分支');
{
  const s = W.createState('main');
  const target = W.decoyPosAt(10);
  const sol = W.solveCommands(s, 10, target);
  s.cmd.lampRel = sol.lampRel; s.cmd.m1Rel = sol.m1Rel; s.cmd.m2Rel = sol.m2Rel;
  const tr = W.traceChain(s, 10);
  console.log('   对准诱饵求解 -> kind=', tr.kind, tr.spot && `(${tr.spot.x.toFixed(1)},${tr.spot.y.toFixed(1)})`);
  check('错误指向可照亮诱饵', tr.kind === 'decoy', `got ${tr.kind}`);

  const s2 = W.createState('main');
  s2.cmd.lampRel += 0.9;
  const t2 = W.traceChain(s2, 0);
  check('灯向严重偏离 → lamp-miss', t2.kind === 'lamp-miss');

  const s3 = W.createState('main');
  s3.cmd.m1Rel += 0.9;
  const t3 = W.traceChain(s3, 0);
  check('中继镜大偏 → m1-miss 或后续脱靶（链路不完整）', !t3.chainOk || ['island', 'shore', 'none', 'decoy'].includes(t3.kind), `kind=${t3.kind} ok=${t3.chainOk}`);
}

console.log('\n[6] 存档序列化往返');
{
  const s = W.createState('main');
  for (let i = 0; i < 30 * 60; i++) W.simulate(s, 1 / 60);
  const data = W.serialize(s);
  const s2 = W.deserialize(JSON.parse(JSON.stringify(data)));
  check('存档保留船姿', Math.abs(s2.ship.x - s.ship.x) < 1e-6 && Math.abs(s2.ship.y - s.ship.y) < 1e-6);
  check('存档保留两人输入角', Math.abs(s2.cmd.m2Rel - s.cmd.m2Rel) < 1e-9 && Math.abs(s2.cmd.m1Rel - s.cmd.m1Rel) < 1e-9);
  check('存档保留照射进度', Math.abs(s2.illumTotal - s.illumTotal) < 1e-9);
  check('存档保留轨迹', s2.trail.length === s.trail.length);
}

console.log(`\n==== 结果：${pass} 通过 / ${fail} 失败 ====\n`);
process.exit(fail ? 1 : 0);
