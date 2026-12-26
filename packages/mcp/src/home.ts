import { appendFileSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Address, PermitStorage } from "@veiltab/client";
import { ToolError } from "./server.js";

export interface Config {
  /** The wallet whose tabs may be read. Its key is never stored here. */
  address: Address;
  seller: { agentId: string } | { url: string };
  tab: Address;
  expiresAt: string;
}

export interface Home {
  dir: string;
  config(): Config | null;
  save(config: Config): void;
  permits: PermitStorage;
  forget(): void;
  /** Small files for the paying tool: its policy, unfinished calls and log. */
  read<T>(name: string): T | null;
  write(name: string, value: unknown): void;
  remove(name: string): void;
  append(name: string, line: object): void;
  lines<T>(name: string): T[];
  /** Run one thing at a time across every server on this machine that uses this folder. */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
}

const LOCK_STALE_MS = 5 * 60_000;
const LOCK_WAIT_MS = 30_000;

/** ~/.veiltab, or VEILTAB_HOME. The permit file lets its reader see this wallet's amounts, so only the owner can open it. */
export function openHome(dir = resolve(process.env.VEILTAB_HOME ?? join(homedir(), ".veiltab"))): Home {
  const configFile = join(dir, "mcp.json");
  const permitFile = join(dir, "read-permit.json");
  const read = <T>(file: string): T | null => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as T;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(`${file} is unreadable: ${(e as Error).message}`);
    }
  };
  const write = (file: string, value: unknown) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const next = `${file}.${process.pid}.tmp`;
    writeFileSync(next, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    renameSync(next, file);
  };
  const entries = () => read<Record<string, unknown>>(permitFile) ?? {};
  return {
    dir,
    config: () => read<Config>(configFile),
    save: (config) => write(configFile, config),
    permits: {
      get: async <T>(key: string) => (entries()[key] as T | undefined) ?? null,
      set: async (key, value) => write(permitFile, { ...entries(), [key]: value }),
      delete: async (key) => {
        const { [key]: _gone, ...rest } = entries();
        write(permitFile, rest);
      },
    },
    forget() {
      rmSync(configFile, { force: true });
      rmSync(permitFile, { force: true });
    },
    read: (name) => read(join(dir, name)),
    write: (name, value) => write(join(dir, name), value),
    remove: (name) => rmSync(join(dir, name), { force: true }),
    append(name, line) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(join(dir, name), JSON.stringify(line) + "\n", { mode: 0o600 });
    },
    lines<T>(name: string) {
      try {
        return readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
      }
    },
    async exclusive(fn) {
      const lock = join(dir, "pay.lock");
      const deadline = Date.now() + LOCK_WAIT_MS;
      for (;;) {
        try {
          mkdirSync(lock);
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          try {
            if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmdirSync(lock);
          } catch {
            // Released or replaced by another server in the meantime.
          }
          if (Date.now() > deadline) throw new ToolError("BUSY", "another paid call is still running; try again later");
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      // A call can outlast the limit when decryption is slow. While it runs, the lock stays fresh, so nobody takes it for abandoned.
      const alive = setInterval(() => {
        try {
          utimesSync(lock, new Date(), new Date());
        } catch {
          // The folder was removed by hand.
        }
      }, LOCK_STALE_MS / 5);
      try {
        return await fn();
      } finally {
        clearInterval(alive);
        rmSync(lock, { recursive: true, force: true });
      }
    },
  };
}
