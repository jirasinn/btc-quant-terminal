(() => {
  const API_KEY_STORAGE = 'btc_quant_api_key';
  const THEME_STORAGE = 'btc_quant_theme';

  let currentTf = '4h';
  let currentJournalMode = 'live';
  let accountState = null;
  let settingsHydrated = false;
  let lastCandleBar = null;
  let nextH4CloseIso = null;

  let chart = null;
  let candleSeries = null;
  let don20HiSeries = null;
  let don20LoSeries = null;
  let don10HiSeries = null;
  let don10LoSeries = null;
  let replayChart = null;
  let socket = null;

  const $ = (id) => document.getElementById(id);

  function getApiKey() {
    return localStorage.getItem(API_KEY_STORAGE) || '';
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 3500);
  }

  async function api(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    const key = getApiKey();
    if (key) headers['X-API-Key'] = key;
    const res = await fetch(path, { ...opts, headers });
    if (res.status === 401) {
      $('apiKeyModal').hidden = false;
      throw new Error('กรุณากรอก API Key');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    return data;
  }

  function fmtNum(v, dec = 2) {
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return n.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleString('th-TH', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  }

  // ---------- Theme (Light Editorial default / Pro Dark toggle) ----------
  function isDark() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
  }

  function chartPalette() {
    return isDark()
      ? { bg: '#161c26', text: '#94a3b8', grid: '#1f2838', border: '#293447' }
      : { bg: '#ffffff', text: '#5a6373', grid: '#eef1f6', border: '#e2e6ee' };
  }

  function applyTheme(dark) {
    if (dark) {
      document.documentElement.setAttribute('data-theme', 'dark');
      $('themeBtn').textContent = '☀️ โหมดสว่าง';
    } else {
      document.documentElement.removeAttribute('data-theme');
      $('themeBtn').textContent = '🌙 โหมดมืด';
    }
    localStorage.setItem(THEME_STORAGE, dark ? 'dark' : 'light');
    if (chart) {
      const p = chartPalette();
      chart.applyOptions({
        layout: { background: { color: p.bg }, textColor: p.text },
        grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
        timeScale: { borderColor: p.border },
        rightPriceScale: { borderColor: p.border },
      });
    }
  }

  $('themeBtn').addEventListener('click', () => applyTheme(!isDark()));
  applyTheme(localStorage.getItem(THEME_STORAGE) === 'dark');

  // ---------- Navigation ----------
  function goPage(page) {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
    document.querySelectorAll('.page-view').forEach((v) => v.classList.toggle('active', v.id === `page-${page}`));
    if (page === 'journal') void loadJournal();
    if (page === 'live' && chart) {
      const box = $('btcChart');
      chart.applyOptions({ width: box.clientWidth, height: box.clientHeight });
    }
  }
  window.__goPage = goPage;
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => goPage(btn.dataset.page));
  });

  // ---------- TradingView Chart ----------
  function initChart() {
    const box = $('btcChart');
    if (!box || !window.LightweightCharts) return;
    const p = chartPalette();
    chart = LightweightCharts.createChart(box, {
      layout: { background: { color: p.bg }, textColor: p.text },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      crosshair: { mode: 1 },
      timeScale: { timeVisible: true, borderColor: p.border },
      rightPriceScale: { borderColor: p.border },
    });
    candleSeries = chart.addCandlestickSeries({
      upColor: '#16a34a', downColor: '#e11d48',
      borderVisible: false, wickUpColor: '#16a34a', wickDownColor: '#e11d48',
    });
    don20HiSeries = chart.addLineSeries({ color: '#d97706', lineWidth: 2, lineStyle: 2, priceLineVisible: false });
    don20LoSeries = chart.addLineSeries({ color: '#d97706', lineWidth: 2, lineStyle: 2, priceLineVisible: false });
    don10HiSeries = chart.addLineSeries({ color: '#0284c7', lineWidth: 1, lineStyle: 3, priceLineVisible: false });
    don10LoSeries = chart.addLineSeries({ color: '#0284c7', lineWidth: 1, lineStyle: 3, priceLineVisible: false });

    new ResizeObserver(() => {
      if (chart && box.clientWidth > 0) {
        chart.applyOptions({ width: box.clientWidth, height: box.clientHeight });
      }
    }).observe(box);
  }

  async function loadChart(tf = currentTf, fitView = false) {
    currentTf = tf;
    try {
      const data = await api(`/api/market/chart?interval=${tf}&limit=160`);
      if (!candleSeries || !data.bars?.length) return;
      candleSeries.setData(data.bars);
      lastCandleBar = { ...data.bars[data.bars.length - 1] };
      don20HiSeries.setData(data.donchian20Upper || []);
      don20LoSeries.setData(data.donchian20Lower || []);
      don10HiSeries.setData(data.donchian10Upper || []);
      don10LoSeries.setData(data.donchian10Lower || []);
      if (fitView) chart.timeScale().fitContent();
    } catch (e) {
      console.warn('Chart load error:', e.message);
    }
  }

  document.querySelectorAll('.tf-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tf-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      void loadChart(btn.dataset.tf, true);
    });
  });

  // ---------- Live Tick & Live Candle Update ----------
  function renderTick(t) {
    if (!t) return;
    const px = Number(t.price);
    $('priceUsd').textContent = `$${fmtNum(px, 2)}`;
    $('priceThb').textContent = `฿${fmtNum(t.btcThbPrice, 0)}`;
    $('bestBid').textContent = `$${fmtNum(t.bestBid, 2)}`;
    $('bestAsk').textContent = `$${fmtNum(t.bestAsk, 2)}`;

    const pct = Number(t.changePct24h);
    const ch = $('change24h');
    ch.textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
    ch.className = `pill mono ${pct >= 0 ? 'pill-good' : 'pill-bad'}`;

    const ws = $('wsBadge');
    ws.textContent = t.hasBook ? '● ตลาดสด (LIVE)' : 'กำลังซิงค์...';
    ws.className = `status-pill ${t.hasBook ? 'live' : ''}`;

    // Smoothly update latest candle on live price ticks without resetting zoom
    if (candleSeries && lastCandleBar && Number.isFinite(px)) {
      lastCandleBar.close = px;
      if (px > lastCandleBar.high) lastCandleBar.high = px;
      if (px < lastCandleBar.low) lastCandleBar.low = px;
      candleSeries.update(lastCandleBar);
    }
  }

  function updateCountdown() {
    if (!nextH4CloseIso) return;
    const diffMs = new Date(nextH4CloseIso).getTime() - Date.now();
    if (diffMs <= 0) {
      $('countdownBadge').textContent = 'กำลังปิดแท่ง 4 ชม...';
      return;
    }
    const mins = Math.floor(diffMs / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    const hhmm = new Date(nextH4CloseIso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
    $('countdownBadge').textContent = `ตรวจแท่งใหม่: ${hhmm} น. (อีก ${h} ชม. ${m} น.)`;
  }

  // ---------- Account & Wallet ----------
  function syncSettingsForm(a) {
    $('cfgTurtle').checked = a.turtleEnabled;
    $('cfgMacro').checked = a.macroGuardEnabled;
    $('cfgStrategyTf').value = a.strategyTimeframe || '4h';
    $('cfgCostModel').value = a.costModel;
    $('cfgRiskPct').value = a.riskPerTradePct;
    $('cfgSkimPct').value = a.skimTriggerPct;
    $('cfgMaxDd').value = a.maxDrawdownPct;
    $('cfgNotifyChannel').value = a.notifyChannel;
    $('cfgBridgeUrl').value = a.lineBridgeUrl || '';
    $('chkNotifyOpen').checked = a.notifyOnOpen;
    $('chkNotifyTrail').checked = a.notifyOnTrailLock;
    $('chkNotifyClose').checked = a.notifyOnClose;
    $('chkNotifyCb').checked = a.notifyOnCircuitBreaker;
    $('chkNotifyDaily').checked = a.notifyDailySummary;
    toggleNotifyFields();
  }

  function toggleNotifyFields() {
    const ch = $('cfgNotifyChannel').value;
    $('lineTokenField').hidden = ch !== 'LINE_DIRECT';
    $('webhookUrlField').hidden = ch !== 'WEBHOOK';
  }
  $('cfgNotifyChannel').addEventListener('change', toggleNotifyFields);

  async function loadAccount(forceSyncForm = false) {
    const data = await api('/api/trading/account');
    accountState = data;
    const a = data.account;

    $('kpiVault').textContent = `฿${fmtNum(a.vaultBalanceThb)}`;
    $('kpiVaultUsd').textContent = `≈ $${fmtNum(a.vaultBalanceUsd)}`;
    $('kpiBot').textContent = `฿${fmtNum(a.botEquityThb)}`;
    $('kpiTotal').textContent = `฿${fmtNum(a.totalEquityThb)}`;
    $('kpiRiskBadge').textContent = `1R = ฿${a.oneRThb}`;

    const uPnl = Number(a.botUnrealizedPnlThb);
    const uEl = $('kpiUnrealized');
    uEl.textContent = `กำลังวิ่ง: ${uPnl >= 0 ? '+' : ''}฿${fmtNum(uPnl)}`;
    uEl.className = `money-usd mono ${uPnl > 0 ? 'pos' : uPnl < 0 ? 'neg' : ''}`;

    $('kpiSkimPct').textContent = a.skimTriggerPct;
    $('kpiSkimTarget').textContent = `฿${fmtNum(a.skimTargetThb)} (${a.skimProgressPct}%)`;
    $('skimBar').style.width = `${Math.min(100, Number(a.skimProgressPct))}%`;

    $('kpiDd').textContent = `${a.currentDrawdownPct}% / ${a.maxDrawdownPct}%`;
    const ddRatio = Number(a.maxDrawdownPct) > 0 ? (Number(a.currentDrawdownPct) / Number(a.maxDrawdownPct)) * 100 : 0;
    $('ddBar').style.width = `${Math.min(100, ddRatio)}%`;

    $('botMasterSwitch').checked = a.botEnabled && !a.circuitBreakerTripped;
    $('cbBanner').hidden = !a.circuitBreakerTripped;
    if (a.circuitBreakerReason) $('cbReason').textContent = a.circuitBreakerReason;

    document.querySelectorAll('.skim-bar-group .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.skim === a.skimMode);
    });
    document.querySelectorAll('.tf-strategy-bar .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.stf === (a.strategyTimeframe || '4h'));
    });

    // Only hydrate settings form once on first load or explicit save/reset (never overwrite user typing!)
    if (!settingsHydrated || forceSyncForm) {
      syncSettingsForm(a);
      settingsHydrated = true;
    }

    renderOpenPositions(data.openPositions || []);
  }

  function renderOpenPositions(list) {
    $('openPosBadge').textContent = `${list.length} ไม้`;
    const box = $('openPositionsList');
    if (!list.length) {
      box.innerHTML = '<div class="empty-state">ยังไม่มีไม้ที่เปิดอยู่ — บอทกำลังรอแท่ง 4 ชม. ปิดทะลุกรอบตามแผนครับ</div>';
      return;
    }

    box.innerHTML = list.map((p) => {
      const uR = Number(p.unrealizedR);
      const uThb = Number(p.unrealizedPnlThb);
      const cls = uR >= 0 ? 'pos' : 'neg';
      const sideTh = p.side === 'LONG' ? 'ซื้อขึ้น (LONG)' : 'ขายลง (SHORT)';
      const typeBadge = p.isSimulated
        ? '<span class="pill pill-amber">🧪 SIM ฝึกซ้อม</span>'
        : '<span class="pill pill-blue">● Demo จริง</span>';
      const lockBadge = p.trailLocked ? '<span class="pill pill-good">🔒 ล็อกกำไรแล้ว</span>' : '';
      const actions = p.isSimulated
        ? `<button class="btn btn-good btn-xs" onclick="window.__simOut('${p.id}','TRAILING_EXIT')">จำลองปิดกำไร (+2.5R)</button>
           <button class="btn btn-danger-outline btn-xs" onclick="window.__simOut('${p.id}','STOP_LOSS')">จำลองชน SL (-1R)</button>`
        : `<button class="btn btn-outline btn-xs" onclick="window.__closePos('${p.id}')">ปิดไม้ด้วยมือ</button>`;

      return `<div class="pos-item">
        <div class="pos-top">
          <div class="pos-title">
            ${typeBadge}
            <span class="${p.side === 'LONG' ? 'pos' : 'neg'}">${sideTh}</span>
            ${lockBadge}
          </div>
          <div class="pos-pnl mono ${cls}">${uThb >= 0 ? '+' : ''}฿${fmtNum(uThb)} (${uR >= 0 ? '+' : ''}${uR.toFixed(2)}R)</div>
        </div>
        <div class="pos-meta mono">
          <div>ราคาเข้า<b>$${fmtNum(p.entryPrice)}</b></div>
          <div>จุดตัดขาดทุน (SL → Trailing)<b>$${fmtNum(p.initialStopLoss)} → $${fmtNum(p.stopLoss)}</b></div>
          <div>ความเสี่ยงไม้ละ (1R)<b>฿${fmtNum(p.initialRiskThb)}</b></div>
        </div>
        <div class="pos-actions">${actions}</div>
      </div>`;
    }).join('');
  }

  window.__closePos = async (id) => {
    if (!confirm('ยืนยันปิดไม้นี้ด้วยราคาตลาดตอนนี้?')) return;
    try {
      await api(`/api/trading/positions/${id}/close`, { method: 'POST' });
      showToast('ปิดไม้เรียบร้อยแล้ว');
      await refreshAll();
    } catch (e) { showToast(e.message); }
  };

  window.__simOut = async (id, outcome) => {
    try {
      await api(`/api/trading/positions/${id}/simulate-outcome`, {
        method: 'POST', body: JSON.stringify({ outcome }),
      });
      showToast('จำลองผลปิดไม้ SIM เรียบร้อย');
      await refreshAll();
    } catch (e) { showToast(e.message); }
  };

  // ---------- Bot Status & Radar ----------
  async function loadBotStatus() {
    const s = await api('/api/trading/bot/status');
    nextH4CloseIso = s.turtle.nextH4CloseAt;
    updateCountdown();

    $('plainStatusText').textContent = s.plainStatusTh || 'กำลังเชื่อมต่อ...';
    const banner = $('statusBanner');
    banner.className = 'status-banner ' + (
      s.turtle.state === 'CIRCUIT_BREAKER' ? 'danger'
        : s.turtle.state === 'PAUSED' ? 'paused'
        : s.turtle.state === 'IN_POSITION' ? 'inpos'
        : 'watching'
    );

    const macroLabel =
      s.macro.regime === 'BULL' ? 'เทรนด์ใหญ่: ขาขึ้น (เน้นซื้อ)'
        : s.macro.regime === 'BEAR' ? 'เทรนด์ใหญ่: ขาลง (เน้นขาย)'
        : 'เทรนด์ใหญ่: กำลังโหลด';
    const mh = $('macroHeaderBadge');
    mh.textContent = macroLabel;
    mh.className = `pill ${s.macro.regime === 'BULL' ? 'pill-good' : s.macro.regime === 'BEAR' ? 'pill-bad' : ''}`;

    const stMap = {
      WATCHING: ['กำลังเฝ้าตลาด', 'pill-good'],
      IN_POSITION: ['กำลังถือไม้', 'pill-blue'],
      PAUSED: ['พักชั่วคราว', 'pill-amber'],
      CIRCUIT_BREAKER: ['หยุดฉุกเฉิน', 'pill-bad'],
    };
    const [stTh, stCls] = stMap[s.turtle.state] || [s.turtle.state, ''];
    const stEl = $('turtleStatePill');
    stEl.textContent = stTh;
    stEl.className = `pill ${stCls}`;

    $('d1Ema50').textContent = s.macro.ema50
      ? `$${fmtNum(s.macro.ema50)} (${s.macro.regime === 'BULL' ? 'ขาขึ้น' : 'ขาลง'})`
      : '—';

    const distL = s.turtle.distToLongPct;
    const distS = s.turtle.distToShortPct;
    $('hi20').textContent = s.turtle.donchianHigh20
      ? `$${fmtNum(s.turtle.donchianHigh20)}${distL !== null ? ` (${distL >= 0 ? 'อีก +' : ''}${distL}%)` : ''}`
      : '—';
    $('lo20').textContent = s.turtle.donchianLow20
      ? `$${fmtNum(s.turtle.donchianLow20)}${distS !== null ? ` (${distS >= 0 ? 'อีก -' : ''}${distS}%)` : ''}`
      : '—';
    $('don10').textContent = s.turtle.donchianLow10
      ? `$${fmtNum(s.turtle.donchianLow10)} / $${fmtNum(s.turtle.donchianHigh10)}`
      : '—';
    $('atrInfo').textContent = s.turtle.initialSlDistanceUsd
      ? `±$${fmtNum(s.turtle.initialSlDistanceUsd)} (ATR $${fmtNum(s.turtle.atr14)})`
      : '—';

    $('turtleReason').textContent = s.turtle.skippedStaleSignalOnBoot
      ? `แท่ง 4 ชม. รอบก่อนหน้ามีสัญญาณ ${s.turtle.signal} แต่ระบบเพิ่งเปิดเครื่องทีหลังจึงไม่ไล่ราคา — รอตรวจแท่งใหม่รอบถัดไป`
      : (s.turtle.reasonTh || '');

    $('botLogs').innerHTML = (s.logs || []).map((l) => `
      <li>
        <div class="log-meta"><span>${l.rule}</span><span>${fmtTime(l.at)}</span></div>
        <div class="${l.level === 'SIGNAL' ? 'amber' : l.level === 'WARN' ? 'neg' : ''}">${l.messageTh}</div>
      </li>`).join('') || '<li class="hint">ยังไม่มีบันทึก</li>';
  }

  // ---------- Journal & 14-Day Demo Tracker ----------
  async function loadJournal(mode = currentJournalMode) {
    currentJournalMode = mode;
    const j = await api(`/api/trading/journal?mode=${mode}`);
    const fp = j.forwardTestProgress;
    $('navTradeCount').textContent = String(fp.liveClosedTrades);
    $('demoProgressText').textContent =
      `เริ่มเก็บสถิติตั้งแต่ ${fmtTime(fp.startedAt)} · ปิดไม้ Demo จริงไปแล้ว ${fp.liveClosedTrades} ไม้`;
    $('demoDaysLabel').textContent = `${fp.daysRunning} / ${fp.targetDays} วัน`;
    $('demoBar').style.width = `${Math.min(100, (fp.daysRunning / fp.targetDays) * 100)}%`;

    $('demoAdvice').textContent =
      fp.daysRunning < 14
        ? `💡 คำแนะนำ: ปล่อยบอทรันเก็บข้อมูลต่อเนื่องให้ครบอย่างน้อย 14 วันก่อน แล้วค่อยเอามาวิเคราะห์ร่วมกัน (สูตร 4 ชม. จะออกไม้เฉลี่ยสัปดาห์ละ 1–2 ไม้)`
        : `✅ ครบกำหนด 14 วันแล้ว! สามารถนำผลรวม R, Profit Factor และเทียบกับ Shadow Trade มาวิเคราะห์สรุปได้เลย`;

    const la = j.ledgerAudit;
    const badge = $('ledgerAuditBadge');
    badge.textContent = la.balanced
      ? `✅ บัญชีคู่สมดุล ฿${la.sumThb} (${la.totalRows} รายการ)`
      : `⚠️ พบยอดไม่สมดุล ฿${la.sumThb}`;
    badge.className = `pill mono ${la.balanced ? 'pill-good' : 'pill-bad'}`;

    const bq = j.botQuant;
    const rEl = $('jBotR');
    rEl.textContent = `${bq.totalR >= 0 ? '+' : ''}${bq.totalR}R`;
    rEl.className = `kpi-val mono ${bq.totalR > 0 ? 'pos' : bq.totalR < 0 ? 'neg' : ''}`;
    $('jBotTrades').textContent = `${bq.totalTrades} ไม้ (ชนะ ${bq.wins} / แพ้ ${bq.losses})`;
    $('jWr').textContent = `${bq.winRatePct}%`;
    $('jPf').textContent = bq.profitFactor !== null ? String(bq.profitFactor) : '—';
    $('jDd').textContent = `${bq.maxDrawdownR}R`;

    const sq = j.shadowQuant;
    $('jShadowR').textContent = `${sq.totalR >= 0 ? '+' : ''}${sq.totalR}R`;
    $('jShadowSub').textContent = `${sq.totalTrades} ไม้ · ชนะ ${sq.winRatePct}%`;

    const reasonTh = {
      MANUAL: 'ปิดด้วยมือ',
      STOP_LOSS: 'ชนจุดตัดขาดทุน (SL)',
      TRAILING_EXIT: 'ออกตามกำไร (Trailing)',
      TAKE_PROFIT: 'ถึงเป้ากำไร (TP)',
      TIME_EXIT: 'ครบกำหนดเวลา',
      CIRCUIT_BREAKER: 'หยุดฉุกเฉิน',
    };

    $('closedPositionsBody').innerHTML = (j.closedPositions || []).map((p) => {
      const r = Number(p.rMultiple || 0);
      const cls = r >= 0 ? 'pos' : 'neg';
      return `<tr>
        <td class="mono">${fmtTime(p.closedAt)}</td>
        <td>${p.isSimulated ? '<span class="pill pill-amber">SIM</span>' : '<span class="pill pill-blue">Demo จริง</span>'}</td>
        <td>${p.side === 'LONG' ? 'ซื้อ (LONG)' : 'ขาย (SHORT)'}</td>
        <td class="mono">$${fmtNum(p.entryPrice)} → $${fmtNum(p.exitPrice)}</td>
        <td>${reasonTh[p.closeReason] || p.closeReason || '—'}</td>
        <td class="mono ${cls}">${Number(p.realizedPnlThb) >= 0 ? '+' : ''}฿${fmtNum(p.realizedPnlThb)}</td>
        <td class="mono ${cls}"><strong>${r >= 0 ? '+' : ''}${r.toFixed(2)}R</strong></td>
      </tr>`;
    }).join('') || '<tr><td colspan="7" class="hint" style="text-align:center">ยังไม่มีประวัติไม้ที่ปิดในโหมดนี้</td></tr>';

    $('ledgerBody').innerHTML = (j.ledgerEntries || []).map((e) => {
      const amt = Number(e.amountThb);
      return `<tr>
        <td class="mono">${fmtTime(e.createdAt)}</td>
        <td class="mono">${e.wallet}</td>
        <td>${e.type}</td>
        <td class="mono ${amt >= 0 ? 'pos' : 'neg'}">${amt >= 0 ? '+' : ''}฿${fmtNum(amt)}</td>
        <td class="mono">${e.balanceAfter !== null ? '฿' + fmtNum(e.balanceAfter) : '—'}</td>
        <td>${e.memo || ''}</td>
      </tr>`;
    }).join('');
  }

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.mode-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      void loadJournal(btn.dataset.mode);
    });
  });

  // ---------- Replay Lab ----------
  $('runReplayBtn').addEventListener('click', async () => {
    const btn = $('runReplayBtn');
    const days = $('replayDays').value;
    btn.disabled = true;
    btn.textContent = 'กำลังดึงข้อมูล Binance...';
    try {
      const r = await api(`/api/trading/replay?days=${days}`, { method: 'POST' });
      const mc = r.shadowMonteCarlo;
      const w = r.walletSummary;

      const verdictBox = $('replayVerdict');
      verdictBox.hidden = false;
      const vText =
        mc.pValue < 0.05
          ? `✅ ผลลัพธ์ผ่านเกณฑ์ทางสถิติ (p-value = ${mc.pValue}) — บอททำได้ ${r.botQuant.totalR >= 0 ? '+' : ''}${r.botQuant.totalR}R ดีกว่าการสุ่มทิศทาง 10,000 รอบ (ค่ากลาง ${mc.randomMedianR}R)`
          : mc.pValue < 0.15
            ? `🟡 ผลลัพธ์อยู่ในระดับก้ำกึ่ง (p-value = ${mc.pValue}) — ช่วงเวลา ${days} วันอาจมีจำนวนไม้น้อย แนะนำลองกดดูแบบ 365 วันเทียบด้วยครับ`
            : `ℹ️ ในช่วง ${days} วันนี้ (${r.totalTrades} ไม้) ผลยังไม่ต่างจากการสุ่มอย่างชัดเจน (p-value = ${mc.pValue}) — ลองเช็กช่วง 365 วันเพื่อดูครบหลายสภาวะตลาด`;
      verdictBox.innerHTML = `<strong>สรุปผลอ่านง่าย (${days} วันล่าสุด):</strong><span>${vText}</span>`;

      $('replaySummary').innerHTML = `
        <div class="kpi-box"><span class="kpi-label">กำไรสุทธิบอท (${r.totalTrades} ไม้)</span><strong class="kpi-val mono ${r.botQuant.totalR >= 0 ? 'pos' : 'neg'}">${r.botQuant.totalR >= 0 ? '+' : ''}${r.botQuant.totalR}R</strong><span class="kpi-sub">PF ${r.botQuant.profitFactor ?? '—'} · ชนะ ${r.botQuant.winRatePct}%</span></div>
        <div class="kpi-box"><span class="kpi-label">ความน่าเชื่อถือ (p-value)</span><strong class="kpi-val mono ${mc.pValue < 0.05 ? 'pos' : 'amber'}">${mc.pValue}</strong><span class="kpi-sub">สุ่ม 10,000 รอบได้กลางๆ ${mc.randomMedianR}R</span></div>
        <div class="kpi-box"><span class="kpi-label">เงินรวม 2 กระเป๋าตอนจบ</span><strong class="kpi-val mono">฿${fmtNum(w.finalTotalThb)}</strong><span class="kpi-sub">${w.netReturnPct >= 0 ? '+' : ''}${w.netReturnPct}% จากทุนตั้งต้น</span></div>
        <div class="kpi-box"><span class="kpi-label">ตัดกำไรเข้าตู้เซฟไปได้</span><strong class="kpi-val mono pos">฿${fmtNum(w.totalSkimmedToVaultThb)}</strong><span class="kpi-sub">ตัดเก็บทั้งหมด ${w.skimCount} ครั้ง</span></div>
        <div class="kpi-box"><span class="kpi-label">เทียบถือ BTC เฉยๆ</span><strong class="kpi-val mono ${r.buyAndHoldPct >= 0 ? 'pos' : 'neg'}">${r.buyAndHoldPct >= 0 ? '+' : ''}${r.buyAndHoldPct}%</strong><span class="kpi-sub">Max Bot DD: ${w.maxBotDrawdownPct}%</span></div>
      `;

      $('replayMeta').textContent =
        `ช่วงข้อมูล: ${fmtTime(r.periodStart)} ถึง ${fmtTime(r.periodEnd)} (${r.barsEvaluated} แท่ง 4 ชม.) · ค่าธรรมเนียม ${r.roundTripCostPct}% · หมายเหตุ: ยังไม่ได้หัก Funding Rate ราย 8 ชม.`;

      const box = $('replayEquityChart');
      box.innerHTML = '';
      if (window.LightweightCharts && r.equityCurve?.length) {
        const p = chartPalette();
        replayChart = LightweightCharts.createChart(box, {
          layout: { background: { color: p.bg }, textColor: p.text },
          grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
          width: box.clientWidth, height: 280,
        });
        const totalLine = replayChart.addLineSeries({ color: '#d97706', lineWidth: 2, title: 'เงินรวม 2 กระเป๋า (บาท)' });
        const vaultLine = replayChart.addLineSeries({ color: '#16a34a', lineWidth: 2, title: 'ตู้เซฟ (บาท)' });
        totalLine.setData(r.equityCurve.map((pt) => ({ time: pt.time, value: pt.totalThb })));
        vaultLine.setData(r.equityCurve.map((pt) => ({ time: pt.time, value: pt.vaultThb })));
        replayChart.timeScale().fitContent();
      }
      showToast(`รันทดสอบย้อนหลัง ${days} วันเรียบร้อย`);
    } catch (e) {
      showToast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '▶ รันทดสอบย้อนหลัง';
    }
  });

  // ---------- Controls & Settings Actions ----------
  $('botMasterSwitch').addEventListener('change', async (e) => {
    const next = e.target.checked;
    try {
      await api('/api/trading/bot/config', { method: 'PATCH', body: JSON.stringify({ botEnabled: next }) });
      showToast(next ? 'เปิดบอท BTC เรียบร้อยแล้ว' : 'หยุดบอทชั่วคราวเรียบร้อยแล้ว');
      await refreshAll();
    } catch (err) {
      showToast(err.message);
      await loadAccount();
    }
  });

  $('cbUnlockBtn').addEventListener('click', async () => {
    await api('/api/trading/bot/config', { method: 'PATCH', body: JSON.stringify({ botEnabled: true }) });
    showToast('ปลดล็อก Circuit Breaker และเปิดบอทใหม่แล้ว');
    await refreshAll();
  });

  document.querySelectorAll('.skim-bar-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/trading/bot/config', { method: 'PATCH', body: JSON.stringify({ skimMode: btn.dataset.skim }) });
      showToast('เปลี่ยนโหมดแบ่งกำไรเรียบร้อย');
      await loadAccount(true);
    });
  });

  document.querySelectorAll('.tf-strategy-bar .seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const stf = btn.dataset.stf;
      await api('/api/trading/bot/config', { method: 'PATCH', body: JSON.stringify({ strategyTimeframe: stf }) });
      showToast(stf === '1h' ? 'สลับเป็นโหมด ⚡ 1 ชม. เร็ว เรียบร้อย' : 'สลับเป็นโหมด 🛡️ 4 ชม. นิ่ง เรียบร้อย');
      document.querySelectorAll('.tf-btn').forEach((b) => b.classList.toggle('active', b.dataset.tf === stf));
      await loadAccount(true);
      await loadBotStatus();
      await loadChart(stf, true);
    });
  });

  $('simLongBtn').addEventListener('click', async () => {
    await api('/api/trading/bot/simulate-signal', { method: 'POST', body: JSON.stringify({ rule: 'TURTLE_H4', side: 'LONG' }) });
    showToast('เปิดไม้ฝึกซ้อม SIM LONG แล้ว (ไม่หักเงินเดโม)');
    await refreshAll();
  });
  $('simShortBtn').addEventListener('click', async () => {
    await api('/api/trading/bot/simulate-signal', { method: 'POST', body: JSON.stringify({ rule: 'TURTLE_H4', side: 'SHORT' }) });
    showToast('เปิดไม้ฝึกซ้อม SIM SHORT แล้ว (ไม่หักเงินเดโม)');
    await refreshAll();
  });
  $('clearSimBtn').addEventListener('click', async () => {
    const res = await api('/api/trading/positions/clear-simulated', { method: 'POST' });
    showToast(`ล้างไม้ SIM ออกแล้ว ${res.deletedCount} รายการ`);
    await refreshAll();
  });

  $('transferBtn').addEventListener('click', async () => {
    try {
      await api('/api/trading/wallet/transfer', {
        method: 'POST',
        body: JSON.stringify({ direction: $('transferDir').value, amountThb: String($('transferAmt').value) }),
      });
      showToast('โอนเงินระหว่าง 2 กระเป๋าเรียบร้อย');
      await refreshAll();
    } catch (e) { showToast(e.message); }
  });

  $('depositBtn').addEventListener('click', async () => {
    try {
      await api('/api/trading/wallet/deposit', {
        method: 'POST',
        body: JSON.stringify({ amountThb: String($('depositAmt').value), splitHalfToBot: $('depositSplit').checked }),
      });
      showToast('เติมเงินจำลองเพิ่มเรียบร้อย');
      await refreshAll();
    } catch (e) { showToast(e.message); }
  });

  $('resetBtn').addEventListener('click', async () => {
    if (!confirm('ยืนยันรีเซ็ตบัญชี Demo เพื่อเริ่มนับวันที่ 1 ใหม่ทั้งหมด?')) return;
    await api('/api/trading/account/reset', {
      method: 'POST',
      body: JSON.stringify({ vaultThb: String($('resetVault').value), botThb: String($('resetBot').value) }),
    });
    showToast('รีเซ็ตบัญชีเริ่มต้น Demo ใหม่เรียบร้อย');
    await loadAccount(true);
    await loadBotStatus();
  });

  $('saveBotCfgBtn').addEventListener('click', async () => {
    try {
      await api('/api/trading/bot/config', {
        method: 'PATCH',
        body: JSON.stringify({
          turtleEnabled: $('cfgTurtle').checked,
          macroGuardEnabled: $('cfgMacro').checked,
          strategyTimeframe: $('cfgStrategyTf').value,
          costModel: $('cfgCostModel').value,
          riskPerTradePct: Number($('cfgRiskPct').value),
          skimTriggerPct: Number($('cfgSkimPct').value),
          maxDrawdownPct: Number($('cfgMaxDd').value),
        }),
      });
      showToast('บันทึกการตั้งค่าบอทเรียบร้อย');
      await loadAccount(true);
      await loadBotStatus();
    } catch (e) { showToast(e.message); }
  });

  $('saveNotifyBtn').addEventListener('click', async () => {
    try {
      const payload = {
        notifyChannel: $('cfgNotifyChannel').value,
        notifyOnOpen: $('chkNotifyOpen').checked,
        notifyOnTrailLock: $('chkNotifyTrail').checked,
        notifyOnClose: $('chkNotifyClose').checked,
        notifyOnCircuitBreaker: $('chkNotifyCb').checked,
        notifyDailySummary: $('chkNotifyDaily').checked,
      };
      if ($('cfgLineUserId').value.trim()) payload.lineUserId = $('cfgLineUserId').value.trim();
      if ($('cfgLineToken').value.trim()) payload.lineChannelToken = $('cfgLineToken').value.trim();
      if ($('cfgWebhookUrl').value.trim()) payload.notifyWebhookUrl = $('cfgWebhookUrl').value.trim();
      await api('/api/trading/bot/config', { method: 'PATCH', body: JSON.stringify(payload) });
      showToast('บันทึกการตั้งค่า LINE เรียบร้อย');
      await loadAccount(true);
    } catch (e) { showToast(e.message); }
  });

  $('testNotifyBtn').addEventListener('click', async () => {
    try {
      await api('/api/trading/settings/test-webhook', {
        method: 'POST',
        body: JSON.stringify({ notifyChannel: $('cfgNotifyChannel').value }),
      });
      showToast('ส่งการ์ดทดสอบเข้า LINE สำเร็จ!');
    } catch (e) { showToast(e.message); }
  });

  $('testDailyBtn').addEventListener('click', async () => {
    try {
      const r = await api('/api/trading/settings/send-daily-summary', { method: 'POST' });
      if (r.ok) showToast('ส่งสรุปพอร์ตเข้า LINE เรียบร้อย!');
      else showToast(r.error || 'ส่งไม่สำเร็จ');
    } catch (e) { showToast(e.message); }
  });

  // ---------- API Key Modal & Socket.IO ----------
  $('apiKeyBtn').addEventListener('click', () => {
    $('apiKeyInput').value = getApiKey();
    $('apiKeyModal').hidden = false;
  });
  $('closeApiKeyBtn').addEventListener('click', () => { $('apiKeyModal').hidden = true; });
  $('saveApiKeyBtn').addEventListener('click', async () => {
    localStorage.setItem(API_KEY_STORAGE, $('apiKeyInput').value.trim());
    $('apiKeyModal').hidden = true;
    connectSocket();
    await refreshAll();
  });

  function connectSocket() {
    if (socket) socket.disconnect();
    if (!window.io) return;
    socket = window.io({ auth: { apiKey: getApiKey() } });
    socket.on('btc:tick', (t) => renderTick(t));
    socket.on('position:closed', () => void refreshAll());
    socket.on('bot:activity', () => void loadBotStatus());
    socket.on('auth:error', () => { $('apiKeyModal').hidden = false; });
  }

  async function refreshAll() {
    const [overview] = await Promise.all([
      api('/api/market/overview'),
      loadAccount(false),
      loadBotStatus(),
    ]);
    if (overview?.tick) renderTick(overview.tick);
  }

  initChart();
  connectSocket();
  void refreshAll().then(() => {
    const activeTf = accountState?.account?.strategyTimeframe || '4h';
    document.querySelectorAll('.tf-btn').forEach((b) => b.classList.toggle('active', b.dataset.tf === activeTf));
    return loadChart(activeTf, true);
  });
  setInterval(() => void refreshAll(), 15_000);
  setInterval(() => void loadChart(currentTf, false), 60_000);
  setInterval(updateCountdown, 30_000);
})();
