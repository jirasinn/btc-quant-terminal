import { Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { extractProvidedKey, isAuthorized } from '../common/api-key.guard';
import { resolveAllowedOrigins } from '../common/cors.config';
import { BTC_TICK_EVENT, BtcTick, MarketService } from './market.service';

export const POSITION_CLOSED_EVENT = 'position.closed';

@WebSocketGateway({
  cors: {
    origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
      cb(null, !origin || resolveAllowedOrigins().includes(origin));
    },
    credentials: true,
  },
})
export class MarketGateway implements OnGatewayConnection {
  private readonly logger = new Logger(MarketGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(private readonly market: MarketService) {}

  handleConnection(client: Socket): void {
    const authKey = client.handshake.auth?.apiKey;
    const provided =
      typeof authKey === 'string' && authKey.trim()
        ? authKey.trim()
        : extractProvidedKey(client.handshake.headers as Record<string, string | string[] | undefined>);
    if (!isAuthorized(provided)) {
      this.logger.warn(`Rejected Socket.IO client ${client.id}: missing or invalid API key`);
      client.emit('auth:error', 'Invalid or missing API key');
      client.disconnect(true);
      return;
    }

    const latest = this.market.getLatest();
    if (latest) {
      client.emit('btc:tick', latest);
    }
  }

  @OnEvent(BTC_TICK_EVENT)
  broadcastTick(tick: BtcTick): void {
    if (!this.server) return;
    this.server.emit('btc:tick', tick);
  }

  @OnEvent(POSITION_CLOSED_EVENT)
  broadcastPositionClosed(payload: unknown): void {
    if (!this.server) return;
    this.server.emit('position:closed', payload);
  }

  @OnEvent('bot.activity')
  broadcastBotActivity(payload: unknown): void {
    if (!this.server) return;
    this.server.emit('bot:activity', payload);
  }
}
