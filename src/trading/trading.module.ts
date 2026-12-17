import { Module } from '@nestjs/common';
import { DeadmanService } from '../common/deadman.service';
import { FreshnessModule } from '../health/freshness.module';
import { MarketModule } from '../market/market.module';
import { BotService } from './bot.service';
import { DecisionLedgerController } from './decision-ledger.controller';
import { DecisionLedgerService } from './decision-ledger.service';
import { ExecutionAdapterService } from './execution.adapter';
import { TradingController } from './trading.controller';
import { TradingService } from './trading.service';

@Module({
  imports: [MarketModule, FreshnessModule],
  controllers: [TradingController, DecisionLedgerController],
  providers: [ExecutionAdapterService, TradingService, BotService, DecisionLedgerService, DeadmanService],
  exports: [ExecutionAdapterService, TradingService, BotService],
})
export class TradingModule {}
