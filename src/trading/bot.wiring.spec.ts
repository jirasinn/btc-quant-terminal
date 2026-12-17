import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { DeadmanService } from '../common/deadman.service';
import { FreshnessService } from '../health/freshness.service';
import { HealthController } from '../health/health.controller';
import { HealthModule } from '../health/health.module';
import { MarketGateway } from '../market/market.gateway';
import { MarketService } from '../market/market.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { BotService } from './bot.service';
import { DecisionLedgerService } from './decision-ledger.service';
import { ExecutionAdapterService } from './execution.adapter';
import { TradingModule } from './trading.module';

// The bot's freshness / ledger / dead-man collaborators are @Optional(): a wiring mistake would not fail
// boot, it would silently switch reviews#57 / #59 / #64 off. Prove the real Nest graph injects them.

@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: RedisService, useValue: { isReady: () => true } },
  ],
  exports: [PrismaService, RedisService],
})
class FakeInfraModule {}

describe('BotService DI wiring (reviews#57 / #59 / #64)', () => {
  it('constructor param types for freshness, ledger and dead-man are resolvable (no circular-import undefined)', () => {
    const types = Reflect.getMetadata('design:paramtypes', BotService) as unknown[];
    expect(types.slice(6, 9)).toEqual([FreshnessService, DecisionLedgerService, DeadmanService]);
  });

  it('the real module graph injects all three, and the bot publishes to the same FreshnessService health reads', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => ({ DEADMAN_PING_URL: 'https://monitor.invalid/fake-token-for-tests' })],
        }),
        EventEmitterModule.forRoot(),
        FakeInfraModule,
        TradingModule,
        HealthModule,
      ],
    })
      .overrideProvider(MarketService)
      .useValue({})
      .overrideProvider(MarketGateway)
      .useValue({})
      .compile(); // compile only: no lifecycle hooks, so no timers / sockets

    const bot = moduleRef.get(BotService) as unknown as Record<string, unknown>;
    const health = moduleRef.get(HealthController) as unknown as Record<string, unknown>;

    expect(bot.decisions).toBeInstanceOf(DecisionLedgerService);
    expect(bot.deadman).toBeInstanceOf(DeadmanService);
    expect(bot.freshness).toBeInstanceOf(FreshnessService);
    expect(bot.freshness).toBe(health.freshness);
    // Their own optional dependencies too: without them the ledger would label every row PAPER and the
    // dead-man would stay disabled (reviews#85).
    expect((bot.decisions as Record<string, unknown>).execution).toBeInstanceOf(ExecutionAdapterService);
    expect((bot.deadman as DeadmanService).isEnabled()).toBe(true);
    await moduleRef.close();
  });
});
