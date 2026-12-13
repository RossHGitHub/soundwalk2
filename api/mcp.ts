// Remote MCP endpoint for Claude (claude.ai, the Claude mobile app and Claude Code),
// plus the small OAuth server it needs. One function handles both so the
// deployment stays within Vercel's function limit; vercel.json rewrites the
// /.well-known/* and /api/oauth/* paths here with an `action` query.

import jwt from "jsonwebtoken";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireEnv } from "./_envGuard.js";
import { SoundwalkApiClient } from "./_mcp/apiClient.js";
import { registerTools } from "./_mcp/tools.js";
import {
  authorizationServerMetadata,
  buildRedirect,
  checkCredentials,
  getBaseUrl,
  handleTokenRequest,
  issueCode,
  protectedResourceMetadata,
  registerClient,
  validateAuthorizeRequest,
  verifyAccessToken,
  type ValidatedAuthorize,
} from "./_mcp/oauth.js";

const SERVER_INSTRUCTIONS =
  "Tools for the Soundwalk band admin (Ross, Keith, Barry; UK, Europe/London time). " +
  "Dates are UK dates as YYYY-MM-DD and money is GBP. Check availability before booking. " +
  "create_gig and cancel_gig notify the whole band, so confirm details with the user first.";

function firstQuery(value: unknown) {
  return Array.isArray(value) ? value[0] : value;
}

function setCors(res: any) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
}

export default async function handler(req: any, res: any) {
  res.setHeader("Cache-Control", "no-store");
  const base = getBaseUrl(req);
  const action = String(firstQuery(req.query?.action) ?? "");

  try {
    switch (action) {
      case "protected-resource":
        setCors(res);
        return res.status(200).json(protectedResourceMetadata(base));
      case "authorization-server":
        setCors(res);
        return res.status(200).json(authorizationServerMetadata(base));
      case "register":
        return handleRegister(req, res);
      case "authorize":
        return handleAuthorize(req, res, base);
      case "token":
        return handleToken(req, res, base);
      case "":
        return handleMcp(req, res, base);
      default:
        return res.status(404).json({ error: "Not found" });
    }
  } catch (error) {
    console.error("MCP/OAuth error:", error);
    if (!res.headersSent) res.status(500).json({ error: "Server error" });
  }
}

// ---------- OAuth ----------

function handleRegister(req: any, res: any) {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const result = registerClient(req.body);
  if ("error" in result) return res.status(400).json(result);
  return res.status(201).json(result.client);
}

async function handleToken(req: any, res: any, base: string) {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const result = await handleTokenRequest(body, base);
  res.setHeader("Pragma", "no-cache");
  return res.status(result.status).json(result.body);
}

async function handleAuthorize(req: any, res: any, base: string) {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'");

  const isPost = req.method === "POST";
  if (!isPost && req.method !== "GET") return res.status(405).end();
  const params = (isPost ? req.body : req.query) ?? {};
  const validation = validateAuthorizeRequest(params, base);

  if ("fatal" in validation) {
    return sendHtml(res, 400, page("Can't connect", `<p>${escapeHtml(validation.fatal)}</p>`));
  }
  if ("redirectError" in validation) {
    return redirect(
      res,
      buildRedirect(validation.params.redirect_uri, {
        error: validation.redirectError,
        error_description: validation.description,
        state: validation.params.state,
      }),
    );
  }

  const request = validation.ok;

  if (!isPost) return sendHtml(res, 200, loginPage(request));

  if (params.decision === "deny") {
    return redirect(res, buildRedirect(request.redirect_uri, { error: "access_denied", state: request.state }));
  }

  const user = await checkCredentials(String(params.username ?? ""), String(params.password ?? ""));
  if (!user) return sendHtml(res, 401, loginPage(request, "Wrong username or password."));

  return redirect(res, buildRedirect(request.redirect_uri, { code: issueCode(request, user), state: request.state }));
}

function redirect(res: any, location: string) {
  res.statusCode = 302;
  res.setHeader("Location", location);
  return res.end();
}

function sendHtml(res: any, status: number, html: string) {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.end(html);
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Soundwalk</title>
<style>body{font-family:system-ui,sans-serif;background:#0b0b0f;color:#f4f4f5;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}
main{max-width:360px;width:100%;background:#18181b;border-radius:12px;padding:24px}h1{font-size:1.25rem;margin:0 0 12px}p{color:#a1a1aa;line-height:1.4}
label{display:block;margin:12px 0 4px;font-size:.9rem}input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #3f3f46;background:#09090b;color:#fff;font-size:1rem}
.row{display:flex;gap:8px;margin-top:20px}button{flex:1;padding:10px;border-radius:8px;border:0;font-size:1rem;cursor:pointer}.allow{background:#f4f4f5;color:#09090b}.deny{background:#27272a;color:#f4f4f5}
.err{color:#f87171}</style></head><body><main>${body}</main></body></html>`;
}

function loginPage(request: ValidatedAuthorize, error?: string) {
  const redirectHost = new URL(request.redirect_uri).host;
  const hidden = (
    ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"] as const
  )
    .map((k) => (request[k] ? `<input type="hidden" name="${k}" value="${escapeHtml(request[k]!)}">` : ""))
    .join("");
  return page(
    "Connect Claude",
    `<h1>Connect ${escapeHtml(request.client.client_name)} to Soundwalk</h1>
<p>Sign in with your Soundwalk admin account. <strong>${escapeHtml(redirectHost)}</strong> will be able to read and change gigs, songs and set lists as you.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post">${hidden}<input type="hidden" name="response_type" value="code">
<label for="u">Username</label><input id="u" name="username" autocomplete="username" required>
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button class="deny" name="decision" value="deny" formnovalidate>Cancel</button><button class="allow" name="decision" value="allow">Allow</button></div>
</form>`,
  );
}

// ---------- MCP ----------

async function handleMcp(req: any, res: any, base: string) {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).end();

  const claims = verifyAccessToken(req.headers?.authorization, base);
  if (!claims) {
    res.setHeader(
      "WWW-Authenticate",
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/api/mcp"`,
    );
    return res.status(401).json({ error: "invalid_token", error_description: "Sign in to Soundwalk to use these tools." });
  }

  if (req.method !== "POST") {
    // Stateless server: no standalone SSE stream or sessions to delete.
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  }

  // Tools call the site's own API as the signed-in admin, using a short-lived
  // admin token, so the MCP follows exactly the same rules as the admin pages.
  const adminToken = jwt.sign({ id: claims.sub, username: claims.username }, requireEnv("JWT_SECRET"), {
    expiresIn: "10m",
  });
  const api = new SoundwalkApiClient({ baseUrl: process.env.MCP_API_BASE_URL || base, token: adminToken });

  const server = new McpServer({ name: "soundwalk", version: "0.2.0" }, { instructions: SERVER_INSTRUCTIONS });
  registerTools(server, api);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
