// @effect-diagnostics globalTimers:off globalDate:off
// Claude Code renews its sign-in itself, in the ephemeral home of whichever process needed it, and Anthropic replaces the
// refresh token each time: the sealed copy and every other live process then hold one that no longer works. This keeps the
// newest: read back from the processes, sealed, and handed to the ones still on an older one.
//
// Of the credentials it reads only `expiresAt`, to tell which copy is newer.
import type { ChannelProcess } from "../../agents/processChannel.ts";
import type { CliSignInBundle, CliSignInStore } from "../../credentials/cliSignIn.ts";
import { workersLog } from "../../platform/workersLog.ts";
import { CLAUDE_SIGN_IN_DRIVER } from "./claudeAuth.ts";

export const CLAUDE_CREDENTIALS_FILE = "claude/.credentials.json";

/** How often a turn's credentials are looked at while they are due for renewal. */
export const SYNC_EVERY_MS = 15_000;
/** Claude Code renews shortly before the expiry: within this long of it, a turn's credentials may change. */
export const RENEWAL_WINDOW_MS = 15 * 60_000;
/** The longest one read or write in a Container is waited for, so a stuck one does not stop the later passes. */
export const AUTH_CALL_TIMEOUT_MS = 30_000;
/** The longest a start waits for the live processes' credentials (a slow Container must not hold up a new thread). */
export const SYNC_BEFORE_START_MS = 5_000;

/** `work`, or undefined once `ms` have passed. */
const within = async <T>(ms: number, work: Promise<T>): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

type SyncedProcess = Pick<ChannelProcess, "key" | "running" | "place" | "onTurn" | "exit">;

interface Live {
  readonly process: SyncedProcess;
  readonly generation: string;
  expiresAt: number;
  timer: ReturnType<typeof setInterval> | undefined;
}

export interface ClaudeSignIn {
  readonly files: CliSignInBundle["files"];
  readonly generation: string;
}

/** When the credentials' access token expires (ms), or undefined for a file that is not a usable sign-in. */
export const credentialsExpiry = (base64: string | undefined): number | undefined => {
  if (base64 === undefined) return undefined;
  try {
    const oauth = (
      JSON.parse(atob(base64)) as {
        claudeAiOauth?: { accessToken?: unknown; refreshToken?: unknown; expiresAt?: unknown };
      }
    ).claudeAiOauth;
    return typeof oauth?.accessToken === "string" &&
      oauth.accessToken !== "" &&
      typeof oauth.refreshToken === "string" &&
      oauth.refreshToken !== "" &&
      typeof oauth.expiresAt === "number" &&
      Number.isFinite(oauth.expiresAt)
      ? oauth.expiresAt
      : undefined;
  } catch {
    return undefined;
  }
};

export class ClaudeSignInSync {
  readonly #store: CliSignInStore;
  readonly #instanceId: string;
  readonly #live = new Map<string, Live>();
  #running: Promise<void> | undefined;
  #again = false;

  constructor(store: CliSignInStore, instanceId: string) {
    this.#store = store;
    this.#instanceId = instanceId;
  }

  /** The newest sign-in, for a process about to start. */
  async current(): Promise<ClaudeSignIn | undefined> {
    if (this.#live.size > 0) await within(SYNC_BEFORE_START_MS, this.sync());
    const generation = this.#store.generation(CLAUDE_SIGN_IN_DRIVER, this.#instanceId);
    if (generation === undefined) return undefined;
    const bundle = await this.#store.load(CLAUDE_SIGN_IN_DRIVER, this.#instanceId).catch(() => undefined);
    return bundle === undefined ? undefined : { files: bundle.files, generation };
  }

  /** Follows a process started with `signIn` until it exits. */
  follow(process: SyncedProcess, signIn: ClaudeSignIn): void {
    const live: Live = {
      process,
      generation: signIn.generation,
      expiresAt: credentialsExpiry(signIn.files[CLAUDE_CREDENTIALS_FILE]) ?? 0,
      timer: undefined,
    };
    this.#live.set(process.key, live);
    const stop = () => {
      clearInterval(live.timer);
      live.timer = undefined;
    };
    process.onTurn = (active) => {
      stop();
      if (!active) {
        void this.sync();
        return;
      }
      live.timer = setInterval(() => {
        if (Date.now() >= live.expiresAt - RENEWAL_WINDOW_MS) void this.sync();
      }, SYNC_EVERY_MS);
    };
    void process.exit.then(() => {
      stop();
      this.#live.delete(process.key);
    });
  }

  /** One pass at a time; a call during one gets a pass that starts after it. Never rejects. */
  sync(): Promise<void> {
    if (this.#running !== undefined) {
      this.#again = true;
      return this.#running;
    }
    this.#running = (async () => {
      do {
        this.#again = false;
        await this.#pass().catch((error: unknown) => {
          workersLog("warn", { t3flare: "claude-sign-in-sync-failed", error: String(error) });
        });
      } while (this.#again);
      this.#running = undefined;
    })();
    return this.#running;
  }

  async #auth(live: Live, put?: string): Promise<string | undefined> {
    try {
      const call = live.process.place.remote.processAuth?.({
        key: live.process.key,
        files: [CLAUDE_CREDENTIALS_FILE],
        ...(put === undefined ? {} : { put: { [CLAUDE_CREDENTIALS_FILE]: put } }),
      });
      const files = call === undefined ? undefined : await within(AUTH_CALL_TIMEOUT_MS, call);
      return files?.[CLAUDE_CREDENTIALS_FILE];
    } catch (error) {
      workersLog("warn", { t3flare: "claude-sign-in-read-failed", key: live.process.key, error: String(error) });
      return undefined;
    }
  }

  async #pass(): Promise<void> {
    const generation = this.#store.generation(CLAUDE_SIGN_IN_DRIVER, this.#instanceId);
    if (generation === undefined) return;
    const live = [...this.#live.values()].filter((one) => one.process.running && one.generation === generation);
    if (live.length === 0) return;
    const stored = await this.#store.load(CLAUDE_SIGN_IN_DRIVER, this.#instanceId);
    let newest = stored?.files[CLAUDE_CREDENTIALS_FILE];
    const storedExpiry = credentialsExpiry(newest) ?? 0;
    let newestExpiry = storedExpiry;
    await Promise.all(
      live.map(async (one) => {
        const file = await this.#auth(one);
        const expiresAt = credentialsExpiry(file);
        // Claude Code empties its file when a renewal is refused: that process is behind whatever is newest.
        one.expiresAt = expiresAt ?? 0;
        if (expiresAt !== undefined && expiresAt > newestExpiry) {
          newest = file;
          newestExpiry = expiresAt;
        }
      }),
    );
    if (newest === undefined) return;
    if (newestExpiry > storedExpiry) {
      const kept = await this.#store.renew(CLAUDE_SIGN_IN_DRIVER, this.#instanceId, generation, {
        [CLAUDE_CREDENTIALS_FILE]: newest,
      });
      if (!kept) return;
      workersLog("log", { t3flare: "claude-sign-in-renewed", processes: live.length });
    }
    const credentials = newest;
    await Promise.all(
      live
        .filter((one) => one.process.running && one.expiresAt < newestExpiry)
        .map(async (one) => {
          const written = credentialsExpiry(await this.#auth(one, credentials));
          if (written !== undefined) one.expiresAt = written;
        }),
    );
  }
}

/** One per store, so one per Environment DO instance: a warm isolate outlives `ctx.abort()`. */
const syncs = new WeakMap<CliSignInStore, ClaudeSignInSync>();

export const claudeSignInSyncOf = (store: CliSignInStore, instanceId: string): ClaudeSignInSync => {
  let sync = syncs.get(store);
  if (sync === undefined) {
    sync = new ClaudeSignInSync(store, instanceId);
    syncs.set(store, sync);
  }
  return sync;
};
