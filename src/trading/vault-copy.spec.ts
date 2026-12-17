import { getVaultCopy, skimAlertNoteTh } from './owner-copy.util';

/**
 * reviews#72: the vault ("ตู้เซฟ") and the profit skim only move numbers between ledger wallets.
 * On BINANCE_TESTNET / BINANCE_LIVE every baht stays on the same Binance account, so owner copy must
 * say so and point at the manual withdrawal step; only PAPER may keep the simulated wording.
 */
describe('owner-copy.util: vault copy follows the active mode (reviews#72)', () => {
  it.each(['BINANCE_LIVE', 'BINANCE_TESTNET'] as const)(
    'reviews#72: %s vault copy says it is a ledger bucket on the same Binance account',
    (mode) => {
      const c = getVaultCopy(mode);
      expect(c.mode).toBe(mode);
      expect(c.ledgerOnly).toBe(true);
      expect(c.labelTh).toBe('ตู้เซฟในสมุดบัญชี');
      expect(c.badgeTh).toBe('บัญชีภายใน');
      for (const text of [c.noteTh, c.walletHintTh]) {
        expect(text).toContain('สมุดบัญชี');
        expect(text).toContain('Binance');
      }
      expect(c.noteTh).toContain('LIVE-RUNBOOK หัวข้อ 9');
      expect(c.totalLabelTh).toContain('สมุดบัญชี');
    },
  );

  it('reviews#72: LIVE says the bot never withdraws and moving money out is a manual owner step', () => {
    const c = getVaultCopy('BINANCE_LIVE');
    expect(c.noteTh).toContain('บอทไม่ถอนเงินให้');
    expect(c.noteTh).toContain('ถอนออกเอง');
    // Testnet money cannot be withdrawn: tell the owner what LIVE will need, not to withdraw test funds.
    expect(getVaultCopy('BINANCE_TESTNET').noteTh).toContain('เงินทดสอบ');
    expect(getVaultCopy('BINANCE_TESTNET').noteTh).toContain('ตอน LIVE');
  });

  it('reviews#72: PAPER keeps the simulated wording', () => {
    const c = getVaultCopy('PAPER');
    expect(c.ledgerOnly).toBe(false);
    expect(c.labelTh).toBe('ตู้เซฟ');
    expect(c.badgeTh).toBe('บอทไม่ใช้');
    expect(c.noteTh).toContain('จำลอง');
    expect(c.noteTh).not.toContain('Binance');
    expect(c.walletHintTh).toBe('โหมด Paper: เงินทั้งหมดเป็นตัวเลขจำลอง');
  });

  it('reviews#72: an unknown mode never gets the PAPER wording (would understate the risk)', () => {
    for (const mode of [null, undefined, '', 'FUTURES_LIVE']) {
      const c = getVaultCopy(mode);
      expect(c.mode).toBe('UNKNOWN');
      expect(c.ledgerOnly).toBe(true);
      expect(c.noteTh).toContain('Binance');
      expect(c.noteTh).toContain('ถอนออกเอง');
    }
  });

  it('reviews#72: the LINE skim note in exchange modes says the money stays on Binance', () => {
    const live = skimAlertNoteTh('1234.5', 'BINANCE_LIVE');
    expect(live).toBe(
      'ตัดกำไรเข้าตู้เซฟ ฿1,234.50 (ย้ายแค่ในสมุดบัญชี เงินยังอยู่บน Binance · ถ้าจะเก็บจริงต้องถอนออกเอง: LIVE-RUNBOOK หัวข้อ 9)',
    );
    const testnet = skimAlertNoteTh('30', 'BINANCE_TESTNET');
    expect(testnet).toContain('ย้ายแค่ในสมุดบัญชี');
    expect(testnet).toContain('Binance Testnet');
    expect(skimAlertNoteTh('30', 'SOMETHING_ELSE')).toContain('ถอนออกเอง');
  });

  it('reviews#72: the LINE skim note in PAPER stays simulated', () => {
    expect(skimAlertNoteTh('30', 'PAPER')).toBe('ตัดกำไรเข้าตู้เซฟ ฿30.00 (จำลอง)');
  });
});
