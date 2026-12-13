// Thin client for the Soundwalk /api endpoints, used by the MCP server.
// Logs in with admin credentials from env vars and re-logs in when the token expires.

export type ApiClientOptions = {
  baseUrl: string;
  username?: string;
  password?: string;
  token?: string;
};

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class SoundwalkApiClient {
  private readonly baseUrl: string;
  private readonly origin: string;
  private token: string | null;
  private loginPromise: Promise<void> | null = null;

  constructor(private readonly options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    // The API only accepts requests whose Origin is the site itself (or localhost).
    this.origin = new URL(this.baseUrl).origin;
    this.token = options.token ?? null;
  }

  // Concurrent callers share one login request.
  private login() {
    this.loginPromise ??= this.doLogin().finally(() => {
      this.loginPromise = null;
    });
    return this.loginPromise;
  }

  private async doLogin() {
    const { username, password } = this.options;
    if (!username || !password) {
      throw new Error(
        "No valid admin token. Set SOUNDWALK_USERNAME and SOUNDWALK_PASSWORD (or SOUNDWALK_TOKEN).",
      );
    }
    const res = await fetch(`${this.baseUrl}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: this.origin },
      body: JSON.stringify({ user_id: username, password }),
    });
    const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
    if (!res.ok || !data.token) {
      throw new ApiError(`Login failed: ${data.error ?? res.status}`, res.status);
    }
    this.token = data.token;
  }

  async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    { query, body }: { query?: Record<string, string | undefined>; body?: unknown } = {},
    retried = false,
  ): Promise<T> {
    if (!this.token) await this.login();
    const tokenUsed = this.token;

    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }

    const headers: Record<string, string> = {
      Origin: this.origin,
      Authorization: `Bearer ${tokenUsed}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (res.status === 401 && !retried && this.options.username) {
      // Only log in again if nobody else has refreshed the token meanwhile.
      if (this.token === tokenUsed) {
        this.token = null;
        await this.login();
      }
      return this.request<T>(method, path, { query, body }, true);
    }

    if (res.status === 204) return undefined as T;

    const text = await res.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      // leave as text
    }

    if (!res.ok) {
      const message =
        data && typeof data === "object" && "error" in data
          ? String((data as { error: unknown }).error)
          : `HTTP ${res.status}`;
      throw new ApiError(`${method} ${path} failed: ${message}`, res.status);
    }

    return data as T;
  }
}

export function clientFromEnv(env: NodeJS.ProcessEnv = process.env) {
  return new SoundwalkApiClient({
    baseUrl: env.SOUNDWALK_BASE_URL || "https://soundwalk.uk",
    username: env.SOUNDWALK_USERNAME,
    password: env.SOUNDWALK_PASSWORD,
    token: env.SOUNDWALK_TOKEN,
  });
}
