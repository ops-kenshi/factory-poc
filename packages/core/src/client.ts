// A client for the daemon's HTTP API, for the CLI and (later) the TUI. Reads the daemon's secret from the state dir.
import { existsSync, readFileSync } from "node:fs";
import type { Health } from "./api.ts";
import { type MachineConfig, statePaths } from "./config.ts";

export class DaemonError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function daemonClient(config: Pick<MachineConfig, "home" | "port">) {
  const url = `http://127.0.0.1:${config.port}`;
  const secret = () => {
    const file = statePaths(config.home).auth;
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  };

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new DaemonError(res.status, data.error ?? `${method} ${path}: ${res.status}`);
    return data;
  }

  return {
    url,
    // The daemon's health, or null when nothing answers on the port.
    async health(timeoutMs = 1000): Promise<Health | null> {
      try {
        const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
        return res.ok ? ((await res.json()) as Health) : null;
      } catch {
        return null;
      }
    },
    get: <T>(path: string) => call<T>("GET", path),
    post: <T>(path: string, body?: unknown) => call<T>("POST", path, body),
    patch: <T>(path: string, body: unknown) => call<T>("PATCH", path, body),
  };
}

export type DaemonClient = ReturnType<typeof daemonClient>;
