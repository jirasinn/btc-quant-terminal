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

  function escHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok',
    });
  }

  // ---------- Custom Confirm Modal (Anti-Misclick) ----------
  function confirmAction({
    title,
    desc,
    warn = '',
    tone = 'info',
    confirmText = 'ยืนยัน',
    countdownSec = 0,
  }) {
    return new Promise((resolve) => {
      const modal = $('confirmModal');
      const badge = $('confirmBadge');
      const titleEl = $('confirmTitle');
      const descEl = $('confirmDesc');
      const warnEl = $('confirmWarn');
      const cancelBtn = $('confirmCancelBtn');
      const okBtn = $('confirmOkBtn');

      const badgeMap = {
        danger: ['⚠️ ยืนยันคำสั่งสำคัญ', 'pill-bad'],
        warn: ['🔔 ยืนยันการเปลี่ยนสถานะ', 'pill-amber'],
        info: ['ยืนยันการทำรายการ', 'pill-blue'],
      };
      const [badgeText, badgeCls] = badgeMap[tone] || badgeMap.info;
      badge.textContent = badgeText;
      badge.className = `pill ${badgeCls}`;
      titleEl.textContent = title;
      descEl.textContent = desc;

      if (warn) {
        warnEl.textContent = warn;
        warnEl.className = `confirm-warn ${tone === 'danger' ? 'danger' : ''}`;
        warnEl.hidden = false;
      } else {
        warnEl.hidden = true;
      }

      okBtn.className = `btn btn-sm ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`;

      let timer = null;
      let left = countdownSec;
      const syncCountdown = () => {
        if (left > 0) {
          okBtn.disabled = true;
          okBtn.textContent = `${confirmText} (${left})`;
        } else {
          okBtn.disabled = false;
          okBtn.textContent = confirmText;
        }
      };
      syncCountdown();
      if (left > 0) {
        timer = setInterval(() => {
          left -= 1;
          syncCountdown();
          if (left <= 0 && timer) {
            clearInterval(timer);
            timer = null;
          }
        }, 1000);
      }

      const cleanup = (result) => {
        if (timer) clearInterval(timer);
        modal.hidden = true;
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        resolve(result);
      };

      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onBackdrop = (e) => { if (e.target === modal) cleanup(false); };
      const onKey = (e) => { if (e.key === 'Escape') cleanup(false); };

      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      modal.hidden = false;
    });
  }

  async function withButtonLock(btn, fn) {
    if (!btn) return fn();
    btn.disabled = true;
    try {
      return await fn();
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- Theme ----------
  function isDark() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
  }

  function chartPalette() {
    return isDark()
      ? { bg: '#131924', text: '#94a3b8', grid: '#1d2636', border: '#263144' }
      : { bg: '#ffffff', text: '#5b667a', grid: '#eef2f6', border: '#e2e8f0' };
  }

  function applyTheme(dark) {
    if (dark) {
      document.documentElement.setAttribute('data-theme', 'dark');
      $('themeBtn').textContent = '☀️';
    } else {
      document.documentElement.removeAttribute('data-theme');
      $('themeBtn').textContent = '🌙';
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
    window.scrollTo({ top: 0, behavior: 'instant' });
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

  // ---------- Live Tick ----------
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
    ws.textContent = t.hasBook ? '● LIVE' : 'SYNC';
    ws.className = `status-pill ${t.hasBook ? 'live' : ''}`;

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
      $('countdownBadge').textContent = 'กำลังปิดแท่ง...';
      return;
    }
    const mins = Math.floor(diffMs / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    const hhmm = new Date(nextH4CloseIso).toLocaleTimeString('th-TH', {
      hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok',
    });
    $('countdownBadge').textContent = `รอบถัดไป ${hhmm} น. (${h > 0 ? `${h}ชม. ` : ''}${m}น.)`;
  }

  // ---------- Account & Wallet ----------
  const SKIM_LABELS = {
    HYBRID_50_50: 'ครึ่ง-ครึ่ง',
    SKIM_100: 'เข้าเซฟ 100%',
    COMPOUND: 'ทบต้น 100%',
  };

  function syncSettingsForm(a) {
    $('cfgTurtle').checked = a.turtleEnabled;
    $('cfgMacro').checked = a.macroGuardEnabled;
    $('cfgStrategyTf').value = a.strategyTimeframe || '4h';
    if ($('cfgSkimMode')) $('cfgSkimMode').value = a.skimMode || 'HYBRID_50_50';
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

    $('kpiVault').textContent = `฿${fmtNum(a.vaultBalanceThb, 0)}`;
    $('kpiVaultUsd').textContent = `≈ $${fmtNum(a.vaultBalanceUsd)}`;
    $('kpiBot').textContent = `฿${fmtNum(a.botEquityThb, 0)}`;
    $('kpiTotal').textContent = `฿${fmtNum(a.totalEquityThb, 0)}`;
    $('kpiRiskBadge').textContent = `1R = ฿${fmtNum(a.oneRThb, 0)}`;

    const uPnl = Number(a.botUnrealizedPnlThb);
    const uEl = $('kpiUnrealized');
    uEl.textContent = `วิ่ง: ${uPnl >= 0 ? '+' : ''}฿${fmtNum(uPnl)}`;
    uEl.className = `pill mono ${uPnl > 0 ? 'pill-good' : uPnl < 0 ? 'pill-bad' : ''}`;

    $('kpiSkimPct').textContent = a.skimTriggerPct;
    $('kpiSkimTarget').textContent = `฿${fmtNum(a.skimTargetThb, 0)} (${a.skimProgressPct}%)`;
    $('skimBar').style.width = `${Math.min(100, Number(a.skimProgressPct))}%`;

    $('kpiDd').textContent = `${a.currentDrawdownPct}% / ${a.maxDrawdownPct}%`;
    const ddRatio = Number(a.maxDrawdownPct) > 0 ? (Number(a.currentDrawdownPct) / Number(a.maxDrawdownPct)) * 100 : 0;
    $('ddBar').style.width = `${Math.min(100, ddRatio)}%`;

    $('botMasterSwitch').checked = a.botEnabled && !a.circuitBreakerTripped;
    $('cbBanner').hidden = !a.circuitBreakerTripped;
    if (a.circuitBreakerReason) $('cbReason').textContent = a.circuitBreakerReason;

    if ($('heroTfBadge')) {
      $('heroTfBadge').textContent = a.strategyTimeframe === '1h' ? '⚡ 1 ชม. (Experimental)' : '🛡️ 4 ชม. นิ่ง';
      $('heroTfBadge').className = `pill mono ${a.strategyTimeframe === '1h' ? 'pill-amber' : ''}`;
    }
    if ($('heroSkimBadge')) {
      $('heroSkimBadge').textContent = `แบ่งกำไร: ${SKIM_LABELS[a.skimMode] || a.skimMode}`;
    }

    if (!settingsHydrated || forceSyncForm) {
      syncSettingsForm(a);
      settingsHydrated = true;
    }

    renderOpenPositions(data.openPositions || []);
  }

  function renderOpenPositions(list) {
    $('openPosBadge').textContent = `${list.length} ไม้`;
    const card = $('openPositionsCard');
    if (card) card.classList.toggle('card-active-pos', list.some((p) => !p.isSimulated));

    const box = $('openPositionsList');
    if (!list.length) {
      box.innerHTML = '<div class="empty-state">ยังไม่มีไม้ที่เปิดอยู่ — บอทกำลังรอปิดแท่งทะลุกรอบตามแผนครับ</div>';
      return;
    }

    box.innerHTML = list.map((p) => {
      const uR = Number(p.unrealizedR);
      const uThb = Number(p.unrealizedPnlThb);
      const cls = uR >= 0 ? 'pos' : 'neg';
      const sideTh = p.side === 'LONG' ? 'ซื้อ (LONG)' : 'ขาย (SHORT)';
      const typeBadge = p.isSimulated
        ? '<span class="pill pill-amber">🧪 SIM</span>'
        : '<span class="pill pill-blue">● Demo จริง</span>';
      const lockBadge = p.trailLocked ? '<span class="pill pill-good">🔒 ล็อกกำไร</span>' : '';
      const safeId = escHtml(p.id);
      const actions = p.isSimulated
        ? `<button class="btn btn-good btn-xs" data-action="sim" data-id="${safeId}" data-outcome="TRAILING_EXIT">ปิด +2.5R</button>
           <button class="btn btn-danger-outline btn-xs" data-action="sim" data-id="${safeId}" data-outcome="STOP_LOSS">ชน SL (-1R)</button>`
        : `<button class="btn btn-outline btn-xs" data-action="close" data-id="${safeId}">ปิดไม้ด้วยมือ</button>`;

      return `<div class="pos-item">
        <div class="pos-top">
          <div class="pos-title">${typeBadge}<span class="${p.side === 'LONG' ? 'pos' : 'neg'}">${sideTh}</span>${lockBadge}</div>
          <div class="pos-pnl mono ${cls}">${uThb >= 0 ? '+' : ''}฿${fmtNum(uThb)} (${uR >= 0 ? '+' : ''}${uR.toFixed(2)}R)</div>
        </div>
        <div class="pos-meta mono">
          <div>ราคาเข้า<b>$${fmtNum(p.entryPrice)}</b></div>
          <div>SL → Trailing<b>$${fmtNum(p.stopLoss)}</b></div>
          <div>เสี่ยง (1R)<b>฿${fmtNum(p.initialRiskThb)}</b></div>
        </div>
        <div class="pos-actions">${actions}</div>
      </div>`;
    }).join('');
  }

  window.__closePos = async (id) => {
    const pos = (accountState?.openPositions || []).find((p) => p.id === id);
    const uThb = pos ? Number(pos.unrealizedPnlThb) : 0;
    const uR = pos ? Number(pos.unrealizedR) : 0;
    const summary = pos
      ? `ไม้ ${pos.side} BTC @ $${fmtNum(pos.entryPrice)}\nผลลัพธ์ตอนนี้: ${uThb >= 0 ? '+' : ''}฿${fmtNum(uThb)} (${uR >= 0 ? '+' : ''}${uR.toFixed(2)}R)`
      : 'ต้องการปิดไม้นี้ด้วยราคาตลาดตอนนี้?';

    const ok = await confirmAction({
      title: 'ยืนยันปิดไม้ Demo จริงด้วยมือ?',
      desc: summary,
      warn: '⚠️ สูตรนี้กำไรหลักมาจากไม่กี่ไม้ใหญ่ การปิดไม้กลางเทรนด์อาจทำให้พลาดกำไรก้อนโต',
      tone: 'danger',
      confirmText: 'ยืนยันปิดไม้',
      countdownSec: 2,
    });
    if (!ok) return;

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

  // Delegated position action handler (avoids inline onclick string interpolation)
  $('openPositionsList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;
    if (!id) return;
    if (action === 'close') void window.__closePos(id);
    else if (action === 'sim') void window.__simOut(id, btn.dataset.outcome);
  });

  // ---------- Bot Status ----------
  async function loadBotStatus() {
    const s = await api('/api/trading/bot/status');
    nextH4CloseIso = s.turtle.nextH4CloseAt;
    updateCountdown();

    $('plainStatusText').textContent = s.plainStatusTh || 'กำลังเชื่อมต่อ...';
    const banner = $('statusBanner');
    banner.className = 'card hero-card ' + (
      s.turtle.state === 'CIRCUIT_BREAKER' ? 'danger'
        : s.turtle.state === 'PAUSED' ? 'paused'
        : s.turtle.state === 'IN_POSITION' ? 'inpos'
        : 'watching'
    );

    const macroLabel =
      s.macro.regime === 'BULL' ? 'ขาขึ้น (เน้นซื้อ)'
        : s.macro.regime === 'BEAR' ? 'ขาลง (เน้นขาย)'
        : 'กำลังโหลด';
    const mh = $('macroHeaderBadge');
    mh.textContent = `เทรนด์ใหญ่: ${macroLabel}`;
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
    $('hi20').textContent = s.turtle.donchianHigh20 ? `$${fmtNum(s.turtle.donchianHigh20)}` : '—';
    $('lo20').textContent = s.turtle.donchianLow20 ? `$${fmtNum(s.turtle.donchianLow20)}` : '—';

    if ($('distLongPill')) {
      if (distL === null || distL === undefined) {
        $('distLongPill').textContent = '—';
      } else {
        const dL = Number(distL);
        $('distLongPill').textContent = dL >= 0 ? `อีก +${dL.toFixed(2)}%` : `ทะลุบน (${dL.toFixed(2)}%)`;
      }
    }
    if ($('distShortPill')) {
      if (distS === null || distS === undefined) {
        $('distShortPill').textContent = '—';
      } else {
        const dS = Number(distS);
        $('distShortPill').textContent = dS >= 0 ? `อีก -${dS.toFixed(2)}%` : `ทะลุล่าง (+${Math.abs(dS).toFixed(2)}%)`;
      }
    }

    $('don10').textContent = s.turtle.donchianLow10
      ? `$${fmtNum(s.turtle.donchianLow10)} / $${fmtNum(s.turtle.donchianHigh10)}`
      : '—';
    $('atrInfo').textContent = s.turtle.initialSlDistanceUsd
      ? `±$${fmtNum(s.turtle.initialSlDistanceUsd)}`
      : '—';

    $('turtleReason').textContent = s.turtle.skippedStaleSignalOnBoot
      ? `แท่งก่อนหน้ามีสัญญาณ ${s.turtle.signal} แต่เพิ่งเปิด/สลับโหมดจึงไม่ไล่ราคา รอตรวจแท่งใหม่รอบถัดไป`
      : (s.turtle.reasonTh || '');

    $('botLogs').innerHTML = (s.logs || []).map((l) => `
      <li>
        <div class="log-meta"><span>${escHtml(l.rule)}</span><span>${escHtml(fmtTime(l.at))}</span></div>
        <div class="${l.level === 'SIGNAL' ? 'amber' : l.level === 'WARN' ? 'neg' : ''}">${escHtml(l.messageTh)}</div>
      </li>`).join('') || '<li class="hint">ยังไม่มีบันทึก</li>';
  }

  // ---------- Journal ----------
  async function loadJournal(mode = currentJournalMode) {
    currentJournalMode = mode;
    const j = await api(`/api/trading/journal?mode=${mode}`);
    const fp = j.forwardTestProgress;
    $('navTradeCount').textContent = String(fp.liveClosedTrades);
    const fwdDaysText = `${fp.daysRunning} วัน (${fp.liveClosedTrades} / 50 ไม้เป้าหมาย)`;
    $('demoProgressText').textContent =
      `เริ่ม ${fmtTime(fp.startedAt)} · เดินระบบแล้ว ${fp.daysRunning} วัน · ปิดไม้ Demo จริง ${fp.liveClosedTrades} ไม้`;
    $('demoDaysLabel').textContent = fwdDaysText;
    $('demoBar').style.width = `${Math.min(100, (fp.liveClosedTrades / 50) * 100)}%`;

    $('demoAdvice').textContent =
      fp.liveClosedTrades < 50
        ? '💡 ที่ความถี่ ~3.6 ไม้/เดือน ต้องเก็บตัวอย่าง ≥ 50–100 ไม้ (~1–2 ปี) ตามเกณฑ์ FORWARD_TEST.md จึงจะประเมินจริงได้'
        : '✅ ครบ ≥ 50 ไม้ตามเกณฑ์ pre-registered แล้ว! พร้อมตรวจเทียบกับเกณฑ์ใน FORWARD_TEST.md';

    const la = j.ledgerAudit;
    const badge = $('ledgerAuditBadge');
    badge.textContent = la.balanced ? `✅ สมดุล ฿${la.sumThb}` : `⚠️ ไม่สมดุล ฿${la.sumThb}`;
    badge.className = `pill mono ${la.balanced ? 'pill-good' : 'pill-bad'}`;

    const bq = j.botQuant;
    const rEl = $('jBotR');
    rEl.textContent = `${bq.totalR >= 0 ? '+' : ''}${bq.totalR}R`;
    rEl.className = `kpi-val mono ${bq.totalR > 0 ? 'pos' : bq.totalR < 0 ? 'neg' : ''}`;
    $('jBotTrades').textContent = `${bq.totalTrades} ไม้ (${bq.wins}W/${bq.losses}L)`;
    $('jWr').textContent = `${bq.winRatePct}%`;
    $('jPf').textContent = bq.profitFactor !== null ? String(bq.profitFactor) : '—';
    $('jDd').textContent = `${bq.maxDrawdownR}R`;

    const sq = j.shadowQuant;
    $('jShadowR').textContent = `${sq.totalR >= 0 ? '+' : ''}${sq.totalR}R`;
    $('jShadowSub').textContent = `${sq.totalTrades} ไม้ · ${sq.winRatePct}%`;

    const reasonTh = {
      MANUAL: 'ปิดมือ', STOP_LOSS: 'ชน SL', TRAILING_EXIT: 'Trailing',
      TAKE_PROFIT: 'TP', TIME_EXIT: 'หมดเวลา', CIRCUIT_BREAKER: 'Circuit Breaker',
    };

    $('closedPositionsBody').innerHTML = (j.closedPositions || []).map((p) => {
      const r = Number(p.rMultiple || 0);
      const cls = r >= 0 ? 'pos' : 'neg';
      return `<tr>
        <td data-label="เวลาปิด" class="mono">${escHtml(fmtTime(p.closedAt))}</td>
        <td data-label="ประเภท">${p.isSimulated ? '<span class="pill pill-amber">SIM</span>' : '<span class="pill pill-blue">Demo</span>'}</td>
        <td data-label="ฝั่ง">${escHtml(p.side)}</td>
        <td data-label="เข้า → ออก" class="mono">$${fmtNum(p.entryPrice)} → $${fmtNum(p.exitPrice)}</td>
        <td data-label="เหตุผล">${escHtml(reasonTh[p.closeReason] || p.closeReason || '—')}</td>
        <td data-label="สุทธิ" class="mono ${cls}">${Number(p.realizedPnlThb) >= 0 ? '+' : ''}฿${fmtNum(p.realizedPnlThb)}</td>
        <td data-label="R" class="mono ${cls}"><strong>${r >= 0 ? '+' : ''}${r.toFixed(2)}R</strong></td>
      </tr>`;
    }).join('') || '<tr><td colspan="7" class="hint">ยังไม่มีประวัติไม้ที่ปิดในโหมดนี้</td></tr>';

    $('ledgerBody').innerHTML = (j.ledgerEntries || []).map((e) => {
      const amt = Number(e.amountThb);
      return `<tr>
        <td data-label="เวลา" class="mono">${escHtml(fmtTime(e.createdAt))}</td>
        <td data-label="บัญชี" class="mono">${escHtml(e.wallet)}</td>
        <td data-label="รายการ">${escHtml(e.type)}</td>
        <td data-label="จำนวน" class="mono ${amt >= 0 ? 'pos' : 'neg'}">${amt >= 0 ? '+' : ''}฿${fmtNum(amt)}</td>
        <td data-label="คงเหลือ" class="mono">${e.balanceAfter !== null ? '฿' + fmtNum(e.balanceAfter) : '—'}</td>
        <td data-label="รายละเอียด">${escHtml(e.memo || '')}</td>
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

  // ---------- Replay ----------
  $('runReplayBtn').addEventListener('click', async () => {
    const btn = $('runReplayBtn');
    const days = $('replayDays').value;
    btn.disabled = true;
    btn.textContent = 'กำลังคำนวณ...';
    try {
      const r = await api(`/api/trading/replay?days=${days}`, { method: 'POST' });
      const mc = r.regimeTimingNull || r.shadowMonteCarlo;
      const w = r.walletSummary;
      const top5Excl = r.botQuant.totalRWithoutTop5 ?? r.botQuant.totalR;
      const mtmDd = r.botQuant.mtmMaxDrawdownR ?? r.botQuant.maxDrawdownR;

      const verdictBox = $('replayVerdict');
      verdictBox.hidden = false;
      const vText =
        `ผลย้อนหลัง ${r.days} วัน (in-sample, โหมด ${r.timeframe.toUpperCase()} · ${r.totalTrades} ไม้): ` +
        `ได้ ${r.botQuant.totalR >= 0 ? '+' : ''}${r.botQuant.totalR}R (ไม่รวม Top-5 เหลือ ${top5Excl >= 0 ? '+' : ''}${top5Excl}R) · ` +
        `Regime-Timing Null p=${mc.pValue} (กลาง ${mc.randomMedianR}R, P95 ${mc.randomP95R}R) → ` +
        `${mc.pValue < 0.05 ? 'ค่าดิบ < 0.05 (ยังต้องตรวจหลังหัก multiple-testing)' : 'NOISE (ยังไม่ต่างจากเข้าแบบสุ่มในเทรนด์เดียวกัน)'}`;
      verdictBox.innerHTML = `<strong>ผลทดสอบ (In-Sample):</strong> ${escHtml(vText)}`;

      $('replaySummary').innerHTML = `
        <div class="kpi-box"><span class="kpi-label">กำไรบอท (${r.totalTrades} ไม้)</span><strong class="kpi-val mono ${r.botQuant.totalR >= 0 ? 'pos' : 'neg'}">${r.botQuant.totalR >= 0 ? '+' : ''}${r.botQuant.totalR}R</strong><span class="kpi-sub">ตัด Top-5 เหลือ ${top5Excl >= 0 ? '+' : ''}${top5Excl}R · WR ${r.botQuant.winRatePct}%</span></div>
        <div class="kpi-box"><span class="kpi-label">Timing Null p (2,000 รอบ)</span><strong class="kpi-val mono ${mc.pValue < 0.05 ? 'pos' : 'amber'}">${mc.pValue}</strong><span class="kpi-sub">กลาง ${mc.randomMedianR}R (ทิศสุ่ม p=${r.shadowMonteCarlo?.pValue ?? '—'})</span></div>
        <div class="kpi-box"><span class="kpi-label">เงินรวมตอนจบ</span><strong class="kpi-val mono">฿${fmtNum(w.finalTotalThb, 0)}</strong><span class="kpi-sub">${w.netReturnPct >= 0 ? '+' : ''}${w.netReturnPct}%</span></div>
        <div class="kpi-box"><span class="kpi-label">ตัดเก็บเข้าเซฟ</span><strong class="kpi-val mono pos">฿${fmtNum(w.totalSkimmedToVaultThb, 0)}</strong><span class="kpi-sub">${w.skimCount} ครั้ง</span></div>
        <div class="kpi-box"><span class="kpi-label">MTM MaxDD (R)</span><strong class="kpi-val mono">${mtmDd}R</strong><span class="kpi-sub">Bot DD ${w.maxBotDrawdownPct}% · BTC ${r.buyAndHoldPct >= 0 ? '+' : ''}${r.buyAndHoldPct}%</span></div>
      `;

      $('replayMeta').textContent =
        `${fmtTime(r.periodStart)} → ${fmtTime(r.periodEnd)} (${r.barsEvaluated} แท่ง ${r.timeframe.toUpperCase()}) · ค่าธรรมเนียม ${r.roundTripCostPct}%`;

      if (replayChart) {
        replayChart.remove();
        replayChart = null;
      }
      const box = $('replayEquityChart');
      box.innerHTML = '';
      if (window.LightweightCharts && r.equityCurve?.length) {
        const p = chartPalette();
        replayChart = LightweightCharts.createChart(box, {
          layout: { background: { color: p.bg }, textColor: p.text },
          grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
          width: box.clientWidth, height: 250,
        });
        const totalLine = replayChart.addLineSeries({ color: '#d97706', lineWidth: 2, title: 'Total (฿)' });
        const vaultLine = replayChart.addLineSeries({ color: '#16a34a', lineWidth: 2, title: 'Vault (฿)' });
        totalLine.setData(r.equityCurve.map((pt) => ({ time: pt.time, value: pt.totalThb })));
        vaultLine.setData(r.equityCurve.map((pt) => ({ time: pt.time, value: pt.vaultThb })));
        replayChart.timeScale().fitContent();
      }
      showToast(`รันทดสอบ ${r.days} วันเรียบร้อย`);
    } catch (e) {
      showToast(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = '▶ รันทดสอบ';
    }
  });

  // ---------- Controls (Protected with Confirm Modals) ----------
  $('botMasterSwitch').addEventListener('change', async (e) => {
    const sw = e.target;
    const next = sw.checked;
    const ok = await confirmAction({
      title: next ? 'ยืนยันเปิดบอททำงานอัตโนมัติ?' : 'ยืนยันหยุดบอทชั่วคราว?',
      desc: next
        ? 'บอทจะกลับมาสแกนกราฟทุกแท่งเทียนและเปิดไม้ใหม่อัตโนมัติตามสัญญาณ'
        : 'บอทจะงดเปิดไม้ใหม่ชั่วคราว (แต่ยังคงเลื่อน Trailing Stop และปิดไม้เดิมที่ถืออยู่ให้ตามปกติ)',
      tone: 'warn',
      confirmText: next ? 'เปิดบอท' : 'หยุดบอท',
    });
    if (!ok) {
      sw.checked = !next;
      return;
    }

    sw.disabled = true;
    try {
      await api('/api/trading/bot/config', { method: 'PATCH', body: JSON.stringify({ botEnabled: next }) });
      showToast(next ? 'เปิดบอท BTC เรียบร้อยแล้ว' : 'หยุดบอทชั่วคราวเรียบร้อยแล้ว');
      await refreshAll();
    } catch (err) {
      showToast(err.message);
      await loadAccount();
    } finally {
      sw.disabled = false;
    }
  });

  $('cbUnlockBtn').addEventListener('click', async () => {
    const btn = $('cbUnlockBtn');
    const ok = await confirmAction({
      title: 'ปลดล็อก Circuit Breaker และเปิดบอทใหม่?',
      desc: 'ระบบจะล้างสถานะหยุดฉุกเฉินและรีเซ็ตจุดอ้างอิง Drawdown สูงสุดใหม่เป็นยอดพอร์ตปัจจุบัน เพื่อไม่ให้เบรกเกอร์ตัดซ้ำทันที',
      tone: 'warn',
      confirmText: 'ปลดล็อกเปิดบอท',
    });
    if (!ok) return;

    await withButtonLock(btn, async () => {
      try {
        await api('/api/trading/execution/reset-circuit-breaker', { method: 'POST', body: JSON.stringify({ enableBot: true }) });
        showToast('ปลดล็อก Circuit Breaker แล้ว');
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('simLongBtn').addEventListener('click', async () => {
    await withButtonLock($('simLongBtn'), async () => {
      try {
        await api('/api/trading/bot/simulate-signal', { method: 'POST', body: JSON.stringify({ rule: 'TURTLE_H4', side: 'LONG' }) });
        showToast('เปิดไม้ SIM LONG แล้ว (ไม่หักเงิน Demo)');
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('simShortBtn').addEventListener('click', async () => {
    await withButtonLock($('simShortBtn'), async () => {
      try {
        await api('/api/trading/bot/simulate-signal', { method: 'POST', body: JSON.stringify({ rule: 'TURTLE_H4', side: 'SHORT' }) });
        showToast('เปิดไม้ SIM SHORT แล้ว (ไม่หักเงิน Demo)');
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('clearSimBtn').addEventListener('click', async () => {
    await withButtonLock($('clearSimBtn'), async () => {
      try {
        const res = await api('/api/trading/positions/clear-simulated', { method: 'POST' });
        showToast(`ล้างไม้ SIM แล้ว ${res.deletedCount} รายการ`);
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('transferBtn').addEventListener('click', async () => {
    const btn = $('transferBtn');
    const dir = $('transferDir').value;
    const amt = String($('transferAmt').value);
    const dirLabel = dir === 'VAULT_TO_BOT' ? 'ตู้เซฟ → พอร์ตบอท' : 'พอร์ตบอท → ตู้เซฟ';
    const ok = await confirmAction({
      title: 'ยืนยันการโอนเงินระหว่างกระเป๋า?',
      desc: `ทิศทาง: ${dirLabel}\nจำนวนเงิน: ฿${fmtNum(amt, 2)}`,
      tone: 'info',
      confirmText: 'ยืนยันโอนเงิน',
    });
    if (!ok) return;

    await withButtonLock(btn, async () => {
      try {
        await api('/api/trading/wallet/transfer', {
          method: 'POST',
          body: JSON.stringify({ direction: dir, amountThb: amt }),
        });
        showToast('โอนเงินเรียบร้อย');
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('depositBtn').addEventListener('click', async () => {
    const btn = $('depositBtn');
    const amt = String($('depositAmt').value);
    const split = $('depositSplit').checked;
    const ok = await confirmAction({
      title: 'ยืนยันเติมเงินจำลองเพิ่ม?',
      desc: `ยอดฝากเพิ่ม: ฿${fmtNum(amt, 2)}\n${split ? 'แบ่งครึ่ง 50/50 เข้าตู้เซฟและพอร์ตบอท' : 'เข้าตู้เซฟ 100% (Safe Vault)'}`,
      tone: 'info',
      confirmText: 'ยืนยันเติมเงิน',
    });
    if (!ok) return;

    await withButtonLock(btn, async () => {
      try {
        await api('/api/trading/wallet/deposit', {
          method: 'POST',
          body: JSON.stringify({ amountThb: amt, splitHalfToBot: split }),
        });
        showToast('เติมเงินจำลองเพิ่มเรียบร้อย');
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('resetBtn').addEventListener('click', async () => {
    const btn = $('resetBtn');
    const v = String($('resetVault').value);
    const b = String($('resetBot').value);
    const ok = await confirmAction({
      title: 'ยืนยันรีเซ็ตบัญชี Demo ทั้งหมด?',
      desc: `เริ่มนับวันที่ 1 ใหม่ด้วยยอด:\n• ตู้เซฟ (Safe Vault): ฿${fmtNum(v, 0)}\n• พอร์ตบอท (Bot Wallet): ฿${fmtNum(b, 0)}`,
      warn: '⚠️ ประวัติไม้ที่ปิดแล้วและไม้ที่เปิดอยู่ทั้งหมดจะถูกล้างและเริ่มนับวันใหม่ทันที',
      tone: 'danger',
      confirmText: 'ล้างและรีเซ็ต',
      countdownSec: 2,
    });
    if (!ok) return;

    await withButtonLock(btn, async () => {
      try {
        await api('/api/trading/account/reset', {
          method: 'POST',
          body: JSON.stringify({ vaultThb: v, botThb: b }),
        });
        showToast('รีเซ็ตบัญชีใหม่เรียบร้อย');
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('saveBotCfgBtn').addEventListener('click', async () => {
    const btn = $('saveBotCfgBtn');
    const stf = $('cfgStrategyTf').value;
    const skimMode = $('cfgSkimMode').value;
    const costModel = $('cfgCostModel').value;
    const riskPct = Number($('cfgRiskPct').value);
    const skimPct = Number($('cfgSkimPct').value);
    const maxDd = Number($('cfgMaxDd').value);

    const is1h = stf === '1h';
    const ok = await confirmAction({
      title: is1h ? 'คำเตือน: คุณกำลังเลือกโหมด ⚡ 1 ชม.' : 'ยืนยันบันทึกการตั้งค่าบอท?',
      desc: `• รอบเทรด: ${is1h ? '1 ชม. เร็ว' : '4 ชม. นิ่ง'}\n• แบ่งกำไร: ${SKIM_LABELS[skimMode] || skimMode}\n• ตลาด: ${costModel === 'BINANCE_SPOT' ? 'Binance Spot (ซื้อขึ้นอย่างเดียว)' : 'Binance Futures (2 ทาง)'}\n• เสี่ยง/ไม้ ${riskPct}% · ตัดกำไร ${skimPct}% · เบรก ${maxDd}%`,
      warn: is1h ? '⚠️ ผลเทสต์ 3 ปี โหมด 1 ชม. เคยยุบสูงสุด 53% และแพ้หนักในปีไซด์เวย์ ไม่แนะนำสำหรับเงินจริง' : '',
      tone: is1h ? 'danger' : 'info',
      confirmText: is1h ? 'เข้าใจความเสี่ยงและบันทึก' : 'บันทึกการตั้งค่า',
      countdownSec: is1h ? 2 : 0,
    });
    if (!ok) return;

    await withButtonLock(btn, async () => {
      try {
        await api('/api/trading/bot/config', {
          method: 'PATCH',
          body: JSON.stringify({
            turtleEnabled: $('cfgTurtle').checked,
            macroGuardEnabled: $('cfgMacro').checked,
            strategyTimeframe: stf,
            skimMode,
            costModel,
            riskPerTradePct: riskPct,
            skimTriggerPct: skimPct,
            maxDrawdownPct: maxDd,
          }),
        });
        showToast('บันทึกการตั้งค่าบอทเรียบร้อย');
        document.querySelectorAll('.tf-btn').forEach((b) => b.classList.toggle('active', b.dataset.tf === stf));
        await loadAccount(true);
        await loadBotStatus();
        await loadChart(stf, true);
      } catch (e) { showToast(e.message); }
    });
  });

  $('saveNotifyBtn').addEventListener('click', async () => {
    const btn = $('saveNotifyBtn');
    await withButtonLock(btn, async () => {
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
  });

  $('testNotifyBtn').addEventListener('click', async () => {
    await withButtonLock($('testNotifyBtn'), async () => {
      try {
        await api('/api/trading/settings/test-webhook', {
          method: 'POST',
          body: JSON.stringify({ notifyChannel: $('cfgNotifyChannel').value }),
        });
        showToast('ส่งการ์ดทดสอบเข้า LINE สำเร็จ!');
      } catch (e) { showToast(e.message); }
    });
  });

  $('testDailyBtn').addEventListener('click', async () => {
    await withButtonLock($('testDailyBtn'), async () => {
      try {
        const r = await api('/api/trading/settings/send-daily-summary', { method: 'POST' });
        if (r.ok) showToast('ส่งสรุปพอร์ตเข้า LINE เรียบร้อย!');
        else showToast(r.error || 'ส่งไม่สำเร็จ');
      } catch (e) { showToast(e.message); }
    });
  });

  // ---------- Spot OMS Execution Panel ----------
  async function loadExecutionPanel() {
    if (!$('omsPanelCard')) return;
    const [statusRes, balRes, ordersRes] = await Promise.allSettled([
      api('/api/trading/execution/status'),
      api('/api/trading/execution/balance'),
      api('/api/trading/execution/open-orders'),
    ]);

    if (statusRes.status !== 'fulfilled') {
      $('omsStatusPill').textContent = 'โหลดไม่สำเร็จ';
      $('omsStatusPill').className = 'pill mono pill-bad';
      return;
    }

    const st = statusRes.value;
    const mode = st.mode || 'PAPER';
    $('execModeBadge').textContent = `OMS: ${mode}`;
    $('execModeBadge').className = `pill mono ${
      mode === 'BINANCE_TESTNET' ? 'pill-good' : mode === 'BINANCE_LIVE' ? 'pill-bad' : ''
    }`;

    $('omsStatusPill').textContent = st.configured ? `${mode} · พร้อม` : `${mode} · ยังไม่ใส่ Key`;
    $('omsStatusPill').className = `pill mono ${
      !st.configured ? 'pill-amber' : mode === 'BINANCE_LIVE' ? 'pill-bad' : mode === 'BINANCE_TESTNET' ? 'pill-good' : ''
    }`;

    $('omsModeVal').textContent = `${mode} · ${st.orderType || 'LIMIT_IOC'}`;
    $('omsBaseSub').textContent = `Max Slippage ${st.maxSlippageBps ?? 35} bps`;

    if (balRes.status === 'fulfilled') {
      const list = balRes.value.balances || [];
      const usdt = list.find((b) => b.asset === 'USDT');
      const btc = list.find((b) => b.asset === 'BTC');
      $('omsUsdtVal').textContent = mode === 'PAPER' ? 'Paper Mode' : (usdt ? `$${fmtNum(usdt.free)}` : '0.00');
      $('omsBtcVal').textContent =
        mode === 'PAPER'
          ? 'Paper Mode'
          : (btc ? `${Number(btc.free).toFixed(5)} / ${Number(btc.locked).toFixed(5)}` : '0.00000 / 0.00000');
    } else {
      $('omsUsdtVal').textContent = 'Error';
      $('omsBtcVal').textContent = 'Error';
      $('omsBaseSub').textContent = balRes.reason?.message || 'ดึงยอดไม่สำเร็จ';
    }

    const openCount = ordersRes.status === 'fulfilled' ? (ordersRes.value || []).length : 0;
    const rec = st.lastReconciliation;
    const recText = !rec
      ? 'ยังไม่เคยตรวจ'
      : rec.skipped
        ? 'ข้าม (Paper)'
        : rec.ok
          ? `ตรงกัน (Drift ${rec.driftBtc})`
          : `ไม่ตรง! (${rec.driftBtc})`;
    $('omsOrdersVal').textContent = `${openCount} Orders`;
    $('omsReconcileSub').textContent = recText;
    $('omsReconcileSub').className = `kpi-sub ${rec && !rec.ok ? 'neg' : ''}`;

    const recent = st.recentExecutions || [];
    if (!recent.length) {
      $('omsRecentList').innerHTML = '<span class="hint">ยังไม่มีประวัติคำสั่ง Spot OMS ในเซสชันนี้</span>';
    } else {
      $('omsRecentList').innerHTML = recent
        .slice(0, 5)
        .map((ex) => `
          <div class="log-meta" style="padding:4px 0;border-top:1px solid var(--line)">
            <span>${escHtml(ex.mode)} · #${escHtml(ex.exchangeOrderId || ex.clientOrderId)} · ${escHtml(ex.status)}</span>
            <span>$${fmtNum(ex.signalPriceUsd)} → $${fmtNum(ex.avgFillPriceUsd)} (${escHtml(ex.slippageBps)} bps · ${escHtml(ex.latencyMs)}ms)</span>
          </div>`)
        .join('');
    }
  }

  if ($('omsRefreshBtn')) {
    $('omsRefreshBtn').addEventListener('click', async () => {
      await withButtonLock($('omsRefreshBtn'), async () => {
        try {
          const rec = await api('/api/trading/execution/reconcile', { method: 'POST' });
          if (rec.skipped) showToast('โหมด PAPER: ข้าม Exchange Reconcile');
          else if (rec.ok) showToast(`Reconcile ผ่านปกติ (Binance BTC ${rec.exchangeTotalBtc})`);
          else showToast(`⚠️ ${rec.reasonTh || 'ยอดไม่ตรงกัน!'}`);
          await Promise.all([loadExecutionPanel(), loadAccount(false)]);
        } catch (e) { showToast(e.message); }
      });
    });
  }

  if ($('omsKillBtn')) {
    $('omsKillBtn').addEventListener('click', async () => {
      const ok = await confirmAction({
        title: 'ยืนยันเปิด Emergency Kill Switch?',
        desc: 'ระบบจะปิดบอททันที (Circuit Breaker) และยกเลิกคำสั่ง Stop-Loss/Open Orders ที่ค้างอยู่บน Binance ทั้งหมด',
        warn: 'ไม้ที่เปิดอยู่จะยังไม่ถูกขายทิ้งอัตโนมัติ (ยกเลิกเฉพาะออเดอร์ค้างและล็อกบอท)',
        tone: 'danger',
        confirmText: 'ยืนยัน Kill Switch',
        countdownSec: 3,
      });
      if (!ok) return;
      await withButtonLock($('omsKillBtn'), async () => {
        try {
          const r = await api('/api/trading/execution/kill-switch', {
            method: 'POST',
            body: JSON.stringify({ reason: 'Emergency Kill Switch จากหน้า Dashboard', flatten: false }),
          });
          showToast(`🛑 Kill Switch ทำงานแล้ว (ยกเลิก ${r.canceledOrders} ออเดอร์)`);
          await refreshAll();
        } catch (e) { showToast(e.message); }
      });
    });
  }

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
      loadExecutionPanel(),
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
