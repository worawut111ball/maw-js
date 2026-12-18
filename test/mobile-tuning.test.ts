import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readTuning, setTuning } from "../src/mobile/features/tuning";

const paths = () => {
  const d = mkdtempSync(join(tmpdir(), "maw-tuning-"));
  const claude = join(d, "settings.json");
  writeFileSync(claude, JSON.stringify({ effortLevel: "high", env: { KEEP: "1", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000" },
    hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "bash mobile-hook.sh" }] }, { hooks: [{ type: "command", command: 'python3 "$HOME/oracle/bin/knowledge-index.py" >/dev/null 2>&1 || true' }] }] } }));
  return { d, p: { claude, caveman: join(d, "caveman", "config.json"), auto: join(d, "auto.json") } };
};
const item = (p: any, k: string) => readTuning(p).find(i => i.key === k)!;

describe("tuning switches", () => {
  test("reads today's state", () => {
    const { p } = paths();
    expect(item(p, "compact")).toMatchObject({ on: true, value: 400000 });
    expect(item(p, "index").on).toBe(true);
    expect(item(p, "caveman")).toMatchObject({ on: true, value: "full" });   // no config → plugin default
    expect(item(p, "autoSwitch").on).toBe(false);
  });
  test("compact off/on keeps the rest of settings.json and backs it up once", () => {
    const { d, p } = paths();
    setTuning("compact", false, null, p);
    let s = JSON.parse(readFileSync(p.claude, "utf8"));
    expect(s.env).toEqual({ KEEP: "1" }); expect(s.effortLevel).toBe("high");
    setTuning("compact", true, 300000, p);
    s = JSON.parse(readFileSync(p.claude, "utf8"));
    expect(s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("300000");
    expect(readdirSync(d).filter(f => f.includes(".bak-tuning-")).length).toBe(1);
  });
  test("index hook off removes only its own group · on adds it once", () => {
    const { p } = paths();
    setTuning("index", false, null, p);
    let g = JSON.parse(readFileSync(p.claude, "utf8")).hooks.SessionEnd;
    expect(g.length).toBe(1); expect(g[0].hooks[0].command).toBe("bash mobile-hook.sh");
    setTuning("index", true, null, p); setTuning("index", true, null, p);
    g = JSON.parse(readFileSync(p.claude, "utf8")).hooks.SessionEnd;
    expect(g.filter((x: any) => x.hooks[0].command.includes("knowledge-index")).length).toBe(1);
  });
  test("rrr-before-compact hook on adds one auto group · off removes it and keeps others", () => {
    const { p } = paths();
    expect(item(p, "rrrCompact").on).toBe(false);
    setTuning("rrrCompact", true, null, p); setTuning("rrrCompact", true, null, p);
    let s = JSON.parse(readFileSync(p.claude, "utf8"));
    expect(s.hooks.PreCompact).toEqual([{ matcher: "auto", hooks: [{ type: "command", command: '"$HOME/oracle/bin/rrr-precompact.sh"', timeout: 10 }] }]);
    expect(item(p, "rrrCompact").on).toBe(true);
    s.hooks.PreCompact.unshift({ matcher: "manual", hooks: [{ type: "command", command: "echo other" }] });
    writeFileSync(p.claude, JSON.stringify(s));
    setTuning("rrrCompact", false, null, p);
    s = JSON.parse(readFileSync(p.claude, "utf8"));
    expect(s.hooks.PreCompact).toEqual([{ matcher: "manual", hooks: [{ type: "command", command: "echo other" }] }]);
    expect(s.hooks.SessionEnd.length).toBe(2);
  });
  test("caveman off → defaultMode off · on with level", () => {
    const { p } = paths();
    setTuning("caveman", false, null, p);
    expect(JSON.parse(readFileSync(p.caveman, "utf8")).defaultMode).toBe("off");
    setTuning("caveman", true, "lite", p);
    expect(item(p, "caveman")).toMatchObject({ on: true, value: "lite" });
  });
  test("auto switch writes on + threshold · unknown key refused", () => {
    const { p } = paths();
    setTuning("autoSwitch", true, 95, p);
    expect(JSON.parse(readFileSync(p.auto, "utf8"))).toMatchObject({ on: true, at: 95 });
    expect(setTuning("nope", true, null, p).ok).toBe(false);
    expect(existsSync(p.auto)).toBe(true);
  });
});

describe("restart-maw", () => {
  test("needs confirm, answers first, then exits so launchd starts a fresh maw", async () => {
    const { mount } = await import("../src/mobile/features/tuning");
    const routes: Record<string, Function> = {}, exits: number[] = [];
    mount({ get: () => {}, post: (p: string, h: Function) => { routes[p] = h; } }, c => exits.push(c));
    const set: any = {};
    expect(routes["/settings/restart-maw"]({ body: {}, set })).toMatchObject({ ok: false });
    expect(set.status).toBe(400);
    expect(exits).toEqual([]);
    expect(routes["/settings/restart-maw"]({ body: { confirm: true }, set: {} })).toMatchObject({ ok: true });
    expect(exits).toEqual([]);                       // not before the answer is sent
    await new Promise(r => setTimeout(r, 800));
    expect(exits).toEqual([0]);
  });
});
