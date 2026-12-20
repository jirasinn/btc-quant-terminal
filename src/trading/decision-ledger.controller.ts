import { Controller, Get, Query } from '@nestjs/common';
import { DecisionLedgerService } from './decision-ledger.service';

/** reviews#64: read the per-bar decision ledger. Not @Public: the global API-key guard applies. */
@Controller('trading/bot/decisions')
export class DecisionLedgerController {
  constructor(private readonly ledger: DecisionLedgerService) {}

  /** GET /api/trading/bot/decisions?limit=100 (newest bar first, 1..500) */
  @Get()
  list(@Query('limit') limit?: string) {
    const n = Number.parseInt(limit ?? '', 10);
    return this.ledger.list(Number.isFinite(n) ? n : 100);
  }
}
