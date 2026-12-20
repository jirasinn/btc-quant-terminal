import { ConflictException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { DecisionInput, DecisionLedgerService } from './decision-ledger.service';
import { buildDeterministicClientOrderId, ExecutionAdapterService } from './execution.adapter';
import { PERSONAL_ACCOUNT_ID, TradingService } from './trading.service';

const RUN_INTEGRATION =
  process.env.RUN_INTEGRATION_TESTS === 'true' && Boolean(process.env.DATABASE_URL);
// In CI a missing DB must fail loudly: a silently skipped suite makes every DB/trigger guard vacuous.
if (process.env.CI === 'true' && !RUN_INTEGRATION) {
  throw new Error(
    'Integration suite would be skipped in CI: set RUN_INTEGRATION_TESTS=true and DATABASE_URL.',
  );
}
const describeIfDb = RUN_INTEGRATION ? describe : describe.skip;

describeIfDb('BTC TradingService Integration (Real PostgreSQL 16 + Triggers)', () => {
  let prisma: PrismaService;
  let trading: TradingService;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    const mockMarket = {
      getLatest: () => ({
        symbol: 'BTCUSDT',
        price: '90000.00',
        bestBid: '89999.00',
        bestAsk: '90001.00',
        spreadUsd: '2.00',
        spreadBps: '0.22',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: () => '34.00',
      isFxStale: () => false,
      isConnected: () => true,
    } as unknown as MarketService;

    trading = new TradingService(prisma, mockMarket, new EventEmitter2());
    await trading.ensureAccount();
  }, 15_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.exchangeOrder.deleteMany({});
    await prisma.position.deleteMany({ where: { accountId: PERSONAL_ACCOUNT_ID } });
    await trading.resetAccount({ vaultThb: '1000', botThb: '10000', skimMode: 'HYBRID_50_50' });
  });

  it('prevents double-payout on concurrent closePosition calls via PostgreSQL FOR UPDATE', async () => {
    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      setupTag: 'Test Race',
      entryNote: 'Race test',
    });
    expect(pos).not.toBeNull();

    const results = await Promise.all([
      trading.closePosition(pos!.id, 'TRAILING_EXIT', '93000'),
      trading.closePosition(pos!.id, 'TRAILING_EXIT', '93000'),
      trading.closePosition(pos!.id, 'MANUAL', '93000'),
    ]);

    const nonNull = results.filter(Boolean);
    expect(nonNull).toHaveLength(1);

    const sumRow = await prisma.ledgerEntry.aggregate({
      where: { accountId: PERSONAL_ACCOUNT_ID },
      _sum: { amountThb: true },
    });
    expect(new Decimal(sumRow._sum.amountThb?.toString() ?? '0').toFixed(4)).toBe('0.0000');
  });

  it('bot_decisions: the first real decision wins, and only a STALE_DATA placeholder is replaced (reviews#85)', async () => {
    await prisma.botDecision.deleteMany({});
    const ledger = new DecisionLedgerService(prisma, { getMode: () => 'BINANCE_TESTNET' } as unknown as ExecutionAdapterService);
    const barTimeSec = Math.floor(Date.now() / 1000 / 14_400) * 14_400 - 14_400;
    const row = (over: Partial<DecisionInput>): DecisionInput => ({
      timeframe: '4h',
      barTimeSec,
      macroRegime: 'BULL',
      macroGuardEnabled: true,
      signal: 'LONG',
      outcome: 'SKIPPED',
      reason: 'STALE_DATA',
      closePrice: 91_200.12,
      attempts: 1,
      ...over,
    });

    expect(await ledger.record(row({ signal: null, closePrice: null }))).toBe(true);
    expect(await ledger.record(row({ outcome: 'ENTERED', reason: 'ENTERED', positionId: 'pos-1' }))).toBe(true);
    expect(await ledger.record(row({ reason: 'REDIS_ERROR' }))).toBe(true); // a real duplicate, e.g. after a restart
    expect(await ledger.record(row({ signal: null, closePrice: null }))).toBe(true);
    expect(await ledger.record(row({ timeframe: '1h', reason: 'IOC_EXPIRED' }))).toBe(true); // another key

    const rows = await prisma.botDecision.findMany({ where: { barTime: new Date(barTimeSec * 1000) }, orderBy: { timeframe: 'desc' } });
    expect(rows.map((r) => [r.venue, r.timeframe, r.outcome, r.reason, r.positionId])).toEqual([
      ['BINANCE_TESTNET', '4h', 'ENTERED', 'ENTERED', 'pos-1'],
      ['BINANCE_TESTNET', '1h', 'SKIPPED', 'IOC_EXPIRED', null],
    ]);
    expect(rows[0].closePrice?.toFixed(2)).toBe('91200.12');
    await prisma.botDecision.deleteMany({});
  });

  it('isolates SIM positions completely from real balances and ledger', async () => {
    const before = await trading.getAccountState();
    const ledgerBefore = await prisma.ledgerEntry.count();

    const sim = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      isSimulated: true,
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      setupTag: 'SIM Test',
      entryNote: 'SIM test',
    });
    await trading.simulatePositionOutcome(sim!.id, 'TRAILING_EXIT');

    const after = await trading.getAccountState();
    const ledgerAfter = await prisma.ledgerEntry.count();
    const openSimShadows = await prisma.shadowTrade.count({
      where: { isSimulated: true, status: 'OPEN' },
    });

    expect(after.account.botEquityThb).toBe(before.account.botEquityThb);
    expect(after.account.vaultBalanceThb).toBe(before.account.vaultBalanceThb);
    expect(ledgerAfter).toBe(ledgerBefore);
    expect(openSimShadows).toBe(0);
  });

  it('does not create fake Drawdown when Profit Skim moves gains to Safe Vault', async () => {
    // Open a +7R winning trade (risk ฿300 -> +฿2,100 -> crosses +5% skim threshold of ฿10,500)
    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1000,
      explicitRiskThb: '300',
      setupTag: 'Skim DD Test',
      entryNote: 'Verify skim does not cause fake drawdown',
    });
    expect(pos).not.toBeNull();
    // Move price +$7000 (+7R ~ +฿1,900 net on 0.008 BTC -> > +5% skim trigger -> skims to Safe Vault)
    await trading.closePosition(pos!.id, 'TRAILING_EXIT', '97000');

    const state = await trading.getAccountState();
    expect(Number(state.account.vaultBalanceThb)).toBeGreaterThan(1000);
    // Because peak was adjusted for the skimmed transfer, Drawdown MUST remain 0.00%
    expect(state.account.currentDrawdownPct).toBe('0.00');
  });

  it('enforces PostgreSQL ledger triggers (rejects unbalanced journal & UPDATE)', async () => {
    await expect(
      prisma.$executeRaw`
        INSERT INTO ledger_entries (id, journal_id, account_id, wallet, type, amount_thb, memo)
        VALUES ('bad-id-1', 'unbalanced-journal-1', 'personal', 'BOT_FREE', 'DEPOSIT', 100.0000, 'rogue insert')
      `,
    ).rejects.toThrow(/Unbalanced ledger journal/);

    const existing = await prisma.ledgerEntry.findFirstOrThrow();
    await expect(
      prisma.$executeRaw`UPDATE ledger_entries SET amount_thb = 999 WHERE id = ${existing.id}`,
    ).rejects.toThrow(/append-only/);
  });

  it('rejects DELETE / TRUNCATE on ledger_entries except inside resetAccount (#71)', async () => {
    const existing = await prisma.ledgerEntry.findFirstOrThrow();
    await expect(prisma.$executeRaw`DELETE FROM ledger_entries WHERE id = ${existing.id}`).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRaw`TRUNCATE ledger_entries`).rejects.toThrow(/append-only/);
    await expect(prisma.ledgerEntry.deleteMany({})).rejects.toThrow(/append-only/);

    // resetAccount opts in for its own transaction only; the setting does not leak afterwards.
    await trading.resetAccount({ vaultThb: '1000', botThb: '10000', skimMode: 'HYBRID_50_50' });
    expect(await prisma.ledgerEntry.count()).toBeGreaterThan(0);
    const after = await prisma.ledgerEntry.findFirstOrThrow();
    await expect(prisma.$executeRaw`DELETE FROM ledger_entries WHERE id = ${after.id}`).rejects.toThrow(/append-only/);
  });

  it('writes position_stop_events atomically on open & ratchet, and keeps runtime_state watermark monotonic', async () => {
    await prisma.runtimeState.deleteMany();

    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      setupTag: 'StopEvent Integration',
      entryNote: 'Verify stop event tx',
    });
    expect(pos).not.toBeNull();

    const initialEvents = await prisma.positionStopEvent.findMany({
      where: { positionId: pos!.id },
      orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
    });
    expect(initialEvents).toHaveLength(1);
    expect(new Decimal(initialEvents[0].stopLoss.toString()).toFixed(2)).toBe('88500.00');
    expect(initialEvents[0].stopClientOrderId).toBe(
      buildDeterministicClientOrderId('sl', pos!.id, 'SELL'),
    );

    const updated = await trading.ratchetTrailingStops(95000.0, 89200.5);
    expect(updated).toBe(1);

    const afterEvents = await prisma.positionStopEvent.findMany({
      where: { positionId: pos!.id },
      orderBy: [{ effectiveFrom: 'asc' }, { createdAt: 'asc' }],
    });
    expect(afterEvents).toHaveLength(2);
    expect(new Decimal(afterEvents[1].stopLoss.toString()).toFixed(2)).toBe('89200.50');
    expect(afterEvents[1].stopClientOrderId).toBe(
      buildDeterministicClientOrderId('tsl', `${pos!.id.slice(-10)}_89201`, 'SELL'),
    );

    const writer = trading as unknown as { writeWatermark(at: Date): Promise<void> };
    const t2 = new Date('2026-12-08T12:05:00.000Z');
    const t1 = new Date('2026-12-08T12:00:00.000Z');
    await writer.writeWatermark(t2);
    const rowAfterT2 = await prisma.runtimeState.findUnique({
      where: { key: 'last_processed_tick_at' },
    });
    expect(rowAfterT2?.at.toISOString()).toBe(t2.toISOString());

    await writer.writeWatermark(t1);
    const rowAfterT1 = await prisma.runtimeState.findUnique({
      where: { key: 'last_processed_tick_at' },
    });
    expect(rowAfterT1?.at.toISOString()).toBe(t2.toISOString());
  });

  it('migration seed SQL produces exact sl_ and tsl_ clientOrderIds matching TypeScript builder', async () => {
    const posTrailed = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      setupTag: 'Seed Trailed',
      entryNote: 'Pre-migration trailed position',
    });
    const posUntrailed = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      setupTag: 'Seed Untrailed',
      entryNote: 'Pre-migration untrailed position',
    });
    expect(posTrailed).not.toBeNull();
    expect(posUntrailed).not.toBeNull();

    await prisma.position.update({
      where: { id: posTrailed!.id },
      data: { stopLoss: '95000.50' },
    });

    await prisma.positionStopEvent.deleteMany();
    await prisma.runtimeState.deleteMany();

    await prisma.$executeRawUnsafe(`
      INSERT INTO "position_stop_events" ("id", "position_id", "stop_loss", "stop_client_order_id", "effective_from", "created_at")
      SELECT
          gen_random_uuid()::text,
          p."id",
          p."stop_loss",
          LEFT('sl_' || LEFT(regexp_replace(p."id", '[^a-zA-Z0-9_-]', '', 'g'), 24) || '_S', 36),
          NOW(),
          NOW()
      FROM "positions" p
      WHERE p."status" = 'OPEN' AND p."stop_loss" IS NOT NULL;
    `);

    await prisma.$executeRawUnsafe(`
      INSERT INTO "position_stop_events" ("id", "position_id", "stop_loss", "stop_client_order_id", "effective_from", "created_at")
      SELECT
          gen_random_uuid()::text,
          p."id",
          p."stop_loss",
          LEFT(
              'tsl_' ||
              LEFT(
                  RIGHT(regexp_replace(p."id", '[^a-zA-Z0-9_-]', '', 'g'), 10) || '_' ||
                  ROUND(p."stop_loss")::bigint::text,
                  24
              ) || '_S',
              36
          ),
          NOW(),
          NOW()
      FROM "positions" p
      WHERE p."status" = 'OPEN'
        AND p."stop_loss" IS NOT NULL
        AND p."initial_stop_loss" IS NOT NULL
        AND p."stop_loss" IS DISTINCT FROM p."initial_stop_loss";
    `);

    await prisma.$executeRawUnsafe(`
      INSERT INTO "runtime_state" ("key", "at", "updated_at")
      VALUES ('last_processed_tick_at', NOW(), NOW())
      ON CONFLICT ("key") DO NOTHING;
    `);

    const trailedEvents = await prisma.positionStopEvent.findMany({
      where: { positionId: posTrailed!.id },
    });
    const trailedIds = trailedEvents.map((e) => e.stopClientOrderId).sort();
    const expectedTrailedIds = [
      buildDeterministicClientOrderId('sl', posTrailed!.id, 'SELL'),
      buildDeterministicClientOrderId(
        'tsl',
        `${posTrailed!.id.slice(-10)}_${new Decimal('95000.50').toFixed(0)}`,
        'SELL',
      ),
    ].sort();
    expect(trailedIds).toEqual(expectedTrailedIds);

    const untrailedEvents = await prisma.positionStopEvent.findMany({
      where: { positionId: posUntrailed!.id },
    });
    expect(untrailedEvents).toHaveLength(1);
    expect(untrailedEvents[0].stopClientOrderId).toBe(
      buildDeterministicClientOrderId('sl', posUntrailed!.id, 'SELL'),
    );

    const wm = await prisma.runtimeState.findUnique({
      where: { key: 'last_processed_tick_at' },
    });
    expect(wm?.at).toBeInstanceOf(Date);
  });

  it('claims OPEN -> CLOSING atomically in exchange mode so concurrent closePosition calls send only 1 SELL', async () => {
    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      setupTag: 'P0-6 Exchange Race',
      entryNote: 'Real PG16 claim-then-act race',
    });
    expect(pos).not.toBeNull();
    const qtyStr = new Decimal(pos!.quantity.toString()).toFixed(5);

    const mockMarket = {
      getLatest: () => ({
        symbol: 'BTCUSDT',
        price: '93000.00',
        bestBid: '93000.00',
        bestAsk: '93001.00',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: () => '34.00',
    } as unknown as MarketService;

    let slQ = 0;
    const exAdapter = {
      isExchangeMode: () => true,
      getMode: () => 'BINANCE_TESTNET',
      queryOrderByClientId: jest.fn().mockImplementation(async () => ({
        kind: 'found',
        order: {
          symbol: 'BTCUSDT',
          orderId: 901,
          clientOrderId: buildDeterministicClientOrderId('sl', pos!.id, 'SELL'),
          origQty: qtyStr,
          executedQty: '0',
          status: ++slQ === 1 ? 'NEW' : 'CANCELED',
        },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn(async () => {
        await new Promise((r) => setTimeout(r, 50));
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '902',
          clientOrderId: buildDeterministicClientOrderId('cls', pos!.id, 'SELL'),
          status: 'FILLED',
          executedQtyBtc: qtyStr,
          netReceivedQtyBtc: qtyStr,
          avgFillPriceUsd: '93000.00',
          commissionUsd: '0.10',
          signalPriceUsd: '93000.00',
          slippageBps: '0.00',
          latencyMs: 50,
          rawFillsCount: 1,
          executedAt: new Date().toISOString(),
        };
      }),
    } as unknown as ExecutionAdapterService;

    const exTrading = new TradingService(prisma, mockMarket, new EventEmitter2(), exAdapter);
    await prisma.position.update({ where: { id: pos!.id }, data: { venue: 'BINANCE_TESTNET' } });
    const settled = await Promise.allSettled([
      exTrading.closePosition(pos!.id, 'MANUAL'),
      exTrading.closePosition(pos!.id, 'MANUAL'),
      exTrading.closePosition(pos!.id, 'TRAILING_EXIT'),
    ]);
    exTrading.onModuleDestroy();

    const closedResults = settled
      .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<TradingService['closePosition']>>> => r.status === 'fulfilled')
      .map((r) => r.value)
      .filter(Boolean);
    expect(closedResults).toHaveLength(1);
    expect(exAdapter.executeSpotOrder).toHaveBeenCalledTimes(1);

    const dbPos = await prisma.position.findUniqueOrThrow({ where: { id: pos!.id } });
    expect(dbPos.status).toBe('CLOSED');

    const sumRow = await prisma.ledgerEntry.aggregate({
      where: { accountId: PERSONAL_ACCOUNT_ID },
      _sum: { amountThb: true },
    });
    expect(new Decimal(sumRow._sum.amountThb?.toString() ?? '0').toFixed(4)).toBe('0.0000');
  });

  it('books partial exchange close accurately in PG16, reduces quantity & margin, restores rsl_ stop event, and keeps ledger sum 0', async () => {
    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      explicitRiskThb: '100',
      setupTag: 'P0-2 Partial Close',
      entryNote: 'Real PG16 partial close + SL restore',
    });
    expect(pos).not.toBeNull();
    const origQty = new Decimal(pos!.quantity.toString());
    const partialQty = origQty.mul('0.4').toDecimalPlaces(5, Decimal.ROUND_DOWN);
    const remQty = origQty.minus(partialQty).toDecimalPlaces(5, Decimal.ROUND_DOWN);

    const mockMarket = {
      getLatest: () => ({
        symbol: 'BTCUSDT',
        price: '93000.00',
        bestBid: '93000.00',
        bestAsk: '93001.00',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: () => '34.00',
    } as unknown as MarketService;

    let slQ8 = 0;
    const exAdapter = {
      isExchangeMode: () => true,
      getMode: () => 'BINANCE_TESTNET',
      queryOrderByClientId: jest.fn().mockImplementation(async () => ({
        kind: 'found',
        order: {
          symbol: 'BTCUSDT',
          orderId: 911,
          clientOrderId: buildDeterministicClientOrderId('sl', pos!.id, 'SELL'),
          origQty: origQty.toFixed(5),
          executedQty: '0',
          status: ++slQ8 === 1 ? 'NEW' : 'CANCELED',
        },
      })),
      cancelOrderByClientId: jest.fn().mockResolvedValue({ canceled: true }),
      executeSpotOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '912',
        clientOrderId: buildDeterministicClientOrderId('cls', pos!.id, 'SELL'),
        status: 'PARTIALLY_FILLED',
        executedQtyBtc: partialQty.toFixed(5),
        netReceivedQtyBtc: partialQty.toFixed(5),
        avgFillPriceUsd: '93000.00',
        commissionUsd: '0.05',
        signalPriceUsd: '93000.00',
        slippageBps: '0.00',
        latencyMs: 20,
        rawFillsCount: 1,
        executedAt: new Date().toISOString(),
      }),
      placeSpotStopLossOrder: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        exchangeOrderId: '913',
        clientOrderId: buildDeterministicClientOrderId('rsl', `${pos!.id.slice(-10)}_${remQty.mul(100000).toFixed(0)}`, 'SELL'),
        stopPriceUsd: '88500.00',
        limitPriceUsd: '88057.50',
        status: 'NEW',
      }),
    } as unknown as ExecutionAdapterService;

    const exTrading = new TradingService(prisma, mockMarket, new EventEmitter2(), exAdapter);
    await prisma.position.update({ where: { id: pos!.id }, data: { venue: 'BINANCE_TESTNET' } });
    await expect(exTrading.closePosition(pos!.id, 'MANUAL')).rejects.toThrow(ConflictException);
    exTrading.onModuleDestroy();

    const dbPos = await prisma.position.findUniqueOrThrow({ where: { id: pos!.id } });
    expect(dbPos.status).toBe('OPEN');
    expect(new Decimal(dbPos.quantity.toString()).toFixed(5)).toBe(remQty.toFixed(5));

    const rslEvents = await prisma.positionStopEvent.findMany({
      where: { positionId: pos!.id, stopClientOrderId: { startsWith: 'rsl_' } },
    });
    expect(rslEvents).toHaveLength(1);

    const acc = await prisma.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
    expect(acc.circuitBreakerTripped).toBe(true);
    expect(acc.botEnabled).toBe(false);

    const sumRow = await prisma.ledgerEntry.aggregate({
      where: { accountId: PERSONAL_ACCOUNT_ID },
      _sum: { amountThb: true },
    });
    expect(new Decimal(sumRow._sum.amountThb?.toString() ?? '0').toFixed(4)).toBe('0.0000');
  });

  it('persists exchange_orders intent + bookedQty, auto-resolves stuck CLOSING in PG16, and keeps ledger sum 0', async () => {
    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      explicitRiskThb: '100',
      setupTag: 'PG16 CLOSING Resolver',
      entryNote: 'Real PG16 exchange_orders + resolver',
    });
    expect(pos).not.toBeNull();
    const qtyStr = new Decimal(pos!.quantity.toString()).toFixed(5);
    await prisma.position.update({ where: { id: pos!.id }, data: { venue: 'BINANCE_TESTNET', status: 'CLOSING' } });
    const exitIntent = await prisma.exchangeOrder.create({
      data: {
        positionId: pos!.id,
        venue: 'BINANCE_TESTNET',
        symbol: 'BTCUSDT',
        role: 'EXIT_SELL',
        side: 'SELL',
        clientOrderId: `cls_pg16_${pos!.id.slice(-8)}_S`,
        status: 'UNKNOWN',
        origQty: new Decimal(qtyStr),
      },
    });

    const mockMarket = {
      getLatest: () => ({
        symbol: 'BTCUSDT',
        price: '93000.00',
        bestBid: '93000.00',
        bestAsk: '93001.00',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: () => '34.00',
    } as unknown as MarketService;

    const exAdapter = {
      isExchangeMode: () => true,
      getMode: () => 'BINANCE_TESTNET',
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => {
        if (cid === exitIntent.clientOrderId) {
          return {
            kind: 'found',
            order: {
              symbol: 'BTCUSDT',
              orderId: 9901,
              clientOrderId: cid,
              status: 'FILLED',
              origQty: qtyStr,
              executedQty: qtyStr,
              cummulativeQuoteQty: new Decimal(qtyStr).mul('93000').toFixed(2),
            },
          };
        }
        return { kind: 'not_found' };
      }),
      getExchangeBalances: jest.fn().mockResolvedValue({
        mode: 'BINANCE_TESTNET',
        balances: [{ asset: 'BTC', free: '0', locked: '0' }, { asset: 'USDT', free: '9000', locked: '0' }],
      }),
      getOpenOrders: jest.fn().mockResolvedValue([]),
      setLastReconciliation: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const exTrading = new TradingService(prisma, mockMarket, new EventEmitter2(), exAdapter);
    const closedCount = await exTrading.reconcileMissedStops();
    expect(closedCount).toBe(1);

    const dbPos = await prisma.position.findUniqueOrThrow({ where: { id: pos!.id } });
    expect(dbPos.status).toBe('CLOSED');
    const dbEo = await prisma.exchangeOrder.findUniqueOrThrow({ where: { id: exitIntent.id } });
    expect(dbEo.status).toBe('FILLED');
    expect(new Decimal(dbEo.bookedQty.toString()).toFixed(5)).toBe(qtyStr);

    const sumRow = await prisma.ledgerEntry.aggregate({
      where: { accountId: PERSONAL_ACCOUNT_ID },
      _sum: { amountThb: true },
    });
    expect(new Decimal(sumRow._sum.amountThb?.toString() ?? '0').toFixed(4)).toBe('0.0000');
    exTrading.onModuleDestroy();
  });

  it('enforces positions.venue isolation on real PG16 (boot guard + cross-venue close refusal)', async () => {
    const paperPos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '90000',
      slDistanceUsd: 1500,
      explicitRiskThb: '100',
      setupTag: 'PG16 Venue Isolation',
      entryNote: 'PAPER position blocks BINANCE_TESTNET boot/close',
    });
    expect(paperPos).not.toBeNull();
    expect(paperPos!.venue).toBe('PAPER');

    const mockMarket = {
      getLatest: () => ({
        symbol: 'BTCUSDT',
        price: '91000.00',
        bestBid: '91000.00',
        bestAsk: '91001.00',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: () => '34.00',
    } as unknown as MarketService;

    const exAdapter = {
      isExchangeMode: () => true,
      getMode: () => 'BINANCE_TESTNET',
      queryOrderByClientId: jest.fn(),
      executeSpotOrder: jest.fn(),
    } as unknown as ExecutionAdapterService;

    const exTrading = new TradingService(prisma, mockMarket, new EventEmitter2(), exAdapter);
    jest.spyOn(exTrading, 'dispatchAlert').mockResolvedValue({ ok: true });

    await expect(exTrading.onModuleInit()).resolves.toBeUndefined();
    const acc = await prisma.paperAccount.findUniqueOrThrow({ where: { id: PERSONAL_ACCOUNT_ID } });
    expect(acc.circuitBreakerTripped).toBe(true);

    await expect(exTrading.closePosition(paperPos!.id, 'MANUAL')).rejects.toThrow(ConflictException);
    expect(exAdapter.queryOrderByClientId).not.toHaveBeenCalled();
    expect(exAdapter.executeSpotOrder).not.toHaveBeenCalled();
    exTrading.onModuleDestroy();
  });

  it('enforces exchange-first ratchetTrailingStops on real PG16 (failed SL preserves old stopLoss; succeeded SL updates DB + exchange_orders)', async () => {
    const pos = await trading.openBotPosition({
      rule: 'TURTLE_H4',
      side: 'LONG',
      entryPrice: '92000',
      slDistanceUsd: 2000,
      explicitRiskThb: '100',
      setupTag: 'PG16 Exchange-First Ratchet',
      entryNote: 'Ratchet confirms exchange SL before DB write',
    });
    expect(pos).not.toBeNull();
    await prisma.position.update({ where: { id: pos!.id }, data: { venue: 'BINANCE_TESTNET' } });

    const mockMarket = {
      getLatest: () => ({
        symbol: 'BTCUSDT',
        price: '95000.00',
        bestBid: '95000.00',
        bestAsk: '95001.00',
        hasBook: true,
        usdThb: '34.00',
        updatedAt: new Date().toISOString(),
      }),
      getUsdThb: () => '34.00',
    } as unknown as MarketService;

    let failNewSl = true;
    let canceled = false;
    const exAdapter = {
      isExchangeMode: () => true,
      getMode: () => 'BINANCE_TESTNET',
      queryOrderByClientId: jest.fn(async (_s: string, cid: string) => ({
        kind: 'found',
        order: { symbol: 'BTCUSDT', orderId: 9801, clientOrderId: cid, origQty: new Decimal(pos!.quantity.toString()).toFixed(5), executedQty: '0', status: canceled ? 'CANCELED' : 'NEW' },
      })),
      cancelOrderByClientId: jest.fn(async () => {
        canceled = true;
        return { canceled: true };
      }),
      placeSpotStopLossOrder: jest.fn(async (req: any) => {
        if (failNewSl) {
          throw new Error('Binance 503');
        }
        return {
          mode: 'BINANCE_TESTNET',
          exchangeOrderId: '9802',
          clientOrderId: req.clientOrderId,
          stopPriceUsd: req.stopPriceUsd,
          limitPriceUsd: '93032.50',
          status: 'NEW',
        };
      }),
    } as unknown as ExecutionAdapterService;

    const exTrading = new TradingService(prisma, mockMarket, new EventEmitter2(), exAdapter);
    jest.spyOn(exTrading, 'dispatchAlert').mockResolvedValue({ ok: true });

    const countFail = await exTrading.ratchetTrailingStops(96000, 93500);
    expect(countFail).toBe(0);
    const afterFail = await prisma.position.findUniqueOrThrow({ where: { id: pos!.id } });
    expect(new Decimal(afterFail.stopLoss!.toString()).toFixed(2)).toBe('90000.00');

    failNewSl = false;
    canceled = false;
    const countOk = await exTrading.ratchetTrailingStops(96000, 93500);
    expect(countOk).toBe(1);
    const afterOk = await prisma.position.findUniqueOrThrow({ where: { id: pos!.id } });
    expect(new Decimal(afterOk.stopLoss!.toString()).toFixed(2)).toBe('93500.00');
    const tslRows = await prisma.exchangeOrder.findMany({
      where: { positionId: pos!.id, role: 'TRAILING_SL', status: 'NEW' },
    });
    expect(tslRows).toHaveLength(1);
    expect(tslRows[0].status).toBe('NEW');
    exTrading.onModuleDestroy();
  });
});
