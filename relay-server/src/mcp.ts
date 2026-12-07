import type { NextFunction, Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { type GeminiJwtPayload, verifyJwt } from './auth.js';
import { getRequestOrigin } from './oauth.js';
import type { WsBroker } from './ws-broker.js';

export function requireGeminiBearerAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  const token = match?.[1]?.trim() ?? '';
  const payload = verifyJwt<GeminiJwtPayload>(token, 'gemini');

  if (!payload || payload.token_type !== 'access') {
    const origin = getRequestOrigin(req);
    res.setHeader(
      'WWW-Authenticate',
      `Bearer realm="mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource"`
    );
    res.status(401).json({
      error: 'unauthorized',
      error_description: 'Valid Bearer access_token is required.',
    });
    return;
  }

  next();
}

function createMcpServer(broker: WsBroker): McpServer {
  const server = new McpServer({
    name: 'mcp-gemini-browser-relay',
    version: '1.0.0',
  });

  const formatResult = (data: unknown) => ({
    content: [
      {
        type: 'text' as const,
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
  });

  const formatError = (err: unknown) => ({
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: err instanceof Error ? err.message : String(err),
      },
    ],
  });

  server.tool(
    'list_tabs',
    'List all open Chrome tabs with their id, title, url, active state, and windowId.',
    {},
    async () => {
      try {
        const result = await broker.sendCommand('list_tabs');
        return formatResult(result);
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'navigate_tab',
    'Open a URL in a new tab or navigate an existing tabId.',
    {
      url: z.string().url().describe('The HTTP/HTTPS URL to navigate to.'),
      tabId: z.number().int().positive().optional().describe('Optional existing tab ID. Omit to open a new tab.'),
    },
    async ({ url, tabId }) => {
      try {
        const result = await broker.sendCommand('navigate_tab', { url, tabId });
        return formatResult(result);
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'get_page_text',
    'Extract clean readable text, page title, URL, and interactive elements (buttons, links, inputs with CSS selectors) from a tab.',
    {
      tabId: z.number().int().positive().optional().describe('Tab ID to inspect. Defaults to the active tab.'),
      maxChars: z.number().int().min(500).max(50000).optional().describe('Maximum characters of page text to return (default 12000).'),
    },
    async ({ tabId, maxChars }) => {
      try {
        const result = await broker.sendCommand('get_page_text', { tabId, maxChars });
        return formatResult(result);
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'click_element',
    'Click an element inside a tab by CSS selector or visible text.',
    {
      tabId: z.number().int().positive().optional().describe('Tab ID. Defaults to the active tab.'),
      selector: z.string().optional().describe('CSS selector of the element to click.'),
      text: z.string().optional().describe('Visible text of the button/link/element to click if selector is not provided.'),
    },
    async ({ tabId, selector, text }) => {
      if (!selector && !text) {
        return formatError(new Error('Either "selector" or "text" must be provided.'));
      }
      try {
        const result = await broker.sendCommand('click_element', { tabId, selector, text });
        return formatResult(result);
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'type_text',
    'Focus an input or textarea by CSS selector, type text, and optionally submit by pressing Enter.',
    {
      selector: z.string().min(1).describe('CSS selector of the input or textarea.'),
      text: z.string().describe('Text to type into the field.'),
      tabId: z.number().int().positive().optional().describe('Tab ID. Defaults to the active tab.'),
      pressEnter: z.boolean().optional().describe('Whether to press Enter / submit after typing (default false).'),
    },
    async ({ selector, text, tabId, pressEnter }) => {
      try {
        const result = await broker.sendCommand('type_text', {
          selector,
          text,
          tabId,
          pressEnter: Boolean(pressEnter),
        });
        return formatResult(result);
      } catch (err) {
        return formatError(err);
      }
    }
  );

  server.tool(
    'close_tab',
    'Close a specific Chrome tab by tabId.',
    {
      tabId: z.number().int().positive().describe('The ID of the tab to close.'),
    },
    async ({ tabId }) => {
      try {
        const result = await broker.sendCommand('close_tab', { tabId });
        return formatResult(result);
      } catch (err) {
        return formatError(err);
      }
    }
  );

  return server;
}

export async function handleMcpRequest(
  req: Request,
  res: Response,
  broker: WsBroker
): Promise<void> {
  if (req.method === 'GET' || req.method === 'DELETE') {
    // Stateless JSON-response mode does not maintain long-lived SSE sessions
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed in stateless MCP mode. Use POST /mcp.',
      },
      id: null,
    });
    return;
  }

  const server = createMcpServer(broker);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
