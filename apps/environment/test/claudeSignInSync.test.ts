import { describe, expect, it } from "vitest";

import { cliSignInStore } from "../src/credentials/cliSignIn.ts";
import { sealedStore } from "../src/credentials/sealed.ts";
import { CLAUDE_CREDENTIALS_FILE as FILE, ClaudeSignInSync } from "../src/provider/cli/claudeSignInSync.ts";

const memory = () => {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string) => map.get(key) as T | undefined,
    put: <T>(key: string, value: T) => void map.set(key, structuredClone(value)),
    delete: (key: string) => map.delete(key),
  };
};
const credentials = (name: string, expiresAt: number) =>
  btoa(JSON.stringify({ claudeAiOauth: { accessToken: `a-${name}`, refreshToken: `r-${name}`, expiresAt } }));

const setup = async () => {
  const kv = memory();
  const store = cliSignInStore({ kv, sealed: sealedStore(kv, "k".repeat(64)) });
  const signIn = (file: string) =>
    store.save("claude", "claudeAgent", { files: { [FILE]: file, "claude/.claude.json": "e30=" } });
  await signIn(credentials("old", 1_000));
  const sync = new ClaudeSignInSync(store, "claudeAgent");
  const start = async (key: string) => {
    const home = { file: "" };
    const started = (await sync.current())!;
    home.file = started.files[FILE]!;
    const process = {
      key,
      running: true,
      exit: new Promise<number>(() => undefined),
      onTurn: undefined as ((active: boolean) => void) | undefined,
      place: {
        remote: {
          processAuth: async (input: { put?: Readonly<Record<string, string>> }) => {
            if (input.put !== undefined) home.file = input.put[FILE]!;
            return { [FILE]: home.file };
          },
        },
      },
    };
    sync.follow(process as never, started);
    return { home, process };
  };
  const stored = async () => (await store.load("claude", "claudeAgent"))?.files;
  return { store, sync, signIn, start, stored };
};

describe("ClaudeSignInSync", () => {
  it("keeps the credentials one process renewed, for the next start and for the other live processes", async () => {
    const { sync, start, stored } = await setup();
    const a = await start("a");
    const b = await start("b");
    const renewed = credentials("new", 2_000);
    a.home.file = renewed;
    a.process.onTurn!(false);
    await sync.sync();
    expect(await stored()).toEqual({ [FILE]: renewed, "claude/.claude.json": "e30=" });
    expect(b.home.file).toBe(renewed);
    expect((await start("c")).home.file).toBe(renewed);
  });

  it("never keeps an older or emptied file, and repairs the process that has it", async () => {
    const { sync, start, stored } = await setup();
    const a = await start("a");
    a.home.file = btoa("{}");
    await sync.sync();
    expect((await stored())?.[FILE]).toBe(credentials("old", 1_000));
    expect(a.home.file).toBe(credentials("old", 1_000));
  });

  it("leaves a new sign-in, or a sign-out, alone when a process of the earlier one renews", async () => {
    const { store, sync, signIn, start, stored } = await setup();
    const a = await start("a");
    const generation = store.generation("claude", "claudeAgent")!;
    await signIn(credentials("other", 1_500));
    a.home.file = credentials("new", 2_000);
    await sync.sync();
    expect((await stored())?.[FILE]).toBe(credentials("other", 1_500));
    expect(a.home.file).toBe(credentials("new", 2_000));

    const renewing = store.renew("claude", "claudeAgent", generation, { [FILE]: a.home.file });
    store.delete("claude", "claudeAgent");
    expect(await renewing).toBe(false);
    const current = signIn(credentials("again", 1_000));
    await current;
    const late = store.renew("claude", "claudeAgent", store.generation("claude", "claudeAgent")!, {
      [FILE]: a.home.file,
    });
    store.delete("claude", "claudeAgent");
    expect(await late).toBe(false);
    expect(store.has("claude", "claudeAgent")).toBe(false);
  });
});
