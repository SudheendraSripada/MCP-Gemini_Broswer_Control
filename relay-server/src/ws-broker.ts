import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { verifyJwt } from './auth.js';

export interface ExtensionResponseMessage {
  type: 'response';
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  activeTabCount?: number;
}

export interface ExtensionPingMessage {
  type: 'ping';
  activeTabCount?: number;
}

export interface ExtensionStatusMessage {
  type: 'status';
  activeTabCount?: number;
}

type IncomingExtensionMessage =
  | ExtensionResponseMessage
  | ExtensionPingMessage
  | ExtensionStatusMessage;

interface PendingRequest {
  requestId: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface QueuedCommand {
  action: string;
  params: Record<string, unknown>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

const COMMAND_TIMEOUT_MS = 15_000;
const SERVER_PING_INTERVAL_MS = 25_000;

export class WsBroker {
  private wss: WebSocketServer;
  private activeSocket: WebSocket | null = null;
  private activeTabCount = 0;
  private pending: PendingRequest | null = null;
  private queue: QueuedCommand[] = [];
  private processingQueue = false;
  private heartbeatTimer: NodeJS.Timeout;

  constructor(server: HttpServer) {
    this.wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false });
    this.wss.on('connection', (ws, req) => this.handleConnection(ws, req));
    this.heartbeatTimer = setInterval(() => {
      if (this.activeSocket && this.activeSocket.readyState === WebSocket.OPEN) {
        try {
          this.activeSocket.ping();
        } catch {
          // close event will clean up
        }
      }
    }, SERVER_PING_INTERVAL_MS);
  }

  public isConnected(): boolean {
    return this.activeSocket !== null && this.activeSocket.readyState === WebSocket.OPEN;
  }

  public getActiveTabCount(): number {
    return this.isConnected() ? this.activeTabCount : 0;
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const token = url.searchParams.get('token') ?? '';
    const payload = verifyJwt(token, 'extension');

    if (!payload) {
      ws.close(4001, 'Unauthorized: invalid or expired extension pairing token');
      return;
    }

    // Replace any older stale socket cleanly
    if (this.activeSocket && this.activeSocket !== ws) {
      const stale = this.activeSocket;
      this.activeSocket = null;
      try {
        stale.close(4000, 'Replaced by newer extension connection');
      } catch {
        // Ignore errors closing stale socket
      }
    }

    this.activeSocket = ws;

    ws.on('message', (data) => {
      this.handleMessage(ws, data.toString('utf8'));
    });

    ws.on('ping', (data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.pong(data);
      }
    });

    ws.on('close', () => {
      if (this.activeSocket === ws) {
        this.activeSocket = null;
        this.activeTabCount = 0;
        if (this.pending) {
          clearTimeout(this.pending.timer);
          const { reject } = this.pending;
          this.pending = null;
          reject(new Error('Chrome extension disconnected while executing command.'));
        }
      }
    });

    ws.on('error', () => {
      // Errors are followed by 'close'
    });
  }

  private handleMessage(ws: WebSocket, raw: string): void {
    if (ws !== this.activeSocket) return;

    let msg: IncomingExtensionMessage;
    try {
      msg = JSON.parse(raw) as IncomingExtensionMessage;
    } catch {
      return;
    }

    if (typeof msg.activeTabCount === 'number') {
      this.activeTabCount = msg.activeTabCount;
    }

    if (msg.type === 'ping') {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      }
      return;
    }

    if (msg.type === 'status') {
      return;
    }

    if (msg.type === 'response' && this.pending && msg.requestId === this.pending.requestId) {
      const current = this.pending;
      this.pending = null;
      clearTimeout(current.timer);

      if (msg.ok) {
        current.resolve(msg.result);
      } else {
        current.reject(new Error(msg.error || 'Extension command failed'));
      }
    }
  }

  /**
   * Single-flight command queue: ensures only one browser command is in flight at a time
   * with a 15-second timeout so concurrent Gemini chats cannot collide.
   */
  public sendCommand<T = unknown>(
    action: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        action,
        params,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      void this.drainQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.processingQueue) return;
    this.processingQueue = true;

    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        try {
          const result = await this.executeSingle(item.action, item.params);
          item.resolve(result);
        } catch (err) {
          item.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      this.processingQueue = false;
    }
  }

  private executeSingle(action: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.isConnected() || !this.activeSocket) {
      return Promise.reject(
        new Error(
          'Chrome extension is not connected. Open the extension popup and ensure the Master Switch is ON.'
        )
      );
    }

    const requestId = crypto.randomUUID();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.requestId === requestId) {
          this.pending = null;
        }
        reject(new Error(`Browser command "${action}" timed out after ${COMMAND_TIMEOUT_MS / 1000}s.`));
      }, COMMAND_TIMEOUT_MS);

      this.pending = { requestId, resolve, reject, timer };

      try {
        this.activeSocket!.send(
          JSON.stringify({
            type: 'command',
            requestId,
            action,
            params,
          })
        );
      } catch (err) {
        clearTimeout(timer);
        this.pending = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public close(): Promise<void> {
    clearInterval(this.heartbeatTimer);
    return new Promise((resolve) => {
      if (this.pending) {
        clearTimeout(this.pending.timer);
        this.pending.reject(new Error('Relay server shutting down'));
        this.pending = null;
      }
      this.wss.close(() => resolve());
    });
  }
}
