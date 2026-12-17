import crypto from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { Request, Response, Router } from 'express';
import express from 'express';
import { type ClientBridgeJwtPayload, type ClientBridgeRole, verifyJwt } from './auth.js';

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

interface DispatchedCommand {
  type: 'command';
  requestId: string;
  method: string;
  params: Record<string, unknown>;
}

interface SlotOptions {
  label: string;
  commandTimeoutMs: number;
  notConnectedMessage: string;
}

const POLL_HOLD_MS = 20_000;
const CONNECTED_GRACE_MS = 30_000;

/**
 * Single-flight HTTPS long-poll slot for one authenticated client role.
 */
class PollSlot {
  private lastSeenAt = 0;
  private waitingPoll: {
    res: Response;
    timer: NodeJS.Timeout;
  } | null = null;
  private readyCommand: DispatchedCommand | null = null;
  private pending: PendingRequest | null = null;
  private queue: QueuedCommand[] = [];
  private processingQueue = false;

  constructor(private readonly options: SlotOptions) {}

  public isConnected(): boolean {
    if (this.waitingPoll !== null) return true;
    return this.lastSeenAt > 0 && Date.now() - this.lastSeenAt < CONNECTED_GRACE_MS;
  }

  public handlePoll(req: Request, res: Response): void {
    this.lastSeenAt = Date.now();

    if (this.readyCommand) {
      const cmd = this.readyCommand;
      this.readyCommand = null;
      res.json(cmd);
      return;
    }

    if (this.waitingPoll) {
      const prev = this.waitingPoll;
      this.waitingPoll = null;
      clearTimeout(prev.timer);
      if (!prev.res.headersSent) {
        prev.res.json({ type: 'superseded' });
      }
    }

    const timer = setTimeout(() => {
      if (this.waitingPoll?.res === res) {
        this.waitingPoll = null;
        this.lastSeenAt = Date.now();
        if (!res.headersSent) {
          res.json({ type: 'noop' });
        }
      }
    }, POLL_HOLD_MS);

    this.waitingPoll = { res, timer };

    req.on('close', () => {
      if (this.waitingPoll?.res === res) {
        clearTimeout(timer);
        this.waitingPoll = null;
      }
    });
  }

  public handleResult(body: { requestId?: string; result?: unknown; error?: string }): void {
    this.lastSeenAt = Date.now();

    if (this.pending && body.requestId === this.pending.requestId) {
      const current = this.pending;
      this.pending = null;
      clearTimeout(current.timer);

      if (body.error) {
        current.reject(new Error(body.error));
      } else {
        current.resolve(body.result);
      }
    }
  }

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
    if (!this.isConnected()) {
      return Promise.reject(new Error(this.options.notConnectedMessage));
    }

    const requestId = crypto.randomUUID();
    const command: DispatchedCommand = {
      type: 'command',
      requestId,
      method: action,
      params,
    };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.requestId === requestId) {
          this.pending = null;
        }
        if (this.readyCommand?.requestId === requestId) {
          this.readyCommand = null;
        }
        reject(
          new Error(
            `${this.options.label} command "${action}" timed out after ${this.options.commandTimeoutMs / 1000}s.`
          )
        );
      }, this.options.commandTimeoutMs);

      this.pending = { requestId, resolve, reject, timer };

      if (this.waitingPoll) {
        const { res, timer: pollTimer } = this.waitingPoll;
        this.waitingPoll = null;
        clearTimeout(pollTimer);
        this.lastSeenAt = Date.now();
        if (!res.headersSent) {
          res.json(command);
          return;
        }
      }

      // Client is between polls; it will pick this up on its next GET /api/poll
      this.readyCommand = command;
    });
  }

  public close(): void {
    if (this.waitingPoll) {
      clearTimeout(this.waitingPoll.timer);
      if (!this.waitingPoll.res.headersSent) {
        this.waitingPoll.res.json({ type: 'noop' });
      }
      this.waitingPoll = null;
    }
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new Error('Relay server shutting down'));
      this.pending = null;
    }
  }
}

export class WsBroker {
  private activeTabCount = 0;
  private readonly slots: Record<ClientBridgeRole, PollSlot> = {
    extension: new PollSlot({
      label: 'Browser',
      commandTimeoutMs: 15_000,
      notConnectedMessage:
        'Chrome extension is not connected. Open the extension popup and ensure the Master Switch is ON.',
    }),
    freefall: new PollSlot({
      label: 'Freefall',
      commandTimeoutMs: 30_000,
      notConnectedMessage:
        'Freefall local bridge is not connected. Start freefall-relay-bridge.py on Windows.',
    }),
  };

  constructor(_server?: HttpServer) {
    // HTTP long-polling uses Express routes via createRouter()
  }

  public isExtensionConnected(): boolean {
    return this.slots.extension.isConnected();
  }

  public isFreefallConnected(): boolean {
    return this.slots.freefall.isConnected();
  }

  public isConnected(): boolean {
    return this.isExtensionConnected();
  }

  public getActiveTabCount(): number {
    return this.isExtensionConnected() ? this.activeTabCount : 0;
  }

  private extractClientToken(req: Request): { token: string; fromHeader: boolean } {
    const authHeader = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (match?.[1]) {
      return { token: match[1].trim(), fromHeader: true };
    }
    const queryToken = req.query.token;
    return {
      token: typeof queryToken === 'string' ? queryToken.trim() : '',
      fromHeader: false,
    };
  }

  public createRouter(): Router {
    const router = express.Router();

    const requireClientAuth = (req: Request, res: Response): ClientBridgeRole | null => {
      const { token, fromHeader } = this.extractClientToken(req);
      const payload = verifyJwt<ClientBridgeJwtPayload>(token);
      if (!payload || (payload.role !== 'extension' && payload.role !== 'freefall')) {
        res.status(401).json({ error: 'Unauthorized: invalid or expired pairing token' });
        return null;
      }
      // Enforce Authorization header for Freefall bridge (never accept token in query string)
      if (payload.role === 'freefall' && !fromHeader) {
        res.status(401).json({ error: 'Unauthorized: Freefall token must use Authorization Bearer header' });
        return null;
      }
      if (req.query.role !== undefined && req.query.role !== payload.role) {
        res.status(403).json({ error: 'Forbidden: pairing token role mismatch' });
        return null;
      }
      return payload.role;
    };

    router.get('/api/poll', (req: Request, res: Response) => {
      const role = requireClientAuth(req, res);
      if (!role) return;

      if (role === 'extension') {
        const tabCountParam = Number(req.query.activeTabCount);
        if (Number.isFinite(tabCountParam) && tabCountParam >= 0) {
          this.activeTabCount = tabCountParam;
        }
      }

      this.slots[role].handlePoll(req, res);
    });

    router.post('/api/result', (req: Request, res: Response) => {
      const role = requireClientAuth(req, res);
      if (!role) return;

      const body = (req.body ?? {}) as {
        requestId?: string;
        result?: unknown;
        error?: string;
        activeTabCount?: number;
      };

      if (role === 'extension' && typeof body.activeTabCount === 'number' && body.activeTabCount >= 0) {
        this.activeTabCount = body.activeTabCount;
      }

      this.slots[role].handleResult(body);
      res.json({ ok: true });
    });

    return router;
  }

  /**
   * Single-flight command queue for the Chrome extension (15s timeout).
   */
  public sendCommand<T = unknown>(
    action: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    return this.slots.extension.sendCommand<T>(action, params);
  }

  /**
   * Isolated single-flight command queue for the local Freefall bridge (30s timeout).
   */
  public sendFreefallCommand<T = unknown>(
    action: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    return this.slots.freefall.sendCommand<T>(action, params);
  }

  public close(): Promise<void> {
    this.slots.extension.close();
    this.slots.freefall.close();
    return Promise.resolve();
  }
}
