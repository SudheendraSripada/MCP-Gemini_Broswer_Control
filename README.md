# Authenticated MCP Browser Relay (Option C2)

Stateless, OAuth 2.1-protected MCP Browser Relay designed for **Render Free Web Services**, paired with a zero-build **Chrome Manifest V3 Extension** and **Gemini Web Connected Apps**.

## Architecture

- **`/render.yaml`** — Render Infrastructure-as-Code Blueprint (`rootDir: relay-server`, `healthCheckPath: /health`, auto-generated `MASTER_SECRET` and `ADMIN_PASSWORD`).
- **`/relay-server/`** — Stateless Node.js + TypeScript server:
  - **Stateless HMAC-SHA256 JWTs** signed with `MASTER_SECRET` (no volatile in-memory token maps, survives Render 15-minute spin-downs).
  - **OAuth 2.1 + PKCE (`S256`) + Dynamic Client Registration** (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`).
  - **Extension Pairing API** (`POST /api/pair-token` protected by `ADMIN_PASSWORD`).
  - **WebSocket Broker** (`WSS /ws?token=<jwt>`) with single-flight command queue, 15s timeout, and `ping`/`pong` keepalive.
  - **MCP Streamable HTTP** (`/mcp` in stateless JSON-response mode) exposing 6 tools: `list_tabs`, `navigate_tab`, `get_page_text`, `click_element`, `type_text`, `close_tab`.
- **`/chrome-extension/`** — Manifest V3 Chrome extension (vanilla JS/HTML/CSS):
  - 4-minute WebSocket `ping` keepalive + exponential-backoff reconnect via `chrome.alarms`.
  - Master Kill Switch, strict Domain Allowlist (or "Allow all non-banking sites"), and Recent Action Log.

---

## 1. Deploy to Render

1. Push this repository to GitHub/GitLab.
2. In the Render Dashboard, click **New + -> Blueprint** and select this repository.
3. Render reads `render.yaml` and automatically provisions:
   - `NODE_ENV=production`
   - `MASTER_SECRET` (auto-generated)
   - `ADMIN_PASSWORD` (auto-generated — view it in Render **Environment** tab after deploy)
4. Once deployed, note your public URL, e.g. `https://mcp-gemini-browser-relay.onrender.com`, and verify `GET /health` returns `{"status":"ok",...}`.

---

## 2. Install & Connect the Chrome Extension

1. Open Chrome and navigate to `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `/chrome-extension` folder.
4. Click the **Gemini MCP Relay** extension icon:
   - Enter your **Relay URL** (e.g. `https://mcp-gemini-browser-relay.onrender.com`).
   - Enter your **Admin Password** and click **Generate Token** (or paste a pairing token from `POST /api/pair-token`).
   - Ensure the **Master Kill Switch** is **ON** and click **Save & Connect**.
   - Configure your **Domain Allowlist** (defaults to `github.com, example.com, google.com`).

---

## 3. Connect Gemini Web (Custom Connectors)

1. Open Gemini Web -> **Settings / Connected Apps -> Add Custom MCP Connector**.
2. Set the MCP Server URL to:
   ```text
   https://<your-render-app>.onrender.com/mcp
   ```
3. Gemini will discover `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, dynamically register via `/oauth/register`, and open `/oauth/authorize`.
4. Enter your `ADMIN_PASSWORD` on the consent screen and click **Approve & Connect**.

---

## Local Development & Verification

```bash
cd relay-server
npm install
npm run build
npm test
```
