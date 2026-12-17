import { Module } from '@nestjs/common';
import { FreshnessService } from './freshness.service';

/** Imported by TradingModule (bot publishes) and HealthModule (health reads): one shared instance. */
@Module({
  providers: [FreshnessService],
  exports: [FreshnessService],
})
export class FreshnessModule {}
