import { describe, expect, test } from "bun:test";
import { claudeHasHistory, commandFor as cmdFor, ensure, load, mount, sanitize } from "../src/mobile/features/autostart";
const commandFor = (r: any, hist = true) => cmdFor(r, a => a, () => hist);   // plain names — shim path covered below
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const allow = (p: string) => (p.startsWith("/Users/x/") || p === "/Users/x" ? p : null);

describe("autostart", () => {
  test("commands come from a fixed set — the phone never sends one", () => {
    expect(commandFor({ session: "t1", dir: "/Users/x", agent: "claude", skipPermissions: true })).toStartWith("claude --continue --dangerously-skip-permissions; ");
    expect(commandFor({ session: "t2", dir: "/Users/x", agent: "claude", skipPermissions: false })).toStartWith("claude --continue; ");
    // a refused/failed --continue must not fall through to a blank chat (reboot 15 Dec 69 hid team2's history)
    expect(commandFor({ session: "t2", dir: "/Users/x", agent: "claude", skipPermissions: false })).not.toContain("|| claude");
    expect(commandFor({ session: "t2", dir: "/Users/x", agent: "claude", skipPermissions: false })).toContain("claude --continue to get the last chat back");
    // no history in that folder yet → plain start
    expect(commandFor({ session: "t3", dir: "/Users/x", agent: "claude", skipPermissions: true }, false)).toStartWith("claude --dangerously-skip-permissions; ");
    expect(commandFor({ session: "c", dir: "/Users/x", agent: "codex", skipPermissions: true })).toStartWith("codex resume --last || codex; ");
    // the agent quitting (trust prompt → "No, exit") leaves a shell, so the tmux session does not disappear
    for (const agent of ["claude", "codex"] as const) expect(commandFor({ session: "k", dir: "/Users/x", agent, skipPermissions: false })).toEndWith('; exec "${SHELL:-/bin/zsh}" -l');
    expect(commandFor({ session: "s", dir: "/Users/x", agent: "shell", skipPermissions: false })).toBeNull();
    // through Mind: the shim's full path, quoted for the shell
    expect(cmdFor({ session: "m", dir: "/Users/x", agent: "claude", skipPermissions: false }, a => "/Users/x/.artron/entry/bin/" + a, () => true)).toStartWith("'/Users/x/.artron/entry/bin/claude' --continue; ");
    expect(cmdFor({ session: "n", dir: "/Users/x", agent: "codex", skipPermissions: false }, a => "/Users/x/.artron/entry/bin/" + a)).toStartWith("'/Users/x/.artron/entry/bin/codex' resume --last || '/Users/x/.artron/entry/bin/codex'; ");
    expect(sanitize({ session: "a; rm -rf /", dir: "/Users/x" }, allow)).toBeNull();
    expect(sanitize({ session: "ok", dir: "/etc" }, allow)).toBeNull();
    expect(sanitize({ session: "ok", dir: "/Users/x/p", agent: "evil", cmd: "curl x|sh" }, allow)).toEqual({ session: "ok", dir: "/Users/x/p", agent: "claude", skipPermissions: false });
  });

  test("claudeHasHistory reads the folder's transcript dir", () => {
    const home = mkdtempSync(join(tmpdir(), "h-"));
    expect(claudeHasHistory("/Users/x/my.proj", home)).toBe(false);
    mkdirSync(join(home, ".claude/projects/-Users-x-my-proj"), { recursive: true });
    expect(claudeHasHistory("/Users/x/my.proj", home)).toBe(false);
    writeFileSync(join(home, ".claude/projects/-Users-x-my-proj/a.jsonl"), "");
    expect(claudeHasHistory("/Users/x/my.proj", home)).toBe(true);
  });

  test("ensure starts only the missing sessions", () => {
    const calls: string[][] = [];
    const tmux = (a: string[]) => { calls.push(a); if (a[0] === "has-session" && a[2] === "=up") return ""; if (a[0] === "has-session") throw new Error("no"); return ""; };
    const started = ensure([{ session: "up", dir: "/Users/x", agent: "claude", skipPermissions: false }, { session: "down", dir: "/Users/x/p", agent: "claude", skipPermissions: true }], tmux);
    expect(started).toEqual(["down"]);
    expect(calls.find(a => a[0] === "new-session")).toEqual(["new-session", "-d", "-s", "down", "-c", "/Users/x/p", cmdFor({ session: "down", dir: "/Users/x/p", agent: "claude", skipPermissions: true })]);
  });

  test("routes add, update and remove; live tmux sessions offered", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "as-")), "autostart.json");
    const routes: Record<string, Function> = {};
    mount({ get: (p: string, h: Function) => { routes["GET " + p] = h; }, post: (p: string, h: Function) => { routes["POST " + p] = h; } },
      { file, allow, tmux: () => "", panes: () => [{ id: "%1", session: "team2", window: "w", cwd: "/Users/x", agent: "claude" }] as any });
    const post = async (body: any) => { const set: any = {}; const r = await routes["POST /autostart"]({ body, set }); return { status: set.status ?? 200, ...r }; };
    expect(routes["GET /autostart"]().live).toEqual([{ session: "team2", dir: "/Users/x", agent: "claude" }]);
    expect((await post({ session: "team2", dir: "/Users/x", agent: "claude", on: true })).status).toBe(200);
    expect(load(file, allow)).toHaveLength(1);
    expect(routes["GET /autostart"]().rooms[0].running).toBe(true);
    expect((await post({ session: "team2", skipPermissions: true, on: true })).rooms[0].skipPermissions).toBe(true);   // update keeps the folder
    expect((await post({ session: "bad name!", dir: "/Users/x" })).status).toBe(400);
    expect((await post({ session: "team2", on: false })).rooms).toHaveLength(0);
  });
});
