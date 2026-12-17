// A client for the daemon's HTTP API, for the CLI and (later) the TUI. Reads the daemon's secret from the state dir.
import { existsSync, readFileSync } from "node:fs";
import type { FactoryEvent, Health } from "./api.ts";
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

  async function call<T>(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new DaemonError(res.status, data.error ?? `${method} ${path}: ${res.status}`);
    return data;
  }

  // Bytes (an image), not JSON.
  async function bytes(path: string, timeoutMs = 30_000): Promise<Uint8Array> {
    const res = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${secret()}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new DaemonError(res.status, data.error ?? `GET ${path}: ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  return {
    url,
    bytes,
    // The daemon's health, or null when nothing answers on the port.
    async health(timeoutMs = 1000): Promise<Health | null> {
      try {
        const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
        return res.ok ? ((await res.json()) as Health) : null;
      } catch {
        return null;
      }
    },
    // Follows the event log (SSE) from `after`, calling onEvent for each event. Reconnects (from the last event
    // seen) until `signal` aborts; onConnection says when the daemon is reachable or not.
    follow(o: {
      after?: number;
      project?: string;
      signal: AbortSignal;
      onEvent: (e: FactoryEvent) => void;
      onConnection?: (up: boolean) => void;
    }): void {
      let last = o.after;
      const once = async () => {
        const q = new URLSearchParams();
        if (o.project) q.set("project", o.project);
        const res = await fetch(`${url}/events/stream?${q}`, {
          headers: { authorization: `Bearer ${secret()}`, ...(last !== undefined ? { "last-event-id": String(last) } : {}) },
          signal: o.signal,
        });
        if (!res.ok || !res.body) throw new DaemonError(res.status, `event stream: ${res.status}`);
        o.onConnection?.(true);
        const decoder = new TextDecoder();
        let buf = "";
        for await (const chunk of res.body) {
          buf += decoder.decode(chunk, { stream: true });
          const blocks = buf.split("\n\n");
          buf = blocks.pop()!;
          for (const block of blocks) {
            const data = block.split("\n").find((l) => l.startsWith("data: "));
            if (!data) continue;
            const e = JSON.parse(data.slice(6)) as FactoryEvent;
            last = e.seq;
            o.onEvent(e);
          }
        }
      };
      void (async () => {
        while (!o.signal.aborted) {
          try {
            await once();
          } catch {}
          if (o.signal.aborted) return;
          o.onConnection?.(false);
          await new Promise((r) => setTimeout(r, 2000));
        }
      })();
    },
    get: <T>(path: string, timeoutMs?: number) => call<T>("GET", path, undefined, timeoutMs),
    // Slow calls (a clone, a worktree try) pass a longer timeout.
    post: <T>(path: string, body?: unknown, timeoutMs?: number) => call<T>("POST", path, body, timeoutMs),
    patch: <T>(path: string, body: unknown, timeoutMs?: number) => call<T>("PATCH", path, body, timeoutMs),
    del: <T>(path: string, timeoutMs?: number) => call<T>("DELETE", path, undefined, timeoutMs),
  };
}

export type DaemonClient = ReturnType<typeof daemonClient>;
