import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { BotService } from './bot.service';
import { ExecutionAdapterService } from './execution.adapter';
import {
  DepositVaultDto,
  KillSwitchDto,
  OpenPositionDto,
  ResetAccountDto,
  ResetCircuitBreakerDto,
  SimulateOutcomeDto,
  SimulateSignalDto,
  TestWebhookDto,
  TransferWalletDto,
  UpdateBotConfigDto,
  UpdateReviewDto,
} from './dto/trading.dto';
import { TradingService } from './trading.service';

@Controller('trading')
export class TradingController {
  constructor(
    private readonly trading: TradingService,
    private readonly bot: BotService,
    private readonly execution: ExecutionAdapterService,
  ) {}

  @Get('execution/status')
  getExecutionStatus() {
    return this.execution.getStatus();
  }

  @Get('execution/balance')
  getExecutionBalance() {
    return this.execution.getExchangeBalances();
  }

  @Get('execution/open-orders')
  getExecutionOpenOrders() {
    return this.execution.getOpenOrders();
  }

  @Post('execution/reconcile')
  reconcileExecution() {
    return this.trading.reconcileExchangeState();
  }

  @Post('execution/recover')
  recoverExecution() {
    return this.trading.recoverExecution();
  }

  @Post('execution/kill-switch')
  triggerKillSwitch(@Body() dto?: KillSwitchDto) {
    return this.trading.emergencyKillSwitch(dto);
  }

  @Post('execution/reset-circuit-breaker')
  resetCircuitBreaker(@Body() dto?: ResetCircuitBreakerDto) {
    return this.trading.resetCircuitBreaker(dto);
  }

  @Get('account')
  getAccount() {
    return this.trading.getAccountState();
  }

  @Get('bot/status')
  getBotStatus() {
    return this.bot.getBotStatus();
  }

  @Patch('bot/config')
  async updateBotConfig(@Body() dto: UpdateBotConfigDto) {
    const res = await this.trading.updateBotConfig(dto);
    if (dto.strategyTimeframe !== undefined || dto.macroGuardEnabled !== undefined) {
      await this.bot.refreshAndEvaluate();
    }
    return res;
  }

  @Post('bot/simulate-signal')
  simulateSignal(@Body() dto: SimulateSignalDto) {
    return this.bot.simulateSignal(dto);
  }

  @Post('wallet/transfer')
  transferWallet(@Body() dto: TransferWalletDto) {
    return this.trading.transferWallet(dto);
  }

  @Post('wallet/deposit')
  depositFunds(@Body() dto: DepositVaultDto) {
    return this.trading.depositFunds(dto);
  }

  @Post('positions')
  openPosition(@Body() dto: OpenPositionDto) {
    return this.trading.openPosition(dto);
  }

  @Post('positions/clear-simulated')
  clearSimulated() {
    return this.trading.clearSimulatedTrades();
  }

  @Post('positions/:id/close')
  closePosition(@Param('id') id: string) {
    return this.trading.closePosition(id, 'MANUAL');
  }

  @Post('positions/:id/simulate-outcome')
  simulateOutcome(@Param('id') id: string, @Body() dto: SimulateOutcomeDto) {
    return this.trading.simulatePositionOutcome(id, dto.outcome);
  }

  @Patch('positions/:id/review')
  updateReview(@Param('id') id: string, @Body() dto: UpdateReviewDto) {
    return this.trading.updateReviewNote(id, dto.reviewNote);
  }

  @Get('journal')
  getJournal(@Query('mode') mode?: string) {
    const safeMode = mode === 'live' || mode === 'sim' ? mode : 'all';
    return this.trading.getJournalAndAnalytics(safeMode);
  }

  @Post('settings/test-webhook')
  testWebhook(@Body() dto: TestWebhookDto) {
    return this.trading.testWebhook(dto);
  }

  @Post('settings/send-daily-summary')
  sendDailySummary() {
    return this.trading.sendDailySummary(true);
  }

  @Post('replay')
  runReplay(@Query('days') days?: string) {
    const num = Number(days);
    const safeDays = Number.isFinite(num) && num >= 30 && num <= 365 ? num : 180;
    return this.bot.runHistoricalReplay(safeDays);
  }

  @Post('account/reset')
  resetAccount(@Body() dto: ResetAccountDto) {
    return this.trading.resetAccount(dto);
  }
}
