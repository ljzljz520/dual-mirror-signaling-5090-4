/* 船员协作舱 · 主应用：输入、主循环、HUD、存档、回放室、旧录像、岸景比对 */
(function () {
  'use strict';
  const G = window.Geo, W = window.World, R = window.Render, M = window.Migrate;
  const $ = id => document.getElementById(id);
  const $$ = sel => Array.from(document.querySelectorAll(sel));
  const SAVE_KEY = 'crew-light-save-v1';
  const PAUSE_MODALS = new Set(['startModal', 'helpModal', 'replayModal', 'tapeModal', 'saveModal', 'victoryModal', 'migrateModal']);

  /* ================= 状态 ================= */
  let state = W.createState('main');
  let started = false;
  let victoryShown = false;
  const keys = new Set();
  let seenEventCount = 0;
  let renderedReportCount = -1;

  /* 迁移室状态 */
  const mg = { source: null, archive: null, playing: true, t: 0, focusIdx: 0 };
  /* 舱内迁移回放 */
  const tp = { playing: false };

  /* 注册所有旧带 / 样片，供迁移与读档重建 */
  const TAPE_SOURCES = [];
  function registerSource(src) {
    if (!src || !src.meta || !src.meta.id) return;
    TAPE_SOURCES.push(src);
    if (M) M.registerTape(src);
  }
  registerSource(window.OLD_VOYAGE_LOG);
  registerSource(window.clipCalm01);
  registerSource(window.clipTurn02);

  const toggles = { trail: $('toggleTrail'), labels: $('toggleLabels') };

  /* ================= Toast ================= */
  function toast(text, kind) {
    const box = $('toasts');
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' kind-' + kind : '');
    el.textContent = text;
    box.appendChild(el);
    while (box.children.length > 4) box.firstChild.remove();
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, 3400);
  }

  function fmtDeg(rad, digits) { return G.rad2deg(G.wrapAngle(rad)).toFixed(digits == null ? 1 : digits) + '°'; }
  function fmtTime(t) {
    const m = Math.floor(t / 60), s = Math.floor(t % 60);
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }
  function kindLabel(k) {
    return ({
      sail: '照中真帆', decoy: '照亮诱饵', island: '被浮岛遮挡', shore: '落在岸线',
      none: '逸出海图', 'lamp-miss': '灯未上 M1', 'm1-miss': '中继脱 M2'
    })[k] || k;
  }

  /* ================= 表盘控件 ================= */
  class Dial {
    constructor(rootId, channel, rangeId, valId, needleId) {
      this.root = $(rootId); this.channel = channel;
      this.range = $(rangeId); this.valueEl = $(valId); this.needle = $(needleId);
      this.deg = 0; this.locked = false; this.dragging = false;
      this.root.addEventListener('pointerdown', e => {
        if (this.locked) return;
        this.dragging = true;
        try { this.root.setPointerCapture(e.pointerId); } catch (_) {}
        this.updateFromPointer(e);
        e.preventDefault();
      });
      this.root.addEventListener('pointermove', e => { if (this.dragging) this.updateFromPointer(e); });
      const end = () => { this.dragging = false; };
      this.root.addEventListener('pointerup', end);
      this.root.addEventListener('pointercancel', end);
      this.root.addEventListener('keydown', e => {
        if (this.locked) return;
        let d = 0;
        if (e.code === 'ArrowRight' || e.code === 'ArrowUp') d = 2;
        if (e.code === 'ArrowLeft' || e.code === 'ArrowDown') d = -2;
        if (e.code === 'Home') d = -this.deg;
        if (d) { e.preventDefault(); e.stopPropagation(); this.setDeg(this.deg + d, true); }
      });
      this.range.addEventListener('input', () => this.setDeg(parseFloat(this.range.value), true));
    }
    updateFromPointer(e) {
      const r = this.root.getBoundingClientRect();
      const dx = e.clientX - (r.left + r.width / 2);
      const dy = e.clientY - (r.top + r.height / 2);
      let deg = Math.atan2(dx, -dy) * 180 / Math.PI; // 指针 0° 朝上，顺时针为正
      deg = Math.round(deg * 2) / 2;
      this.setDeg(deg, true);
    }
    setDeg(deg, user) {
      deg = Math.max(-180, Math.min(180, deg));
      this.deg = deg;
      this.needle.style.transform = `rotate(${deg}deg)`;
      this.valueEl.textContent = (deg >= 0 ? '+' : '') + deg.toFixed(1) + '°';
      this.range.value = String(deg);
      if (user) onChannelInput(this.channel, G.deg2rad(deg));
    }
    syncRad(rad) {
      const deg = Math.round(G.rad2deg(G.wrapAngle(rad)) * 2) / 2;
      if (Math.abs(deg - this.deg) > 0.01) {
        this.deg = deg;
        this.needle.style.transform = `rotate(${deg}deg)`;
        this.valueEl.textContent = (deg >= 0 ? '+' : '') + deg.toFixed(1) + '°';
        this.range.value = String(deg);
      }
    }
    setLocked(v) { this.locked = v; this.root.classList.toggle('locked', v); this.range.disabled = v; }
  }

  const dials = {
    lampRel: new Dial('dialLamp', 'lampRel', 'rangeLamp', 'valLamp', 'needleLamp'),
    m1Rel: new Dial('dialM1', 'm1Rel', 'rangeM1', 'valM1', 'needleM1'),
    m2Rel: new Dial('dialM2', 'm2Rel', 'rangeM2', 'valM2', 'needleM2')
  };
  const TOUCH_KEY = { lampRel: 'lamp', m1Rel: 'm1', m2Rel: 'm2' };

  function onChannelInput(channel, rad) {
    if (state.tape) {
      if (channel === 'm2Rel' && state.tape.m2Override != null) {
        M.overrideM2(state, rad);
        W.noteControlTouch(state, 'm2');
      } else {
        dials[channel].syncRad(state.cmd[channel]);
        toast(channel === 'm2Rel' ? '先点「第二玩家接管次镜」才能操纵 M2' : '磁带回放中该通道由档案驱动', 'warn');
      }
      return;
    }
    if (channel === 'm2Rel' && state.cmd.holdM2) {
      dials.m2Rel.syncRad(state.cmd.m2Rel);
      toast('M2 已锁定镜架角度，先解除「保持镜架」再调整', 'warn');
      return;
    }
    state.cmd[channel] = G.wrapAngle(rad);
    if (channel === 'm2Rel' && state.cmd.chaseM2) setChase(false);
    W.noteControlTouch(state, TOUCH_KEY[channel]);
  }

  /* 微调按钮 */
  $$('[data-nudge]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [ch, delta] = btn.dataset.nudge.split(':');
      if (state.tape) {
        if (ch === 'm2Rel' && state.tape.m2Override != null) {
          M.overrideM2(state, state.tape.m2Override + G.deg2rad(parseFloat(delta)));
          W.noteControlTouch(state, 'm2');
        } else {
          toast(ch === 'm2Rel' ? '先接管次镜才能调整 M2' : '磁带回放中该通道由档案驱动', 'warn');
        }
        btn.blur();
        return;
      }
      if (ch === 'm2Rel' && state.cmd.holdM2) { toast('M2 已锁定，请先解除保持', 'warn'); return; }
      if (ch === 'm2Rel' && state.cmd.chaseM2) setChase(false);
      state.cmd[ch] = G.wrapAngle(state.cmd[ch] + G.deg2rad(parseFloat(delta)));
      W.noteControlTouch(state, TOUCH_KEY[ch]);
      btn.blur();
    });
  });

  /* ================= 策略开关 ================= */
  const holdBtn = $('holdBtn'), chaseBtn = $('chaseBtn');
  function setHold(on) {
    if (state.tape) { toast('迁移回放中不使用主航程的保持策略；接管次镜请用回放控制条', 'warn'); return; }
    state.cmd.holdM2 = on;
    holdBtn.setAttribute('aria-pressed', String(on));
    dials.m2Rel.setLocked(on);
    if (on) { setChase(false); toast('保持镜架角度：指令角冻结，船体摇摆仍会带动镜架', 'warn'); }
  }
  function setChase(on) {
    if (state.tape) { toast('迁移回放中不使用主航程的追帆辅助', 'warn'); return; }
    state.cmd.chaseM2 = on;
    chaseBtn.setAttribute('aria-pressed', String(on));
    if (on) setHold(false);
    if (on) toast('主动追帆辅助已开启：M2 自动追随小帆（可拖表盘接管）', 'good');
  }
  holdBtn.addEventListener('click', () => setHold(!state.cmd.holdM2));
  chaseBtn.addEventListener('click', () => setChase(!state.cmd.chaseM2));

  /* ================= 岗位切换 ================= */
  function setFocus(f) {
    document.body.dataset.focus = f;
    $$('#focusSwitch button').forEach(b => b.classList.toggle('active', b.dataset.focus === f));
    if (f !== 'both' && window.matchMedia('(max-width:1180px)').matches) {
      $(f === 'p1' ? 'stationP1' : 'stationP2').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
  $$('#focusSwitch button').forEach(b => b.addEventListener('click', () => setFocus(b.dataset.focus)));

  /* ================= 键盘 ================= */
  const MOVE_CODES = new Set(['KeyA', 'KeyD', 'KeyW', 'KeyS', 'ArrowLeft', 'ArrowRight', 'KeyJ', 'KeyL']);
  window.addEventListener('keydown', e => {
    if (e.code === 'Digit1') { setFocus('p1'); return; }
    if (e.code === 'Digit2') { setFocus('p2'); return; }
    if (e.code === 'Digit0') { setFocus('both'); return; }
    const t = e.target;
    const tag = t && t.tagName;
    if (e.code === 'Space') {
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      e.preventDefault();
      if (!e.repeat && started && !modalOpen('startModal')) setHold(!state.cmd.holdM2);
      return;
    }
    if (e.code === 'KeyF' && !e.repeat) {
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (started) setChase(!state.cmd.chaseM2);
      return;
    }
    if (MOVE_CODES.has(e.code)) {
      if (tag === 'INPUT' && t.type === 'range') return;
      if (t && t.classList && t.classList.contains('dial')) return; // 表盘自身处理方向键
      e.preventDefault();
      keys.add(e.code);
    }
  });
  window.addEventListener('keyup', e => keys.delete(e.code));
  window.addEventListener('blur', () => keys.clear());

  function applyControls(dt) {
    const rLamp = G.deg2rad(34) * dt, rM1 = G.deg2rad(40) * dt, rM2 = G.deg2rad(44) * dt;
    let touched = [];
    if (keys.has('KeyA')) { state.cmd.lampRel = G.wrapAngle(state.cmd.lampRel - rLamp); touched.push('lamp'); }
    if (keys.has('KeyD')) { state.cmd.lampRel = G.wrapAngle(state.cmd.lampRel + rLamp); touched.push('lamp'); }
    if (keys.has('KeyS')) { state.cmd.m1Rel = G.wrapAngle(state.cmd.m1Rel - rM1); touched.push('m1'); }
    if (keys.has('KeyW')) { state.cmd.m1Rel = G.wrapAngle(state.cmd.m1Rel + rM1); touched.push('m1'); }
    if (!state.cmd.holdM2) {
      if (state.cmd.chaseM2) {
        const sol = W.solveCommands(state, state.t, W.sailPosAt(state.t));
        state.cmd.m2Rel = G.approachAngle(state.cmd.m2Rel, sol.m2Rel, 4.2, dt);
        touched.push('m2');
      } else {
        if (keys.has('ArrowLeft') || keys.has('KeyJ')) { state.cmd.m2Rel = G.wrapAngle(state.cmd.m2Rel - rM2); touched.push('m2'); }
        if (keys.has('ArrowRight') || keys.has('KeyL')) { state.cmd.m2Rel = G.wrapAngle(state.cmd.m2Rel + rM2); touched.push('m2'); }
      }
    }
    if (state.outage && touched.length) touched.forEach(ch => W.noteControlTouch(state, ch));
  }

  /* ================= 模态管理 ================= */
  function modalOpen(id) { const el = $(id); return el && el.classList.contains('open'); }
  function anyPauseModal() {
    for (const id of PAUSE_MODALS) if (modalOpen(id)) return true;
    return false;
  }
  function openModal(id) {
    $(id).classList.add('open');
    keys.clear();
    if (id === 'replayModal') openReplay();
    if (id === 'tapeModal') openTape();
    if (id === 'migrateModal') openMigrate();
    if (id === 'saveModal') refreshSaveModal();
  }
  function closeModal(id) {
    $(id).classList.remove('open');
    if (id === 'replayModal') rp.active = false;
    if (id === 'tapeModal') tape.active = false;
    if (id === 'migrateModal') mg.playing = false;
  }
  $$('[data-open]').forEach(b => b.addEventListener('click', () => openModal(b.dataset.open)));
  $$('[data-close]').forEach(b => b.addEventListener('click', () => closeModal(b.closest('.modal-overlay').id)));
  $$('.modal-overlay').forEach(ov => ov.addEventListener('pointerdown', e => {
    if (e.target === ov && ov.id !== 'startModal') closeModal(ov.id);
  }));

  /* ================= 存档 ================= */
  function readSaveRaw() {
    try { const raw = localStorage.getItem(SAVE_KEY); return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
  }
  function persist(announce) {
    try {
      const data = W.serialize(state);
      localStorage.setItem(SAVE_KEY, JSON.stringify(data));
      const hh = new Date();
      $('saveStatus').textContent = `已自动保存 ${hh.toLocaleTimeString('zh-CN', { hour12: false })} · T+${fmtTime(state.t)}`;
      if (announce) toast('航程已保存到本机浏览器', 'good');
      refreshSaveModal();
      return data;
    } catch (err) {
      toast('保存失败：' + err.message, 'bad');
      return null;
    }
  }
  function describeSave(d) {
    if (!d) return '本机暂无存档，将开始新航程。';
    const when = d.savedAt ? new Date(d.savedAt).toLocaleString('zh-CN', { hour12: false }) : '未知时间';
    if (d.tape) {
      return `发现迁移回放存档：${when}　来源 ${d.tape.sourceId}　T+${fmtTime(d.t || 0)}　参照：${d.tape.refMode === 'old' ? '旧刻度' : '新档案'}`;
    }
    return `发现存档：${when}　航程 T+${fmtTime(d.t || 0)}　受光累积 ${(d.illumTotal || 0).toFixed(1)}s / ${W.ILLUM_NEED}s` +
      (d.portRevealed ? '　真港已显露' : '　真港未现');
  }
  function refreshSaveModal() {
    const d = readSaveRaw();
    $('saveInfo').textContent = d ? describeSave(d) : '当前浏览器中没有存档。';
  }
  $('saveNowBtn').addEventListener('click', () => persist(true));
  $('exportSaveBtn').addEventListener('click', () => {
    const data = W.serialize(state);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `crew-light-save-t${Math.floor(state.t)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('存档 JSON 已导出', 'good');
  });
  $('importSaveInput').addEventListener('change', e => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        state = W.deserialize(data);
        adoptState();
        persist(false);
        closeModal('saveModal');
        toast('存档已导入，从半途继续配合', 'good');
      } catch (err) { toast('导入失败：存档格式不正确', 'bad'); }
    };
    reader.readAsText(file);
    e.target.value = '';
  });
  let clearArmed = false;
  $('clearSaveBtn').addEventListener('click', btn => {
    if (!clearArmed) {
      clearArmed = true;
      btn.target.textContent = '再点一次确认清除';
      setTimeout(() => { clearArmed = false; btn.target.textContent = '清除本机存档'; }, 3000);
      return;
    }
    localStorage.removeItem(SAVE_KEY);
    clearArmed = false;
    btn.target.textContent = '清除本机存档';
    $('saveStatus').textContent = '航程尚未保存';
    refreshSaveModal();
    toast('本机存档已清除', 'warn');
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && started) persist(false); });
  window.addEventListener('beforeunload', () => { if (started) try { localStorage.setItem(SAVE_KEY, JSON.stringify(W.serialize(state))); } catch (_) {} });

  /* ================= 开始 / 继续 ================= */
  const savedRaw = readSaveRaw();
  if (savedRaw && (savedRaw.version === 1 || savedRaw.version === 2)) {
    $('continueBtn').hidden = false;
    $('startSaveInfo').textContent = describeSave(savedRaw);
  } else {
    $('continueBtn').hidden = true;
    $('startSaveInfo').textContent = '本机暂无存档，将开始新航程。';
  }
  function adoptState() {
    seenEventCount = state.events.length;
    renderedReportCount = -1;
    victoryShown = !!state.portRevealed;
    holdBtn.setAttribute('aria-pressed', String(!!state.cmd.holdM2));
    chaseBtn.setAttribute('aria-pressed', String(!!state.cmd.chaseM2));
    dials.m2Rel.setLocked(!!state.cmd.holdM2);
    Object.values(dials).forEach(d => d.syncRad(state.cmd[d.channel]));
  }
  function beginWith(s) {
    state = s;
    started = true;
    adoptState();
    closeModal('startModal');
    $('tapePlayBar').hidden = !s.tape;
    if (s.tape) {
      tp.playing = true;
      $('tpPlayPause').textContent = '暂停';
      syncTpRefButtons(s.tape.refMode || 'new');
      const taken = s.tape.m2Override != null;
      $('tpTakeM2').classList.toggle('active', taken);
      $('tpTakeM2').setAttribute('aria-pressed', String(taken));
    }
    toast(s.tape ? '已恢复迁移档案回放，可继续配合' : '登船完毕：P1 管灯与 M1，P2 管 M2，祝配合顺利', 'good');
  }
  $('continueBtn').addEventListener('click', () => {
    const d = readSaveRaw();
    beginWith(W.deserialize(d || {}));
  });
  $('newGameBtn').addEventListener('click', () => { exitTapePlayback(); beginWith(W.createState('main')); });

  /* 胜利 */
  function showVictory() {
    if (modalOpen('victoryModal')) return;
    const stats = $('victoryStats');
    stats.innerHTML = [
      ['受光累积', state.illumTotal.toFixed(1) + 's'],
      ['最长连续', state.bestStreak.toFixed(1) + 's'],
      ['诱饵误照', state.decoyHits + ' 次'],
      ['失光复盘', state.reports.length + ' 段']
    ].map(([k, v]) => `<div class="vstat"><b>${v}</b><span>${k}</span></div>`).join('');
    openModal('victoryModal');
  }
  $('victoryContinueBtn').addEventListener('click', () => closeModal('victoryModal'));
  $('victoryReplayBtn').addEventListener('click', () => { closeModal('victoryModal'); openModal('replayModal'); });
  $('victorySaveBtn').addEventListener('click', () => persist(true));

  /* ================= HUD / 日志 / 复盘 ================= */
  function updateHUD() {
    $('illumBar').style.width = Math.min(100, (state.illumTotal / W.ILLUM_NEED) * 100) + '%';
    $('illumText').textContent = state.illumTotal.toFixed(1) + ' / ' + W.ILLUM_NEED + ' s';
    $('streakText').textContent = state.streak.toFixed(1) + 's';
    $('timeText').textContent = fmtTime(state.t);
    $('portChip').classList.toggle('revealed', state.portRevealed);
    $('portText').textContent = state.portRevealed ? '真港已显露' : '真港未现';
    if (state.tape) {
      const ref = state.tape.refMode === 'old' ? '旧参照' : '新档案参照';
      $('saveStatus').textContent = `迁移回放 · 来源 ${state.tape.sourceId} · ${ref}` +
        (state.tape.m2Override != null ? ' · 第二玩家接管 M2' : '');
    }

    const tr = state.lastTrace || W.traceChain(state);
    setChip($('chipLamp'), tr.okLamp ? 'ok' : 'bad', tr.okLamp ? '灯→M1 命中镜段' : '灯光未落在 M1');
    setChip($('chipM1'), tr.okM1 ? 'ok' : 'bad', tr.okM1 ? 'M1→M2 命中镜段' : '中继光未上 M2');
    const m2 = $('chipM2');
    if (tr.kind === 'sail') setChip(m2, 'ok', 'M2→帆 持续照中');
    else if (tr.kind === 'decoy') setChip(m2, 'bad', 'M2→诱饵！错误接力');
    else if (tr.kind === 'island') setChip(m2, 'warn', 'M2 光路被浮岛遮挡');
    else if (!tr.chainOk) setChip(m2, 'bad', kindLabel(tr.kind));
    else setChip(m2, 'warn', 'M2→' + kindLabel(tr.kind) + '（未照中帆）');

    dials.lampRel.syncRad(state.cmd.lampRel);
    dials.m1Rel.syncRad(state.cmd.m1Rel);
    dials.m2Rel.syncRad(state.cmd.m2Rel);
  }
  function setChip(el, cls, text) { el.className = 'chip chip-' + cls; el.textContent = text; }

  function updateLogAndReports() {
    const ul = $('eventLog');
    if (state.events.length !== seenEventCount || ul.childElementCount !== Math.min(state.events.length, 14)) {
      const recent = state.events.slice(-14).reverse();
      ul.innerHTML = recent.map(ev =>
        `<li class="kind-${ev.kind}"><span class="t">T+${fmtTime(ev.t)}</span>${escapeHtml(ev.text)}</li>`
      ).join('');
    }
    if (state.events.length > seenEventCount) {
      if (started) {
        for (const ev of state.events.slice(seenEventCount)) {
          if (ev.kind === 'bad' || ev.kind === 'port' || ev.text.indexOf('遮断') >= 0 || ev.text.indexOf('重新') >= 0) {
            toast(ev.text, ev.kind === 'port' ? 'port' : ev.kind === 'bad' ? 'bad' : 'warn');
          }
        }
      }
      seenEventCount = state.events.length;
    }
    if (state.reports.length !== renderedReportCount) {
      renderedReportCount = state.reports.length;
      renderReports();
    }
    if (state.portRevealed && !victoryShown) {
      victoryShown = true;
      setTimeout(showVictory, 1500);
    }
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function renderReports() {
    const body = $('reportBody');
    if (!state.reports.length) return;
    body.innerHTML = state.reports.slice(-3).reverse().map(r => {
      const verdict = r.actual && r.actual.kind === 'decoy' ? 'decoy'
        : r.actual && r.actual.kind === 'sail' ? 'sail' : 'other';
      const verdictText = verdict === 'decoy' ? '错误接力：实际照亮诱饵' : verdict === 'sail' ? '重新入光：咬住真帆' : '重新入光：落点偏离帆面';
      const pt = p => p ? `${p.kind ? kindLabel(p.kind) : '—'} (${p.x.toFixed(0)}, ${p.y.toFixed(0)})` : '—';
      return `<div class="report-card verdict-${verdict}">
        <h4><span>遮断 #${r.index + 1} · T+${fmtTime(r.start)}–${fmtTime(r.end)}</span><span class="verdict ${verdict}">${verdictText}</span></h4>
        <div class="report-grid">
          <span>失光前落点：<b>${r.pre ? `(${r.pre.x.toFixed(0)}, ${r.pre.y.toFixed(0)})` : '—'}</b></span>
          <span>实际落点：<b>${pt(r.actual)}</b></span>
          <span>保持镜架推算：<b>${pt(r.holdGhost)}</b></span>
          <span>落点漂移 Δ：<b>${r.deltaActualPre != null ? r.deltaActualPre.toFixed(0) + ' 单位' : '—'}</b></span>
          <span>期间操作：<b>${Object.entries(r.touched || {}).filter(([, v]) => v).map(([k]) => ({ lamp: '灯', m1: 'M1', m2: 'M2' })[k]).join('、') || '未操作（纯保持）'}</b></span>
          <span>与保持推算差：<b>${r.deltaHoldActual != null ? r.deltaHoldActual.toFixed(0) + ' 单位' : '—'}</b></span>
        </div>
      </div>`;
    }).join('');
  }

  /* ================= 对照回放室 ================= */
  const rp = { active: false, playing: true, t: 0, speed: 1, A: null, B: null, ctrlA: null, ctrlB: null };
  const rpPlay = $('rpPlay'), rpScrub = $('rpScrub'), rpSpeed = $('rpSpeed');

  function openReplay() {
    rp.A = W.createState('replayA');
    rp.B = W.createState('replayB');
    rp.ctrlA = W.makeReplayControl('replayA');
    rp.ctrlB = W.makeReplayControl('replayB');
    rp.t = 0; rp.playing = true; rp.speed = parseFloat(rpSpeed.value);
    rpScrub.value = '0'; rpPlay.textContent = '暂停';
    const c0 = rp.A.replay.cmd0;
    $('replayInit').innerHTML =
      `两段开头镜角相同（t=0 共同读数）：灯头 <b>${fmtDeg(c0.lampRel, 2)}</b>　·　M1 中继镜 <b>${fmtDeg(c0.m1Rel, 2)}</b>　·　M2 第二镜 <b>${fmtDeg(c0.m2Rel, 2)}</b>　—— 甲、乙两段完全一致 ✓`;
    rp.active = true;
  }
  rpPlay.addEventListener('click', () => {
    rp.playing = !rp.playing;
    rpPlay.textContent = rp.playing ? '暂停' : '播放';
  });
  $('rpRestart').addEventListener('click', () => { rpSeek(0); rp.playing = true; rpPlay.textContent = '暂停'; });
  rpScrub.addEventListener('input', () => rpSeek(parseFloat(rpScrub.value)));
  rpSpeed.addEventListener('change', () => { rp.speed = parseFloat(rpSpeed.value); });

  function rpSeek(v) {
    rp.t = v;
    rp.A = W.createState('replayA');
    rp.B = W.createState('replayB');
    rp.ctrlA = W.makeReplayControl('replayA');
    rp.ctrlB = W.makeReplayControl('replayB');
    W.advanceReplay(rp.A, v, 1 / 60);
    W.advanceReplay(rp.B, v, 1 / 60);
  }
  function replayFrame(dt) {
    if (!rp.active || !rp.A) return;
    if (rp.playing) {
      const h = Math.min(dt * rp.speed, 0.12);
      rp.ctrlA(rp.A); W.simulate(rp.A, h);
      rp.ctrlB(rp.B); W.simulate(rp.B, h);
      rp.t = rp.A.t;
      if (rp.t >= 16) { rp.t = 16; rp.playing = false; rpPlay.textContent = '播放'; }
    }
    R.renderView($('replayCanvasA'), rp.A, 'chart', { labels: true });
    R.renderView($('replayCanvasB'), rp.B, 'chart', { labels: true });
    R.drawTraceChart($('replayChart'), [
      { color: '#7ec8ff', points: rp.A.replay.trace },
      { color: '#ffd166', points: rp.B.replay.trace }
    ], 16);
    $('raHeading').textContent = fmtDeg(rp.A.ship.heading - rp.A.replay.h0);
    $('raRudder').textContent = (rp.A.replay.rudder || 0).toFixed(1) + '°';
    $('rbTurn').textContent = fmtDeg(rp.B.cmd.m1Rel - rp.B.replay.cmd0.m1Rel);
    $('rbHeading').textContent = fmtDeg(rp.B.ship.heading - rp.B.replay.h0);
    const ka = rp.A.lastTrace && rp.A.lastTrace.kind, kb = rp.B.lastTrace && rp.B.lastTrace.kind;
    const elA = $('raKind'), elB = $('rbKind');
    elA.textContent = '末段：' + kindLabel(ka); elA.className = 'ro-kind ' + (ka === 'sail' ? 'sail' : ka === 'decoy' ? 'decoy' : ka === 'island' ? 'island' : 'bad');
    elB.textContent = '末段：' + kindLabel(kb); elB.className = 'ro-kind ' + (kb === 'sail' ? 'sail' : kb === 'decoy' ? 'decoy' : kb === 'island' ? 'island' : 'bad');
    rpScrub.value = String(rp.t);
    $('rpTime').textContent = rp.t.toFixed(1) + 's / 16.0s';
  }

  /* ================= 旧船录像（两根指针） ================= */
  const LOG = window.OLD_VOYAGE_LOG;
  const tape = { active: false, playing: false, t: 0, speed: 1, needles: {} };
  const tapePlay = $('tapePlay'), tapeScrub = $('tapeScrub'), tapeSpeed = $('tapeSpeed');

  function buildGauge(containerId, color, key) {
    const cx = 100, cy = 104, Rr = 78;
    let ticks = '';
    for (let v = -180; v <= 180; v += 15) {
      const a = v * 0.75 * Math.PI / 180;
      const major = v % 60 === 0;
      const r1 = major ? 70 : 75, r2 = 84;
      const x1 = cx + Math.sin(a) * r1, y1 = cy - Math.cos(a) * r1;
      const x2 = cx + Math.sin(a) * r2, y2 = cy - Math.cos(a) * r2;
      ticks += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${major ? '#cfe6ee' : '#5d8294'}" stroke-width="${major ? 2 : 1}"/>`;
      if (major) {
        const lx = cx + Math.sin(a) * 58, ly = cy - Math.cos(a) * 58 + 4;
        ticks += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" fill="#8fb3c2" font-size="11" text-anchor="middle" font-family="monospace">${v}</text>`;
      }
    }
    /* 270° 弧底 */
    const a0 = -135 * Math.PI / 180, a1 = 135 * Math.PI / 180;
    const arc = `M ${cx + Math.sin(a0) * 90} ${cy - Math.cos(a0) * 90} A 90 90 0 1 1 ${cx + Math.sin(a1) * 90} ${cy - Math.cos(a1) * 90}`;
    $(containerId).innerHTML = `
      <svg viewBox="0 0 200 200" role="img" aria-label="指针表盘">
        <defs><radialGradient id="gg-${key}" cx="50%" cy="42%" r="65%">
          <stop offset="0" stop-color="#173f52"/><stop offset="1" stop-color="#071a26"/>
        </radialGradient></defs>
        <circle cx="${cx}" cy="${cy}" r="96" fill="url(#gg-${key})" stroke="#2a5a70" stroke-width="3"/>
        <path d="${arc}" fill="none" stroke="rgba(126,249,255,0.18)" stroke-width="3"/>
        ${ticks}
        <line id="needle-${key}" x1="${cx}" y1="${cy + 12}" x2="${cx}" y2="${cy - 62}"
          stroke="${color}" stroke-width="4" stroke-linecap="round"
          style="filter: drop-shadow(0 0 6px ${color});"/>
        <circle cx="${cx}" cy="${cy}" r="9" fill="#e6f1f5" stroke="#06141d" stroke-width="2"/>
      </svg>`;
    tape.needles[key] = { el: $('needle-' + key), cx, cy };
  }
  function setTapeNeedle(key, valueDeg) {
    const n = tape.needles[key];
    if (!n) return;
    const a = G.deg2rad(valueDeg * 0.75);
    const s = Math.sin(a), c = Math.cos(a);
    n.el.setAttribute('x1', (n.cx - s * 12).toFixed(2));
    n.el.setAttribute('y1', (n.cy + c * 12).toFixed(2));
    n.el.setAttribute('x2', (n.cx + s * 62).toFixed(2));
    n.el.setAttribute('y2', (n.cy - c * 62).toFixed(2));
  }
  function openTape() {
    if (!LOG) { toast('旧船录像数据缺失（assets/old_voyage_log.js）', 'bad'); return; }
    buildGauge('gaugeMast', '#ffd166', 'mast');
    buildGauge('gaugeDeck', '#7ef9ff', 'deck');
    tape.active = true; tape.playing = true; tape.t = 0; tape.speed = parseFloat(tapeSpeed.value);
    tapePlay.textContent = '暂停';
    const m = LOG.meta;
    $('tapeMeta').textContent = `${m.id} · ${m.title} · 船名「${m.vessel}」· 归档 ${m.archivedAt} · ${m.durationSec}s @ ${m.sampleHz}Hz · ${m.note}`;
    tapeScrub.max = String(m.durationSec);
    tapeScrub.value = '0';
  }
  tapePlay.addEventListener('click', () => { tape.playing = !tape.playing; tapePlay.textContent = tape.playing ? '暂停' : '播放'; });
  $('tapeRestart').addEventListener('click', () => { tape.t = 0; tape.playing = true; tapePlay.textContent = '暂停'; });
  tapeScrub.addEventListener('input', () => { tape.t = parseFloat(tapeScrub.value); });
  tapeSpeed.addEventListener('change', () => { tape.speed = parseFloat(tapeSpeed.value); });

  function drawTapeChart(t) {
    const cv = $('tapeChart');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth || 600, h = cv.clientHeight || 110;
    if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(2,10,16,.9)'; ctx.fillRect(0, 0, w, h);
    const dur = LOG.meta.durationSec;
    const X = tt => 8 + (tt / dur) * (w - 16);
    const Y = v => h / 2 - (v / 180) * (h / 2 - 12);
    ctx.strokeStyle = 'rgba(159,216,232,.15)'; ctx.lineWidth = 1;
    for (const v of [-180, -90, 0, 90, 180]) { ctx.beginPath(); ctx.moveTo(8, Y(v)); ctx.lineTo(w - 8, Y(v)); ctx.stroke(); }
    const series = [{ ch: 1, color: '#ffd166' }, { ch: 2, color: '#7ef9ff' }];
    for (const ser of series) {
      ctx.strokeStyle = ser.color; ctx.lineWidth = 1.4; ctx.beginPath();
      LOG.samples.forEach((sm, i) => {
        const x = X(sm[0]), y = Y(sm[ser.ch]);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(X(t), 4); ctx.lineTo(X(t), h - 4); ctx.stroke();
  }
  function tapeFrame(dt) {
    if (!tape.active || !LOG) return;
    if (tape.playing) {
      tape.t = Math.min(LOG.meta.durationSec, tape.t + dt * tape.speed);
      if (tape.t >= LOG.meta.durationSec) { tape.playing = false; tapePlay.textContent = '播放'; }
    }
    const i = Math.min(LOG.samples.length - 1, Math.round(tape.t * LOG.meta.sampleHz));
    const sm = LOG.samples[i];
    setTapeNeedle('mast', sm[1]);
    setTapeNeedle('deck', sm[2]);
    $('tapeValMast').textContent = sm[1].toFixed(1) + '°';
    $('tapeValDeck').textContent = sm[2].toFixed(1) + '°';
    tapeScrub.value = String(tape.t);
    $('tapeTime').textContent = `${fmtTime(tape.t)} / ${fmtTime(LOG.meta.durationSec)}`;
    drawTapeChart(tape.t);
  }

  /* ================= 旧带迁移室 ================= */
  const mgSource = $('mgSource'), mgRunBtn = $('mgRunBtn'), mgScrub = $('mgScrub');
  const mgBand = $('mgBand'), mgBandCursor = $('mgBandCursor');
  const mgCanvases = [$('mgCanvas0'), $('mgCanvas1')];

  function openMigrate() {
    mgSource.innerHTML = TAPE_SOURCES.map(s =>
      `<option value="${s.meta.id}">${s.meta.title || s.meta.id}（${s.meta.durationSec}s @ ${s.meta.sampleHz}Hz）</option>`).join('');
    mgSource.value = (mg.source && mg.source.meta.id) || (window.clipCalm01 && 'clip-calm-01') || TAPE_SOURCES[0].meta.id;
    $('mgSailId').textContent = M.SAIL_ID;
    mg.playing = false; mg.t = 0; mg.archive = null;
    $('mgStatus').hidden = true; $('mgTrial').hidden = true;
    $('mgSegActions').hidden = true; $('mgTransport').hidden = true;
    $('mgVerify').hidden = true; $('mgFinal').hidden = true;
    mgBandCursor.style.display = 'none';
  }

  mgRunBtn.addEventListener('click', () => {
    const src = TAPE_SOURCES.find(s => s.meta.id === mgSource.value);
    if (!src) return;
    mg.source = src;
    try {
      mg.archive = M.migrate(src);   // 对已迁移档案幂等，不重复叠加船首转角
    } catch (err) { toast('换算失败：' + err.message, 'bad'); return; }
    mg.t = 0; mg.playing = true; mg.focusIdx = 0;
    const dur = mg.archive.meta.durationSec;
    mgScrub.max = String(dur); mgScrub.value = '0';
    $('mgTransport').hidden = false;
    $('mgVerify').hidden = false;
    $('mgFinal').hidden = false;
    $('mgStatus').hidden = false;
    mgBandCursor.style.display = 'block';
    refreshMigrateUI();
    toast('换算完成：自动 / 待补选 / 保留原采样区段见色带', 'good');
  });

  function refreshMigrateUI() {
    const a = mg.archive;
    if (!a) return;
    mg._verifyState = null;   // 区段状态可能因补选/保留而改变，强制重建核验状态
    const s = a.summary;
    $('mgAuto').textContent = s.auto; $('mgManual').textContent = s.manual;
    $('mgRaw').textContent = s.raw; $('mgAmb').textContent = s.ambiguous;
    $('mgSail').textContent = s.sailHits;
    drawMigrateBand();
    refreshTrial();
    drawVerifyCanvas();
  }

  function frameAt(t) {
    const hz = mg.archive.meta.sampleHz;
    const i = Math.min(mg.archive.frames.length - 1, Math.round(t * hz));
    return mg.archive.frames[i];
  }

  function drawMigrateBand() {
    const cv = mgBand;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = cv.clientWidth || 700, h = cv.clientHeight || 34;
    if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const dur = mg.archive.meta.durationSec;
    const X = t => (t / dur) * w;
    const color = { auto: '#7CFFB2', ambiguous: '#ffb454', manual: '#7ec8ff', raw: '#8a97a3' };
    for (const seg of mg.archive.segments) {
      ctx.fillStyle = color[seg.status] || '#888';
      ctx.fillRect(X(seg.t0), 4, Math.max(2, X(seg.t1) - X(seg.t0) + 1), h - 8);
    }
    ctx.strokeStyle = 'rgba(232,220,184,0.6)'; ctx.strokeRect(0.5, 4.5, w - 1, h - 9);
  }

  /* 试放视图：用两个候选船首向各建一个临时世界状态渲染 */
  function candidateState(f, ci) {
    const heading = f.candidates ? f.candidates[ci].heading : f.heading;
    const st = {
      mode: 'tape', t: f.t,
      ship: { x: mg.archive.meta.shipPos.x, y: mg.archive.meta.shipPos.y, heading, cruise: 0 },
      cmd: { lampRel: 0, m1Rel: f.m1Local, m2Rel: f.m2Local, holdM2: false, chaseM2: false },
      outage: null, forceVeil: false, trail: [], markers: []
    };
    const L = W.devicePos(st, W.LOC.L, f.t), M1p = W.devicePos(st, W.LOC.M1, f.t);
    const d0 = G.norm(G.sub(M1p, L));
    st.cmd.lampRel = G.wrapAngle(G.angleOf(d0) - W.hullAttitude(st, f.t) - W.wobMast(f.t));
    st.lastTrace = W.traceChain(st, f.t);
    return st;
  }

  function refreshTrial() {
    const f = frameAt(mg.t);
    mg.focusIdx = f.i;
    const isAmb = f.status === 'ambiguous';
    $('mgTrial').hidden = !isAmb;
    $('mgSegActions').hidden = !isAmb;
    if (isAmb) {
      const seg = currentSeg(f);
      $('mgSegInfo').textContent = seg
        ? `待补选区段 T+${fmtTime(seg.t0)}–${fmtTime(seg.t1)}（${seg.frames.length} 帧）：同一旧刻度下两根候选反射方向，请选择命中正确帆的一根`
        : '';
      for (let ci = 0; ci < 2; ci++) {
        const cand = f.candidates[ci];
        const st = candidateState(f, ci);
        R.renderView(mgCanvases[ci], st, 'chart', { labels: true, trail: false });
        const hit = cand.corroborates;
        $('mgTag' + ci).textContent = hit ? '✓ 命中正确帆（旁证成立）' : '✗ 未命中帆面';
        $('mgTag' + ci).className = 'mg-pick-tag ' + (hit ? 'good' : 'bad');
        $('mgRead' + ci).textContent =
          `船首向 ${fmtDeg(cand.heading, 2)} · 末段：${kindLabel(cand.trace.kind)} · ${cand.trace.targetName}` +
          (cand.trace.spot ? ` · 落点 (${cand.trace.spot.x.toFixed(0)}, ${cand.trace.spot.y.toFixed(0)})` : '');
      }
    }
    $('mgFrameStatus').textContent =
      `T+${fmtTime(f.t)} · ${statusLabel(f.status)} · 帆身份 ${f.sailId}` +
      (f.provenance ? ` · 旁证：${provLabel(f.provenance)}` : '');
    $('mgTime').textContent = `${mg.t.toFixed(1)}s / ${mg.archive.meta.durationSec.toFixed(1)}s`;
    mgScrub.value = String(mg.t);
    const dur = mg.archive.meta.durationSec;
    mgBandCursor.style.left = `calc(${(mg.t / dur) * 100}% - 1px)`;
  }

  function currentSeg(f) {
    return mg.archive.segments.find(sg => sg.frames.includes(f.i)) || null;
  }
  function statusLabel(st) {
    return ({ auto: '岸标自动换算', manual: '试放补选确认', raw: '保留原始采样', ambiguous: '待补选' })[st] || st;
  }
  function provLabel(p) {
    if (!p) return '—';
    if (p.kind === 'shore-fix') return '岸灯标记反算（' + p.beacons.join('、') + '，离散 ' + G.rad2deg(p.spread).toFixed(2) + '°）';
    if (p.kind === 'player-pick') return '玩家试放补选候选 ' + (p.ci === 0 ? '甲' : '乙');
    if (p.kind === 'turn-veil') return '掉头遮挡段，双候选待补选';
    if (p.kind === 'raw-retained') return '无旁证，保留原采样';
    return p.kind;
  }

  function pickCurrent(ci) {
    if (!mg.archive) return;
    const f = frameAt(mg.t);
    const seg = currentSeg(f);
    if (!seg || seg.status !== 'ambiguous') { toast('当前帧不在待补选区段', 'warn'); return; }
    const res = M.pickSegment(mg.archive, seg.id, ci);
    if (!res.ok) { toast(res.reason, 'bad'); return; }
    toast(`区段已按候选${ci === 0 ? '甲' : '乙'}提交，旁证命中率 ${(res.ratio * 100).toFixed(0)}%`, 'good');
    refreshMigrateUI();
  }
  $('mgPick0').addEventListener('click', () => pickCurrent(0));
  $('mgPick1').addEventListener('click', () => pickCurrent(1));
  $('mgKeepRaw').addEventListener('click', () => {
    if (!mg.archive) return;
    const f = frameAt(mg.t);
    const seg = currentSeg(f);
    if (seg) { M.keepRaw(mg.archive, seg.id); toast('该区段保留原始采样，未提交船姿', 'warn'); refreshMigrateUI(); }
  });

  $('mgPlay').addEventListener('click', () => { if (!mg.archive) return; mg.playing = !mg.playing; $('mgPlay').textContent = mg.playing ? '暂停' : '播放'; });
  mgScrub.addEventListener('input', () => { if (!mg.archive) return; mg.t = parseFloat(mgScrub.value); mg.playing = false; $('mgPlay').textContent = '播放'; refreshTrial(); });
  mgBand.addEventListener('click', e => {
    if (!mg.archive) return;
    const r = mgBand.getBoundingClientRect();
    mg.t = ((e.clientX - r.left) / r.width) * mg.archive.meta.durationSec;
    mg.playing = false; $('mgPlay').textContent = '播放';
    refreshTrial();
  });

  /* ---------- 光斑核验 ---------- */
  function buildVerifyState() {
    const st = M.buildTapeState(mg.source, mg.archive, 'new');
    /* 直接采用档案逐帧已核验的帆面落点，避免播放插值在采样边界丢点 */
    st.trail = mg.archive.frames
      .filter(f => f.trace && f.trace.kind === 'sail' && f.trace.targetId === M.SAIL_ID && f.trace.spot)
      .map(f => ({ x: f.trace.spot.x, y: f.trace.spot.y, t: f.t }));
    const last = mg.archive.frames[mg.archive.frames.length - 1];
    st.t = last.t;
    M.applyTapeFrame(st, last.t);
    return st;
  }
  function drawVerifyCanvas() {
    if (!mg.archive) return;
    const st = mg._verifyState || (mg._verifyState = buildVerifyState());
    R.renderView($('mgVerifyCanvas'), st, 'chart', { labels: true, trail: true });
  }
  $('mgVerifyCanvas').addEventListener('click', e => {
    if (!mg.archive) return;
    const cv = $('mgVerifyCanvas');
    const r = cv.getBoundingClientRect();
    const fit = R.fitCanvas(cv);
    const cam = R.cameraFor('chart', mg._verifyState, fit.w, fit.h);
    const wx = cam.cx + (e.clientX - r.left - r.width / 2) / cam.scale;
    const wy = cam.cy + (e.clientY - r.top - r.height / 2) / cam.scale;
    /* 找轨迹上离点击最近的反射点 */
    let best = null, bestD = 18 / cam.scale;
    for (const f of mg.archive.frames) {
      if (!f.trace || !f.trace.spot || f.trace.kind !== 'sail') continue;
      const d = G.dist(f.trace.spot, { x: wx, y: wy });
      if (d < bestD) { bestD = d; best = f; }
    }
    if (!best) { $('mgVerifyResult').textContent = '未点中光斑轨迹上的反射点，请点金色轨迹圆点。'; return; }
    const v = M.verifyFrame(mg.archive, best.i, M.SAIL_ID, best.t);
    $('mgVerifyResult').innerHTML = v.ok
      ? `<b class="v-ok">核验通过 ✓</b> 帧 #${v.frame} · T+${fmtTime(v.t)} · 命中 <b>${v.targetName}</b>（身份 ${v.targetId}）· 落点 (${v.spot.x.toFixed(0)}, ${v.spot.y.toFixed(0)}) · 来源：${statusLabel(v.status)}`
      : `<b class="v-bad">核验未通过</b> ${v.reason || '帆或时刻不符'}`;
  });
  $('mgLastRefl').addEventListener('click', () => {
    if (!mg.archive) return;
    const v = M.lastReflectionBeforePort(mg.archive, mg.archive.meta.durationSec);
    if (!v) { $('mgVerifyResult').textContent = '档案中没有已换算的帆面反射帧。'; return; }
    mg.t = v.t; mg.playing = false; $('mgPlay').textContent = '播放';
    refreshTrial();
    $('mgVerifyResult').innerHTML =
      `<b class="v-ok">入港前最后一次反射 ✓</b> 帧 #${v.frame} · T+${fmtTime(v.t)} · 命中 <b>${v.targetName}</b>（身份 ${v.targetId}）· 落点 (${v.spot.x.toFixed(0)}, ${v.spot.y.toFixed(0)})；核验它确实命中正确的帆和时刻。`;
  });

  /* ---------- 导出 / 进舱播放 ---------- */
  $('mgExportBtn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(mg.archive, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `migrated-${mg.archive.meta.sourceId}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('新档案 JSON 已导出', 'good');
  });
  $('mgPlayArchiveBtn').addEventListener('click', () => {
    enterTapePlayback(mg.source, mg.archive);
    closeModal('migrateModal');
  });

  /* ================= 舱内迁移回放（可继续游玩） ================= */
  function enterTapePlayback(source, archive) {
    state = M.buildTapeState(source, archive, 'new');
    started = true;
    victoryShown = false;
    tp.playing = true;
    $('tapePlayBar').hidden = false;
    const dur = archive ? archive.meta.durationSec : source.meta.durationSec;
    $('tpScrub').max = String(dur);
    syncTpRefButtons('new');
    $('tpTakeM2').classList.remove('active');
    $('tpTakeM2').setAttribute('aria-pressed', 'false');
    adoptState();
    toast('迁移档案已接入协作舱：光路由档案驱动，可接管次镜或切回旧参照', 'good');
  }
  function exitTapePlayback() {
    $('tapePlayBar').hidden = true;
    tp.playing = false;
  }
  function syncTpRefButtons(mode) {
    $$('#tpRefSwitch button').forEach(b => b.classList.toggle('active', b.dataset.ref === mode));
  }
  $('tpPlayPause').addEventListener('click', () => { tp.playing = !tp.playing; $('tpPlayPause').textContent = tp.playing ? '暂停' : '播放'; });
  $('tpScrub').addEventListener('input', e => { M.applyTapeFrame(state, parseFloat(e.target.value)); state.tape.t = parseFloat(e.target.value); });
  $$('#tpRefSwitch button').forEach(b => b.addEventListener('click', () => {
    M.setRefMode(state, b.dataset.ref);
    syncTpRefButtons(b.dataset.ref);
    toast(b.dataset.ref === 'new' ? '已切到新档案参照（迁移后的船姿/局部轴）' : '已切回旧参照（原始双指针刻度）', 'warn');
  }));
  $('tpTakeM2').addEventListener('click', () => {
    if (state.tape.m2Override == null) {
      M.overrideM2(state, state.cmd.m2Rel);
      $('tpTakeM2').classList.add('active');
      $('tpTakeM2').setAttribute('aria-pressed', 'true');
      toast('第二玩家已接管次镜 M2，用 ←/→ 或表盘操作；再点一次交还档案', 'good');
    } else {
      M.releaseM2(state);
      $('tpTakeM2').classList.remove('active');
      $('tpTakeM2').setAttribute('aria-pressed', 'false');
      toast('次镜交还迁移档案驱动', 'warn');
    }
  });

  /* 磁带模式下的玩家控制：仅次镜 M2 可被第二玩家接管；灯与 M1 由档案驱动 */
  function applyTapeControls(dt) {
    const tp0 = state.tape;
    if (!tp0 || tp0.m2Override == null) return;
    const rM2 = G.deg2rad(44) * dt;
    if (keys.has('ArrowLeft') || keys.has('KeyJ')) { M.overrideM2(state, tp0.m2Override - rM2); W.noteControlTouch(state, 'm2'); }
    if (keys.has('ArrowRight') || keys.has('KeyL')) { M.overrideM2(state, tp0.m2Override + rM2); W.noteControlTouch(state, 'm2'); }
  }

  /* 迁移室打开时的逐帧预览（迁移室在暂停模态集合内，主航程不动） */
  function migrateStudioFrame(dt) {
    if (!modalOpen('migrateModal') || !mg.archive) return;
    if (mg.playing) {
      mg.t = Math.min(mg.archive.meta.durationSec, mg.t + dt);
      if (mg.t >= mg.archive.meta.durationSec) { mg.playing = false; $('mgPlay').textContent = '播放'; }
      refreshTrial();
    }
  }

  function tapePlaybackFrame(dt) {
    if (!state.tape) return;
    const dur = state.tape.archive ? state.tape.archive.meta.durationSec : state.tape.source.meta.durationSec;
    if (tp.playing) {
      M.advanceTape(state, dt);
      if (state.tape.t >= dur) { tp.playing = false; $('tpPlayPause').textContent = '播放'; }
    }
    $('tpScrub').value = String(state.tape.t);
    $('tpTime').textContent = `${state.tape.t.toFixed(1)}s / ${dur.toFixed(1)}s`;
    const comp = M.tapeComponentsAt(state.tape.archive, state.tape.t, state.tape.refMode);
    $('tpHint').textContent = state.tape.m2Override != null
      ? '第二玩家操纵次镜中（覆盖档案 M2 指令）'
      : (comp.converted ? '新档案参照：迁移后船姿 + 镜架局部轴' : '旧参照：原始双指针刻度（基线船首向）');
  }

  /* ================= 岸景擦除比对 ================= */
  const wipeRange = $('wipeRange'), wipeDivider = $('wipeDivider'), shoreLive = $('shoreLive');
  function applyWipe(v) {
    wipeDivider.style.left = v + '%';
    shoreLive.style.clipPath = `inset(0 0 0 ${v}%)`;
  }
  wipeRange.addEventListener('input', () => applyWipe(parseFloat(wipeRange.value)));
  applyWipe(50);

  /* ================= 主循环 ================= */
  const mastCanvas = $('mastCanvas'), deckCanvas = $('deckCanvas'), chartCanvas = $('chartCanvas');
  let lastTs = performance.now(), hudAcc = 0, saveAcc = 0;

  function frame(now) {
    requestAnimationFrame(frame);
    let dt = Math.min(0.05, (now - lastTs) / 1000);
    lastTs = now;

    const inTape = !!state.tape;
    const paused = !started || anyPauseModal();
    if (!paused) {
      if (inTape) {
        applyTapeControls(dt);
        tapePlaybackFrame(dt);
      } else {
        applyControls(dt);
        W.simulate(state, dt);
      }
      saveAcc += dt;
      if (saveAcc >= 5) { persist(false); saveAcc = 0; }
    }

    R.renderView(mastCanvas, state, 'mast', { labels: toggles.labels.checked });
    R.renderView(deckCanvas, state, 'deck', { labels: toggles.labels.checked });
    R.renderView(chartCanvas, state, 'chart', {
      labels: toggles.labels.checked, trail: toggles.trail.checked
    });
    R.renderView(shoreLive, state, 'chart', { labels: true, trail: toggles.trail.checked });

    hudAcc += dt;
    if (hudAcc >= 0.1) { updateHUD(); updateLogAndReports(); hudAcc = 0; }
    replayFrame(dt);
    tapeFrame(dt);
    migrateStudioFrame(dt);
  }
  requestAnimationFrame(frame);

  /* 初始表盘与 HUD */
  Object.values(dials).forEach(d => d.syncRad(state.cmd[d.channel]));
  updateHUD();

  /* 调试 / 自动化钩子：控制台与冒烟测试可访问当前对局与底层模块 */
  window.CrewGame = {
    get state() { return state; },
    get started() { return started; },
    get mg() { return mg; },
    World: W, Geo: G, Render: R, Migrate: M,
    toast
  };
})();
