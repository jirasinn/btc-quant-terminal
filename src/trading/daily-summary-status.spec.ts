import { EventEmitter2 } from '@nestjs/event-emitter';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { DailySummaryBotContext, TradingService } from './trading.service';

// reviews#57: the 21:00 summary must not look normal while the bot is evaluating stale bars.
function makeTrading() {
  const prisma = { position: { count: jest.fn().mockResolvedValue(0) } } as unknown as PrismaService;
  const trading = new TradingService(prisma, {} as MarketService, new EventEmitter2());
  jest.spyOn(trading, 'ensureAccount').mockResolvedValue({
    notifyDailySummary: true,
    circuitBreakerTripped: false,
    botEnabled: true,
    turtleEnabled: true,
    circuitBreakerReason: null,
  } as never);
  jest.spyOn(trading, 'getAccountState').mockResolvedValue({
    account: {
      totalEquityThb: '2000.00',
      currentDrawdownPct: '0.00',
      maxDrawdownPct: '20.00',
      vaultBalanceThb: '1000.00',
      botEquityThb: '1000.00',
      vaultCopy: { labelTh: 'ตู้เซฟ' },
    },
    openPositions: [],
  } as never);
  const dispatch = jest.spyOn(trading, 'dispatchAlert').mockResolvedValue({ ok: true });
  return { trading, dispatch };
}

const STATUS_FIELDS = [
  { name: 'ข้อมูลแท่ง', value: '⚠️ ค้าง 107 ชม. · แท่ง 4 ชม. ล่าสุดปิด 30 พ.ย. 07:30 น.' },
  { name: 'โหมด', value: 'BINANCE_TESTNET · 4h' },
];

function ctx(stale: boolean): DailySummaryBotContext {
  return {
    state: stale ? 'STALE_DATA' : 'WATCHING',
    plainStatusTh: 'status',
    d1RegimeLineTh: 'D1',
    stale,
    fields: STATUS_FIELDS,
  };
}

describe('sendDailySummary status context (reviews#57)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('stale status: the summary title and colour are flagged and the bot status fields are appended (reviews#57)', async () => {
    const { trading, dispatch } = makeTrading();
    await trading.sendDailySummary(false, ctx(true));

    const alert = dispatch.mock.calls[0][1];
    expect(alert.event).toBe('DAILY_SUMMARY');
    expect(alert.title).toMatch(/^⚠️/);
    expect(alert.title).toContain('ค้าง');
    expect(alert.color).toBe('bad');
    expect(alert.fields).toEqual(expect.arrayContaining(STATUS_FIELDS));
  });

  it('fresh status keeps the normal title and still appends the status fields', async () => {
    const { trading, dispatch } = makeTrading();
    await trading.sendDailySummary(false, ctx(false));
    const alert = dispatch.mock.calls[0][1];
    expect(alert.title).not.toMatch(/ค้าง/);
    expect(alert.color).toBe('blue');
    expect(alert.fields).toEqual(expect.arrayContaining(STATUS_FIELDS));
  });

  it('manual send without a bot context (settings button) is not flagged and has no status fields', async () => {
    const { trading, dispatch } = makeTrading();
    await trading.sendDailySummary(true);
    const alert = dispatch.mock.calls[0][1];
    expect(alert.title).not.toMatch(/ค้าง/);
    expect(alert.fields).not.toEqual(expect.arrayContaining([STATUS_FIELDS[0]]));
  });
});
