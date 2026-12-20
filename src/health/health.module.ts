import { Module } from '@nestjs/common';
import { MarketModule } from '../market/market.module';
import { FreshnessModule } from './freshness.module';
import { HealthController } from './health.controller';

@Module({
  imports: [MarketModule, FreshnessModule],
  controllers: [HealthController],
})
export class HealthModule {}
