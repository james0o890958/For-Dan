import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { applyNoStoreHeaders } from '../middleware/security';
import type {
  DepositAddress,
  DepositAddressRequest,
  NotificationItem,
} from '../../src/types/domain';

export type RealtimeEventType =
  | 'deposit_address_request.created'
  | 'deposit_address_request.cancelled'
  | 'deposit_address.assigned'
  | 'notification.created';

export interface DepositAddressRequestCreatedEventPayload {
  request: DepositAddressRequest;
}

export interface DepositAddressRequestCancelledEventPayload {
  request: DepositAddressRequest;
  notification?: NotificationItem | null;
}

export interface DepositAddressAssignedEventPayload {
  depositAddress: DepositAddress;
  fulfilledRequest?: DepositAddressRequest | null;
  notification?: NotificationItem | null;
}

export interface NotificationCreatedEventPayload {
  notification: NotificationItem;
}

export interface RealtimeEventPayloadMap {
  'deposit_address_request.created': DepositAddressRequestCreatedEventPayload;
  'deposit_address_request.cancelled': DepositAddressRequestCancelledEventPayload;
  'deposit_address.assigned': DepositAddressAssignedEventPayload;
  'notification.created': NotificationCreatedEventPayload;
}

interface StreamClient {
  id: string;
  userId: string;
  isAdmin: boolean;
  res: Response;
  heartbeatTimer: ReturnType<typeof setInterval>;
}

const HEARTBEAT_INTERVAL_MS = 25_000;

export class RealtimeEventBus {
  private readonly clientsByChannel = new Map<string, Set<StreamClient>>();

  private addClientToChannel(channel: string, client: StreamClient): void {
    let set = this.clientsByChannel.get(channel);
    if (!set) {
      set = new Set<StreamClient>();
      this.clientsByChannel.set(channel, set);
    }
    set.add(client);
  }

  private removeClientFromChannel(channel: string, client: StreamClient): void {
    const set = this.clientsByChannel.get(channel);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) {
      this.clientsByChannel.delete(channel);
    }
  }

  private writeSseFrame(res: Response, event: string, data: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    res.write(payload);
  }

  handleStream(
    req: Request,
    res: Response,
    options: { userId: string; isAdmin: boolean }
  ): void {
    applyNoStoreHeaders(res);
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const userChannel = `user:${options.userId}`;
    const adminChannel = 'admin';

    const client: StreamClient = {
      id: crypto.randomUUID(),
      userId: options.userId,
      isAdmin: options.isAdmin,
      res,
      heartbeatTimer: setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        res.write(': heartbeat\n\n');
      }, HEARTBEAT_INTERVAL_MS),
    };
    client.heartbeatTimer.unref?.();

    this.addClientToChannel(userChannel, client);
    if (options.isAdmin) {
      this.addClientToChannel(adminChannel, client);
    }

    res.write(': connected\n\n');
    this.writeSseFrame(res, 'ready', {
      ok: true,
      userId: options.userId,
      scope: options.isAdmin ? 'admin' : 'customer',
      connectedAt: new Date().toISOString(),
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(client.heartbeatTimer);
      this.removeClientFromChannel(userChannel, client);
      if (options.isAdmin) {
        this.removeClientFromChannel(adminChannel, client);
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  publishToUser<T extends RealtimeEventType>(
    userId: string,
    event: T,
    data: RealtimeEventPayloadMap[T]
  ): number {
    const set = this.clientsByChannel.get(`user:${userId}`);
    if (!set || set.size === 0) return 0;
    let delivered = 0;
    for (const client of [...set]) {
      try {
        this.writeSseFrame(client.res, event, data);
        delivered += 1;
      } catch {
        // Closed streams will clean up on close/error
      }
    }
    return delivered;
  }

  publishToAdmins<T extends RealtimeEventType>(
    event: T,
    data: RealtimeEventPayloadMap[T]
  ): number {
    const set = this.clientsByChannel.get('admin');
    if (!set || set.size === 0) return 0;
    let delivered = 0;
    for (const client of [...set]) {
      try {
        this.writeSseFrame(client.res, event, data);
        delivered += 1;
      } catch {
        // Closed streams will clean up on close/error
      }
    }
    return delivered;
  }

  getConnectionCounts(): { totalChannels: number; adminSubscribers: number } {
    return {
      totalChannels: this.clientsByChannel.size,
      adminSubscribers: this.clientsByChannel.get('admin')?.size ?? 0,
    };
  }
}

export function createRealtimeEventBus(): RealtimeEventBus {
  return new RealtimeEventBus();
}

export const realtimeEvents = createRealtimeEventBus();
