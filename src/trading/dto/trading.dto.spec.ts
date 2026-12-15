import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';
import { GLOBAL_VALIDATION_PIPE_OPTIONS } from '../../common/validation.config';
import { KillSwitchDto, TransferWalletDto, UpdateBotConfigDto } from './trading.dto';

/**
 * DTO bounds through the same ValidationPipe options main.ts installs globally. These bounds are the
 * owner's guard rails against a dashboard typo (e.g. 50% risk per trade). reviews#77
 */
const pipe = new ValidationPipe(GLOBAL_VALIDATION_PIPE_OPTIONS);
const bodyOf = (metatype: ArgumentMetadata['metatype']): ArgumentMetadata => ({ type: 'body', metatype });
const validate = (metatype: ArgumentMetadata['metatype'], body: unknown) => pipe.transform(body, bodyOf(metatype));

describe('UpdateBotConfigDto bounds', () => {
  it.each([
    ['riskPerTradePct', 0.25],
    ['riskPerTradePct', 5],
    ['maxDrawdownPct', 3],
    ['maxDrawdownPct', 50],
    ['skimTriggerPct', 1],
    ['skimTriggerPct', 50],
  ])('accepts %s = %d (inclusive bound)', async (field, value) => {
    await expect(validate(UpdateBotConfigDto, { [field]: value })).resolves.toMatchObject({ [field]: value });
  });

  it.each([
    ['riskPerTradePct', 0.2],
    ['riskPerTradePct', 5.01],
    ['riskPerTradePct', 50],
    ['maxDrawdownPct', 2],
    ['maxDrawdownPct', 51],
    ['skimTriggerPct', 0.5],
    ['skimTriggerPct', 51],
    ['riskPerTradePct', '2'],
  ])('rejects %s = %p', async (field, value) => {
    await expect(validate(UpdateBotConfigDto, { [field]: value })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects unknown fields (forbidNonWhitelisted) and unknown enum values', async () => {
    await expect(validate(UpdateBotConfigDto, { riskPerTradePct: 1, leverage: 10 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate(UpdateBotConfigDto, { costModel: 'BINANCE_MARGIN' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate(UpdateBotConfigDto, { strategyTimeframe: '15m' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('pins the global pipe options used by main.ts', () => {
    expect(GLOBAL_VALIDATION_PIPE_OPTIONS).toEqual({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  });
});

describe('money-moving DTOs', () => {
  it('TransferWalletDto accepts a positive 2-dp amount and rejects negative, 3-dp or unknown direction', async () => {
    await expect(validate(TransferWalletDto, { direction: 'BOT_TO_VAULT', amountThb: '100.50' })).resolves.toBeDefined();
    await expect(validate(TransferWalletDto, { direction: 'BOT_TO_VAULT', amountThb: '-1' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate(TransferWalletDto, { direction: 'BOT_TO_VAULT', amountThb: '1.005' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(validate(TransferWalletDto, { direction: 'VAULT_TO_EXCHANGE', amountThb: '1' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('KillSwitchDto caps the reason length', async () => {
    await expect(validate(KillSwitchDto, { reason: 'x'.repeat(200), flatten: true })).resolves.toBeDefined();
    await expect(validate(KillSwitchDto, { reason: 'x'.repeat(201) })).rejects.toBeInstanceOf(BadRequestException);
  });
});
