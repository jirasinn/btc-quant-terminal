import { Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  OnGatewayConnection,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { extractProvidedKey, isAuthorized } from '../common/api-key.guard';
import { resolveAllowedOrigins } from '../common/cors.config';
import { BTC_TICK_EVENT, BtcTick, MarketService } from './market.service';

export const POSITION_CLOSED_EVENT = 'position.closed';

export const SOCKET_AUTH_ERROR = 'Invalid or missing API key';

/** Caller key from the Socket.IO handshake: `auth.apiKey`, else `X-API-Key` / `Authorization: Bearer`. */
export function socketProvidedKey(socket: Pick<Socket, 'handshake'>): string {
  const authKey: unknown = socket.handshake.auth?.apiKey;
  return typeof authKey === 'string' && authKey.trim()
    ? authKey.trim()
    : extractProvidedKey(socket.handshake.headers as Record<string, string | string[] | undefined>);
}

@WebSocketGateway({
  cors: {
    origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
      cb(null, !origin || resolveAllowedOrigins().includes(origin));
    },
    credentials: true,
  },
})
export class MarketGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(MarketGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(private readonly market: MarketService) {}

  /**
   * reviews#40 (security-ops-12): the API key is checked in the handshake middleware, so an
   * unauthenticated socket gets CONNECT_ERROR and never joins the namespace (it never receives
   * a broadcast, and handleConnection never runs for it).
   */
  afterInit(server: Server): void {
    server.use((socket, next) => {
      if (isAuthorized(socketProvidedKey(socket))) {
        next();
        return;
      }
      this.logger.warn(`Rejected Socket.IO handshake ${socket.id}: missing or invalid API key`);
      next(new Error(SOCKET_AUTH_ERROR));
    });
  }

  handleConnection(client: Socket): void {
    // Fallback only: the handshake middleware above already rejected unauthenticated sockets.
    if (!isAuthorized(socketProvidedKey(client))) {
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
