import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AddressInfo } from 'net';
import WebSocket from 'ws';
import { MarketGateway } from './market.gateway';
import { MarketService } from './market.service';

const KEY = 'gateway-test-key-0123456789abcdef';

/**
 * Minimal socket.io v4 client over a raw WebSocket (socket.io-client is not a dependency):
 * engine.io OPEN ("0{...}") -> send socket.io CONNECT ("40{auth}") -> resolve with every
 * socket.io packet received within `settleMs` after the first one.
 *   "40{sid}"      CONNECT accepted
 *   "44{message}"  CONNECT_ERROR (rejected during the handshake)
 *   "42[...]"      EVENT
 */
function handshake(port: number, auth: Record<string, string> | null, settleMs = 150): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const packets: string[] = [];
    const timeout = setTimeout(() => {
      ws.terminate();
      reject(new Error(`handshake timeout, got: ${packets.join(' | ')}`));
    }, 5000);
    ws.on('message', (data: WebSocket.RawData) => {
      const msg = data.toString();
      if (msg.startsWith('0')) {
        ws.send(`40${auth ? JSON.stringify(auth) : ''}`);
        return;
      }
      if (msg === '2') {
        ws.send('3');
        return;
      }
      if (!msg.startsWith('4')) return;
      packets.push(msg);
      if (packets.length === 1) {
        setTimeout(() => {
          clearTimeout(timeout);
          ws.terminate();
          resolve(packets);
        }, settleMs);
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });
}

describe('MarketGateway Socket.IO API-key check runs in the handshake (reviews#40 security-ops-12)', () => {
  let app: INestApplication;
  let port: number;
  let connectionSpy: jest.SpyInstance;
  const prevKey = process.env.API_KEY;
  const prevEnv = process.env.NODE_ENV;

  beforeAll(async () => {
    process.env.API_KEY = KEY;
    process.env.NODE_ENV = 'production';
    connectionSpy = jest.spyOn(MarketGateway.prototype, 'handleConnection');
    const latestTick = { symbol: 'BTCUSDT', price: '100000.00' };
    const moduleRef = await Test.createTestingModule({
      providers: [MarketGateway, { provide: MarketService, useValue: { getLatest: () => latestTick } }],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app?.close();
    connectionSpy.mockRestore();
    process.env.API_KEY = prevKey;
    process.env.NODE_ENV = prevEnv;
  });

  beforeEach(() => connectionSpy.mockClear());

  it('rejects a socket with a wrong key with CONNECT_ERROR before it connects (handleConnection never runs)', async () => {
    const packets = await handshake(port, { apiKey: 'wrong-key-wrong-key-wrong-key-00' });
    expect(packets[0].startsWith('44')).toBe(true);
    expect(JSON.parse(packets[0].slice(2)).message).toBe('Invalid or missing API key');
    expect(packets.some((p) => p.startsWith('40'))).toBe(false);
    expect(connectionSpy).not.toHaveBeenCalled();
  });

  it('rejects a socket with no key at all during the handshake', async () => {
    const packets = await handshake(port, null);
    expect(packets[0].startsWith('44')).toBe(true);
    expect(connectionSpy).not.toHaveBeenCalled();
  });

  it('accepts the configured key from handshake auth and sends the latest tick', async () => {
    const packets = await handshake(port, { apiKey: KEY });
    expect(packets[0].startsWith('40')).toBe(true);
    expect(packets.some((p) => p.startsWith('42["btc:tick"'))).toBe(true);
    expect(connectionSpy).toHaveBeenCalledTimes(1);
  });
});
