import { Module } from '@nestjs/common';
import { MarketModule } from '../market/market.module';
import { BotService } from './bot.service';
import { ExecutionAdapterService } from './execution.adapter';
import { TradingController } from './trading.controller';
import { TradingService } from './trading.service';

@Module({
  imports: [MarketModule],
  controllers: [TradingController],
  providers: [ExecutionAdapterService, TradingService, BotService],
  exports: [ExecutionAdapterService, TradingService, BotService],
})
export class TradingModule {}
