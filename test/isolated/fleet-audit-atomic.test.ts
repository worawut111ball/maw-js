import { describe, test, expect, mock } from "bun:test";
import { mkdtempSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// logAudit writes each record with one write() on an O_APPEND fd so concurrent
// maw processes never interleave half lines (ported from upstream #2871).
const dir = join(mkdtempSync(join(tmpdir(), "maw-audit-")), "nested", "config");
mock.module("../../src/core/paths", () => ({ CONFIG_DIR: dir }));

const { logAudit, readAudit } = await import("../../src/core/fleet/audit");

describe("logAudit atomic append", () => {
  test("creates the config dir and appends one JSON line per call", () => {
    logAudit("wake", ["neo"]);
    logAudit("done", ["neo"], "ok");
    const lines = readFileSync(join(dir, "audit.jsonl"), "utf-8").trim().split("\n");
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[1])).toMatchObject({ cmd: "done", args: ["neo"], result: "ok" });
    expect(readAudit(5).length).toBe(2);
  });

  test("a record over 4 KB is dropped whole, never half-written", () => {
    logAudit("send", ["x".repeat(5000)]);
    const lines = readFileSync(join(dir, "audit.jsonl"), "utf-8").trim().split("\n");
    expect(lines.length).toBe(2);
    expect(lines.every(l => { try { JSON.parse(l); return true; } catch { return false; } })).toBe(true);
  });

  test("logAudit never throws to the caller", () => {
    expect(existsSync(dir)).toBe(true);
    expect(() => logAudit("x", [])).not.toThrow();
  });
});
