import { describe, test, expect, mock, beforeEach } from "bun:test";

// cleanupWorktree must not force-remove a worktree that has uncommitted changes
// unless the caller asks for it (ported from upstream #2724/#2726).
const calls: string[] = [];
let porcelain = "";

mock.module("../../src/core/transport/ssh", () => ({
  hostExec: async (cmd: string) => {
    calls.push(cmd);
    if (cmd.includes("status --porcelain")) return porcelain;
    if (cmd.includes("rev-parse --abbrev-ref HEAD")) return "agents/1-demo\n";
    return "";
  },
  listSessions: async () => [],
}));
mock.module("../../src/config/ghq-root", () => ({ getGhqRoot: () => "/tmp/ghq-test" }));

const { cleanupWorktree } = await import("../../src/core/fleet/worktrees-cleanup");
const WT = "/tmp/ghq-test/github.com/acme/app.wt-1-demo";

describe("cleanupWorktree dirty guard", () => {
  beforeEach(() => { calls.length = 0; });

  test("dirty worktree is left untouched without force", async () => {
    porcelain = " M src/index.ts\n";
    const log = await cleanupWorktree(WT);
    expect(log.join("\n")).toContain("uncommitted changes");
    expect(calls.some(c => c.includes("worktree remove"))).toBe(false);
    expect(calls.some(c => c.includes("branch -d"))).toBe(false);
  });

  test("dirty worktree is removed with force", async () => {
    porcelain = " M src/index.ts\n";
    await cleanupWorktree(WT, { force: true });
    expect(calls.some(c => c.includes("worktree remove"))).toBe(true);
    expect(calls.some(c => c.includes("status --porcelain"))).toBe(false);
  });

  test("clean worktree is removed without force", async () => {
    porcelain = "";
    const log = await cleanupWorktree(WT);
    expect(calls.some(c => c.includes("worktree remove"))).toBe(true);
    expect(log.join("\n")).toContain("removed worktree");
  });
});
