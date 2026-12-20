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
  let lastTickUpdatedAt = null; // server time of the newest price, ms
  let lastTickHasBook = false;
  let serverClockOffsetMs = 0; // server clock - browser clock
  let socketDown = false;
  let lastBotStatus = null;
  let ema50PriceLine = null;
  let lastLiveClosedTrades = null;

  const $ = (id) => document.getElementById(id);
  const BKK_TZ = 'Asia/Bangkok';

  // reviews#81: the key lives only for this tab (sessionStorage), never long-lived in localStorage.
  // One-time move for browsers that stored it under the old scheme, then the old copy is deleted.
  try {
    const legacyKey = localStorage.getItem(API_KEY_STORAGE);
    if (legacyKey !== null) {
      if (!sessionStorage.getItem(API_KEY_STORAGE)) sessionStorage.setItem(API_KEY_STORAGE, legacyKey);
      localStorage.removeItem(API_KEY_STORAGE);
    }
  } catch (err) {
    console.warn('API key migration skipped: browser storage unavailable', err);
  }

  function getApiKey() {
    return sessionStorage.getItem(API_KEY_STORAGE) || '';
  }

  // ---------- Venue label (single source: server account.venueLabelTh from execution mode) ----------
  function applyVenue(a) {
    const label = a?.venueLabelTh || 'ไม่ทราบโหมด';
    document.title = `BTC Quant · ${label}`;
    ['venueLabelTop', 'footerVenue', 'omsVenueLabel', 'journalVenueLabel'].forEach((id) => {
      if ($(id)) $(id).textContent = label;
    });
    $('liveBanner').hidden = !a?.venueIsRealMoney;
    applyVaultCopy(a?.vaultCopy);
  }

  // reviews#72: every vault / skim wording comes from the backend's vaultCopy for the active mode
  // (owner-copy.util getVaultCopy). Without it, the static HTML keeps its exchange-mode fallback.
  function applyVaultCopy(vc) {
    if (!vc) return;
    if ($('walletVenueHint')) $('walletVenueHint').textContent = vc.walletHintTh;
    if ($('heroTotalLabel')) $('heroTotalLabel').textContent = vc.totalLabelTh;
    if ($('vaultBadge')) {
      $('vaultBadge').textContent = vc.badgeTh;
      $('vaultBadge').className = `pill ${vc.ledgerOnly ? 'pill-amber' : 'pill-good'}`;
    }
    if ($('vaultCard')) $('vaultCard').title = vc.noteTh;
    document.querySelectorAll('[data-vault-note]').forEach((el) => {
      el.textContent = vc.noteTh;
    });
  }

  function escHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Toast is a permanent aria-live region: change its text instead of toggling [hidden],
  // so screen readers announce every message.
  function showToast(msg, ms = 3500) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => {
      el.classList.remove('show');
      el.textContent = '';
    }, ms);
  }

  function openApiKeyModal() {
    $('apiKeyInput').value = getApiKey();
    $('apiKeyModal').hidden = false;
    $('apiKeyInput').focus();
  }

  async function api(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    const key = getApiKey();
    if (key) headers['X-API-Key'] = key;
    const res = await fetch(path, { ...opts, headers });
    if (res.status === 401) {
      if ($('apiKeyModal').hidden) openApiKeyModal();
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

      const returnFocusTo = document.activeElement;
      const cleanup = (result) => {
        if (timer) clearInterval(timer);
        modal.hidden = true;
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        if (returnFocusTo && typeof returnFocusTo.focus === 'function') returnFocusTo.focus();
        resolve(result);
      };

      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onBackdrop = (e) => { if (e.target === modal) cleanup(false); };
      const onKey = (e) => {
        if (e.key === 'Escape') {
          cleanup(false);
          return;
        }
        // a11y: keep Tab inside the dialog while it is open
        if (e.key === 'Tab') {
          const focusable = [cancelBtn, okBtn].filter((b) => !b.disabled);
          if (!focusable.length) return;
          const idx = focusable.indexOf(document.activeElement);
          const next = e.shiftKey
            ? focusable[(idx - 1 + focusable.length) % focusable.length]
            : focusable[(idx + 1) % focusable.length];
          e.preventDefault();
          next.focus();
        }
      };

      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      modal.hidden = false;
      // a11y: move focus into the dialog; Cancel is the safe default for risky actions
      cancelBtn.focus();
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
  // reviews#81: no inline onclick (CSP script-src 'self'); buttons declare data-go-page instead
  document.querySelectorAll('[data-go-page]').forEach((btn) => {
    btn.addEventListener('click', () => goPage(btn.dataset.goPage));
  });
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => goPage(btn.dataset.page));
  });

  // ---------- TradingView Chart ----------
  // Bars are UTC unix seconds; render every label in Asia/Bangkok (never shift the data itself).
  function fmtBkk(sec, opts) {
    return new Date(sec * 1000).toLocaleString('th-TH', { timeZone: BKK_TZ, ...opts });
  }
  function chartTimeFormatter(time) {
    return typeof time === 'number'
      ? fmtBkk(time, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
      : String(time);
  }
  function chartTickFormatter(time, tickMarkType) {
    if (typeof time !== 'number') return null;
    // TickMarkType: 0 Year, 1 Month, 2 DayOfMonth, 3 Time, 4 TimeWithSeconds
    if (tickMarkType === 0) return fmtBkk(time, { year: 'numeric' });
    if (tickMarkType === 1) return fmtBkk(time, { month: 'short' });
    if (tickMarkType === 2) return fmtBkk(time, { day: 'numeric', month: 'short' });
    return fmtBkk(time, { hour: '2-digit', minute: '2-digit' });
  }
  const BKK_CHART_OPTIONS = {
    localization: { locale: 'th-TH', timeFormatter: chartTimeFormatter },
  };

  function initChart() {
    const box = $('btcChart');
    if (!box || !window.LightweightCharts) return;
    const p = chartPalette();
    chart = LightweightCharts.createChart(box, {
      ...BKK_CHART_OPTIONS,
      layout: { background: { color: p.bg }, textColor: p.text },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      crosshair: { mode: 1 },
      timeScale: { timeVisible: true, borderColor: p.border, tickMarkFormatter: chartTickFormatter },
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

  function strategyTf() {
    return accountState?.account?.strategyTimeframe === '1h' ? '1h' : '4h';
  }

  async function loadChart(tf = currentTf, fitView = false) {
    currentTf = tf;
    try {
      const data = await api(`/api/market/chart?interval=${tf}&limit=160`);
      if (!candleSeries || !data.bars?.length) return;
      candleSeries.setData(data.bars);
      lastCandleBar = { ...data.bars[data.bars.length - 1] };
      // Donchian entry/exit lines only mean "bot levels" on the bot's own timeframe (reviews#79).
      const onBotTf = tf === strategyTf();
      don20HiSeries.setData(onBotTf ? data.donchian20Upper || [] : []);
      don20LoSeries.setData(onBotTf ? data.donchian20Lower || [] : []);
      don10HiSeries.setData(onBotTf ? data.donchian10Upper || [] : []);
      don10LoSeries.setData(onBotTf ? data.donchian10Lower || [] : []);
      $('legendDon20').hidden = !onBotTf;
      $('legendDon10').hidden = !onBotTf;
      $('donchianTfNote').hidden = onBotTf;
      $('donchianTfLabel').textContent = strategyTf() === '1h' ? '1 ชม.' : '4 ชม.';
      if (fitView) chart.timeScale().fitContent();
    } catch (e) {
      console.warn('Chart load error:', e.message);
    }
  }

  /** D1 EMA50 the bot actually uses (closed daily bars) as a flat price line on every timeframe. */
  function syncEma50Line(ema50) {
    if (!candleSeries) return;
    if (ema50PriceLine && ema50 && ema50PriceLine.options().price === Number(ema50)) return;
    if (ema50PriceLine) {
      candleSeries.removePriceLine(ema50PriceLine);
      ema50PriceLine = null;
    }
    if (!ema50) return;
    ema50PriceLine = candleSeries.createPriceLine({
      price: Number(ema50),
      color: '#7c3aed',
      lineWidth: 2,
      lineStyle: 0,
      axisLabelVisible: true,
      title: 'EMA50 รายวัน',
    });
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

    lastTickUpdatedAt = Date.parse(t.updatedAt);
    lastTickHasBook = Boolean(t.hasBook);
    syncFeedBadge();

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
    if (lastBotStatus?.turtle?.state === 'STALE_DATA') {
      $('countdownBadge').textContent = 'ข้อมูลแท่งค้าง';
      return;
    }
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

    applyVenue(a);

    const uPnl = Number(a.botUnrealizedPnlThb);
    const uEl = $('kpiUnrealized');
    uEl.textContent = `ยังไม่ปิด: ${uPnl >= 0 ? '+' : ''}฿${fmtNum(uPnl)}`;
    uEl.className = `pill mono ${uPnl > 0 ? 'pill-good' : uPnl < 0 ? 'pill-bad' : ''}`;

    $('kpiSkimPct').textContent = a.skimTriggerPct;
    $('kpiSkimTarget').textContent = `฿${fmtNum(a.skimTargetThb, 0)} (${a.skimProgressPct}%)`;
    $('skimBar').style.width = `${Math.min(100, Number(a.skimProgressPct))}%`;

    $('kpiDd').textContent = `${a.currentDrawdownPct}% / ${a.maxDrawdownPct}%`;
    const ddRatio = Number(a.maxDrawdownPct) > 0 ? (Number(a.currentDrawdownPct) / Number(a.maxDrawdownPct)) * 100 : 0;
    $('ddBar').style.width = `${Math.min(100, ddRatio)}%`;

    $('botMasterSwitch').checked = a.botEnabled && !a.circuitBreakerTripped;
    $('cbBanner').hidden = !a.circuitBreakerTripped;
    // CB has many triggers (drawdown, Kill Switch, reconcile drift, orphan fill, SL failure): show only the stored cause.
    $('cbReason').textContent = a.circuitBreakerReason
      ? `สาเหตุ: ${a.circuitBreakerReason}`
      : 'ไม่ได้บันทึกสาเหตุ — ตรวจพอร์ตและ Binance ก่อนปลดล็อก';

    if ($('heroTfBadge')) {
      $('heroTfBadge').textContent = a.strategyTimeframe === '1h' ? '⚡ 1 ชม. (Experimental)' : '🛡️ 4 ชม.';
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

  function emptyPositionsText() {
    const st = lastBotStatus?.turtle?.state;
    if (st === 'WAITING_D1_DATA') return 'ยังไม่มีไม้ — รอข้อมูลกราฟรายวันให้ครบก่อน (ระหว่างนี้ไม่เข้าไม้)';
    if (st === 'IDLE_SPOT_BEAR') return 'ยังไม่มีไม้ — บอทพักรอขาขึ้นตามแผน (Spot ซื้อได้อย่างเดียว ตลาดใหญ่ยังขาลง)';
    if (st === 'PAUSED') return 'ยังไม่มีไม้ — บอทพักอยู่ จะไม่เปิดไม้ใหม่';
    if (st === 'STALE_DATA') return 'ยังไม่มีไม้ — ข้อมูลแท่งค้าง สัญญาณอาจไม่เป็นปัจจุบัน';
    if (st === 'CIRCUIT_BREAKER') return 'ยังไม่มีไม้ — บอทหยุดฉุกเฉินอยู่';
    return 'ยังไม่มีไม้ที่เปิดอยู่ — บอทรอแท่งปิดทะลุกรอบตามแผน';
  }

  // SL status comes from the last exchange_orders record (not a live query) — say so.
  const SL_STATUS_TEXT = {
    CONFIRMED: ['✅ มีคำสั่งบน Binance (ตามบันทึกล่าสุด)', 'pos'],
    MISSING: ['⚠️ ไม่พบคำสั่ง SL ในบันทึก — เปิด Binance ตรวจ', 'neg'],
    UNKNOWN: ['⚠️ ตรวจสถานะไม่ได้ตอนนี้', 'neg'],
    NOT_APPLICABLE: ['ระบบจำลองเฝ้า SL ให้ (Paper)', ''],
    // Paper position while connected to Binance: the tick loop skips other-venue positions.
    UNWATCHED: ['⚠️ ไม่มีระบบเฝ้า SL (ไม้ Paper แต่ตอนนี้เชื่อม Binance) — สลับกลับโหมด Paper เพื่อดูแลไม้นี้', 'neg'],
  };

  function renderOpenPositions(list) {
    $('openPosBadge').textContent = `${list.length} ไม้`;
    const card = $('openPositionsCard');
    if (card) card.classList.toggle('card-active-pos', list.some((p) => !p.isSimulated));

    const box = $('openPositionsList');
    if (!list.length) {
      box.innerHTML = `<div class="empty-state">${escHtml(emptyPositionsText())}</div>`;
      return;
    }

    const botEquity = Number(accountState?.account?.botEquityThb);
    box.innerHTML = list.map((p) => {
      const uR = Number(p.unrealizedR);
      const uThb = Number(p.unrealizedPnlThb);
      const cls = uR >= 0 ? 'pos' : 'neg';
      const sideTh = p.side === 'LONG' ? 'ซื้อ (LONG)' : 'ขาย (SHORT)';
      const typeBadge = p.isSimulated
        ? '<span class="pill pill-amber">🧪 SIM</span>'
        : `<span class="pill ${p.venue === 'BINANCE_LIVE' ? 'pill-bad' : 'pill-blue'}">● ไม้บอท · ${escHtml(p.venueLabelTh || p.venue)}</span>`;
      const lockBadge = p.trailLocked ? '<span class="pill pill-good">🔒 SL พ้นทุน</span>' : '';
      const closing = p.status !== 'OPEN';
      const closingChip = closing ? '<span class="pill chip-closing">⏳ กำลังปิด — ห้ามกดซ้ำ</span>' : '';
      const safeId = escHtml(p.id);
      const actions = p.isSimulated
        ? `<button class="btn btn-good btn-xs" data-action="sim" data-id="${safeId}" data-outcome="TRAILING_EXIT">ปิด +2.5R</button>
           <button class="btn btn-danger-outline btn-xs" data-action="sim" data-id="${safeId}" data-outcome="STOP_LOSS">ชน SL (-1R)</button>`
        : `<button class="btn btn-outline btn-xs" data-action="close" data-id="${safeId}" ${closing ? 'disabled' : ''}>ปิดไม้ด้วยมือ</button>`;

      const notionalThb = Number(p.notionalThb);
      const pctOfBot = !p.isSimulated && botEquity > 0 && Number.isFinite(notionalThb)
        ? ` (${((notionalThb / botEquity) * 100).toFixed(0)}% ของพอร์ตบอท)`
        : '';
      // Missing status (older API) is "unknown", never "Paper is watching it".
      const [slText, slCls] = p.isSimulated
        ? ['ไม้ฝึก (ไม่มีคำสั่งจริง)', '']
        : SL_STATUS_TEXT[p.slOnExchange] || ['ไม่ทราบ', 'neg'];

      return `<div class="pos-item">
        <div class="pos-top">
          <div class="pos-title">${typeBadge}<span class="${p.side === 'LONG' ? 'pos' : 'neg'}">${sideTh}</span>${lockBadge}${closingChip}</div>
          <div class="pos-pnl mono ${cls}">${uThb >= 0 ? '+' : ''}฿${fmtNum(uThb)} (${uR >= 0 ? '+' : ''}${uR.toFixed(2)}R)</div>
        </div>
        <div class="pos-meta mono">
          <div>ราคาเข้า<b>$${fmtNum(p.entryPrice)}</b></div>
          <div>ขนาด<b>${Number(p.quantity).toFixed(5)} BTC</b></div>
          <div>ใช้เงิน ≈<b>฿${fmtNum(notionalThb, 0)}${pctOfBot}</b></div>
          <div>จุดตัดขาดทุน (เลื่อนตามกำไร)<b>$${fmtNum(p.stopLoss)}</b></div>
          <div>SL บน Binance<b class="${slCls}">${escHtml(slText)}</b></div>
          <div>ถ้าโดน SL เสียราว (1R)<b>฿${fmtNum(p.initialRiskThb)}</b></div>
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
      ? `ไม้ ${pos.side} BTC @ $${fmtNum(pos.entryPrice)} · โหมด ${pos.venueLabelTh || pos.venue}\nผลลัพธ์ตอนนี้: ${uThb >= 0 ? '+' : ''}฿${fmtNum(uThb)} (${uR >= 0 ? '+' : ''}${uR.toFixed(2)}R)`
      : 'ต้องการปิดไม้นี้ด้วยราคาตลาดตอนนี้?';
    const realMoney = pos?.venue === 'BINANCE_LIVE';

    const ok = await confirmAction({
      title: realMoney ? '💰 ยืนยันขายปิดไม้เงินจริงด้วยมือ?' : 'ยืนยันปิดไม้บอทด้วยมือ?',
      desc: summary,
      warn: '⚠️ สูตรนี้กำไรหลักมาจากไม่กี่ไม้ใหญ่ การปิดไม้กลางเทรนด์อาจทำให้พลาดกำไรก้อนโต',
      tone: 'danger',
      confirmText: 'ยืนยันปิดไม้',
      countdownSec: 2,
    });
    if (!ok) return;

    try {
      const closed = await api(`/api/trading/positions/${id}/close`, { method: 'POST' });
      // Server returns null when the position is not OPEN any more (e.g. already CLOSING).
      showToast(closed?.status === 'CLOSED' ? 'ปิดไม้เรียบร้อยแล้ว' : '⏳ ไม้นี้ไม่ได้อยู่สถานะเปิดแล้ว (อาจกำลังปิดอยู่) — ไม่ได้สั่งซ้ำ');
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
    lastBotStatus = s;
    nextH4CloseIso = s.turtle.nextH4CloseAt;
    updateCountdown();
    const idle = s.turtle.state === 'IDLE_SPOT_BEAR';
    const canShort = s.canShort !== false;

    $('plainStatusText').textContent = s.plainStatusTh || 'กำลังเชื่อมต่อ...';
    const banner = $('statusBanner');
    banner.className = 'card hero-card ' + (
      s.turtle.state === 'CIRCUIT_BREAKER' || s.turtle.state === 'STALE_DATA' ? 'danger'
        : s.turtle.state === 'PAUSED' || s.turtle.state === 'WAITING_D1_DATA' || idle ? 'paused'
        : s.turtle.state === 'IN_POSITION' ? 'inpos'
        : 'watching'
    );

    const macroLabel =
      s.macro.regime === 'BULL' ? 'ขาขึ้น (หาจุดซื้อ)'
        : s.macro.regime === 'BEAR' ? (canShort ? 'ขาลง (หาจุดขาย SHORT)' : 'ขาลง (Spot: งดซื้อ)')
        : 'กำลังโหลด';
    const mh = $('macroHeaderBadge');
    mh.textContent = `เทรนด์ใหญ่: ${macroLabel}`;
    mh.className = `pill ${s.macro.regime === 'BULL' ? 'pill-good' : s.macro.regime === 'BEAR' ? 'pill-bad' : ''}`;

    const stMap = {
      WATCHING: ['กำลังเฝ้าตลาด', 'pill-good'],
      WAITING_D1_DATA: ['รอข้อมูลรายวัน', 'pill-amber'],
      IDLE_SPOT_BEAR: ['พักรอขาขึ้น', 'pill-amber'],
      IN_POSITION: ['กำลังถือไม้', 'pill-blue'],
      PAUSED: ['พักชั่วคราว', 'pill-amber'],
      CIRCUIT_BREAKER: ['หยุดฉุกเฉิน', 'pill-bad'],
      STALE_DATA: ['⚠️ ข้อมูลค้าง', 'pill-bad'], // reviews#57
    };
    const [stTh, stCls] = stMap[s.turtle.state] || [s.turtle.state, ''];
    const stEl = $('turtleStatePill');
    stEl.textContent = stTh;
    stEl.className = `pill ${stCls}`;

    $('d1Ema50').textContent = s.macro.ema50
      ? `$${fmtNum(s.macro.ema50)} (${s.macro.regime === 'BULL' ? 'ขาขึ้น' : 'ขาลง'})`
      : '—';
    syncEma50Line(s.macro.ema50);

    // Spot is LONG only: hide every SHORT-only control (reviews#38)
    $('radarShortBox').hidden = !canShort;
    $('simShortBtn').hidden = !canShort;

    const distL = s.turtle.distToLongPct;
    const distS = s.turtle.distToShortPct;
    $('hi20').textContent = s.turtle.donchianHigh20 ? `$${fmtNum(s.turtle.donchianHigh20)}` : '—';
    $('lo20').textContent = s.turtle.donchianLow20 ? `$${fmtNum(s.turtle.donchianLow20)}` : '—';

    if ($('distLongPill') && s.turtle.state === 'STALE_DATA') {
      $('distLongPill').textContent = 'ข้อมูลแท่งค้าง';
      $('distLongPill').className = 'pill pill-bad mono';
    } else if ($('distLongPill') && s.turtle.state === 'WAITING_D1_DATA') {
      $('distLongPill').textContent = 'รอข้อมูล D1';
      $('distLongPill').className = 'pill pill-amber mono';
    } else if ($('distLongPill') && idle) {
      // A break above High 20 is still blocked while D1 is BEAR: show what actually unlocks entries.
      const dE = Number(s.turtle.distToEma50Pct);
      $('distLongPill').textContent = Number.isFinite(dE) && dE > 0
        ? `รอ D1 > EMA50 (+${dE.toFixed(1)}%)`
        : 'รอ D1 ปิดเหนือ EMA50';
      $('distLongPill').className = 'pill pill-amber mono';
    } else if ($('distLongPill')) {
      $('distLongPill').className = 'pill pill-good mono';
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

    if (!(accountState?.openPositions || []).length) {
      $('openPositionsList').innerHTML = `<div class="empty-state">${escHtml(emptyPositionsText())}</div>`;
    }

    $('botLogs').innerHTML = (s.logs || []).map((l) => `
      <li>
        <div class="log-meta"><span>${escHtml(l.rule)}</span><span>${escHtml(fmtTime(l.at))}</span></div>
        <div class="${l.level === 'SIGNAL' ? 'amber' : l.level === 'WARN' ? 'neg' : ''}">${escHtml(l.messageTh)}</div>
      </li>`).join('') || '<li class="hint">ยังไม่มีบันทึก</li>';
  }

  // Average R per trade with its 95% range: the honest headline for small samples (reviews#56/reviews#75).
  const fmtR = (x) => `${Number(x) >= 0 ? '+' : ''}${Number(x).toFixed(2)}R`;
  function renderExpectancyCi(valEl, subEl, ci) {
    if (!valEl || !subEl) return;
    if (!ci || ci.meanR === null || ci.meanR === undefined) {
      valEl.textContent = '—';
      valEl.className = 'kpi-val mono kpi-muted';
      subEl.textContent = 'ต้องมีอย่างน้อย 2 ไม้';
      return;
    }
    const small = ci.n < 30;
    valEl.textContent = fmtR(ci.meanR);
    valEl.className = `kpi-val mono ${small ? 'kpi-muted' : ci.includesZero ? 'amber' : ci.meanR > 0 ? 'pos' : 'neg'}`;
    const range = ci.ci95LowR !== null
      ? `ช่วง ${fmtR(ci.ci95LowR)} ถึง ${fmtR(ci.ci95HighR)} · ${ci.includesZero ? 'คร่อม 0 = ยังบอกไม่ได้ว่ากำไร' : 'ไม่คร่อม 0'}`
      : 'ยังคำนวณช่วงไม่ได้';
    subEl.textContent = `${range}${small ? ` · มีแค่ ${ci.n} ไม้ (น้อยกว่า 30)` : ''}`;
  }

  // ---------- Journal ----------
  async function loadJournal(mode = currentJournalMode) {
    currentJournalMode = mode;
    const j = await api(`/api/trading/journal?mode=${mode}`);
    const fp = j.forwardTestProgress;
    lastLiveClosedTrades = fp.liveClosedTrades;
    $('navTradeCount').textContent = String(fp.liveClosedTrades);
    const fwdDaysText = `${fp.daysRunning} วัน (${fp.liveClosedTrades} / 50 ไม้เป้าหมาย)`;
    $('demoProgressText').textContent =
      `เริ่ม ${fmtTime(fp.startedAt)} · เดินระบบแล้ว ${fp.daysRunning} วัน · ปิดไม้บอทในโหมดนี้แล้ว ${fp.liveClosedTrades} ไม้`;
    // The N / 50 counter is per active venue (server-side count), so label it with the server's venue.
    if (fp.venueLabelTh) $('journalVenueLabel').textContent = fp.venueLabelTh;
    $('demoDaysLabel').textContent = fwdDaysText;
    $('demoBar').style.width = `${Math.min(100, (fp.liveClosedTrades / 50) * 100)}%`;

    // No frequency/duration promise: an idle Spot+BEAR period can last months (reviews#38).
    $('demoAdvice').textContent =
      fp.liveClosedTrades < 50
        ? '💡 ต้องเก็บให้ครบอย่างน้อย 50 ไม้ก่อนตัดสินสูตร (FORWARD_TEST.md) · ช่วงตลาดขาลงบอท Spot จะไม่เปิดไม้ อาจรอนานหลายเดือน'
        : '✅ ครบ 50 ไม้ตามเกณฑ์ที่ตั้งไว้ล่วงหน้าแล้ว — ตรวจเทียบเกณฑ์ใน FORWARD_TEST.md';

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

    renderExpectancyCi($('jExpR'), $('jExpCi'), j.botExpectancyCi);

    const sq = j.shadowQuant;
    $('jShadowR').textContent = `${sq.totalR >= 0 ? '+' : ''}${sq.totalR}R`;
    $('jShadowSub').textContent = `${sq.totalTrades} ไม้ · ${sq.winRatePct}%`;

    $('closedPositionsBody').innerHTML = (j.closedPositions || []).map((p) => {
      const r = Number(p.rMultiple || 0);
      const cls = r >= 0 ? 'pos' : 'neg';
      const typeBadge = p.isSimulated
        ? '<span class="pill pill-amber">SIM</span>'
        : `<span class="pill ${p.venue === 'BINANCE_LIVE' ? 'pill-bad' : 'pill-blue'}">ไม้บอท · ${escHtml(p.venueLabelTh || p.venue || '—')}</span>`;
      return `<tr>
        <td data-label="เวลาปิด" class="mono">${escHtml(fmtTime(p.closedAt))}</td>
        <td data-label="ประเภท">${typeBadge}</td>
        <td data-label="ฝั่ง">${escHtml(p.side)}</td>
        <td data-label="เข้า → ออก" class="mono">$${fmtNum(p.entryPrice)} → $${fmtNum(p.exitPrice)}</td>
        <td data-label="เหตุผล">${escHtml(p.closeReasonTh || p.closeReason || '—')}</td>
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
      const dirMc = r.shadowMonteCarlo;
      const w = r.walletSummary;
      const top5Excl = r.botQuant.totalRWithoutTop5 ?? r.botQuant.totalR;
      const mtmDd = r.botQuant.mtmMaxDrawdownR ?? r.botQuant.maxDrawdownR;
      const ci = r.expectancyCi;
      const small = r.totalTrades < 30;
      // The coin-flip direction null shorts on SPOT, which the bot can never do: hide it there (reviews#75).
      const showDir = r.costModel !== 'BINANCE_SPOT' && dirMc && dirMc !== mc;
      const runs = (n) => (Number(n) > 0 ? `${Number(n).toLocaleString('en-US')} รอบ` : '—');

      const verdictBox = $('replayVerdict');
      verdictBox.hidden = false;
      const ciText = ci && ci.ci95LowR !== null
        ? `เฉลี่ย ${fmtR(ci.meanR)}/ไม้ (ช่วง 95%: ${fmtR(ci.ci95LowR)} ถึง ${fmtR(ci.ci95HighR)})`
        : 'ไม้น้อยเกินกว่าจะคำนวณช่วงค่าเฉลี่ย';
      const vText =
        `ย้อนหลัง ${r.days} วัน (in-sample · ${r.timeframe.toUpperCase()} · ${r.totalTrades} ไม้): ` +
        `รวม ${fmtR(r.botQuant.totalR)} · ${ciText} · ` +
        (small
          ? `มีแค่ ${r.totalTrades} ไม้ — น้อยเกินกว่าจะสรุปว่าสูตรดีหรือแย่ ใช้ดูว่าบอททำงานตามกฎเท่านั้น`
          : ci?.includesZero
            ? 'ช่วงคร่อม 0 = ยังบอกไม่ได้ว่าสูตรมีกำไร'
            : 'ช่วงไม่คร่อม 0 แต่เป็นผลในอดีตชุดเดียว ไม่ใช่การรับประกัน');
      verdictBox.innerHTML = `<strong>สรุปผลย้อนหลัง:</strong> ${escHtml(vText)}`;

      $('replaySummary').innerHTML = `
        <div class="kpi-box"><span class="kpi-label">เฉลี่ยต่อไม้ (ช่วง 95%)</span><strong id="rExpR" class="kpi-val mono">—</strong><span id="rExpCi" class="kpi-sub"></span></div>
        <div class="kpi-box"><span class="kpi-label">กำไรบอทรวม (${r.totalTrades} ไม้)</span><strong class="kpi-val mono ${r.botQuant.totalR >= 0 ? 'pos' : 'neg'}">${fmtR(r.botQuant.totalR)}</strong><span class="kpi-sub ${small ? 'kpi-muted' : ''}">ตัด 5 ไม้กำไรสูงสุด เหลือ ${fmtR(top5Excl)} · ชนะ ${r.botQuant.winRatePct}%</span></div>
        <div class="kpi-box"><span class="kpi-label">ดีกว่าเข้าสุ่มไหม? p (${runs(mc.samples)})</span><strong class="kpi-val mono ${small ? 'kpi-muted' : mc.pValue < 0.05 ? 'pos' : 'amber'}">${mc.pValue}</strong><span class="kpi-sub">${small ? `ไม้ไม่ถึง 30 — ค่านี้ยังใช้ตัดสินไม่ได้` : 'ยิ่งต่ำยิ่งต่างจากสุ่ม (ไม่ใช่โอกาสกำไร)'}${showDir ? ` · ทิศสุ่ม p=${dirMc.pValue} (${runs(dirMc.samples)})` : ''}</span></div>
        <div class="kpi-box"><span class="kpi-label">เงินรวมตอนจบ</span><strong class="kpi-val mono">฿${fmtNum(w.finalTotalThb, 0)}</strong><span class="kpi-sub">${w.netReturnPct >= 0 ? '+' : ''}${w.netReturnPct}%</span></div>
        <div class="kpi-box"><span class="kpi-label">ตัดเก็บเข้าเซฟ</span><strong class="kpi-val mono pos">฿${fmtNum(w.totalSkimmedToVaultThb, 0)}</strong><span class="kpi-sub">${w.skimCount} ครั้ง</span></div>
        <div class="kpi-box"><span class="kpi-label">MTM MaxDD (R)</span><strong class="kpi-val mono">${mtmDd}R</strong><span class="kpi-sub">Bot DD ${w.maxBotDrawdownPct}% · BTC ${r.buyAndHoldPct >= 0 ? '+' : ''}${r.buyAndHoldPct}%</span></div>
      `;

      renderExpectancyCi($('rExpR'), $('rExpCi'), ci);

      const limits = r.fillModel?.knownLimitationsTh || [];
      $('replayLimits').innerHTML = limits.map((t) => `<li>${escHtml(t)}</li>`).join('');
      $('replayLimitsBox').hidden = !limits.length;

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
          ...BKK_CHART_OPTIONS,
          timeScale: { tickMarkFormatter: chartTickFormatter },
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
        showToast('เปิดไม้ฝึก SIM LONG แล้ว (ไม่ใช้เงิน ไม่ส่งออเดอร์)');
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('simShortBtn').addEventListener('click', async () => {
    await withButtonLock($('simShortBtn'), async () => {
      try {
        await api('/api/trading/bot/simulate-signal', { method: 'POST', body: JSON.stringify({ rule: 'TURTLE_H4', side: 'SHORT' }) });
        showToast('เปิดไม้ฝึก SIM SHORT แล้ว (ไม่ใช้เงิน ไม่ส่งออเดอร์)');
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
      desc: `ทิศทาง: ${dirLabel}\nจำนวนเงิน: ฿${fmtNum(amt, 2)}${accountState?.account?.vaultCopy ? `\n${accountState.account.vaultCopy.walletHintTh}` : ''}`,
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
      title: 'ยืนยันเพิ่มยอดในสมุดบัญชีบอท?',
      desc: `ยอดเพิ่ม: ฿${fmtNum(amt, 2)}\n${split ? 'แบ่งครึ่ง 50/50 เข้าตู้เซฟและพอร์ตบอท' : 'เข้าตู้เซฟ 100% (Safe Vault)'}\nเป็นตัวเลขในสมุดบัญชีเท่านั้น ไม่ได้โอนเงินเข้า Binance`,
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
        showToast('เพิ่มยอดในสมุดบัญชีบอทแล้ว (ไม่ได้โอนเงินจริง)');
        await refreshAll();
      } catch (e) { showToast(e.message); }
    });
  });

  $('resetBtn').addEventListener('click', async () => {
    const btn = $('resetBtn');
    const v = String($('resetVault').value);
    const b = String($('resetBot').value);
    const ok = await confirmAction({
      title: 'ยืนยันรีเซ็ตบัญชี Paper ทั้งหมด?',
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
    const turtleOn = $('cfgTurtle').checked;
    const macroOn = $('cfgMacro').checked;

    // List only what actually changes; 🔒 fields are frozen by FORWARD_TEST.md (reviews#73).
    const cur = accountState?.account || {};
    const onOff = (v) => (v ? 'เปิด' : 'ปิด');
    const tfTh = (v) => (v === '1h' ? '⚡ 1 ชม.' : '🛡️ 4 ชม.');
    const mktTh = (v) => (v === 'BINANCE_SPOT' ? 'Spot (ซื้ออย่างเดียว)' : 'Futures (2 ทาง)');
    const changes = [
      { frozen: true, label: 'สูตร Turtle', from: cur.turtleEnabled, to: turtleOn, fmt: onOff },
      { frozen: true, label: 'กรองเทรนด์ใหญ่ D1', from: cur.macroGuardEnabled, to: macroOn, fmt: onOff },
      { frozen: true, label: 'รอบเทรด', from: cur.strategyTimeframe || '4h', to: stf, fmt: tfTh },
      { frozen: true, label: 'ตลาด', from: cur.costModel, to: costModel, fmt: mktTh },
      { frozen: true, label: 'เสี่ยง/ไม้', from: Number(cur.riskPerTradePct), to: riskPct, fmt: (v) => `${v}%` },
      { frozen: false, label: 'แบ่งกำไร', from: cur.skimMode, to: skimMode, fmt: (v) => SKIM_LABELS[v] || v },
      { frozen: false, label: 'ตัดกำไรเข้าเซฟ', from: Number(cur.skimTriggerPct), to: skimPct, fmt: (v) => `${v}%` },
      { frozen: false, label: 'เบรก DD', from: Number(cur.maxDrawdownPct), to: maxDd, fmt: (v) => `${v}%` },
    ].filter((c) => c.from !== c.to);
    const frozenChanged = changes.some((c) => c.frozen);
    const is1h = stf === '1h' && (cur.strategyTimeframe || '4h') !== '1h';

    const warns = [];
    if (frozenChanged) {
      if (lastLiveClosedTrades === null) {
        try {
          const j = await api('/api/trading/journal?mode=live');
          lastLiveClosedTrades = j.forwardTestProgress.liveClosedTrades;
        } catch { /* count stays unknown; the warning still shows */ }
      }
      const soFar = lastLiveClosedTrades === null ? 'ทั้งหมด' : `${lastLiveClosedTrades} ไม้`;
      // updateBotConfig resets nothing (config versioning is reviews#47): do not promise an automatic reset.
      warns.push(`⚠️ การเปลี่ยนค่า 🔒 = เปลี่ยนสูตร ผล forward test ที่สะสมมา ${soFar} จะใช้เทียบไม่ได้ (FORWARD_TEST.md ข้อ 4) · ระบบไม่รีเซ็ตตัวนับให้ ต้องเริ่มนับใหม่เอง`);
    }
    if (is1h) warns.push('⚠️ โหมด 1 ชม. เคยขาดทุนสะสมหนักในผลทดสอบย้อนหลัง ไม่แนะนำสำหรับเงินจริง');

    const ok = await confirmAction({
      title: frozenChanged ? 'คำเตือน: กำลังเปลี่ยนค่าที่ล็อกไว้ 🔒' : 'ยืนยันบันทึกการตั้งค่าบอท?',
      desc: changes.length
        ? changes.map((c) => `• ${c.frozen ? '🔒 ' : ''}${c.label}: ${c.fmt(c.from)} → ${c.fmt(c.to)}`).join('\n')
        : 'ไม่มีค่าที่เปลี่ยน',
      warn: warns.join('\n'),
      tone: frozenChanged || is1h ? 'danger' : 'info',
      confirmText: frozenChanged ? 'เข้าใจแล้ว บันทึก' : 'บันทึกการตั้งค่า',
      countdownSec: frozenChanged ? 3 : is1h ? 2 : 0,
    });
    if (!ok) return;

    await withButtonLock(btn, async () => {
      try {
        await api('/api/trading/bot/config', {
          method: 'PATCH',
          body: JSON.stringify({
            turtleEnabled: turtleOn,
            macroGuardEnabled: macroOn,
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
    // Never default an unknown mode to PAPER: that would hide real-money risk.
    const mode = st.mode || 'UNKNOWN';
    const acct = accountState?.account;
    const modeLabel = acct?.venueMode === mode && acct?.venueLabelTh ? acct.venueLabelTh : mode;
    $('execModeBadge').textContent = `โหมด: ${modeLabel}`;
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
      // Matches the server: every open BTCUSDT order except SLs is cancelled, nothing is sold (reviews#55).
      const ok = await confirmAction({
        title: 'หยุดบอทฉุกเฉิน (Kill Switch)?',
        desc: '• หยุดบอททันที ไม่เปิดไม้ใหม่ (ล็อก Circuit Breaker)\n• ยกเลิกคำสั่งค้างบน Binance ทั้งหมด ยกเว้น Stop-Loss\n• คำสั่ง Stop-Loss ของไม้ที่ถืออยู่ยังอยู่บน Binance',
        warn: 'ไม่ได้ขาย BTC ทิ้ง ถ้าต้องการขายให้กด "ปิดไม้ด้วยมือ" ที่การ์ดไม้',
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
          showToast(r.ok
            ? `🛑 หยุดบอทแล้ว · ยกเลิกคำสั่งค้าง ${r.canceledOrders} รายการ (ยกเว้น Stop-Loss) · SL ยังอยู่`
            : r.openOrdersError
              ? '⚠️ หยุดบอทแล้ว แต่ดึงรายการคำสั่งค้างจาก Binance ไม่ได้ — ไม่รู้ว่ายกเลิกครบไหม เปิด Binance ตรวจทันที'
              : `⚠️ Kill Switch ทำงานไม่ครบ (ยกเลิกไม่สำเร็จ ${r.cancelErrorCount ?? '?'} รายการ) — เปิด Binance ตรวจคำสั่งค้างทันที`);
          await refreshAll();
        } catch (e) { showToast(e.message); }
      });
    });
  }

  // ---------- API Key Modal & Socket.IO ----------
  let apiKeyReturnFocus = null;
  $('apiKeyBtn').addEventListener('click', () => {
    apiKeyReturnFocus = $('apiKeyBtn');
    openApiKeyModal();
  });
  function closeApiKeyModal() {
    $('apiKeyModal').hidden = true;
    if (apiKeyReturnFocus) apiKeyReturnFocus.focus();
    apiKeyReturnFocus = null;
  }
  $('closeApiKeyBtn').addEventListener('click', closeApiKeyModal);
  $('apiKeyModal').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeApiKeyModal();
  });
  $('saveApiKeyBtn').addEventListener('click', async () => {
    sessionStorage.setItem(API_KEY_STORAGE, $('apiKeyInput').value.trim());
    closeApiKeyModal();
    connectSocket();
    await refreshAll();
  });

  function connectSocket() {
    if (socket) socket.disconnect();
    if (!window.io) return;
    socket = window.io({ auth: { apiKey: getApiKey() } });
    socket.on('btc:tick', (t) => {
      socketDown = false;
      renderTick(t);
    });
    socket.on('position:closed', () => void refreshAll());
    socket.on('bot:activity', () => void loadBotStatus());
    // reviews#40: a wrong/missing key is now rejected in the handshake -> connect_error (not a later event)
    socket.on('connect_error', (err) => {
      socketDown = true;
      syncFeedBadge();
      if (err && err.message === 'Invalid or missing API key') { if ($('apiKeyModal').hidden) openApiKeyModal(); }
    });
    socket.on('disconnect', () => {
      socketDown = true;
      syncFeedBadge();
    });
    socket.on('auth:error', () => { if ($('apiKeyModal').hidden) openApiKeyModal(); });
  }

  // reviews#57 / reviews#85: LIVE means a recent price over a working socket. The age comes from the tick's
  // own server time: the 15 s poll returns the last cached tick even when the feed is frozen.
  function syncFeedBadge() {
    const ws = $('wsBadge');
    ws.className = 'status-pill';
    if (socketDown) {
      ws.textContent = '⚠️ หลุดการเชื่อมต่อ';
    } else if (lastTickUpdatedAt === null) {
      return;
    } else if (!(Date.now() + serverClockOffsetMs - lastTickUpdatedAt <= 20_000)) {
      const at = new Date(lastTickUpdatedAt).toLocaleTimeString('th-TH', { hour12: false });
      ws.textContent = `⚠️ ราคาค้าง (อัปเดตล่าสุด ${at})`;
    } else {
      ws.textContent = lastTickHasBook ? '● LIVE' : 'SYNC';
      if (lastTickHasBook) ws.className = 'status-pill live';
    }
  }
  setInterval(syncFeedBadge, 5_000);

  async function refreshAll() {
    const [overview] = await Promise.all([
      api('/api/market/overview'),
      loadAccount(false),
      loadBotStatus(),
      loadExecutionPanel(),
    ]);
    const serverNow = Date.parse(overview?.serverTime);
    if (Number.isFinite(serverNow)) serverClockOffsetMs = serverNow - Date.now();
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
