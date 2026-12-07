import { EventEmitter2 } from '@nestjs/event-emitter';
import Decimal from 'decimal.js';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { PERSONAL_ACCOUNT_ID, TradingService } from './trading.service';

const RUN_INTEGRATION =
  process.env.RUN_INTEGRATION_TESTS === 'true' && Boolean(process.env.DATABASE_URL);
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
});
