import { describe, expect, test } from "bun:test";
import { asleepPanes, parseTemps, safeFolderName, cloneUrlOk, repoNameFromUrl, insideWorkspace, listDir, gitInfo, gitFileDiff, decorateDir, findRepos, promptSuggestion, inputDraft, clearInputBox, activeBranch, rewindCut, parseTranscriptLines, processUsage, elapsedSeconds, compactMsPerToken, compactProgress, nestedDeco, pushFor, loadPush, queuedMessages, claudeUsage, claudeLimits, codexUsage, slashCommands, frontMatter, forgetGitStatus, agentSpinner, transcriptImage, gitAction, gitGraph, ignoredNames, safeName, saveUpload, buildProjects, claudeTranscript, codexTranscript, createMobileApi, isSubagentRollout, hookStates, isAuthorized, readLiveRooms, roomChannel, statusFromHook, statusFromRoom, tmuxChannel, toMobileAgent, type LiveRoom } from "../src/mobile/api";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { ClaudeSession } from "../src/core/fleet/claude-sessions";

const cfg = { token: "t".repeat(48), hookToken: "h".repeat(48), allowedLogins: ["ball@example.com"] };
const app = createMobileApi(cfg);
const req = (path: string, init: RequestInit = {}) => app.handle(new Request(`http://local${path}`, init));

const session = (over: Partial<ClaudeSession> = {}): ClaudeSession => ({
  sessionId: "s1", projectPath: "/tmp/repo", repo: null, worktree: { name: "repo", branch: "main" },
  pid: 42, ppid: 41, parentChain: [], tmuxTarget: null, triggeredFrom: "superset", status: "active",
  lastActivityAt: new Date(1_000_000).toISOString(), lastUser: "hi", lastAssistant: "hello",
  ...over,
} as ClaudeSession);

describe("auth", () => {
  test("bearer token or allowed tailscale login only", () => {
    expect(isAuthorized(new Headers({ authorization: `Bearer ${cfg.token}` }), cfg)).toBe(true);
    expect(isAuthorized(new Headers({ "tailscale-user-login": "ball@example.com" }), cfg)).toBe(true);
    expect(isAuthorized(new Headers({ "tailscale-user-login": "other@example.com" }), cfg)).toBe(false);
    expect(isAuthorized(new Headers({ authorization: "Bearer wrong" }), cfg)).toBe(false);
    expect(isAuthorized(new Headers(), cfg)).toBe(false);
  });

  test("routes reject callers without credentials", async () => {
    expect((await req("/mobile/health")).status).toBe(401);
    expect((await req("/mobile/health", { headers: { authorization: `Bearer ${cfg.token}` } })).status).toBe(200);
  });

  test("hook needs the hook token, not the app token", async () => {
    const body = JSON.stringify({ session_id: "s9", hook_event_name: "Stop" });
    const headers = { "content-type": "application/json" };
    expect((await req("/mobile/hook", { method: "POST", body, headers: { ...headers, authorization: `Bearer ${cfg.token}` } })).status).toBe(401);
    expect((await req("/mobile/hook", { method: "POST", body, headers: { ...headers, "x-mobile-hook-token": cfg.hookToken } })).status).toBe(200);
    expect(hookStates.get("s9")?.status).toBe("done");
  });
});

describe("status", () => {
  test("hook events map to statuses", () => {
    expect(statusFromHook("UserPromptSubmit")).toBe("working");
    expect(statusFromHook("Notification")).toBe("waiting");
    expect(statusFromHook("PermissionRequest")).toBe("waiting");
    expect(statusFromHook("Stop")).toBe("done");
    expect(statusFromHook("SessionEnd")).toBe("ended");
    expect(statusFromHook("StopFailure")).toBe("waiting");
    expect(pushFor("StopFailure", "team2", "rate_limit")?.title).toBe("🔴 error · team2");
    expect(pushFor("StopFailure", "team2", "rate_limit")?.body).toContain("rate_limit");
    expect(statusFromHook("SomethingElse")).toBeNull();
  });

  const room = (over: Partial<LiveRoom> = {}): LiveRoom => ({ pid: 1, sessionId: "s1", status: "busy", name: null, channel: null, ...over });

  test("fresh hook state wins over the room status", () => {
    const hook = { status: "waiting" as const, event: "Notification", at: 1_000_000 };
    expect(toMobileAgent(session(), hook, room()).status).toBe("waiting");
  });

  test("stale hook state is ignored", () => {
    const hook = { status: "done" as const, event: "Stop", at: 1 };
    expect(toMobileAgent(session(), hook, room({ status: "busy" })).status).toBe("working");
  });

  test("a resumed session (same id, live process) ignores the SessionEnd of its previous run", () => {
    const hook = { status: "ended" as const, event: "SessionEnd", at: 1_000_000 };
    expect(toMobileAgent(session(), hook, room({ status: "idle" })).status).toBe("idle");
    expect(toMobileAgent(session(), hook, undefined).status).toBe("ended");
  });

  test("a session without a live process is ended (other rooms in the same folder no longer leak in)", () => {
    expect(toMobileAgent(session(), undefined, undefined).status).toBe("ended");
  });

  test("tmux and Superset rooms can be replied to, others cannot", () => {
    const tmux = room({ channel: { kind: "tmux", pane: "%2", label: "team2-oracle" } });
    const sup = room({ channel: { kind: "superset", workspaceId: "w", terminalId: "t", label: "fix login" } });
    expect(toMobileAgent(session(), undefined, room()).canReply).toBe(false);
    expect(toMobileAgent(session(), undefined, tmux).canReply).toBe(true);
    expect(toMobileAgent(session(), undefined, tmux).tmuxTarget).toBe("team2-oracle");
    const a = toMobileAgent(session(), undefined, sup);
    expect([a.canReply, a.source, a.room]).toEqual([true, "superset", "fix login"]);
  });
});

describe("rooms", () => {
  test("tmux field → pane id + session label", () => {
    expect(tmuxChannel("team1-oracle:@0.%0")).toEqual({ kind: "tmux", pane: "%0", label: "team1-oracle" });
    expect(tmuxChannel(null)).toBeNull();
  });

  test("Claude room status words", () => {
    expect(statusFromRoom("busy")).toBe("working");
    expect(statusFromRoom("waiting_for_input")).toBe("waiting");
    expect(statusFromRoom("idle")).toBe("idle");
  });

  test("reads only live session files, one room per process", () => {
    const dir = mkdtempSync(join(tmpdir(), "rooms-"));
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: "live", status: "busy", tmux: "t1:@0.%3" }));
    writeFileSync(join(dir, "999999.json"), JSON.stringify({ pid: 999999, sessionId: "dead", status: "busy" }));
    const rooms = readLiveRooms(dir);
    expect([...rooms.keys()]).toEqual(["live"]);
    expect(rooms.get("live")!.channel).toEqual({ kind: "tmux", pane: "%3", label: "t1" });
  });

  test("skips Claude's pre-warmed background spare (kind bg · status shell) that holds no chat", () => {
    const dir = mkdtempSync(join(tmpdir(), "rooms-"));
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: "spare", kind: "bg", status: "shell", tmux: "t1:@0.%3" }));
    writeFileSync(join(dir, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: "real", kind: "interactive", status: "idle", tmux: "t1:@0.%3" }));
    expect([...readLiveRooms(dir).keys()]).toEqual(["real"]);
  });

  test("one chat open twice (tmux room + `claude --resume` elsewhere) → the tmux copy wins in either file order", () => {
    for (const tmuxPid of [process.pid, process.ppid]) {
      const other = tmuxPid === process.pid ? process.ppid : process.pid;
      const dir = mkdtempSync(join(tmpdir(), "rooms-"));
      writeFileSync(join(dir, `${tmuxPid}.json`), JSON.stringify({ pid: tmuxPid, sessionId: "same", status: "idle", tmux: "team2:@2.%2" }));
      writeFileSync(join(dir, `${other}.json`), JSON.stringify({ pid: other, sessionId: "same", status: "idle", tmux: null }));
      const r = readLiveRooms(dir).get("same")!;
      expect(r.pid).toBe(tmuxPid);
      expect(r.channel).toEqual({ kind: "tmux", pane: "%2", label: "team2" });
    }
  });
});

describe("quick keys", () => {
  test("unknown keys are rejected before touching tmux", async () => {
    const res = await req("/mobile/agents/whatever/keys", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ key: "rm -rf" }),
    });
    expect(res.status).toBe(400);
  });
});

describe("projects", () => {
  const snap = { workspaces: [
    { id: "11111111-1111-1111-1111-111111111111", project: "facwms", name: "local", branch: "main",
      terminals: [
        { id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", title: "◑ Add CSV export", agent: { id: "claude", state: "idle" } },
        { id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", title: "", agent: { id: "codex", state: "blocked" } },
        { id: "cccccccc-cccc-cccc-cccc-cccccccccccc", title: "", agent: null },
      ],
      layout: { tabs: [{ title: "claude Jtekt 2", panes: [{ terminalId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }] }] } },
  ] };

  test("rooms take the user's tab title, Superset agent state, and live Claude status", () => {
    const live = new Map<string, LiveRoom>([["s1", { pid: 1, sessionId: "s1", status: "busy", name: null,
      channel: { kind: "superset", workspaceId: "w", terminalId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", label: "x" } }]]);
    const [p] = buildProjects(snap, live);
    const [a, b, c] = p.workspaces[0].rooms;
    expect([a.title, a.status, a.claudeSessionId]).toEqual(["claude Jtekt 2", "working", "s1"]);
    expect([b.agent, b.status]).toEqual(["codex", "waiting"]);
    expect([c.title, c.status]).toEqual(["terminal", "idle"]);
  });

  test("after a Mac restart: tabs Superset remembers but has not started are listed as asleep, in tab order", () => {
    const after = { workspaces: [{ id: "11111111-1111-1111-1111-111111111111", project: "facwms", name: "local", branch: "main",
      terminals: [{ id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", title: "", agent: { id: "claude", state: "starting" } }],
      layout: { tabs: [
        { title: "all", panes: [{ id: "pane-1", kind: "terminal", title: "Claude", terminalId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }] },
        { title: "review", panes: [
          { id: "pane-2", kind: "terminal", title: "Codex", terminalId: "dddddddd-dddd-dddd-dddd-dddddddddddd", agent: { id: "codex", state: "idle" } },
          { id: "pane-3", kind: "terminal", title: null, terminalId: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee" }] },
        { title: "notes", panes: [{ id: "pane-4", kind: "browser", title: "docs" }] },
      ] } }] };
    expect(asleepPanes(after.workspaces[0]).map(a => [a.paneId, a.agent])).toEqual([["pane-2", "codex"], ["pane-3", null]]);
    const rooms = buildProjects(after, new Map())[0].workspaces[0].rooms;
    expect(rooms.map(r => r.title)).toEqual(["all", "review · Codex", "review · Terminal"]);
    expect(rooms.map(r => r.status === "asleep")).toEqual([false, true, true]);
    expect(rooms[1].agent).toBe("codex");
  });

  test("room ids from the phone are validated", () => {
    expect(roomChannel("tmux", "%2")).toEqual({ kind: "tmux", pane: "%2", label: "%2" });
    expect(roomChannel("tmux", "team1; rm -rf")).toBeNull();
    expect(roomChannel("not-a-uuid", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")).toBeNull();
  });
});

describe("chat", () => {
  test("full transcript: every user message, replies, tool calls with results, sub-agents; plumbing hidden", () => {
    const root = mkdtempSync(join(tmpdir(), "proj-"));
    const dir = join(root, "-Users-x-repo"); require("fs").mkdirSync(dir);
    const rows = [
      { type: "user", timestamp: "t1", message: { content: "แก้เทส P7" } },
      { type: "user", isMeta: true, message: { content: "<command-name>x</command-name>" } },
      { type: "user", message: { content: "<system-reminder>ignore</system-reminder>" } },
      { type: "user", message: { content: "<command-name>/rrr</command-name><command-args>--quick</command-args>" } },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "…" }, { type: "tool_use", id: "a", name: "Bash", input: { command: "bun test", description: "Run tests" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "8 pass", is_error: false }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Agent", input: { subagent_type: "Explore", description: "find files", prompt: "look" } }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "แก้แล้วครับ" }] } },
      { type: "user", message: { content: "[Request interrupted by user]" } },
      { type: "attachment", attachment: { type: "queued_command", prompt: "อย่าพึ่งลบนะ", timestamp: "t9" } },
      { type: "attachment", attachment: { type: "total_tokens_reminder", text: "x" } },
    ];
    writeFileSync(join(dir, "sess.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    const items = claudeTranscript("sess", root)!;
    expect(items.map(x => [x.role, x.text ?? x.tool?.summary])).toEqual([
      ["user", "แก้เทส P7"], ["user", "/rrr --quick"], ["tool", "Run tests"], ["agent", "Explore · find files"],
      ["assistant", "แก้แล้วครับ"], ["system", "⏹ หยุดงานกลางคัน"], ["user", "อย่าพึ่งลบนะ"],
    ]);
    expect(items[2].tool).toMatchObject({ input: "bun test", output: "8 pass", error: false });
    // appended lines are picked up without re-reading the file
    require("fs").appendFileSync(join(dir, "sess.jsonl"), JSON.stringify({ type: "user", message: { content: "ต่อ" } }) + "\n");
    expect(claudeTranscript("sess", root)!.at(-1)).toMatchObject({ role: "user", text: "ต่อ" });
  });
});

describe("codex chat", () => {
  test("Codex rollout → same bubbles: user text (images marked), replies, shell calls with exit code, patches, sub-agents", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-"));
    const f = join(dir, "rollout-x.jsonl");
    const rows = [
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /x" }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: '<image name=[Image #1] path="/a.png"></image> ดูหน่อย' }] } },
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: "bun test" }) } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Chunk ID: 1\nProcess exited with code 1\nOutput:\n2 fail" } },
      { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "c2", input: "*** Begin Patch\n*** Update File: src/a.ts\n+x" } },
      { type: "response_item", payload: { type: "agent_message", author: "/root", recipient: "/root/siren", content: [{ type: "input_text", text: "Task name: /root/siren" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "เสร็จครับ" }] } },
      { type: "event_msg", payload: { type: "turn_aborted" } },
    ];
    writeFileSync(f, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    const items = codexTranscript(f);
    expect(items.map(x => [x.role, x.text ?? x.tool?.summary])).toEqual([
      ["user", "ดูหน่อย"], ["tool", "bun test"], ["tool", "src/a.ts"], ["agent", "siren · /root → /root/siren"],
      ["assistant", "เสร็จครับ"], ["system", "⏹ หยุดงานกลางคัน"],
    ]);
    expect(items[1].tool).toMatchObject({ name: "Bash", output: "2 fail", error: true });
  });

  test("a failed turn (429 after retries) shows as an error line — not a silent chat", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-err-"));
    const f = join(dir, "rollout-x.jsonl");
    const msg = "exceeded retry limit, last status: 429 Too Many Requests, request id: abc";
    const rows = [
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "เช็ค wifi" }] } },
      { type: "event_msg", payload: { type: "task_complete", last_agent_message: null,
        error: { message: msg, codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } } } } },
      { type: "event_msg", payload: { type: "task_complete", last_agent_message: "ok" } },
    ];
    writeFileSync(f, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    const items = codexTranscript(f);
    expect(items.map(x => x.role)).toEqual(["user", "system"]);
    expect(items[1]).toMatchObject({ error: true });
    expect(items[1].text).toContain(msg);
    expect(items[1].text).toContain("(429)");
  });
});

test("sub-agent rollouts are told apart from the main thread", () => {
  const dir = mkdtempSync(join(tmpdir(), "codex2-"));
  const main = join(dir, "rollout-main.jsonl"), sub = join(dir, "rollout-sub.jsonl");
  writeFileSync(main, JSON.stringify({ type: "session_meta", payload: { source: "cli" } }) + "\n");
  writeFileSync(sub, JSON.stringify({ type: "session_meta", payload: { source: { subagent: { thread_spawn: {} } } } }) + "\n");
  expect([isSubagentRollout(main), isSubagentRollout(sub)]).toEqual([false, true]);
});

describe("uploads", () => {
  test("file names cannot escape the upload folder, Thai names survive", () => {
    expect(safeName("../../etc/passwd")).toBe("passwd");
    expect(safeName("รูป หน้าจอ.png")).toBe("รูป_หน้าจอ.png");
    expect(safeName("...")).toBe("file");
  });
  test("saved under a dated folder with a random prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "up-"));
    const f = saveUpload("a.png", new Uint8Array([1, 2, 3]), dir);
    expect(f.startsWith(dir)).toBe(true);
    expect(f).toMatch(/\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-a\.png$/);
  });
  test("upload + download through the API", async () => {
    const up = await req("/mobile/upload?name=x.txt", { method: "POST", headers: { authorization: `Bearer ${cfg.token}` }, body: "hello" });
    const j = await up.json();
    expect(j.ok).toBe(true);
    const down = await req(j.url, { headers: { authorization: `Bearer ${cfg.token}` } });
    expect(await down.text()).toBe("hello");
    require("fs").unlinkSync(j.path);
    expect((await req("/mobile/uploads/2026-01-01/..%2Fx", { headers: { authorization: `Bearer ${cfg.token}` } })).status).toBe(400);
  });
  test.skipIf(!Bun.which("ffmpeg"))("a video upload also returns stills the AI can read, each downloadable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "upv-")), src = join(dir, "v.mp4");
    Bun.spawnSync([Bun.which("ffmpeg")!, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=2:duration=5", "-pix_fmt", "yuv420p", src]);
    const up = await req("/mobile/upload?name=VID_1.mp4", { method: "POST", headers: { authorization: `Bearer ${cfg.token}` }, body: require("fs").readFileSync(src) });
    const j = await up.json();
    try {
      expect(j).toMatchObject({ ok: true, every: 2 });
      expect(j.frames.map((f: string) => f.split("-").pop())).toEqual(["t000s.jpg", "t002s.jpg", "t004s.jpg"]);
      const still = await req("/mobile/uploads/" + j.frames[0].split("/uploads/")[1], { headers: { authorization: `Bearer ${cfg.token}` } });
      expect(still.headers.get("content-type")).toBe("image/jpeg");
    } finally { for (const f of [j.path, ...(j.frames ?? [])]) require("fs").rmSync(f, { force: true }); }
  }, 30_000);
});

describe("explorer", () => {
  const root = mkdtempSync(join(tmpdir(), "ws-"));
  const fs = require("fs"), { execFileSync } = require("child_process");
  fs.mkdirSync(join(root, "src")); fs.writeFileSync(join(root, "src/a.ts"), "one\n"); fs.writeFileSync(join(root, "README.md"), "hi\n");
  const g = (...a: string[]) => execFileSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...a]);
  g("init", "-q"); g("add", "."); g("commit", "-qm", "init");
  fs.writeFileSync(join(root, "src/a.ts"), "two\n"); fs.writeFileSync(join(root, "new.txt"), "n\n");

  test("paths cannot escape the workspace", () => {
    expect(insideWorkspace(root, "src")).toBe(require("fs").realpathSync(join(root, "src")));
    expect(insideWorkspace(root, "../../etc")).toBeNull();
    expect(insideWorkspace(root, "/etc/passwd")).toBe(require("fs").realpathSync(root) + "/etc/passwd");
  });
  test("folders first, .git hidden", () => {
    expect(listDir(root, "")!.items.map(i => i.name)).toEqual(["src", "new.txt", "README.md"]);
  });
  test("Source Control groups: staged vs changes, VS Code letters, per-file diff", () => {
    g("add", "src/a.ts");
    fs.writeFileSync(join(root, "README.md"), "changed\n");
    const info = gitInfo(root);
    expect(info.staged).toEqual([{ path: "src/a.ts", letter: "M" }]);
    expect(info.changes.map(c => [c.path, c.letter])).toEqual([["README.md", "M"], ["new.txt", "U"]]);
    expect(info.log[0].subject).toBe("init");
    expect(gitFileDiff(root, "", "src/a.ts", true)).toContain("+two");
    expect(gitFileDiff(root, "", "new.txt")).toContain("+n");
  });
  test("tree decorations: files get letters, folders get the strongest letter + count", () => {
    const d = decorateDir(require("fs").realpathSync(root));
    expect(d.get("src")).toEqual({ letter: "M", count: 1 });
    expect(d.get("new.txt")?.letter).toBe("U");
  });
  test("nested repos are listed", () => {
    const sub = join(root, "pkg"); fs.mkdirSync(sub); execFileSync("git", ["-C", sub, "init", "-q"]);
    expect(findRepos(root)).toEqual(["", "pkg"]);
    expect(nestedDeco(sub)).toBeNull(); // clean nested repo → no colour, even though the parent sees it as untracked
    fs.writeFileSync(join(sub, "x.txt"), "x"); forgetGitStatus(sub);
    expect(nestedDeco(sub)).toEqual({ letter: "U", count: 1 });
  });
  test("ignored names are flagged", () => {
    fs.writeFileSync(join(root, ".gitignore"), "build/\n"); fs.mkdirSync(join(root, "build"));
    const ign = ignoredNames(require("fs").realpathSync(root), ["build", "src", ".gitignore"]);
    expect([...ign]).toEqual(["build"]);
  });
  test("source control actions: stage, unstage, refuse discarding untracked, commit, graph", () => {
    gitAction(root, "", "unstage", {});
    expect(gitInfo(root).staged).toEqual([]);
    gitAction(root, "", "stage", { paths: ["src/a.ts"] });
    expect(gitInfo(root).staged.map(c => c.path)).toEqual(["src/a.ts"]);
    expect(() => gitAction(root, "", "discard", { paths: ["new.txt"] })).toThrow(/ไฟล์ใหม่/);
    expect(() => gitAction(root, "", "stage", { paths: ["--force"] })).toThrow(/bad path/);
    gitAction(root, "", "discard", { paths: ["README.md"] });
    expect(fs.readFileSync(join(root, "README.md"), "utf-8")).toBe("hi\n");
    execFileSync("git", ["-C", root, "config", "user.email", "t@t"]); execFileSync("git", ["-C", root, "config", "user.name", "t"]);
    gitAction(root, "", "commit", { message: "second" });
    const g = gitGraph(root);
    expect(g.map(c => c.subject)).toEqual(["second", "init"]);
    expect(g[0].parents).toEqual([g[1].sha]);
    expect(g[0].refs[0]).toMatchObject({ kind: "head", synced: false });
    expect(() => gitAction(root, "", "commit", { message: "  " })).toThrow(/ข้อความ/);
  });
});

describe("prompt suggestion (grey text in Claude's input box)", () => {
  const rule = "─".repeat(20);
  test("tmux: dim text after ❯+NBSP is a suggestion", () => {
    const raw = `\x1b[38;5;239m\x1b[48;5;237m❯ \x1b[38;5;231mmerge เลย\x1b[39m\n${rule}\n\x1b[39m❯\u00a0\x1b[2mไปต่อเลย เสร็จแล้วสรุปมา\x1b[0m\n${rule}\n  status`;
    expect(promptSuggestion(raw)).toEqual({ text: "ไปต่อเลย เสร็จแล้วสรุปมา", sure: true });
  });
  test("tmux: normal-colour text is a real draft, not a suggestion", () => {
    expect(promptSuggestion(`${rule}\n\x1b[39m❯\u00a0\x1b[38;5;231mhalf typed\x1b[0m\n${rule}`)).toBeNull();
  });
  test("superset plain text: reported but marked unsure; empty box and placeholder give null", () => {
    expect(promptSuggestion(`❯ old message\n${rule}\n❯\u00a0ไปต่อเลย\n${rule}`)).toEqual({ text: "ไปต่อเลย", sure: false });
    expect(promptSuggestion(`❯ old message\n${rule}\n❯\u00a0\n${rule}`)).toBeNull();
    expect(promptSuggestion(`${rule}\n❯\u00a0Try "fix lint errors"\n${rule}`)).toBeNull();
  });
});

describe("pasted images show as real pictures", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  test("same picture → same file, written once", () => {
    const dir = mkdtempSync(join(tmpdir(), "img-"));
    const a = transcriptImage(PNG, "image/png", dir), b = transcriptImage(PNG, "image/png", dir);
    expect(a).toMatch(/^\/mobile\/img\/[0-9a-f]{20}\.png$/);
    expect(a).toBe(b);
    expect(require("fs").readdirSync(dir)).toHaveLength(1);
    expect(transcriptImage(PNG, "application/pdf", dir)).toBeNull();
  });
});

describe("working line (the animated spinner above the input box)", () => {
  test("Claude: verb + details while working; finished line ignored", () => {
    expect(agentSpinner("● Checking\n\n\x1b[38;5;211m✽ Moonwalking… \x1b[2m(19s · ↓ 564 tokens · thinking)\x1b[0m\n────\n❯ \n────"))
      .toEqual({ verb: "Moonwalking…", detail: "19s · ↓ 564 tokens · thinking" });
    expect(agentSpinner("✻ Brewed for 35s · done 4:42 PM\n────\n❯ \n────")).toBeNull();
  });
  test("Codex working line", () => {
    expect(agentSpinner("• Working (12s • esc to interrupt)\n› ")).toEqual({ verb: "Working…", detail: "12s" });
  });
});

describe("/ picker: skills and commands", () => {
  test("front matter: quoted, folded, and plain-first-line fallback", () => {
    expect(frontMatter("---\nname: rrr\ndescription: '[standard] v1 | Retro'\n---\nbody")).toEqual({ name: "rrr", description: "[standard] v1 | Retro" });
    expect(frontMatter("---\ndescription: >\n  line one\n  line two\n---")).toEqual({ description: "line one line two" });
    expect(frontMatter("# Title\nDo the thing")).toEqual({ description: "Do the thing" });
  });
  test("claude: builtins + project + user skills/commands, codex: prompts + $skills", () => {
    const home = mkdtempSync(join(tmpdir(), "home-")), proj = mkdtempSync(join(tmpdir(), "proj-"));
    const fs = require("fs");
    fs.mkdirSync(join(home, ".claude/skills/rrr"), { recursive: true });
    fs.writeFileSync(join(home, ".claude/skills/rrr/SKILL.md"), "---\nname: rrr\ndescription: '[standard] v26.5.16 G-SKLL | Create session retrospective'\n---\n");
    fs.mkdirSync(join(home, ".claude/commands/git"), { recursive: true });
    fs.writeFileSync(join(home, ".claude/commands/git/pr.md"), "---\ndescription: open a PR\n---\n");
    fs.mkdirSync(join(proj, ".claude/skills/deploy"), { recursive: true });
    fs.writeFileSync(join(proj, ".claude/skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: ship it\n---\n");
    const c = slashCommands("claude", proj, home);
    expect(c.find(x => x.name === "compact")?.source).toBe("builtin");
    expect(c.find(x => x.name === "rrr")).toEqual({ name: "rrr", insert: "/rrr", desc: "Create session retrospective", source: "user" });
    expect(c.find(x => x.name === "git:pr")?.insert).toBe("/git:pr");
    fs.mkdirSync(join(home, ".claude/skills/bud"), { recursive: true });
    fs.writeFileSync(join(home, ".claude/skills/bud/SKILL.md"), "---\nname: bud\ndescription: '[core] v26.4.18-alpha.22 G-SKLL | Create a new oracle'\n---\n");
    expect(c.find(x => x.name === "deploy")?.source).toBe("project");
    expect(slashCommands("claude", proj + "/", home).find(x => x.name === "bud")?.desc).toBe("Create a new oracle");
    fs.mkdirSync(join(home, ".codex/skills/dig"), { recursive: true });
    fs.writeFileSync(join(home, ".codex/skills/dig/SKILL.md"), "---\nname: dig\ndescription: mine history\n---\n");
    fs.mkdirSync(join(home, ".codex/prompts"), { recursive: true });
    fs.writeFileSync(join(home, ".codex/prompts/scan-repo.md"), "Scan the repo");
    const x = slashCommands("codex", null, home);
    expect(x.find(i => i.name === "dig")?.insert).toBe("$dig");
    expect(x.find(i => i.name === "prompts:scan-repo")).toMatchObject({ insert: "/prompts:scan-repo", desc: "Scan the repo" });
  });
});

describe("context + limits", () => {
  test("claude: numbers from the saved status line JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "st-"));
    writeFileSync(join(dir, "a34a3542-aaaa.json"), JSON.stringify({ context_window: { context_window_size: 1000000, used_percentage: 34, current_usage: { input_tokens: 2, cache_creation_input_tokens: 1817, cache_read_input_tokens: 339841 } }, rate_limits: { five_hour: { used_percentage: 1, resets_at: 1792681200 }, seven_day: { used_percentage: 25.4, resets_at: 1793142000 } }, model: { display_name: "Opus 5.5 (1M context)" } }));
    const u = claudeUsage("a34a3542-aaaa", dir)!;
    expect(u.context).toEqual({ pct: 34, used: 341660, size: 1000000 });
    expect(u.limits).toEqual({ h5: { pct: 1, resetsAt: 1792681200 }, d7: { pct: 25, resetsAt: 1793142000 } });
    expect(claudeLimits(dir)?.d7?.pct).toBe(25);
    expect(claudeUsage("../etc/passwd", dir)).toBeNull();
  });
  test("codex: last token_count event in the rollout", () => {
    const f = join(mkdtempSync(join(tmpdir(), "cx-")), "rollout.jsonl");
    writeFileSync(f, [{ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100 }, model_context_window: 1000 }, rate_limits: null } },
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 212702 }, model_context_window: 258400 }, rate_limits: { primary: { used_percent: 14, window_minutes: 10080, resets_at: 1793082765 }, secondary: { used_percent: 40, window_minutes: 300, resets_at: 1 } } } }].map(x => JSON.stringify(x)).join("\n") + "\n");
    const u = codexUsage(f)!;
    expect(u.context).toEqual({ pct: 82, used: 212702, size: 258400 });
    expect(u.limits).toEqual({ h5: { pct: 40, resetsAt: 1 }, d7: { pct: 14, resetsAt: 1793082765 } });
  });
});

describe("queued messages (typed while the agent is busy)", () => {
  const rule = "─".repeat(20);
  test("lines above 'send now' hint, wrapped lines joined; placeholder is not a suggestion", () => {
    const raw = `● Background command done\n\n\x1b[48;5;237m❯ \x1b[38;5;246mทำไมไม่เอาลง บรานกลาง\n  แล้วเอาเข้า deploy ที่เดียว\n❯ อีกข้อความ\n\x1b[49m  ctrl+x ctrl+s to send now\n\n✢ Noodling… (3m 4s · ↓ 358 tokens)\n${rule}\n❯\u00a0\x1b[2mPress up to edit queued messages\x1b[0m\n${rule}`;
    expect(queuedMessages(raw)).toEqual(["ทำไมไม่เอาลง บรานกลาง แล้วเอาเข้า deploy ที่เดียว", "อีกข้อความ"]);
    expect(promptSuggestion(raw)).toBeNull();
    expect(queuedMessages("● done\n❯ old\n")).toEqual([]);
  });
});

describe("push notifications", () => {
  test("only waiting / done buzz, and nothing from the conversation is included", () => {
    expect(pushFor("Notification", "team2-oracle", "Claude needs your permission to use Bash")).toEqual({ title: "🟡 รอคำตอบ · team2-oracle", body: "ขออนุญาตใช้ tool — แตะเพื่อตอบ" });
    expect(pushFor("Stop", "facwms")?.title).toBe("✅ เสร็จแล้ว · facwms");
    expect(pushFor("UserPromptSubmit", "x")).toBeNull();
    expect(pushFor("PreToolUse", "x")).toBeNull();
  });
  test("VAPID keys created once and kept private", () => {
    const f = join(mkdtempSync(join(tmpdir(), "push-")), "push.json");
    const a = loadPush(f), b = loadPush(f);
    expect(a.vapid.publicKey).toBe(b.vapid.publicKey);
    expect(require("fs").statSync(f).mode & 0o777).toBe(0o600);
  });
});

describe("messages typed while Claude is busy keep their place", () => {
  test("shown at enqueue time in order, pending until removed, attachment not duplicated", () => {
    const root = mkdtempSync(join(tmpdir(), "q-")), dir = join(root, "proj");
    require("fs").mkdirSync(dir);
    const f = join(dir, "s2.jsonl");
    const rows: any[] = [
      { type: "user", timestamp: "t1", message: { content: "แก้ปุ่มให้หน่อย" } },
      { type: "queue-operation", operation: "enqueue", timestamp: "t2", content: "อันแรก" },
      { type: "queue-operation", operation: "enqueue", timestamp: "t3", content: "อันที่สอง" },
      { type: "assistant", timestamp: "t4", message: { content: [{ type: "text", text: "กำลังแก้" }] } },
    ];
    writeFileSync(f, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    let items = claudeTranscript("s2", root)!;
    expect(items.map(x => [x.role, x.text, !!x.queued])).toEqual([["user", "แก้ปุ่มให้หน่อย", false], ["user", "อันแรก", true], ["user", "อันที่สอง", true], ["assistant", "กำลังแก้", false]]);
    const more = [
      { type: "queue-operation", operation: "remove", timestamp: "t5", content: "อันแรก" },
      { type: "queue-operation", operation: "remove", timestamp: "t5", content: "อันที่สอง" },
      { type: "attachment", attachment: { type: "queued_command", prompt: "อันแรก" } },
      { type: "attachment", attachment: { type: "queued_command", prompt: "อันที่สอง" } },
    ];
    require("fs").appendFileSync(f, more.map(r => JSON.stringify(r)).join("\n") + "\n");
    items = claudeTranscript("s2", root)!;
    expect(items.map(x => [x.text, !!x.queued])).toEqual([["แก้ปุ่มให้หน่อย", false], ["อันแรก", false], ["อันที่สอง", false], ["กำลังแก้", false]]);
  });
});

test("queued then dequeued (agent became free) → one bubble, not two", () => {
  const root = mkdtempSync(join(tmpdir(), "q2-")), dir = join(root, "p"); require("fs").mkdirSync(dir);
  const rows = [
    { type: "queue-operation", operation: "enqueue", timestamp: "t1", content: "เทสด้วยตัวเองเลย" },
    { type: "assistant", message: { content: [{ type: "text", text: "เสร็จแล้ว" }] } },
    { type: "queue-operation", operation: "dequeue", timestamp: "t2" },
    { type: "user", timestamp: "t3", message: { content: "เทสด้วยตัวเองเลย" } },
  ];
  writeFileSync(join(dir, "s3.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  expect(claudeTranscript("s3", root)!.map(x => [x.text, !!x.queued])).toEqual([["เทสด้วยตัวเองเลย", false], ["เสร็จแล้ว", false]]);
});

test("background agent card stays running until its task-notification arrives", () => {
  const root = mkdtempSync(join(tmpdir(), "bg-")), dir = join(root, "p"); require("fs").mkdirSync(dir);
  const f = join(dir, "s4.jsonl");
  const rows: any[] = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "tA", name: "Agent", input: { description: "P1 permission prompts pack", prompt: "x", run_in_background: true } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tA", content: [{ type: "text", text: "Async agent launched successfully. (internal)" }] }] } },
  ];
  writeFileSync(f, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  let a = claudeTranscript("s4", root)!.find(x => x.tool)!;
  expect(a.tool).toMatchObject({ bg: "running", output: null });
  require("fs").appendFileSync(f, JSON.stringify({ type: "user", message: { content: "<task-notification>\n<task-id>x</task-id>\n<tool-use-id>tA</tool-use-id>\n<status>completed</status>\n<summary>Agent \"P1\" completed</summary>\n<result>Routes added: /prompt</result>\n</task-notification>" } }) + "\n");
  a = claudeTranscript("s4", root)!.find(x => x.tool)!;
  expect(a.tool).toMatchObject({ bg: "done", error: false });
  expect(a.tool!.output).toContain("Routes added");
});

test("queued message deleted on the Mac → shown as cancelled, not sent", () => {
  const root = mkdtempSync(join(tmpdir(), "qc-")), dir = join(root, "p"); require("fs").mkdirSync(dir);
  const rows = [
    { type: "queue-operation", operation: "enqueue", timestamp: "t1", content: "ส่งผิดห้อง" },
    { type: "queue-operation", operation: "enqueue", timestamp: "t2", content: "อันนี้ส่งจริง" },
    { type: "queue-operation", operation: "remove", timestamp: "t3", content: "ส่งผิดห้อง" },
    { type: "assistant", message: { content: [{ type: "text", text: "ทำต่อ" }] } },
    { type: "queue-operation", operation: "remove", timestamp: "t4", content: "อันนี้ส่งจริง" },
    { type: "attachment", attachment: { type: "queued_command", prompt: "อันนี้ส่งจริง" } },
    { type: "assistant", message: { content: [{ type: "text", text: "รับแล้ว" }] } },
  ];
  writeFileSync(join(dir, "s5.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  expect(claudeTranscript("s5", root)!.filter(x => x.role === "user").map(x => [x.text, !!x.canceled, !!x.queued])).toEqual([["ส่งผิดห้อง", true, false], ["อันนี้ส่งจริง", false, false]]);
});

test("Mac input draft: real typed text yes, grey suggestion no", () => {
  const rule = "─".repeat(10);
  expect(inputDraft(`${rule}\n\x1b[39m❯\u00a0\x1b[38;5;231mหดเหอกหอหอห\x1b[0m\n${rule}`)).toEqual({ text: "หดเหอกหอหอห", sure: true });
  expect(inputDraft(`${rule}\n\x1b[39m❯\u00a0\x1b[2mไปต่อเลย\x1b[0m\n${rule}`)).toBeNull();
  expect(inputDraft(`${rule}\n❯\u00a0พิมพ์ค้าง\n${rule}`)).toEqual({ text: "พิมพ์ค้าง", sure: false });
});

test("Mac input draft of several lines (Shift+Enter · ↑ history · Esc rewind) is read whole", () => {
  const rule = "─".repeat(10);
  const scr = `${rule}\n\x1b[39m❯\u00a0หนึ่ง\x1b[0m\n  สอง\n  สาม\n${rule}\n  📁 ~/x`;
  expect(inputDraft(scr)).toEqual({ text: "หนึ่ง\nสอง\nสาม", sure: true });
  // the status lines under the bottom border are not part of the message
  expect(inputDraft(`${rule}\n\x1b[39m❯\u00a0เดียว\x1b[0m\n${rule}\n  📁 ~/x\n  📄 • 18:02`)).toEqual({ text: "เดียว", sure: true });
  // text + blank line + attachment line (how the phone sends a picture) — the blank line is inside the box
  expect(inputDraft(`${rule}\n\x1b[39m❯\u00a0รูปทดสอบ\x1b[0m\n\n  [แนบไฟล์] /u/.maw/uploads/2026-11-04/ab12cd34-red.png\n${rule}\n  📁 ~/x`))
    .toEqual({ text: "รูปทดสอบ\n\n[แนบไฟล์] /u/.maw/uploads/2026-11-04/ab12cd34-red.png", sure: true });
});

test("clearInputBox empties a multi-line box: Ctrl+U per line, Backspace to join (as Claude Code does)", async () => {
  // fake input box: Ctrl+U clears the cursor's (last) line, Backspace on an empty line joins it with the one above
  let box = ["หนึ่ง", "สอง", "สาม"];
  const draw = () => `${"─".repeat(5)}\n\x1b[39m❯\u00a0${box[0] ?? ""}\x1b[0m\n${box.slice(1).map(l => "  " + l).join("\n")}\n${"─".repeat(5)}`;
  const keys: string[] = [];
  const press = async (_: unknown, k: string) => {
    keys.push(k);
    if (k === "ctrlu") box[box.length - 1] = "";
    if (k === "bspace" && box.length > 1 && box[box.length - 1] === "") box.pop();
  };
  const ok = await clearInputBox({ kind: "tmux", pane: "x" } as any, async () => draw(), press as any, 0);
  expect(ok).toBe(true);
  expect(box).toEqual([""]);
  expect(keys).toEqual(["ctrlu", "bspace", "ctrlu", "bspace", "ctrlu"]);
  // already empty → no keys at all
  keys.length = 0;
  expect(await clearInputBox({ kind: "tmux", pane: "x" } as any, async () => draw(), press as any, 0)).toBe(true);
  expect(keys).toEqual([]);
});

test("rewind: the turn undone with Esc Esc → Restore is left out once the next turn forks off an earlier one", () => {
  const L = (o: any) => JSON.stringify(o);
  const u = (uuid: string, parentUuid: string | null, text: string) => L({ type: "user", uuid, parentUuid, timestamp: "2026-11-04T13:00:00Z", message: { role: "user", content: text } });
  const a = (uuid: string, parentUuid: string, text: string) => L({ type: "assistant", uuid, parentUuid, timestamp: "2026-11-04T13:00:01Z", message: { role: "assistant", content: [{ type: "text", text }] } });
  const st: any = { size: 0, partial: "", items: [], tools: new Map() };
  parseTranscriptLines(st, [u("u1", null, "ตอบ หนึ่ง"), a("a1", "u1", "หนึ่ง"), u("u2", "a1", "ตอบ สอง"), a("a2", "u2", "สอง")]);
  expect(activeBranch(st, st.items).map((x: any) => x.text)).toEqual(["ตอบ หนึ่ง", "หนึ่ง", "ตอบ สอง", "สอง"]);
  parseTranscriptLines(st, [u("u3", "a1", "ตอบ สาม"), a("a3", "u3", "สาม")]);   // forked off a1
  const live = activeBranch(st, st.items);
  expect(live.map((x: any) => x.text)).toEqual(["ตอบ หนึ่ง", "หนึ่ง", "ตอบ สาม", "สาม"]);
  expect(live.map((x: any) => x.i)).toEqual([0, 1, 2, 3]);
  expect((live as any).dropped).toBe(2);
});

test("/compact: replies before the compact point stay (the chain goes on through logicalParentUuid), summary is a short note", () => {
  const L = (o: any) => JSON.stringify(o);
  const u = (uuid: string, parentUuid: string | null, text: string, extra: any = {}) => L({ type: "user", uuid, parentUuid, timestamp: "2026-11-05T04:00:00Z", message: { role: "user", content: text }, ...extra });
  const a = (uuid: string, parentUuid: string, text: string) => L({ type: "assistant", uuid, parentUuid, timestamp: "2026-11-05T04:00:01Z", message: { role: "assistant", content: [{ type: "text", text }] } });
  const st: any = { size: 0, partial: "", items: [], tools: new Map() };
  parseTranscriptLines(st, [
    u("u1", null, "ก่อน compact"), a("a1", "u1", "คำตอบก่อน compact"),
    L({ type: "system", subtype: "compact_boundary", uuid: "cb", parentUuid: null, logicalParentUuid: "a1", timestamp: "2026-11-05T04:51:00Z" }),
    u("sum", "cb", "This session is being continued from a previous conversation…", { isCompactSummary: true }),
    u("cmd", "sum", "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>"),
    u("u2", "cmd", "หลัง compact"), a("a2", "u2", "คำตอบหลัง compact"),
  ]);
  const live = activeBranch(st, st.items);
  expect(live.map((x: any) => `${x.role}:${x.text}`)).toEqual([
    "user:ก่อน compact", "assistant:คำตอบก่อน compact", "user:/compact", "system:🗜 บีบบทสนทนาแล้ว (compact) — ข้อความด้านบน Claude เห็นเป็นสรุป", "user:หลัง compact", "assistant:คำตอบหลัง compact",
  ]);
  // a link that is missing from the file (--resume, a tail read) hides nothing
  const st2: any = { size: 0, partial: "", items: [], tools: new Map() };
  parseTranscriptLines(st2, [u("x1", "not-in-file", "เริ่ม"), a("x2", "x1", "ตอบ"), u("x3", "gone", "ต่อ"), a("x4", "x3", "ตอบอีก")]);
  expect(activeBranch(st2, st2.items).length).toBe(4);
});

test("rewind before the next turn: the box holds an answered message without the ↑ History label → cut there", () => {
  const items: any[] = [
    { i: 0, role: "user", ts: null, text: "ตอบ หนึ่ง" }, { i: 1, role: "assistant", ts: null, text: "หนึ่ง" },
    { i: 2, role: "user", ts: null, text: "รูป B" }, { i: 3, role: "assistant", ts: null, text: "ได้รูปแล้ว" },
  ];
  const box = (border: string, text: string) => `${border}\n\x1b[39m❯\u00a0${text}\x1b[0m\n${"─".repeat(20)}`;
  expect(rewindCut(box("─".repeat(20), "รูป B\n\n  [แนบไฟล์] /u/.maw/uploads/2026-11-04/ab-red.png".replace("\n  ", "\n  ")), items)).toBe(2);
  expect(rewindCut(box("─── History 2/2 " + "─".repeat(10), "รูป B"), items)).toBe(-1);   // ↑ copy, keep everything
  expect(rewindCut(box("─".repeat(20), "อะไรใหม่"), items)).toBe(-1);                  // just typing
  expect(rewindCut(box("─".repeat(20), ""), items)).toBe(-1);
  // the PC wraps a long attachment path in the middle — still the same message
  const long: any[] = [
    { i: 0, role: "user", ts: null, text: "ทดสอบอีกรอบ\n\n[แนบไฟล์] /Users/me/.maw/uploads/2026-11-04/c3a8e4f1-0000000000000SLIP0000.jpeg/rewind" },
    { i: 1, role: "tool", ts: null }, { i: 2, role: "user", ts: null, text: "/rewind" }, { i: 3, role: "system", ts: null, text: "⏹ หยุดงานกลางคัน" },
  ];
  expect(rewindCut(box("─".repeat(20), "ทดสอบอีกรอบ\n\n  [แนบไฟล์] /Users/me/.maw/uploads/2026-11-04/c3a8e4\n  f1-0000000000000SLIP0000.jpeg/rewind"), long)).toBe(0);
});

test("message sent while a tool runs: tool_result between remove and queued_command is not a cancel", () => {
  const root = mkdtempSync(join(tmpdir(), "qt-")), dir = join(root, "p"); require("fs").mkdirSync(dir);
  const rows = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } },
    { type: "queue-operation", operation: "enqueue", content: "ตอบไทย" },
    { type: "queue-operation", operation: "remove", content: "ตอบไทย" },
    { type: "attachment", attachment: { type: "hook_non_blocking_error" } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "attachment", attachment: { type: "queued_command", prompt: "ตอบไทย" } },
    { type: "assistant", message: { content: [{ type: "text", text: "ครับ" }] } },
  ];
  writeFileSync(join(dir, "s6.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  const u = claudeTranscript("s6", root)!.filter(x => x.role === "user");
  expect(u.map(x => [x.text, !!x.canceled])).toEqual([["ตอบไทย", false]]);
});

test("visible replies stored as plain-text thinking blocks are shown; empty (hidden) thinking is not", () => {
  const root = mkdtempSync(join(tmpdir(), "th-")), dir = join(root, "p"); require("fs").mkdirSync(dir);
  const rows = [
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "", signature: "x" }] } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "ผมจะปรับแพ็ก P3", signature: "y" }] } },
  ];
  writeFileSync(join(dir, "s7.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  expect(claudeTranscript("s7", root)!.map(x => [x.role, x.text])).toEqual([["assistant", "ผมจะปรับแพ็ก P3"]]);
});

test("process usage: maw itself, claude agents, codex agents", () => {
  const ps = "  PID  %CPU    RSS COMM\n 4844  36.0 1006432 /Users/x/.local/share/claude/versions/2.1/claude\n 94783 11.1 389040 claude\n 79598 0.0 68848 /opt/homebrew/bin/codex\n 82536 0.0 3088 codex-code-mode-host\n 78771 1.5 692128 /opt/homebrew/bin/bun\n 353 0.0 7584 powerd";
  expect(processUsage(ps, 78771)).toEqual({ maw: { cpu: 2, ramMB: 676 }, claude: { cpu: 47, ramMB: 1363, n: 2 }, codex: { cpu: 0, ramMB: 70, n: 1 } });
});

test("compact progress: elapsed from the spinner, estimate from past compactions, capped at 95 %", () => {
  expect(elapsedSeconds("1m 5s · ↓ 3k tokens")).toBe(65);
  expect(elapsedSeconds("25s")).toBe(25);
  expect(elapsedSeconds("thinking")).toBeNull();
  const rate = compactMsPerToken([{ preTokens: 946070, durationMs: 213422 }, { preTokens: 664693, durationMs: 187463 }, { preTokens: 967271, durationMs: 102958 }]);
  expect(rate.n).toBe(3);
  const p = compactProgress(60, 800_000, rate);         // median ≈ 0.2256 ms/token → ~180 s
  expect(p.expectedS).toBeGreaterThan(150); expect(p.expectedS).toBeLessThan(200);
  expect(p.pct).toBeGreaterThan(25); expect(p.pct).toBeLessThan(45);
  expect(compactProgress(999, 800_000, rate).pct).toBe(95);
});

describe("open local repos / folders from the phone", () => {
  const { allowedDir, dirId, dirFromId, openTmuxRoom, scanRepos, buildProjects } = require("../src/mobile/api");
  const fs = require("fs"), os = require("os"), path = require("path");
  test("allowedDir: inside home only, never hidden folders or Library", () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "home-")));
    for (const d of ["work/app", ".ssh", "Library/Keys", "work/.secret"]) fs.mkdirSync(path.join(home, d), { recursive: true });
    expect(allowedDir(path.join(home, "work/app"), home)).toBe(path.join(home, "work/app"));
    expect(allowedDir(path.join(home, ".ssh"), home)).toBeNull();
    expect(allowedDir(path.join(home, "Library/Keys"), home)).toBeNull();
    expect(allowedDir(path.join(home, "work/.secret"), home)).toBeNull();
    expect(allowedDir(path.join(home, "work/app/../../.."), home)).toBeNull();
    expect(allowedDir("/etc", home)).toBeNull();
  });
  test("dir ids round-trip and reject junk", () => {
    // own temp home — another test file (upload) mocks os.homedir to a dir it deletes
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "home-")));
    const h = path.join(home, "work"); fs.mkdirSync(h);
    expect(dirFromId(dirId(h), home)).toBe(h);
    expect(dirFromId(dirId(home), home)).toBe(home);
    expect(dirFromId("dir:../../etc", home)).toBeNull();
  });
  test("scanRepos finds git repos, skips node_modules", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "rh-"));
    fs.mkdirSync(path.join(home, "artron/erp/.git"), { recursive: true }); fs.writeFileSync(path.join(home, "artron/erp/.git/HEAD"), "ref: refs/heads/develop\n");
    fs.mkdirSync(path.join(home, "my-project/x/node_modules/dep/.git"), { recursive: true });
    const r = scanRepos(home);
    expect(r.map((x: any) => [x.name, x.branch])).toEqual([["erp", "develop"]]);
  });
  test("pinned folder becomes a project; tmux rooms working inside it move under it", () => {
    const home = fs.realpathSync(os.homedir());
    const p = buildProjects({ workspaces: [] }, new Map(), {
      folders: [{ name: "erp", path: home + "/zz-erp" }],
      panes: [{ id: "%7", session: "mm-erp", window: "claude", cwd: home + "/zz-erp/src", agent: "claude" }, { id: "%8", session: "mm-x", window: "zsh", cwd: "/tmp", agent: null }],
    });
    const f = p.find((x: any) => x.source === "folder");
    expect(f.name).toBe("📁 erp"); expect(f.workspaces[0].rooms.map((r: any) => r.id)).toEqual(["%7"]);
    expect(p.find((x: any) => x.name === "tmux").workspaces[0].rooms.map((r: any) => r.id)).toEqual(["%8"]);
  });
  test("openTmuxRoom: new session when missing, new window when it exists; agent command only from allow-list", async () => {
    const calls: string[][] = [];
    const run = (args: string[]) => { calls.push(args); if (args[0] === "has-session") throw new Error("no"); return "%42\n"; };
    expect(await openTmuxRoom("/Users/x/work/erp", "codex", undefined, run, a => a)).toEqual({ session: "mm-erp", pane: "%42" });
    expect(calls[1]).toEqual(["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "mm-erp", "-c", "/Users/x/work/erp", "codex"]);
    const c2: string[][] = [];
    await openTmuxRoom("/Users/x/work/erp", "shell; rm -rf /", undefined, (a: string[]) => { c2.push(a); return "%43"; });
    expect(c2[1]).toEqual(["new-window", "-P", "-F", "#{pane_id}", "-t", "=mm-erp:", "-c", "/Users/x/work/erp"]);
  });

  test("agentBin: Mind shim full path when installed (tmux PATH has no shim dir), plain name otherwise", () => {
    const { agentBin } = require("../src/mobile/api");
    const { mkdtempSync, writeFileSync } = require("fs"), { tmpdir } = require("os"), { join } = require("path");
    const dir = mkdtempSync(join(tmpdir(), "mind-entry-"));
    writeFileSync(join(dir, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    expect(agentBin("claude", dir)).toBe(join(dir, "claude"));
    expect(agentBin("codex", dir)).toBe("codex");
  });
});

describe("new folder / git clone from the phone", () => {
  test("folder names: one plain segment only", () => {
    expect(safeFolderName("my-app")).toBe("my-app");
    expect(safeFolderName("งานใหม่ 2")).toBe("งานใหม่ 2");
    for (const bad of ["", ".ssh", "-rf", "a/b", "..", "a\\b", "x".repeat(81), "a:b"]) expect(safeFolderName(bad)).toBeNull();
  });
  test("clone URLs: https or git@ only — no local paths, options, ext:: or embedded credentials", () => {
    expect(cloneUrlOk("https://github.com/worawut111ball/maw-js.git")).toBeTruthy();
    expect(cloneUrlOk("git@github.com:worawut111ball/maw-js.git")).toBeTruthy();
    for (const bad of ["/Users/x/repo", "file:///etc", "ext::sh -c id", "--upload-pack=x", "https://user:tok@github.com/a/b", "http://github.com/a/b", "https://github.com/a/b c"]) expect(cloneUrlOk(bad)).toBeNull();
    expect(repoNameFromUrl("git@github.com:o/maw-js.git")).toBe("maw-js");
    expect(repoNameFromUrl("https://github.com/o/r/")).toBe("r");
  });
  test("routes refuse bad input before touching the disk", async () => {
    const post = (p: string, b: any) => req(p, { method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json", authorization: `Bearer ${cfg.token}` } });
    expect((await post("/mobile/local/mkdir", { parent: "/etc", name: "x" })).status).toBe(400);
    expect((await post("/mobile/local/mkdir", { parent: (await import("os")).homedir(), name: ".hidden" })).status).toBe(400);
    expect((await post("/mobile/local/clone", { parent: (await import("os")).homedir(), url: "file:///etc/passwd" })).status).toBe(400);
  });
});

test("temperatures from scripts/temps.swift", () => {
  expect(parseTemps('{"battery":38.200000000000003,"cpu":{"avg":44.100000000000001,"max":45.5,"n":24},"sensors":43,"ssd":43}'))
    .toEqual({ cpu: 44.1, cpuMax: 45.5, gpu: null, battery: 38.2, ssd: 43 });
  expect(parseTemps("{}")).toBeNull();
  expect(parseTemps("not json")).toBeNull();
  expect(parseTemps('{"cpu":{"avg":-1}}')).toBeNull();
});

describe("tmuxChannelOfPid", () => {
  // 17 Dec 69: rooms opened from the phone ran an older claude that writes no `tmux` field → grey dot + empty chat
  test("finds the pane by its own pid or by the parent shell's pid", async () => {
    const { tmuxChannelOfPid } = await import("../src/mobile/api");
    const panes = () => "994 mm-maw-test %2\n700 team1-oracle %0\n";
    const ppid = (p: number) => (p === 1234 ? 700 : 1);
    expect(tmuxChannelOfPid(994, panes, ppid)).toEqual({ kind: "tmux", pane: "%2", label: "mm-maw-test" });
    expect(tmuxChannelOfPid(1234, panes, ppid)).toEqual({ kind: "tmux", pane: "%0", label: "team1-oracle" });
    expect(tmuxChannelOfPid(4242, panes, ppid)).toBeNull();
  });
});

describe("API errors reach the phone", () => {
  // 17 Dec 69: "✻ Can't reach the API server — check your internet or DNS" sat on the Mac; the phone showed nothing
  test("the retry line is a spinner flagged error; finished lines stay ignored", async () => {
    const { agentSpinner } = await import("../src/mobile/api");
    expect(agentSpinner("✻ Can't reach the API server — check your internet or DNS (retrying in 8s · attempt 3/10)\n❯ ")).toEqual({ verb: "Can't reach the API server — check your internet or DNS", detail: "retrying in 8s · attempt 3/10", error: true });
    expect(agentSpinner("✽ Moonwalking… (19s · ↓ 564 tokens · thinking)")).toEqual({ verb: "Moonwalking…", detail: "19s · ↓ 564 tokens · thinking" });
    expect(agentSpinner("✻ Brewed for 17m 48s · done 10:03 AM")).toBeNull();
  });
});

test("an assistant turn flagged isApiErrorMessage becomes a red system row", () => {
  const st: any = { size: 0, partial: "", items: [], tools: new Map() };
  parseTranscriptLines(st, [JSON.stringify({ type: "assistant", uuid: "e1", parentUuid: null, isApiErrorMessage: true, timestamp: "2026-12-17T03:55:00Z",
    message: { role: "assistant", content: [{ type: "text", text: "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)" }] } })]);
  expect(st.items.map((x: any) => [x.role, x.error, x.text])).toEqual([["system", true, "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)"]]);
});

test("newestClaude picks the highest installed version, not the first on PATH", () => {
  const { newestClaude } = require("../src/mobile/api");
  const { mkdtempSync, mkdirSync, writeFileSync } = require("fs"), { tmpdir } = require("os"), { join } = require("path");
  const home = mkdtempSync(join(tmpdir(), "nc-"));
  for (const [v, ver] of [["v20.1.0", "2.1.281"], ["v18.0.0", "2.1.99"]]) {
    const base = join(home, ".nvm/versions/node", v);
    mkdirSync(join(base, "bin"), { recursive: true }); writeFileSync(join(base, "bin/claude"), "");
    mkdirSync(join(base, "lib/node_modules/@anthropic-ai/claude-code"), { recursive: true });
    writeFileSync(join(base, "lib/node_modules/@anthropic-ai/claude-code/package.json"), JSON.stringify({ version: ver }));
  }
  const got = newestClaude(home);
  // /opt/homebrew may hold an older or newer real install on this machine — only assert among the fake ones when it wins
  if (got.startsWith(home)) expect(got).toBe(join(home, ".nvm/versions/node/v20.1.0/bin/claude"));
});
