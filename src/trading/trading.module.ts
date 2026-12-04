import { Module } from '@nestjs/common';
import { MarketModule } from '../market/market.module';
import { BotService } from './bot.service';
import { TradingController } from './trading.controller';
import { TradingService } from './trading.service';

@Module({
  imports: [MarketModule],
  controllers: [TradingController],
  providers: [TradingService, BotService],
  exports: [TradingService, BotService],
})
export class TradingModule {}
