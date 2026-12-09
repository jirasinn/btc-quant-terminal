import { CostModel, NotifyChannel, Side, SkimMode, StrategyRule } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const SAFE_NOTIFY_URL_REGEX =
  /^https:\/\/.+|^http:\/\/(localhost|127\.0\.0\.1|line-bot)(:\d+)?(\/.*)?$/i;

export class OpenPositionDto {
  @IsEnum(Side)
  side: Side;

  @IsOptional()
  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'riskThb must be a valid positive THB amount' })
  riskThb?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d+(\.\d{1,4})?$/, { message: 'stopLoss must be a valid positive decimal' })
  stopLoss?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d+(\.\d{1,4})?$/, { message: 'takeProfit must be a valid positive decimal' })
  takeProfit?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  setupTag?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  entryNote?: string;
}

export class UpdateBotConfigDto {
  @IsOptional()
  @IsBoolean()
  botEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  turtleEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  macroGuardEnabled?: boolean;

  @IsOptional()
  @IsIn(['1h', '4h'])
  strategyTimeframe?: '1h' | '4h';

  @IsOptional()
  @IsEnum(SkimMode)
  skimMode?: SkimMode;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(50)
  skimTriggerPct?: number;

  @IsOptional()
  @IsNumber()
  @Min(0.25)
  @Max(5)
  riskPerTradePct?: number;

  @IsOptional()
  @IsNumber()
  @Min(3)
  @Max(50)
  maxDrawdownPct?: number;

  @IsOptional()
  @IsEnum(CostModel)
  costModel?: CostModel;

  @IsOptional()
  @IsEnum(NotifyChannel)
  notifyChannel?: NotifyChannel;

  @IsOptional()
  @IsString()
  @Matches(SAFE_NOTIFY_URL_REGEX, {
    message: 'URL ต้องขึ้นต้นด้วย https:// (หรือ http://127.0.0.1 สำหรับ Go LINE Bot ในเครื่อง)',
  })
  notifyWebhookUrl?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  lineUserId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  lineChannelToken?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  notifyApiKey?: string | null;

  @IsOptional()
  @IsBoolean()
  notifyOnOpen?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnTrailLock?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnClose?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyOnCircuitBreaker?: boolean;

  @IsOptional()
  @IsBoolean()
  notifyDailySummary?: boolean;
}

export class TransferWalletDto {
  @IsIn(['VAULT_TO_BOT', 'BOT_TO_VAULT'])
  direction: 'VAULT_TO_BOT' | 'BOT_TO_VAULT';

  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'amountThb must be a positive amount' })
  amountThb: string;
}

export class DepositVaultDto {
  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'amountThb must be a positive amount' })
  amountThb: string;

  @IsOptional()
  @IsBoolean()
  splitHalfToBot?: boolean;
}

export class SimulateSignalDto {
  @IsOptional()
  @IsIn([StrategyRule.TURTLE_H4])
  rule?: 'TURTLE_H4';

  @IsOptional()
  @IsEnum(Side)
  side?: Side;
}

export class SimulateOutcomeDto {
  @IsIn(['TAKE_PROFIT', 'STOP_LOSS', 'TRAILING_EXIT'])
  outcome: 'TAKE_PROFIT' | 'STOP_LOSS' | 'TRAILING_EXIT';
}

export class UpdateReviewDto {
  @IsString()
  @MaxLength(500)
  reviewNote: string;
}

export class ResetAccountDto {
  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/)
  vaultThb: string;

  @IsString()
  @Matches(/^\d+(\.\d{1,2})?$/)
  botThb: string;

  @IsOptional()
  @IsEnum(SkimMode)
  skimMode?: SkimMode;
}

export class TestWebhookDto {
  @IsOptional()
  @IsEnum(NotifyChannel)
  notifyChannel?: NotifyChannel;

  @IsOptional()
  @IsString()
  @Matches(SAFE_NOTIFY_URL_REGEX, {
    message: 'URL ต้องขึ้นต้นด้วย https:// (หรือ http://127.0.0.1 สำหรับ Go LINE Bot ในเครื่อง)',
  })
  notifyWebhookUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  lineUserId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  lineChannelToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  notifyApiKey?: string;
}

export class KillSwitchDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;

  @IsOptional()
  @IsBoolean()
  flatten?: boolean;
}

export class ResetCircuitBreakerDto {
  @IsOptional()
  @IsBoolean()
  enableBot?: boolean;
}
