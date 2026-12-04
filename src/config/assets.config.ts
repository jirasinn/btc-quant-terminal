import { MarketSession } from '@prisma/client';
import Decimal from 'decimal.js';

export interface AssetConfig {
  symbol: string;
  displaySymbol: string;
  nameTh: string;
  nameEn: string;
  provider: 'binance-ws';
  decimals: number;
}

export const ACTIVE_ASSETS: readonly AssetConfig[] = [
  {
    symbol: 'BTCUSDT',
    displaySymbol: 'BTC / USDT',
    nameTh: 'บิตคอยน์ (Bitcoin Spot / Perp Proxy)',
    nameEn: 'Bitcoin (BTC / USDT)',
    provider: 'binance-ws',
    decimals: 2,
  },
] as const;

export const PRIMARY_SYMBOL = 'BTCUSDT';
export const SUPPORTED_INTERVALS = ['15m', '1h', '4h', '1d'] as const;
export type SupportedInterval = (typeof SUPPORTED_INTERVALS)[number];

export const SETUP_TAGS = [
  'Turtle H4 · Donchian 20/10',
  'D1 EMA50 Trend Follow',
  'Breakout Retest',
  'Macro Event / CPI / FOMC',
  'Manual Override',
] as const;

export function calculateBtcThbPrice(btcUsdPrice: string, usdThbRate: string): string {
  const btc = new Decimal(btcUsdPrice);
  const fx = new Decimal(usdThbRate);
  if (btc.lte(0) || fx.lte(0)) return '0';
  return btc.mul(fx).toFixed(0);
}

/**
 * Classifies 24/7 BTC trading liquidity window based on Bangkok time (UTC+7):
 * - ASIA:     07:00 - 13:59 BKK
 * - LONDON:   14:00 - 19:29 BKK (Europe open)
 * - NEW_YORK: 19:30 - 06:59 BKK (US ETF / Wall Street session)
 */
export function classifyBangkokSession(now = new Date()): MarketSession {
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const bkkMinutes = (utcMinutes + 7 * 60) % (24 * 60);

  if (bkkMinutes >= 7 * 60 && bkkMinutes < 14 * 60) {
    return 'ASIA';
  }
  if (bkkMinutes >= 14 * 60 && bkkMinutes < 19 * 60 + 30) {
    return 'LONDON';
  }
  return 'NEW_YORK';
}
