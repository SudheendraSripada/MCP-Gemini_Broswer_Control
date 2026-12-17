import http from 'node:http';
import express, { type Request, type Response } from 'express';
import { getAuthConfig } from './auth.js';
import { handleMcpRequest, requireGeminiBearerAuth } from './mcp.js';
import { createOAuthRouter } from './oauth.js';
import { WsBroker } from './ws-broker.js';

// Fail fast if required secrets are missing
getAuthConfig();

const app = express();
app.set('trust proxy', 1);

// CORS for Gemini Web Custom Connectors & Chrome Extension popup
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, Mcp-Session-Id, x-admin-password'
  );
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: false }));

const httpServer = http.createServer(app);
httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout = 66_000;
const broker = new WsBroker(httpServer);

const healthHandler = (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    extensionConnected: broker.isConnected(),
    freefallConnected: broker.isFreefallConnected(),
    activeTabCount: broker.getActiveTabCount(),
  });
};

app.get('/', healthHandler);
app.get('/health', healthHandler);

app.use(createOAuthRouter());
app.use(broker.createRouter());

app.all('/mcp', requireGeminiBearerAuth, (req: Request, res: Response) => {
  void handleMcpRequest(req, res, broker).catch((err) => {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : 'Internal MCP server error',
        },
        id: null,
      });
    }
  });
});

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';

httpServer.listen(port, host, () => {
  console.log(`[relay-server] listening on http://${host}:${port}`);
});

const shutdown = async () => {
  console.log('[relay-server] shutting down...');
  await broker.close();
  httpServer.close(() => {
    process.exit(0);
  });
};

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
