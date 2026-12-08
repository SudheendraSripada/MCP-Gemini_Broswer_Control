import crypto from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { Request, Response, Router } from 'express';
import express from 'express';
import { verifyJwt } from './auth.js';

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

const COMMAND_TIMEOUT_MS = 15_000;
const POLL_HOLD_MS = 20_000;
const CONNECTED_GRACE_MS = 30_000;

export class WsBroker {
  private activeTabCount = 0;
  private lastSeenAt = 0;
  private waitingPoll: {
    res: Response;
    timer: NodeJS.Timeout;
  } | null = null;
  private readyCommand: DispatchedCommand | null = null;
  private pending: PendingRequest | null = null;
  private queue: QueuedCommand[] = [];
  private processingQueue = false;

  constructor(_server?: HttpServer) {
    // HTTP long-polling uses Express routes via createRouter()
  }

  public isExtensionConnected(): boolean {
    if (this.waitingPoll !== null) return true;
    return this.lastSeenAt > 0 && Date.now() - this.lastSeenAt < CONNECTED_GRACE_MS;
  }

  public isConnected(): boolean {
    return this.isExtensionConnected();
  }

  public getActiveTabCount(): number {
    return this.isExtensionConnected() ? this.activeTabCount : 0;
  }

  private extractExtensionToken(req: Request): string {
    const authHeader = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (match?.[1]) {
      return match[1].trim();
    }
    const queryToken = req.query.token;
    return typeof queryToken === 'string' ? queryToken.trim() : '';
  }

  public createRouter(): Router {
    const router = express.Router();

    const requireExtensionAuth = (req: Request, res: Response): boolean => {
      const token = this.extractExtensionToken(req);
      const payload = verifyJwt(token, 'extension');
      if (!payload) {
        res.status(401).json({ error: 'Unauthorized: invalid or expired extension pairing token' });
        return false;
      }
      return true;
    };

    router.get('/api/poll', (req: Request, res: Response) => {
      if (!requireExtensionAuth(req, res)) return;

      this.lastSeenAt = Date.now();
      const tabCountParam = Number(req.query.activeTabCount);
      if (Number.isFinite(tabCountParam) && tabCountParam >= 0) {
        this.activeTabCount = tabCountParam;
      }

      // If an MCP command is already queued, deliver it immediately
      if (this.readyCommand) {
        const cmd = this.readyCommand;
        this.readyCommand = null;
        res.json(cmd);
        return;
      }

      // Supersede any older waiting poll cleanly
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
    });

    router.post('/api/result', (req: Request, res: Response) => {
      if (!requireExtensionAuth(req, res)) return;

      this.lastSeenAt = Date.now();
      const body = (req.body ?? {}) as {
        requestId?: string;
        result?: unknown;
        error?: string;
        activeTabCount?: number;
      };

      if (typeof body.activeTabCount === 'number' && body.activeTabCount >= 0) {
        this.activeTabCount = body.activeTabCount;
      }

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

      res.json({ ok: true });
    });

    return router;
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
    if (!this.isExtensionConnected()) {
      return Promise.reject(
        new Error(
          'Chrome extension is not connected. Open the extension popup and ensure the Master Switch is ON.'
        )
      );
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
        reject(new Error(`Browser command "${action}" timed out after ${COMMAND_TIMEOUT_MS / 1000}s.`));
      }, COMMAND_TIMEOUT_MS);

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

      // Extension is between polls; it will pick this up on its next GET /api/poll
      this.readyCommand = command;
    });
  }

  public close(): Promise<void> {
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
    return Promise.resolve();
  }
}
