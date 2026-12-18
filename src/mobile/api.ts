import { createContinuityWriteGuard, createContinuityWriteAttempt, continuityWriteFailure, type ContinuityWriteOptions } from './continuity/write-guard';
/**
 * Mobile API — phone-friendly view of every coding agent on this machine.
 *
 * Mounted at /mobile (NOT under /api) so `tailscale serve --set-path /mobile`
 * can expose only this surface. The /api write routes trust loopback callers,
 * and tailscale serve proxies from 127.0.0.1 — never expose /api to the tailnet.
 *
 * Auth (every route except /mobile/hook):
 *   - `Authorization: Bearer <token>` from ~/.maw/mobile.json, or
 *   - `Tailscale-User-Login` header matching `allowedLogins` in the same file.
 * /mobile/hook only accepts `X-Mobile-Hook-Token` (written by the local Claude/Codex hook).
 *
 * Plan: ~/oracle/ψ/incubate/Soul-Brews-Studio/maw-js/PLAN-maw-mobile.md
 */
import { Elysia, t } from "elysia";
import { codexTurnError } from "./codex-error";
import { mountFeatures, type FeatureIO } from "./features";
import { VIDEO_EXT, videoFrames } from "./video-frames";
import webpush from "web-push";
import type { ContinuityFeatureOptions } from "./features/continuity";
import {mergeOwnedInventory} from './continuity/protocol/inventory';
import { herdrRuntime, HerdrError, type HerdrChannel, type HerdrRuntime } from "./herdr/runtime";
import { execFileSync } from "child_process";
import { closeSync, realpathSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { listClaudeSessions, type ClaudeSession } from "../core/fleet/claude-sessions";
import { capture } from "../core/transport/ssh";
import { Tmux } from "../core/transport/tmux";

// ── Config + secrets (~/.maw/mobile.json, mode 600) ──────────────

interface MobileConfig { token: string; hookToken: string; allowedLogins: string[] }

const CONFIG_PATH = join(homedir(), ".maw", "mobile.json");

export function loadMobileConfig(path = CONFIG_PATH): MobileConfig {
  if (existsSync(path)) {
    const c = JSON.parse(readFileSync(path, "utf-8"));
    return { token: c.token, hookToken: c.hookToken, allowedLogins: c.allowedLogins ?? [] };
  }
  const c: MobileConfig = {
    token: randomBytes(24).toString("hex"),
    hookToken: randomBytes(24).toString("hex"),
    allowedLogins: [],
  };
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(c, null, 2), { mode: 0o600 });
  return c;
}

function sameSecret(a: string | null | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function isAuthorized(headers: Headers, cfg: MobileConfig): boolean {
  const bearer = headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (sameSecret(bearer, cfg.token)) return true;
  const login = headers.get("tailscale-user-login");
  return !!login && cfg.allowedLogins.includes(login);
}

// ── Hook state (Claude Code hooks / Codex notify) ────────────────

export type AgentStatus = "working" | "waiting" | "done" | "idle" | "ended" | "asleep";   // asleep: a Superset tab not started since the Mac restarted

interface HookState { status: AgentStatus; event: string; message?: string; at: number }

/** Latest hook event per session id. In memory: hooks re-fire on the next turn after a restart. */
export const hookStates = new Map<string, HookState>();

/** Map a Claude Code hook event to an agent status. */
export function statusFromHook(event: string): AgentStatus | null {
  switch (event) {
    case "UserPromptSubmit":
    case "PreToolUse":
    case "PostToolUse":
      return "working";
    case "Notification":
    case "PermissionRequest":
      return "waiting"; // permission prompt or idle-waiting-for-input
    case "Stop":
      return "done";
    case "SessionEnd":
      return "ended";
    case "StopFailure":
      return "waiting"; // the turn died on an API error (overloaded, limit, network) → needs the human
    default:
      return null;
  }
}

// ── Live rooms: one entry per running Claude process ─────────────
// Claude Code writes ~/.claude/sessions/<pid>.json (pid ↔ sessionId, status, tmux pane), so several
// rooms in the same project folder are told apart exactly. Superset puts its workspace/terminal ids
// in each terminal's environment, which the Superset CLI uses to read and type into that room.

export interface Channel { kind: "tmux"; pane: string; label: string }
export interface SupersetChannel { kind: "superset"; workspaceId: string; terminalId: string; label: string }
export type ReplyChannel = Channel | SupersetChannel | HerdrChannel;

export function herdrFailure(error: unknown, set: any) {
  set.status = error instanceof HerdrError ? error.status : 503;
  return { ok: false, code: error instanceof HerdrError ? error.code : "herdr_unavailable",
    error: error instanceof HerdrError ? ({
      guarded_dispatch_required: "ใช้คำสั่ง Herdr ที่ตรวจปลายทางและสถานะการส่ง",
      room_changed: "agent เดิมปิดหรือเปลี่ยนแล้ว", agent_continuity_unverified: "agent เดิมปิดหรือเปลี่ยนแล้ว — เลือกปลายทางใหม่", agent_changed: "agent เดิมปิดหรือเปลี่ยนแล้ว", generation_mismatch: "agent เดิมปิดหรือเปลี่ยนแล้ว",
      continuity_lost: "ยืนยัน agent เดิมไม่ได้ — เลือกปลายทางใหม่", dialog_changed: "คำถามเปลี่ยนไปแล้ว — โหลดใหม่ก่อนตอบ",
    }[error.code] || "พักคำสั่ง Herdr — ตรวจสถานะ agent ก่อนลองใหม่") : "Herdr ไม่พร้อม — ยังยืนยันผลไม่ได้" };
}

export interface LiveRoom { pid: number; sessionId: string; status: string | null; name: string | null; channel: ReplyChannel | null }

const SESSIONS_DIR = join(homedir(), ".claude", "sessions");
export const SUPERSET_BIN = join(homedir(), ".superset", "bin", "superset");

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
}

function envOf(pid: number): Record<string, string> {
  try {
    const out = execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf-8", timeout: 1500 });
    const env: Record<string, string> = {};
    for (const m of out.matchAll(/(?:^|\s)(SUPERSET_[A-Z_]+)=(\S+)/g)) env[m[1]] = m[2];
    return env;
  } catch { return {}; }
}

/** tmux field looks like "team1-oracle:@0.%0" → send to pane "%0", show "team1-oracle". */
export function tmuxChannel(tmux: string | null | undefined): Channel | null {
  if (!tmux) return null;
  const pane = tmux.match(/(%\d+)$/)?.[1];
  return pane ? { kind: "tmux", pane, label: tmux.split(":")[0] } : null;
}

let supersetTitles: { at: number; map: Map<string, string> } = { at: 0, map: new Map() };
function supersetTitle(terminalId: string): string | null {
  if (Date.now() - supersetTitles.at > 15_000) {
    const map = new Map<string, string>();
    try {
      const snap = supersetSnapshot();   // shared, non-blocking copy
      for (const w of snap.workspaces ?? []) for (const t of w.terminals ?? []) if (t.title) map.set(t.id, String(t.title).replace(/^[◐◑◒◓●○◌⠀-⣿✳✻·*\s]+/, ""));
    } catch { /* Superset not running */ }
    supersetTitles = { at: Date.now(), map };
  }
  return supersetTitles.map.get(terminalId) ?? null;
}

export function readLiveRooms(dir = SESSIONS_DIR): Map<string, LiveRoom> {
  const rooms = new Map<string, LiveRoom>();
  let files: string[] = [];
  try { files = readdirSync(dir).filter(f => /^\d+\.json$/.test(f)); } catch { return rooms; }
  for (const f of files) {
    try {
      const d = JSON.parse(readFileSync(join(dir, f), "utf-8"));
      const pid = +d.pid;
      if (!d.sessionId || !pid || !alive(pid)) continue;
      let channel: ReplyChannel | null = tmuxChannel(d.tmux) ?? tmuxChannelOfPid(pid);
      // Claude's background daemon keeps a pre-warmed spare (kind "bg", status "shell") that inherits the room's env but
      // holds no chat yet — taking it as the room's session showed an empty chat
      if (d.kind === "bg" && d.status === "shell") continue;
      if (!channel) {
        const env = envOf(pid);
        if (env.SUPERSET_WORKSPACE_ID && env.SUPERSET_TERMINAL_ID) {
          channel = { kind: "superset", workspaceId: env.SUPERSET_WORKSPACE_ID, terminalId: env.SUPERSET_TERMINAL_ID,
                      label: supersetTitle(env.SUPERSET_TERMINAL_ID) ?? "Superset" };
        }
      }
      // one chat resumed in two places (a tmux room + `claude --resume` in a plain terminal): keep the copy the phone
      // can reach, whatever order the files are read in
      const had = rooms.get(String(d.sessionId));
      if (had?.channel && !channel) continue;
      rooms.set(String(d.sessionId), { pid, sessionId: String(d.sessionId), status: d.status ?? null, name: d.name ?? null, channel });
    } catch { /* half-written file */ }
  }
  return rooms;
}

/** Claude builds before ~2.1.28x write no `tmux` field in sessions/<pid>.json — rooms the phone opened run whatever
 *  `claude` launchd's PATH finds (/opt/homebrew/bin, 2.1.220 on 17 Dec 69) and showed a grey dot + "ยังอ่านประวัติแชทไม่ได้".
 *  Fall back to tmux itself: the pane whose process is this pid or its parent (shell → claude). */
let panePids = { at: 0, map: new Map<number, string>() };
const tmuxPanePids = () => execFileSync("tmux", ["list-panes", "-a", "-F", "#{pane_pid} #{session_name} #{pane_id}"], { encoding: "utf-8", timeout: 3_000 });
export function tmuxChannelOfPid(pid: number, panes = tmuxPanePids,
  ppidOf = (p: number) => { try { return +execFileSync("ps", ["-o", "ppid=", "-p", String(p)], { encoding: "utf-8", timeout: 2_000 }).trim(); } catch { return 0; } }): Channel | null {
  if (panes !== tmuxPanePids || Date.now() - panePids.at > 2_000) {   // injected list (tests) never reuses the real cache
    const map = new Map<number, string>();
    try { for (const l of panes().split("\n")) { const [pp, session, pane] = l.trim().split(" "); if (+pp && pane) map.set(+pp, `${session}:${pane}`); } } catch { /* no tmux server */ }
    panePids = { at: Date.now(), map };
  }
  const hit = panePids.map.get(pid) ?? panePids.map.get(ppidOf(pid));
  return hit ? tmuxChannel(hit) : null;
}

/** Claude's own status word (busy / idle / waiting…) → ours. */
export function statusFromRoom(st: string | null): AgentStatus {
  if (!st) return "idle";
  if (/busy|work|run|think/i.test(st)) return "working";
  if (/wait|block|input|permission|ask/i.test(st)) return "waiting";
  return "idle";
}

// ── Agent list ───────────────────────────────────────────────────

export interface MobileAgent {
  id: string;
  title: string;
  room: string | null;
  branch: string | null;
  projectPath: string;
  source: ClaudeSession["triggeredFrom"];
  status: AgentStatus;
  canReply: boolean;
  tmuxTarget: string | null;
  lastUser: string | null;
  lastAssistant: string | null;
  lastActivityAt: string;
  hookMessage: string | null;
}

const clip = (s: string | null | undefined, n = 280) => (s ? (s.length > n ? s.slice(0, n) + "…" : s) : null);

/**
 * Status priority: a fresh hook event → Claude's own room status → "ended" when no live process owns
 * this session (older transcripts in the same folder used to borrow the live room's pid).
 */
export function toMobileAgent(s: ClaudeSession, hook: HookState | undefined, room: LiveRoom | undefined): MobileAgent {
  const base: AgentStatus = room ? statusFromRoom(room.status) : "ended";
  // a live room means the process runs → its "ended" hook belongs to a run before a resume
  const status = hook && hook.at >= Date.parse(s.lastActivityAt) - 5_000 && (room ? hook.status !== "ended" : hook.status === "ended") ? hook.status : base;
  const ch = room?.channel ?? null;
  return {
    id: s.sessionId,
    title: s.worktree?.name || s.projectPath.split("/").pop() || s.projectPath,
    room: ch?.label ?? room?.name ?? null,
    branch: s.worktree?.branch ?? null,
    projectPath: s.projectPath,
    source: ch?.kind === "superset" ? "superset" : ch?.kind === "tmux" ? "tmux" : s.triggeredFrom,
    status,
    canReply: !!ch && status !== "ended",
    tmuxTarget: ch?.kind === "tmux" ? ch.label : null,
    lastUser: clip(s.lastUser),
    lastAssistant: clip(s.lastAssistant),
    lastActivityAt: s.lastActivityAt,
    hookMessage: hook?.message ?? null,
  };
}

async function listAgentsWithRooms(): Promise<{ agent: MobileAgent; room: LiveRoom | undefined }[]> {
  // The same session can appear under two project folders (symlinked paths) — keep one per id.
  const seen = new Set<string>();
  const sessions = (await listClaudeSessions()).filter(s => !seen.has(s.sessionId) && !!seen.add(s.sessionId));
  const rooms = readLiveRooms();
  return sessions
    .map(s => { const room = rooms.get(s.sessionId); return { agent: toMobileAgent(s, hookStates.get(s.sessionId), room), room }; })
    .sort((a, b) => b.agent.lastActivityAt.localeCompare(a.agent.lastActivityAt));
}

async function listAgents(): Promise<MobileAgent[]> {
  return (await listAgentsWithRooms()).map(x => x.agent);
}

async function findRoom(id: string) {
  return (await listAgentsWithRooms()).find(x => x.agent.id === id);
}

// ── Talking to a room (tmux or Superset) ─────────────────────────

/**
 * Claude Code's grey "prompt suggestion" in the input box (e.g. "ไปต่อเลย เสร็จแล้วสรุปมา").
 * It is not saved in the transcript, so it is read off the screen: the live input line starts with
 * "❯" + NBSP (sent messages above use a normal space). tmux keeps colours, so ghost text is
 * recognised by its dim style; Superset's reader returns plain text, so there it may also be a
 * half-typed draft on the Mac (`sure: false`).
 */
/**
 * What is typed in the Mac's input box right now (not Claude's grey suggestion).
 * tmux keeps colours, so ghost text (dim) is excluded; Superset is plain text → `sure: false`.
 */
export function inputDraft(raw: string): { text: string; sure: boolean } | null {
  const lines = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").split("\n");
  const plainOf = (l: string) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
    const plain = plainOf(lines[i]);
    if (!/^❯\u00a0/.test(plain)) continue;
    // a message of several lines (Shift+Enter, or one brought back with ↑ / Esc) goes on below, indented, until the box's bottom border
    const more: string[] = [];
    for (let j = i + 1; j < lines.length && j <= i + 40; j++) { const l = plainOf(lines[j]); if (/^\s*─/.test(l) || (l.trim() && !/^ {2}/.test(l))) break; more.push(l.slice(2).trimEnd()); }
    while (more.length && !more[more.length - 1].trim()) more.pop();
    const text = [plain.slice(2).trim(), ...more].join("\n").trim();
    if (!text || /^(Try "|Press up to edit queued messages)/.test(text)) return null;
    if (!/\x1b\[/.test(lines[i])) return { text, sure: false };
    const after = lines[i].slice(lines[i].indexOf("❯") + 1).replace(/^\u00a0/, "");
    const sgr = (after.match(/^(?:\x1b\[[0-9;]*m)+/) ?? [""])[0];
    return /\x1b\[(?:[0-9;]*;)?2(?:;[0-9;]*)?m/.test(sgr) ? null : { text, sure: true };
  }
  return null;
}

export function promptSuggestion(raw: string): { text: string; sure: boolean } | null {
  const lines = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").split("\n");
  const plainOf = (l: string) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
    const plain = plainOf(lines[i]);
    if (!/^❯\u00a0/.test(plain)) continue;
    const text = plain.slice(2).trim();
    if (!text || /^(Try "|Press up to edit queued messages)/.test(text)) return null; // empty box, or a static placeholder hint
    if (!/\x1b\[/.test(lines[i])) return { text, sure: false };
    const after = lines[i].slice(lines[i].indexOf("❯") + 1).replace(/^\u00a0/, "");
    const sgr = (after.match(/^(?:\x1b\[[0-9;]*m)+/) ?? [""])[0];
    return /\x1b\[(?:[0-9;]*;)?2(?:;[0-9;]*)?m/.test(sgr) ? { text, sure: true } : null;
  }
  return null;
}

/**
 * Messages typed while the agent is busy sit in Claude's queue (not in the transcript yet) and are
 * drawn as "❯ text" lines just above "ctrl+x ctrl+s to send now". Wrapped lines are indented.
 */
export function queuedMessages(raw: string): string[] {
  const lines = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  const hint = lines.findLastIndex(l => /ctrl\+x ctrl\+s to send now/.test(l));
  if (hint < 0) return [];
  const out: string[] = []; let cur: string[] = [];
  for (let i = hint - 1; i >= 0 && i >= hint - 40; i--) {
    const l = lines[i];
    if (!l.trim()) break;
    const m = /^❯[\s ](.*)$/.exec(l);
    if (m) { out.unshift([m[1].trim(), ...cur].join(" ").trim()); cur = []; }
    else if (/^\s+\S/.test(l)) cur.unshift(l.trim());
    else break;
  }
  return out.filter(Boolean);
}

/**
 * The live "working" line an agent draws above its input box, e.g.
 *   Claude: "✽ Moonwalking… (19s · ↓ 564 tokens · thinking)"
 *   Codex:  "• Working (12s • esc to interrupt)"
 * Finished lines ("✻ Brewed for 35s · done 4:42 PM") have no "…" and are ignored.
 */
export function agentSpinner(raw: string): { verb: string; detail: string; error?: boolean } | null {
  const lines = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) {
    const l = lines[i].trim();
    let m = /^[·✢✳✶✻✽*]\s+(\S[^(…]*…)\s*(?:\((.*)\))?\s*$/u.exec(l);
    if (m) return { verb: m[1].trim(), detail: (m[2] ?? "").trim() };
    // while Claude retries a failed request the spinner line carries the error instead of a verb:
    //   "✻ Can't reach the API server — check your internet or DNS (retrying in 8s · attempt 3/10)" → error: true
    m = /^[·✢✳✶✻✽*]\s+(.*(?:API|server|network|internet|DNS|overloaded|rate.?limit|timed? ?out|ENOTFOUND|ECONN|error|failed).*?)\s*(?:\(([^()]*)\))?\s*$/iu.exec(l);
    if (m && !/\bfor \d+[smh]\b.*\bdone\b/.test(l)) return { verb: m[1].trim(), detail: (m[2] ?? "").trim(), error: true };
    m = /^•\s+(Working|Thinking|Exploring|Running)\b[^(]*\((.*)\)\s*$/.exec(l);
    if (m) return { verb: m[1] + "…", detail: m[2].replace(/\s*•\s*esc to interrupt/, "").trim() };
    // Codex's other live states share "(… • esc to interrupt)": "Reconnecting... waiting for network (7m 52s • esc to interrupt)"
    // + the reason on the next line ("└ Connection failed: error sending request")
    m = /^•\s+(\S.*?)\s*\(([^()]*esc to interrupt[^()]*)\)\s*$/.exec(l);
    if (m) {
      const why = /^└\s*(.+)$/.exec((lines[i + 1] ?? "").trim())?.[1]?.trim();
      const detail = m[2].replace(/\s*•?\s*esc to interrupt/, "").trim();
      const verb = m[1].replace(/\.{3}/g, "…");
      return { verb: verb.includes("…") ? verb : verb + "…", detail: why ? (detail ? detail + " · " : "") + why : detail };
    }
  }
  return null;
}

// ── /compact progress: Claude shows only "Compacting conversation… (25s)", so estimate from past compactions ──
/** "1m 5s · ↓ 3k tokens" → 65 */
export function elapsedSeconds(detail: string): number | null {
  const m = /^(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?/.exec(detail.trim());
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return (+(m[1] ?? 0)) * 3600 + (+(m[2] ?? 0)) * 60 + (+(m[3] ?? 0));
}
/** Past compactions (compact_boundary entries) → median milliseconds per pre-compact token.
 *  Refreshed in the background at most hourly (a full scan of all transcripts takes ~20 s): find files that
 *  contain a boundary (fast, stops at first hit), then read only the 5 newest of those. */
let compactRate: { at: number; msPerToken: number | null; n: number; busy?: boolean } = { at: 0, msPerToken: null, n: 0 };
const medianRate = (list: { preTokens: number; durationMs: number }[]) => {
  const r = list.map(x => x.durationMs / x.preTokens).sort((a, b) => a - b);
  return { msPerToken: r.length ? r[Math.floor(r.length / 2)] : null, n: r.length };
};
async function refreshCompactRate() {
  if (compactRate.busy) return;
  compactRate.busy = true;
  try {
    const p = Bun.spawn(["/bin/sh", "-c", `ls -t -- "$HOME"/.claude/projects/*/*.jsonl 2>/dev/null | head -150 | xargs /usr/bin/grep -lF '"subtype":"compact_boundary"' 2>/dev/null | head -5 | xargs /usr/bin/grep -hF '"subtype":"compact_boundary"' 2>/dev/null | /usr/bin/grep -o '"preTokens":[0-9]*\\|"durationMs":[0-9]*'`], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(p.stdout).text(); await p.exited;
    const list: { preTokens: number; durationMs: number }[] = []; let pre = 0;
    for (const l of out.split("\n")) {
      const m = /"(preTokens|durationMs)":(\d+)/.exec(l); if (!m) continue;
      if (m[1] === "preTokens") pre = +m[2]; else if (pre > 10_000 && +m[2] > 1000) { list.push({ preTokens: pre, durationMs: +m[2] }); pre = 0; }
    }
    compactRate = { at: Date.now(), ...medianRate(list) };
  } catch { compactRate = { ...compactRate, at: Date.now(), busy: false }; }
}
export function compactMsPerToken(samples?: { preTokens: number; durationMs: number }[]): { msPerToken: number | null; n: number } {
  if (samples) return medianRate(samples);
  if (Date.now() - compactRate.at > 3600_000) refreshCompactRate();   // non-blocking; first call uses the default estimate
  return { msPerToken: compactRate.msPerToken, n: compactRate.n };
}
/** {pct, leftS} while compacting; never claims more than 95 % until Claude actually finishes. */
export function compactProgress(elapsedS: number, contextTokens: number | null, rate = compactMsPerToken()) {
  const expected = Math.min(600, Math.max(30, rate.msPerToken && contextTokens ? (rate.msPerToken * contextTokens) / 1000 : 150));
  return { elapsedS, expectedS: Math.round(expected), pct: Math.min(95, Math.round((elapsedS / expected) * 100)), leftS: Math.max(0, Math.round(expected - elapsedS)), basedOn: rate.n };
}

export const ss = (args: string[]) => execFileSync(SUPERSET_BIN, args, { encoding: "utf-8", timeout: 15_000 });

/** Superset CLI without blocking the server (each run is ~250 ms). */
export async function ssAsync(args: string[], timeoutMs = 15_000): Promise<string> {
  const p = Bun.spawn([SUPERSET_BIN, ...args], { stdout: "pipe", stderr: "pipe" });
  const t = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(t);
  if (code !== 0) throw new Error(err.trim() || `superset exit ${code}`);
  return out;
}
// The phone polls screen, suggestion, prompt and mode of the same room every 2.5 s — one Superset read serves them all
const ssScreens = new Map<string, { at: number; lines: number; p: Promise<string> }>();
const tailLines = (text: string, n: number) => { const l = text.split("\n"); return l.length > n ? l.slice(-n).join("\n") : text; };
export async function readScreen(ch: ReplyChannel, lines: number): Promise<string> {
  if (ch.kind === "herdr") return herdrRuntime.screen(ch, lines);
  if (ch.kind === "tmux") return capture(ch.pane, lines);
  const key = ch.workspaceId + "/" + ch.terminalId, hit = ssScreens.get(key);
  if (hit && Date.now() - hit.at < 900 && hit.lines >= lines) return tailLines(await hit.p, lines);
  const p = ssAsync(["terminals", "read", "--local", "--workspace", ch.workspaceId, "--terminal", ch.terminalId, "--max-lines", String(lines), "--json"])
    .then(out => String(JSON.parse(out).text ?? ""));
  ssScreens.set(key, { at: Date.now(), lines, p });
  p.catch(() => ssScreens.delete(key));
  if (ssScreens.size > 64) ssScreens.delete(ssScreens.keys().next().value!);
  return p;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export async function typeInto(ch: ReplyChannel, text: string): Promise<void> {
  if (ch.kind === "herdr") throw new HerdrError("guarded_dispatch_required", 409);
  if (ch.kind === "tmux") {
    const tmux = new Tmux();
    await tmux.sendKeysLiteral(ch.pane, text);
    // an Enter right behind a long paste is sometimes taken as part of the paste → the text sits in the
    // box unsent. Pause, press, then check the box and press again while our text is still there.
    await sleep(250);
    await tmux.sendKeys(ch.pane, "Enter");
    await pressUntilSent(ch, text, () => tmux.sendKeys(ch.pane, "Enter"));
    return;
  }
  await ssAsync(["terminals", "send", "--local", "--workspace", ch.workspaceId, "--terminal", ch.terminalId, "--text", text]);
  // Codex opens its skill picker on "$name" and the Enter that came with the text only picks the skill → the
  // message stays in the box. Same check as tmux: Enter again while our text is still sitting there.
  await pressUntilSent(ch, text, () => pressKey(ch, "enter"));
}

const ETAG_PATH = /^\/mobile\/(projects|system|batch|rooms\/[^/]+\/[^/]+\/(chat|suggestion|mode|prompt))$/;
/** Paths /batch may run: the polled read-only GETs of the phone, never Herdr rooms (their reads are live-only). */
export const BATCH_PATH = /^\/(projects|system|rooms\/(?!herdr)[^/?]+\/[^/?]+\/(chat|suggestion|mode|prompt))(\?[^#]*)?$/;
/** JSON GET on a polled path → ETag + Cache-Control: no-cache; the same ETag in If-None-Match → 304 with no body. */
export function etagJson(request: Request, response: unknown, set: { status?: number | string; headers: Record<string, any> }): Response | undefined {
  if (request.method !== "GET" || !response || typeof response !== "object" || response instanceof Response) return;
  if ((set.status ?? 200) !== 200 || set.headers["cache-control"] || !ETAG_PATH.test(new URL(request.url).pathname)) return;
  const json = JSON.stringify(response), tag = `W/"${createHash("sha1").update(json).digest("base64url").slice(0, 22)}"`;
  const headers = { etag: tag, "cache-control": "no-cache" };
  if (request.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers });
  return new Response(json, { headers: { ...headers, "content-type": "application/json; charset=utf-8" } });
}

/** Chat items of a (non-Herdr) room: the live Claude session on its pane/terminal, else the Codex rollout of a Superset terminal. */
export function roomItems(ws: string, room: string, liveRooms = readLiveRooms()): any[] | null {
  const ch = roomChannel(ws, room); if (!ch || ch.kind === "herdr") return null;
  const live = [...liveRooms.values()].find(r => r.channel && (
    (r.channel.kind === "tmux" && ch.kind === "tmux" && r.channel.pane === ch.pane) ||
    (r.channel.kind === "superset" && ch.kind === "superset" && r.channel.terminalId === ch.terminalId)));
  const codex = !live && ch.kind === "superset" ? codexFileFor(ch.terminalId) : null;
  return live ? claudeTranscript(live.sessionId) : codex ? codexTranscript(codex) : null;
}

/** A chat item for chat?lite=1: a tool step keeps name/summary/state but drops its command and output (flag lazy). */
export function liteItem<T extends { tool?: any }>(x: T): T {
  const t = x.tool;
  if (!t || (!t.input && !t.output)) return x;
  return { ...x, tool: { ...t, input: undefined, output: t.output == null ? null : "", lazy: true } };
}

/** Codex's input line: "› text" sitting right above its status line ("… · Context 59% used"); a "›" further up is chat history.
 *  An empty box shows a grey placeholder ("Ask Codex to do anything") that reads as text here — only use it to compare with
 *  text you just typed (pressUntilSent), never as "there is a draft". */
export function codexDraft(raw: string): string | null {
  const lines = raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
    if (!/Context \d+% (used|left)/.test(lines[i])) continue;
    let j = i - 1; while (j >= 0 && !lines[j].trim()) j--;
    const m = j >= 0 ? lines[j].match(/^\s*› ?(.*)$/) : null;
    return m && m[1].trim() ? m[1].trim() : null;
  }
  return null;
}

/** After Enter: re-read the box and press Enter again (max 2) while it still starts with the text just typed. */
export async function pressUntilSent(ch: ReplyChannel, text: string, enter: () => Promise<unknown>,
  read = (c: ReplyChannel) => { if ("workspaceId" in c) ssScreens.delete(c.workspaceId + "/" + c.terminalId); return readScreen(c, 40); },
  pause = 700): Promise<void> {
  const head = text.split("\n")[0].replace(/\s+/g, " ").trim().slice(0, 24);
  // "!cmd" = bash mode: it runs on the first Enter and the box can still show it — a second Enter would queue it again
  if (head.startsWith("!")) return;
  for (let k = 0; k < 2 && head; k++) {
    await sleep(pause);
    const raw = await read(ch).catch(() => "");
    const box = (inputDraft(raw)?.text ?? codexDraft(raw) ?? "").replace(/\s+/g, " ");
    if (!box.startsWith(head)) return;
    await enter();
  }
}

/** Type text where the cursor is, without Enter (a dialog's "Type something." row) — the caller presses Enter. */
export async function typeLiteral(ch: ReplyChannel, text: string): Promise<void> {
  if (ch.kind === "herdr") throw new HerdrError("guarded_dispatch_required", 409);
  if (ch.kind === "tmux") { await new Tmux().sendKeysLiteral(ch.pane, text); return; }
  await ssAsync(["terminals", "send", "--local", "--workspace", ch.workspaceId, "--terminal", ch.terminalId, "--text", text, "--no-submit"]);
  ssScreens.delete(ch.workspaceId + "/" + ch.terminalId);
}

/**
 * Empty the agent's input box. Ctrl+U only clears the line the cursor is on, so a message of several lines needs
 * Backspace (join with the line above) + Ctrl+U for each more line. Re-reads the box until it is empty (max 4 rounds).
 */
export async function clearInputBox(ch: ReplyChannel, read = (c: ReplyChannel) => readScreen(c, 60), press = pressKey, pause = 350): Promise<boolean> {
  for (let round = 0; round < 4; round++) {
    const d = inputDraft(await read(ch).catch(() => ""));
    if (!d) return true;
    const n = d.text.split("\n").length;
    await press(ch, "ctrlu");
    for (let k = 1; k < n; k++) { await press(ch, "bspace"); await press(ch, "ctrlu"); }
    await sleep(pause);
  }
  return !inputDraft(await read(ch).catch(() => ""));
}

export async function pressKey(ch: ReplyChannel, label: string): Promise<void> {
  if (ch.kind === "herdr") throw new HerdrError("guarded_dispatch_required", 409);
  if (ch.kind === "tmux") return new Tmux().sendKeys(ch.pane, QUICK_KEYS[label]);
  await ssAsync(["terminals", "send", "--local", "--workspace", ch.workspaceId, "--terminal", ch.terminalId, "--keys", SUPERSET_KEYS[label]]);
  ssScreens.delete(ch.workspaceId + "/" + ch.terminalId);   // the screen just changed — the next read must not be the copy from before the key
}


// ── Projects view (Superset-style: project → workspace → rooms/tabs) ─────
// Source of truth is the Superset snapshot (every terminal, any agent) plus tmux panes that run an agent.

export interface Room { id: string; title: string; agent: string | null; status: AgentStatus; claudeSessionId: string | null }
export interface Workspace { id: string; name: string; branch: string | null; rooms: Room[] }
export interface Project { name: string; source: "superset" | "tmux" | "folder" | "herdr"; path?: string; workspaces: Workspace[] }

export function statusFromSuperset(state: string | null | undefined, hasAgent: boolean): AgentStatus {
  if (!hasAgent) return "idle";
  switch (state) {
    case "working": case "starting": return "working";
    case "blocked": return "waiting";
    case "exited": return "idle";   // the agent quit but the terminal is open → still typeable (e.g. `claude --continue`)
    default: return "idle";
  }
}

const cleanTitle = (t: string | null | undefined) => String(t ?? "").replace(/^[◐◑◒◓●○◌✳✻·*\s]+/, "").trim();

let snapCache: { at: number; data: any } = { at: 0, data: null };
let snapRefreshing = false;
export function supersetSnapshot(): any {
  const age = Date.now() - snapCache.at;
  if (age < 2_000 && snapCache.data) return snapCache.data;
  // stale but recent: answer now, refresh in the background (a sync run blocks the whole server ~250 ms every poll)
  if (snapCache.data && snapCache.at !== 0 && age < 60_000) {
    if (!snapRefreshing) {
      snapRefreshing = true;
      ssAsync(["snapshot", "--json"]).then(out => { snapCache = { at: Date.now(), data: JSON.parse(out) }; })
        .catch(() => { snapCache = { at: Date.now(), data: { workspaces: [] } }; }).finally(() => { snapRefreshing = false; });
    }
    return snapCache.data;
  }
  // first call, or invalidated right after an action (snapCache.at = 0) → read now
  let data: any = { workspaces: [] };
  try { data = JSON.parse(ss(["snapshot", "--json"])); } catch { /* Superset not running */ }
  snapCache = { at: Date.now(), data };
  return data;
}

/** Tab titles the user typed in Superset (e.g. "claude Jtekt 2") beat the terminal's auto title. */
function tabTitles(ws: any): Map<string, string> {
  const map = new Map<string, string>();
  for (const tab of ws.layout?.tabs ?? []) {
    const panes = (tab.panes ?? []).filter((p: any) => p.terminalId);
    for (const pane of panes) {
      if (!tab.title) continue;
      // A split tab holds several terminals — name each pane the way Superset's pane header does ("Claude", "Codex")
      const own = cleanTitle(pane.title) || "Terminal";
      map.set(pane.terminalId, panes.length > 1 ? `${tab.title} · ${own}` : tab.title);
    }
  }
  return map;
}
/** Panes Superset remembers in its layout whose terminal is not running — after a Mac restart Superset only starts the
 *  tabs someone opens in the desktop app. The phone lists them as "asleep" rooms; waking one focuses its pane. */
export function asleepPanes(ws: any): { terminalId: string; paneId: string; agent: string | null }[] {
  const live = new Set((ws.terminals ?? []).map((t: any) => t.id));
  const out: { terminalId: string; paneId: string; agent: string | null }[] = [];
  for (const tab of ws.layout?.tabs ?? []) for (const pane of tab.panes ?? [])
    if (pane.kind === "terminal" && pane.terminalId && !live.has(pane.terminalId) && !out.some(o => o.terminalId === pane.terminalId))
      out.push({ terminalId: String(pane.terminalId), paneId: String(pane.id), agent: pane.agent?.id ?? null });
  return out;
}
/** Position of each terminal in Superset's tab strip (left → right, panes in order) so the phone lists rooms the same way. */
function tabOrder(ws: any): Map<string, number> {
  const order = new Map<string, number>();
  for (const tab of ws.layout?.tabs ?? []) for (const pane of tab.panes ?? []) if (pane.terminalId && !order.has(pane.terminalId)) order.set(pane.terminalId, order.size);
  return order;
}

// ── Local folders & repos (open any repo on this Mac from the phone) ─────────────
export interface PinnedFolder { name: string; path: string }
export interface TmuxPane { id: string; session: string; window: string; cwd: string; agent: string | null }
const FOLDERS_FILE = join(homedir(), ".maw", "folders.json");
const b64u = (s: string) => Buffer.from(s).toString("base64url");
export const dirId = (path: string) => "dir:" + b64u(path);
/** Only real folders inside $HOME, never hidden ones (.ssh, .aws, …) or ~/Library. */
export function allowedDir(path: string, home = homedir()): string | null {
  try {
    const real = realpathSync(path), h = realpathSync(home);
    if (real !== h && !real.startsWith(h + "/")) return null;
    const rel = real.slice(h.length + 1);
    if (rel && (rel.split("/").some(seg => seg.startsWith(".")) || /^Library(\/|$)/.test(rel))) return null;
    return statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}
export function dirFromId(id: string, home = homedir()): string | null {
  if (!/^dir:[A-Za-z0-9_-]+$/.test(id)) return null;
  return allowedDir(Buffer.from(id.slice(4), "base64url").toString("utf-8"), home);
}
export function loadFolders(file = FOLDERS_FILE): PinnedFolder[] {
  try { return (JSON.parse(readFileSync(file, "utf-8")) as PinnedFolder[]).filter(f => allowedDir(f.path)); } catch { return []; }
}
export function saveFolders(list: PinnedFolder[], file = FOLDERS_FILE) {
  mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 });
}
function gitBranchOf(path: string): string | null {
  try { const head = readFileSync(join(path, ".git", "HEAD"), "utf-8").trim(); return head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 8); } catch { return null; }
}
let panesCache = { at: 0, list: [] as TmuxPane[] };
export function listTmuxPanes(): TmuxPane[] {
  if (Date.now() - panesCache.at < 2_000) return panesCache.list;
  let list: TmuxPane[] = [];
  try {
    // printable separator: tmux escapes control characters like TAB in -F output
    const out = execFileSync("tmux", ["list-panes", "-a", "-F", "#{pane_id}|~|#{session_name}|~|#{window_name}|~|#{pane_current_path}|~|#{pane_start_command}|~|#{pane_current_command}"], { encoding: "utf-8", timeout: 3_000 });
    list = out.split("\n").filter(l => l.includes("|~|")).map(l => {
      const [id, session = "", window = "", cwd = "", start = "", cur = ""] = l.split("|~|");
      const cmd = `${start} ${cur}`;
      return { id, session, window, cwd, agent: /\bclaude\b/.test(cmd) ? "claude" : /\bcodex\b/.test(cmd) ? "codex" : null };
    });
  } catch { /* no tmux server */ }
  panesCache = { at: Date.now(), list };
  return list;
}
const REPO_ROOTS = ["artron", "my-project", "oracle", "Desktop", "Documents", "Projects", "code", "dev"];
let reposCache = { at: 0, list: [] as { name: string; path: string; branch: string | null; mtime: number }[] };
/** git repos under the usual folders of $HOME (3 levels deep), newest first; cached 5 min. */
export function scanRepos(home = homedir(), roots = REPO_ROOTS) {
  if (home === homedir() && Date.now() - reposCache.at < 300_000) return reposCache.list;
  const out: { name: string; path: string; branch: string | null; mtime: number }[] = [];
  const walk = (dir: string, depth: number) => {
    let ents: any[] = []; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (ents.some(d => d.name === ".git")) {
      let mtime = 0; try { mtime = statSync(join(dir, ".git")).mtimeMs; } catch { /* */ }
      out.push({ name: dir.split("/").pop()!, path: dir, branch: gitBranchOf(dir), mtime });
    }
    if (depth >= 3) return;
    for (const d of ents) if (d.isDirectory() && !d.name.startsWith(".") && !/^(node_modules|build|dist|vendor|Pods|target)$/.test(d.name)) walk(join(dir, d.name), depth + 1);
  };
  for (const r of roots) { const p = join(home, r); if (existsSync(p)) walk(p, 1); }
  out.sort((a, b) => b.mtime - a.mtime);
  if (home === homedir()) reposCache = { at: Date.now(), list: out };
  return out;
}

export function buildProjects(snapshot: any, rooms: Map<string, LiveRoom>, local: { folders?: PinnedFolder[]; panes?: TmuxPane[] } = {}): Project[] {
  const byTerminal = new Map<string, LiveRoom>();
  const tmuxRooms: LiveRoom[] = [];
  for (const r of rooms.values()) {
    if (r.channel?.kind === "superset") byTerminal.set(r.channel.terminalId, r);
    if (r.channel?.kind === "tmux") tmuxRooms.push(r);
  }
  const fresh = (r: LiveRoom | undefined) => {
    const h = r && hookStates.get(r.sessionId);
    // r is a live process: a SessionEnd from before a resume (same session id) is stale
    return h && h.status !== "ended" && Date.now() - h.at < 6 * 3600e3 ? h.status : null;
  };
  const projects = new Map<string, Project>();
  for (const w of snapshot?.workspaces ?? []) {
    const name = String(w.project ?? w.name ?? "?");
    const p = projects.get(name) ?? { name, source: "superset" as const, workspaces: [] };
    const titles = tabTitles(w), order = tabOrder(w);
    const pos = (t: any) => order.get(t.id) ?? 1e6;
    const asleep = asleepPanes(w).map(a => ({ id: a.terminalId, agent: a.agent, asleep: true }));
    p.workspaces.push({
      id: String(w.id), name: String(w.name ?? ""), branch: w.branch ?? null,
      rooms: [...(w.terminals ?? []), ...asleep].sort((a: any, b: any) => pos(a) - pos(b)).map((t: any) => {
        if (t.asleep) return { id: t.id, title: titles.get(t.id) || t.agent || "terminal", agent: t.agent, status: "asleep" as const, claudeSessionId: null };
        const live = byTerminal.get(t.id);
        const agent = t.agent?.id ?? null;
        return {
          id: String(t.id),
          title: titles.get(t.id) || cleanTitle(t.title) || (agent ? agent : "terminal"),
          agent,
          status: fresh(live) ?? (live ? statusFromRoom(live.status) : statusFromSuperset(t.agent?.state, !!agent)),
          claudeSessionId: live?.sessionId ?? null,
        };
      }),
    });
    projects.set(name, p);
  }
  // tmux: Claude panes (live sessions) + every pane of a session the phone opened ("mm-…", may run codex / a shell)
  const byPane = new Map<string, Room>();
  // a pane that is still open always takes keys (trust prompt, a shell after claude quit) → never "ended"
  const openPanes = new Set((local.panes ?? []).map(p => p?.id).filter(Boolean));
  for (const r of tmuxRooms) {
    const pane = (r.channel as Channel).pane, st = fresh(r) ?? statusFromRoom(r.status);
    // a session the phone opened ("mm-<folder>") names the room like the pane row below: "<folder> · <window>"
    const lp = local.panes?.find(p => p.id === pane), label = (r.channel as Channel).label;
    const title = lp && label.startsWith("mm-") ? `${label.slice(3)} · ${lp.window}` : label;
    byPane.set(pane, { id: pane, title, agent: "claude", status: st === "ended" && openPanes.has(pane) ? "idle" : st, claudeSessionId: r.sessionId });
  }
  for (const p of local.panes ?? []) if (p?.id && !byPane.has(p.id))
    byPane.set(p.id, { id: p.id, title: String(p.session ?? "").startsWith("mm-") ? `${p.session.slice(3)} · ${p.window}` : p.session, agent: p.agent, status: "idle", claudeSessionId: null });
  const paneCwd = new Map((local.panes ?? []).map(p => [p.id, p.cwd]));
  // pinned folders become projects; a tmux room working inside one moves under it
  for (const f of local.folders ?? []) {
    const id = dirId(f.path), inside = (c?: string) => !!c && (c === f.path || c.startsWith(f.path + "/"));
    const mine = [...byPane.values()].filter(r => inside(paneCwd.get(r.id)));
    for (const r of mine) byPane.delete(r.id);
    projects.set(`📁 ${f.name}`, { name: `📁 ${f.name}`, source: "folder", path: f.path, workspaces: [{ id, name: f.name, branch: gitBranchOf(f.path), rooms: mine }] });
  }
  if (byPane.size) projects.set("tmux", { name: "tmux", source: "tmux", workspaces: [{ id: "tmux", name: "tmux", branch: null, rooms: [...byPane.values()] }] });
  return [...projects.values()];
}

/** A new folder's name: one plain segment, no hidden/dot names, no separators. */
export function safeFolderName(name: unknown): string | null {
  const n = String(name ?? "").trim();
  if (!n || n.length > 80 || n.startsWith(".") || n.startsWith("-") || /[\/\\\x00-\x1f:]/.test(n)) return null;
  return n;
}
/** Only https / ssh git URLs (no local paths, no "ext::", nothing that git could read as an option). */
export function cloneUrlOk(url: unknown): string | null {
  const u = String(url ?? "").trim();
  if (u.length > 300 || /\s/.test(u)) return null;
  if (/^https:\/\/[\w.-]+(:\d+)?\/[\w.~\-\/]+$/.test(u)) return u;
  if (/^git@[\w.-]+:[\w.~\-\/]+$/.test(u)) return u;
  return null;
}
export const repoNameFromUrl = (u: string) => (u.replace(/\/+$/, "").split(/[\/:]/).pop() || "repo").replace(/\.git$/, "");

/** claude / codex the way a terminal runs them: through Mind via the mind-entry shim (~/.artron/entry/bin, 11 พ.ย. 69) when it is installed, else the
 *  plain name. tmux / launchd PATH has no shim dir, so rooms get the full path. Uninstall the shim → rooms go direct again. */
export const MIND_ENTRY_DIR = join(homedir(), ".artron", "entry", "bin");
export function agentBin(agent: "claude" | "codex" | "claude-switch", dir = MIND_ENTRY_DIR, home = homedir()): string {
  const p = join(dir, agent);
  if (existsSync(p)) return p;
  return agent === "claude" ? newestClaude(home) ?? agent : agent;
}
/** No shim → the newest installed Claude Code, not whichever launchd's PATH finds first: /opt/homebrew/bin/claude was
 *  2.1.220 while nvm had 2.1.281 (17 Dec 69) — phone-opened rooms ran the old build (no `tmux` in sessions json, older UI). */
export function newestClaude(home = homedir()): string | null {
  const roots = ["/opt/homebrew", "/usr/local"].map(r => ({ bin: join(r, "bin", "claude"), lib: join(r, "lib") }));
  try { for (const v of readdirSync(join(home, ".nvm/versions/node"))) roots.push({ bin: join(home, ".nvm/versions/node", v, "bin", "claude"), lib: join(home, ".nvm/versions/node", v, "lib") }); } catch { /* no nvm */ }
  const num = (v: string) => v.split(".").map(n => parseInt(n, 10) || 0);
  let best: { bin: string; v: number[] } | null = null;
  for (const r of roots) {
    if (!existsSync(r.bin)) continue;
    let v: number[];
    try { v = num(JSON.parse(readFileSync(join(r.lib, "node_modules/@anthropic-ai/claude-code/package.json"), "utf-8")).version); } catch { continue; }
    if (!best || v.some((n, i) => n !== best!.v[i]) && v.find((n, i) => n !== best!.v[i])! > best.v[v.findIndex((n, i) => n !== best!.v[i])]) best = { bin: r.bin, v };
  }
  return best?.bin ?? null;
}

/** The agent in a fresh pane is ready for a message: Claude's input box (❯ + nbsp) or Codex's (› not a numbered menu),
 *  and no numbered startup menu (folder trust, "Update now / Skip") waiting for a choice — a notice box is fine. */
export function agentReady(screen: string): boolean {
  const plain = screen.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  if (/^\s*[❯›] \d+\. /m.test(plain)) return false;
  return /^❯\u00a0/m.test(plain) || /^› \S/m.test(plain);
}

/** Type the first message once the agent shows its input box. A fixed delay lost it when startup ran long (through
 *  Mind, MCP auth checks): 11 พ.ย. 69 a room opened through Mind sat empty. Never types blind: if a startup dialog
 *  (folder/hooks trust — "t trust all") is still up after `maxMs`, keys could pick an option, so we leave it to a person. */
export async function typeWhenReady(ch: ReplyChannel, text: string, maxMs = 45_000,
  read = (c: ReplyChannel) => readScreen(c, 40), type = typeInto, wait = sleep, menuMaxMs = 15 * 60_000): Promise<void> {
  const start = Date.now();
  let deadline = start + maxMs;
  await wait(1_500);
  while (Date.now() < deadline) {
    const scr = await read(ch).catch(() => "");
    if (agentReady(scr)) { await wait(700); return type(ch, text); }
    // a startup menu ("Update now / Skip", folder trust) waits for a person — 45 s dropped the first message when
    // the Codex update screen was answered later (17 Dec 69) · keep waiting while a menu is up
    if (/^\s*[❯›] \d+\. /m.test(scr.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""))) deadline = Math.max(deadline, start + menuMaxMs);
    await wait(1_000);
  }
}

/** New tmux window (session "mm-<folder>", created if missing) running claude / codex / a shell in `dir`. */
export async function openTmuxRoom(dir: string, agent: string, prompt?: string, run = (args: string[]) => execFileSync("tmux", args, { encoding: "utf-8", timeout: 5_000 }), bin: (a: "claude" | "codex" | "claude-switch") => string = agentBin) {
  const session = "mm-" + (dir.split("/").pop() || "home").replace(/[^\w-]/g, "-").slice(0, 30);
  // "claude-switch" (12 พ.ย. 69): Claude Code through the claude-codex proxy — /model gpt-… in the same chat. Shim only.
  const sw = agent === "claude-switch" && existsSync(join(MIND_ENTRY_DIR, "claude-switch"));
  const cmd = agent === "claude" ? [bin("claude")] : agent === "codex" ? [bin("codex")] : sw ? [join(MIND_ENTRY_DIR, "claude-switch")] : [];
  let exists = true; try { run(["has-session", "-t", "=" + session]); } catch { exists = false; }
  // the Mind shim runs the first `claude` on PATH — launchd's PATH starts at /opt/homebrew/bin (an old build) →
  // put the folder of the newest Claude Code first for this pane (17 Dec 69)
  // (tmux `-e PATH=` did not reach the pane here — set it on the command itself with /usr/bin/env)
  const nc = agent === "claude" || sw ? newestClaude() : null;
  const env = nc ? ["/usr/bin/env", `PATH=${dirname(nc)}:${process.env.PATH ?? "/usr/bin:/bin"}`] : [];
  const pane = (exists
    ? run(["new-window", "-P", "-F", "#{pane_id}", "-t", "=" + session + ":", "-c", dir, ...env, ...cmd])
    : run(["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", session, "-c", dir, ...env, ...cmd])).trim();
  if (!/^%\d+$/.test(pane)) throw new Error("tmux ไม่คืน pane id");
  if (prompt && cmd.length) void typeWhenReady({ kind: "tmux", pane, label: pane }, prompt).catch(() => { /* window closed */ });
  panesCache.at = 0;
  return { session, pane };
}

/** Resolve a (workspace, room) pair from the phone into something we can read/type into. */
export function roomChannel(ws: string, room: string): ReplyChannel | null {
  if (ws.startsWith("herdr:")) return herdrRuntime.resolve(ws, room);
  if (ws === "tmux" || ws.startsWith("dir:")) return /^%\d+$/.test(room) ? { kind: "tmux", pane: room, label: room } : null;
  if (!/^[0-9a-f-]{36}$/i.test(ws) || !/^[0-9a-f-]{36}$/i.test(room)) return null;
  return { kind: "superset", workspaceId: ws, terminalId: room, label: room };
}


// ── Chat view: the full conversation, like Claude Code itself ─────────────
// Every user message, every assistant reply, every tool call (with its result) and every sub-agent.
// Transcripts are huge (100 MB+), so each file is parsed once and then only the appended bytes.

export interface ChatTool { name: string; summary: string; input: string; output: string | null; error: boolean; bg?: "running" | "done" }
export interface ChatItem { i: number; role: "user" | "assistant" | "tool" | "agent" | "system"; ts: string | null; text?: string; tool?: ChatTool; images?: string[]; queued?: boolean; canceled?: boolean; error?: boolean }

const IMG_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
/** Pasted images live base64-encoded inside transcripts; write each once to disk and hand the phone a URL. */
export function transcriptImage(b64: string, mediaType: string, dir = join(UPLOAD_DIR, "img")): string | null {
  const ext = IMG_EXT[mediaType]; if (!ext || !b64) return null;
  const name = createHash("sha1").update(b64).digest("hex").slice(0, 20) + "." + ext;
  const f = join(dir, name);
  if (!existsSync(f)) { mkdirSync(dir, { recursive: true }); writeFileSync(f, Buffer.from(b64, "base64")); }
  return `/mobile/img/${name}`;
}
const imageOf = (b: any): string | null =>
  b?.type === "image" && b.source?.type === "base64" ? transcriptImage(b.source.data, b.source.media_type)
  : b?.type === "input_image" && typeof b.image_url === "string" ? (m => m ? transcriptImage(m[2], m[1]) : null)(/^data:([^;]+);base64,(.+)$/s.exec(b.image_url))
  : null;

const OUT_MAX = 6000, IN_MAX = 4000;
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `\n… (ตัด ${s.length - n} ตัวอักษร)` : s);

function toolView(name: string, inp: any): { summary: string; input: string } {
  const i = inp ?? {};
  switch (name) {
    case "Bash": case "Monitor": case "PowerShell":
      return { summary: i.description || String(i.command ?? "").split("\n")[0], input: String(i.command ?? "") };
    case "Read": return { summary: i.file_path ?? "", input: i.file_path ?? "" };
    case "Write": return { summary: i.file_path ?? "", input: cut(String(i.content ?? ""), IN_MAX) };
    case "Edit": return { summary: i.file_path ?? "", input: cut(`- ${String(i.old_string ?? "").replace(/\n/g, "\n- ")}\n+ ${String(i.new_string ?? "").replace(/\n/g, "\n+ ")}`, IN_MAX) };
    case "Grep": case "Glob": return { summary: `${i.pattern ?? ""}${i.path ? "  in " + i.path : ""}`, input: JSON.stringify(i, null, 1) };
    case "WebFetch": return { summary: i.url ?? "", input: i.prompt ?? "" };
    case "WebSearch": return { summary: i.query ?? "", input: i.query ?? "" };
    case "Skill": return { summary: i.skill ?? "", input: i.args ?? "" };
    case "Agent": case "Task": return { summary: `${i.subagent_type ?? "agent"} · ${i.description ?? ""}`, input: cut(String(i.prompt ?? ""), IN_MAX) };
    default: return { summary: Object.values(i).filter(v => typeof v === "string").map(v => String(v).split("\n")[0]).join(" · ").slice(0, 160), input: cut(JSON.stringify(i, null, 1), IN_MAX) };
  }
}

function resultText(c: any): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map(b => (b.type === "text" ? b.text : b.type === "image" ? "[รูปภาพ]" : "")).join("\n");
  return "";
}

/** User strings that are harness plumbing, not something the person typed. */
function userMessage(raw: string): { role: "user" | "system" | "bash"; text: string; alt?: string } | null {
  const t = raw.trim();
  if (!t) return null;
  // "!cmd" typed in Claude Code: <bash-input>cmd</bash-input> → one "! cmd" bubble (its queued copy may lack the "!")
  // then <bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr> → a folded Bash step under it
  const bin = t.match(/^<bash-input>([\s\S]*?)<\/bash-input>$/);
  if (bin) return { role: "user", text: "! " + bin[1].trim(), alt: bin[1].trim() };
  if (/^<bash-(stdout|stderr)>/.test(t)) {
    const tag = (k: string) => (t.match(new RegExp(`<bash-${k}>([\\s\\S]*?)</bash-${k}>`))?.[1] ?? "").trim();
    return { role: "bash", text: [tag("stdout"), tag("stderr")].filter(Boolean).join("\n") };
  }
  if (/^<(local-command-stdout|local-command-caveat|system-reminder|local-command-stderr)>/.test(t)) return null;
  const cmd = t.match(/<command-name>([^<]*)<\/command-name>[\s\S]*?(?:<command-args>([\s\S]*?)<\/command-args>)?/);
  if (cmd) return { role: "user", text: `${cmd[1].trim()} ${(cmd[2] ?? "").trim()}`.trim() };
  if (t.startsWith("<task-notification>")) {
    const sum = t.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] ?? "งานเบื้องหลังจบแล้ว";
    return { role: "system", text: "🔔 " + sum.trim() };
  }
  if (/^\[Request interrupted by user/.test(t)) return { role: "system", text: "⏹ หยุดงานกลางคัน" };
  const text = raw.replace(/<\/?pasted_content[^>]*>/g, "").replace(/\[Image: source: [^\]\n]+\]/g, "").trim();
  return text ? { role: "user", text } : null;
}

interface ParseState {
  size: number; partial: string; items: ChatItem[]; tools: Map<string, ChatItem>; sentQ?: ChatItem[]; removedQ?: ChatItem[]; skipFirst?: boolean;
  /** Claude rewind forks the conversation: the next turn's parentUuid points back, the old turns stay in the file */
  parent?: Map<string, string | null>; itemUuid?: (string | undefined)[]; leaf?: string; turns?: Set<string>;
  /** entries linked through logicalParentUuid (a /compact boundary) — a continuation, never a fork */
  logical?: Set<string>;
}
const transcripts = new Map<string, ParseState>();
const BOOT_ID = Date.now().toString(36);

/** "<task-notification>…<tool-use-id>X</tool-use-id><status>completed</status><summary>…" closes the background card X. */
function finishBackground(st: ParseState, raw: string) {
  const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(raw)?.[1]?.trim();
  const it = id ? st.tools.get(id) : undefined;
  if (!it?.tool) return;
  const status = /<status>([^<]+)<\/status>/.exec(raw)?.[1]?.trim() ?? "completed";
  const summary = /<summary>([\s\S]*?)<\/summary>/.exec(raw)?.[1]?.trim() ?? "";
  const result = /<result>([\s\S]*?)<\/result>/.exec(raw)?.[1]?.trim() ?? "";
  it.tool.bg = "done"; it.tool.error = status !== "completed";
  it.tool.output = cut([summary, result].filter(Boolean).join("\n\n") || status, OUT_MAX);
}

export function parseTranscriptLines(st: ParseState, lines: string[]): void {
  let cur: string | undefined;
  const push = (it: Omit<ChatItem, "i">) => { const x = { ...it, i: st.items.length } as ChatItem; st.items.push(x); (st.itemUuid ??= [])[x.i] = cur; return x; };
  for (const line of lines) {
    if (!line.trim()) continue;
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain) continue;
    cur = typeof e.uuid === "string" ? e.uuid : undefined;
    if (cur) {
      // /compact starts a new chain (compact_boundary: parentUuid null) and links back through logicalParentUuid
      const up = typeof e.parentUuid === "string" ? e.parentUuid : typeof e.logicalParentUuid === "string" ? e.logicalParentUuid : null;
      (st.parent ??= new Map()).set(cur, up);
      if (typeof e.parentUuid !== "string" && up) (st.logical ??= new Set()).add(cur);
      st.leaf = cur;   // newest entry = tip of the live branch (after a rewind the next turn hangs off an older one)
    }
    const ts = e.timestamp ?? null, c = e.message?.content;
    // Typed while the agent is busy: "enqueue" is written the moment it's sent → show it there (in order),
    // marked queued until "remove" (Claude took it). The later queued_command attachment is then a duplicate.
    if (e.type === "queue-operation") {
      const text = typeof e.content === "string" ? e.content : "";
      // "remove" names the message; "dequeue" (agent became free) has no text and takes the oldest one —
      // it then arrives as a normal user turn, which must not be shown twice
      const pending = st.items.filter(x => x.queued && (e.operation === "dequeue" || x.text === (userMessage(text)?.text ?? text)));
      if (e.operation === "enqueue") {
        const m = userMessage(text), last = st.items.at(-2)?.text?.startsWith("! ") ? st.items.at(-2) : st.items.at(-1);
        // "!cmd" already ran as bash; a re-pressed Enter queues the same text without "!" — not a new message
        const echo = !!m && last?.role === "user" && last.text === "! " + m.text.replace(/^!\s*/, "") && !!last.ts && !!ts && Date.parse(ts) - Date.parse(last.ts) < 15_000;
        if (m?.role === "user" && !echo) push({ role: "user", ts, text: m.text, queued: true });
      }
      else if (e.operation === "dequeue" && pending[0]) { pending[0].queued = false; (st.sentQ ??= []).push(pending[0]); }
      // "remove" = either Claude took it mid-turn (a queued_command follows right away) or the user deleted it on the Mac
      else if (e.operation === "remove" && pending[0]) { pending[0].queued = false; (st.sentQ ??= []).push(pending[0]); (st.removedQ ??= []).push(pending[0]); }
      continue;
    }
    // a tool_result can sit between "remove" and the queued_command (message sent while a tool was running) —
    // only a real reply or a new typed turn proves the removed message was deleted instead
    const realTurn = e.type === "assistant" || (e.type === "user" && !(Array.isArray(c) && c.every((b: any) => b?.type === "tool_result")));
    if (cur && e.type === "user" && realTurn && !e.isMeta && !e.isCompactSummary) (st.turns ??= new Set()).add(cur);   // a turn the person sent
    if (st.removedQ?.length && realTurn) {
      for (const it of st.removedQ) { it.canceled = true; st.sentQ = st.sentQ?.filter(x => x !== it); }
      st.removedQ = [];
    }
    if (e.type === "attachment" && e.attachment?.type === "queued_command") {
      // Messages typed while the agent was busy are stored as attachments, not as user turns.
      const pr = e.attachment.prompt;
      const raw = typeof pr === "string" ? pr : Array.isArray(pr) ? pr.map((b: any) => b.text ?? "").join("\n") : "";
      const images = Array.isArray(pr) ? pr.map(imageOf).filter(Boolean) as string[] : [];
      const m0 = userMessage(raw), m = (m0?.role === "bash" ? null : m0) ?? (images.length ? { role: "user" as const, text: "" } : null);
      const seen = st.sentQ?.findIndex(x => x.text === m?.text || (!!(m as any)?.alt && x.text === (m as any).alt)) ?? -1;
      if (seen >= 0) { const it = st.sentQ!.splice(seen, 1)[0]; if (m) it.text = m.text; st.removedQ = st.removedQ?.filter(x => x !== it); if (images.length) it.images = images; continue; } // already shown at enqueue time
      if (m) push({ role: m.role as "user" | "system", ts: e.attachment.timestamp ?? ts, text: m.text, ...(images.length && m.role === "user" ? { images } : {}) });
      continue;
    }
    if (e.type === "user" && e.isCompactSummary) {   // the summary Claude reads after /compact — not something the person typed
      push({ role: "system", ts, text: "🗜 บีบบทสนทนาแล้ว (compact) — ข้อความด้านบน Claude เห็นเป็นสรุป" });
      continue;
    }
    if (e.type === "user") {
      if (e.isMeta) continue;
      const parts = typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? c : [];
      // one bubble per turn: "[Image #7] ผิดแชท" + the pasted picture(s)
      const images = parts.map(imageOf).filter(Boolean) as string[];
      let owner: ChatItem | null = null;
      for (const b of parts) {
        if (b.type === "text") {
          const raw = String(b.text ?? "");
          if (raw.trimStart().startsWith("<task-notification>")) finishBackground(st, raw);
          const m = userMessage(raw); if (!m) continue;
          if (m.role === "bash") {
            const prev = st.items.at(-1), cmd = prev?.role === "user" && prev.text?.startsWith("! ") ? prev.text.slice(2) : "";
            push({ role: "tool", ts, tool: { name: "Bash", summary: cmd || "ผลคำสั่ง !", input: cmd, output: cut(m.text, OUT_MAX), error: false } });
            continue;
          }
          const seen = m.role === "user" ? st.sentQ?.findIndex(x => x.text === m.text || (!!m.alt && x.text === m.alt)) ?? -1 : -1;
          if (seen >= 0) { const it = st.sentQ!.splice(seen, 1)[0]; it.text = m.text; if (!owner) owner = it; continue; } // shown when it was queued
          const it = push({ role: m.role, ts, text: m.text }); if (m.role === "user" && !owner) owner = it;
          // "/compact" is written after the summary it produced → show the command first, then the note
          const prev = st.items[it.i - 1];
          if (m.role === "user" && /^\/compact\b/.test(m.text.trim()) && prev?.role === "system" && /^🗜/.test(prev.text ?? "")) {
            st.items[it.i - 1] = { ...it, i: prev.i }; st.items[it.i] = { ...prev, i: it.i };
            const iu = st.itemUuid!; [iu[prev.i], iu[it.i]] = [iu[it.i], iu[prev.i]];
            if (owner === it) owner = st.items[prev.i];
          }
        }
        if (b.type === "tool_result") {
          const t = st.tools.get(b.tool_use_id);
          if (t?.tool) {
            const out = resultText(b.content);
            // background agent / shell: the result comes later in a <task-notification>, until then it is still running
            if (/^(Async agent launched|Command running in background)/.test(out.trim())) { t.tool.bg = "running"; t.tool.output = null; }
            else { t.tool.output = cut(out, OUT_MAX); t.tool.error = !!b.is_error; }
          }
        }
      }
      if (images.length && !parts.some((b: any) => b.type === "tool_result")) (owner ?? push({ role: "user", ts, text: "" })).images = images;
    } else if (e.type === "assistant" && Array.isArray(c)) {
      for (const b of c) {
        // "API Error: Can't reach the API server…" is stored as an assistant turn flagged isApiErrorMessage —
        // show it as a red system row so the phone sees what the Mac sees (17 Dec 69)
        if (b.type === "text" && e.isApiErrorMessage && String(b.text ?? "").trim()) { push({ role: "system", ts, text: String(b.text).trim(), error: true }); continue; }
        if (b.type === "text" && String(b.text ?? "").trim()) push({ role: "assistant", ts, text: b.text });
        // Claude Code sometimes records a visible reply as a thinking block with plain text (shown on the Mac with
        // an orange marker); hidden/encrypted thinking has empty text and stays hidden
        if (b.type === "thinking" && /[\p{L}\p{N}]/u.test(String(b.thinking ?? ""))) push({ role: "assistant", ts, text: b.thinking }); // "…" / blank = hidden
        if (b.type === "tool_use") {
          const v = toolView(b.name, b.input);
          const item = push({ role: b.name === "Agent" || b.name === "Task" ? "agent" : "tool", ts, tool: { name: b.name, ...v, output: null, error: false } });
          st.tools.set(b.id, item);
        }
      }
    }
  }
}

function transcriptFile(sessionId: string, root = join(homedir(), ".claude", "projects")): string | null {
  try {
    for (const d of readdirSync(root)) { const f = join(root, d, `${sessionId}.jsonl`); if (existsSync(f)) return f; }
  } catch { /* no projects dir */ }
  return null;
}

type LineParser = (st: ParseState, lines: string[]) => void;

/** Parse a growing JSONL transcript once, then only the bytes appended since the last call. */
/** Transcripts can be hundreds of MB; the phone only needs the recent part. Bigger files start at the last 24 MB. */
export const TAIL_START = 32 * 1024 * 1024, TAIL_BYTES = 24 * 1024 * 1024;
function readIncremental(file: string, parse: LineParser): ChatItem[] {
  const size = statSync(file).size;
  let st = transcripts.get(file);
  if (!st || size < st.size) {
    st = { size: 0, partial: "", items: [], tools: new Map() };
    if (size > TAIL_START) { st.size = size - TAIL_BYTES; st.skipFirst = true; } // the first line there is cut in half
    transcripts.set(file, st);
  }
  if (size > st.size) {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - st.size);
      readSync(fd, buf, 0, buf.length, st.size);
      const lines = (st.partial + buf.toString("utf-8")).split("\n");
      st.partial = lines.pop() ?? "";
      if (st.skipFirst) { lines.shift(); st.skipFirst = false; }
      parse(st, lines);
      st.size = size;
    } finally { closeSync(fd); }
  }
  return st.items;
}

/** Full conversation for a Claude session — only the branch that is live now (turns undone with rewind are left out). */
export function claudeTranscript(sessionId: string, root?: string): ChatItem[] | null {
  const file = transcriptFile(sessionId, root);
  if (!file) return null;
  const items = readIncremental(file, parseTranscriptLines);
  const st = transcripts.get(file);
  return st ? activeBranch(st, items) : items;
}

/**
 * Items on the path leaf → root of the uuid tree (a tail-read big file: the walk stops where the read part starts);
 * items without a uuid (queue entries) are kept. Renumbered when something was dropped.
 */
export function activeBranch(st: Pick<ParseState, "parent" | "itemUuid" | "leaf" | "turns" | "logical">, items: ChatItem[]): ChatItem[] {
  if (!st.leaf || !st.parent || !st.itemUuid) return items;
  // Only drop what a rewind really abandoned: at a fork on the path leaf → root, a sibling branch that holds a turn the
  // person sent. Links can be missing (--resume, compaction, a tail-read file) — those parts stay, never hidden by guess.
  const kids = new Map<string, string[]>();
  for (const [u, p] of st.parent) if (p && !st.logical?.has(u)) { const k = kids.get(p); if (k) k.push(u); else kids.set(p, [u]); }
  const path: string[] = [], onPath = new Set<string>(), dead = new Set<string>();
  for (let u: string | null | undefined = st.leaf; u && !onPath.has(u); u = st.parent.get(u)) { path.push(u); onPath.add(u); }
  const subtree = (root: string) => { const out: string[] = [], todo = [root]; while (todo.length) { const u = todo.pop()!; out.push(u); for (const k of kids.get(u) ?? []) todo.push(k); } return out; };
  for (const u of path) {
    const p = st.parent.get(u); if (!p || st.logical?.has(u)) continue;   // across a /compact: what came before is the same conversation
    for (const sib of kids.get(p) ?? []) {
      if (sib === u || onPath.has(sib)) continue;
      const branch = subtree(sib);
      if (branch.some(x => st.turns?.has(x))) for (const x of branch) dead.add(x);
    }
  }
  if (!dead.size) return items;
  const keep = (x: ChatItem) => { const u = st.itemUuid![x.i]; return !u || !dead.has(u); };
  if (items.every(keep)) return items;
  const out = items.filter(keep).map((x, i) => ({ ...x, i }));
  (out as any).dropped = items.length - out.length;
  return out;
}

/** Text of a turn without the attached-file lines the phone adds ("[แนบไฟล์] …/.maw/uploads/…"), spaces folded. */
const turnText = (t: string) => t.replace(/(?:\[แนบไฟล์\]\s*)?\S*\/\.maw\/uploads\/\S+/g, "").replace(/\s+/g, " ").trim();

/**
 * Right after a rewind (Esc Esc → "Restore conversation") Claude puts the undone message back in the input box but
 * writes nothing to the transcript until the next turn. The box then holds an earlier message that got an answer,
 * without the "History n/m" label ↑ shows → hide that turn and everything after it. Returns the index to cut at, or -1.
 */
export function rewindCut(screen: string, items: ChatItem[]): number {
  const draft = inputDraft(screen);
  if (!draft?.sure) return -1;
  const lines = screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  const at = lines.findLastIndex(l => /^❯\u00a0/.test(l));
  if (at > 0 && /History \d+\/\d+/.test(lines[at - 1])) return -1;   // ↑ recall: a copy, the conversation stays
  // the PC wraps long lines (an attachment path breaks in the middle) → compare without any whitespace
  const bare = (t: string) => t.replace(/\s+/g, "");
  let unwrapped = draft.text;   // put a broken path back together (a piece without its extension yet goes on on the next line)
  for (let k = 0; k < 4; k++) unwrapped = unwrapped.replace(/(\/\.maw\/uploads\/\S*?)\s*\n\s*(\S+)/g, (all, a, b) => /\.[A-Za-z0-9]{2,5}$/.test(a) ? all : a + b);
  const want = bare(draft.text), wantText = bare(turnText(unwrapped));
  if (!want) return -1;
  let seen = 0;
  for (let k = items.length - 1; k >= 0 && seen < 20; k--) {
    if (items[k].role !== "user" || items[k].queued) continue;
    seen++;
    const have = items[k].text ?? "";
    if (bare(have) !== want && !(wantText && bare(turnText(have)) === wantText)) continue;
    return items.slice(k + 1).some(x => x.role === "assistant" || x.role === "tool") ? k : -1;
  }
  return -1;
}

// ── Codex (~/.codex/sessions/**/rollout-*.jsonl) ──

/** Codex user turns also carry injected context (AGENTS.md, environment) — only keep what the person typed. */
function codexUserText(raw: string): { role: "user" | "system"; text: string } | null {
  const t = raw.trim();
  if (!t || /^(<environment_context>|<user_instructions>|<permissions|# AGENTS\.md|<INSTRUCTIONS>|<turn_aborted>)/.test(t)) return null;
  const text = t.replace(/<image\b[^>]*>(?:<\/image>)?/g, "").replace(/\[Image: source: [^\]\n]+\]/g, "").trim();
  return text ? { role: "user", text } : null;
}

function codexOutput(o: any): { text: string; error: boolean } {
  let text = typeof o === "string" ? o : Array.isArray(o) ? o.map((b: any) => b.text ?? "").join("\n") : JSON.stringify(o ?? "");
  const code = text.match(/Process exited with code (\d+)/)?.[1];
  text = text.replace(/^Chunk ID:[\s\S]*?\nOutput:\n/, "");
  return { text: cut(text, OUT_MAX), error: !!code && code !== "0" };
}

export function parseCodexLines(st: ParseState, lines: string[]): void {
  const push = (it: Omit<ChatItem, "i">) => { const x = { ...it, i: st.items.length } as ChatItem; st.items.push(x); return x; };
  for (const line of lines) {
    if (!line.trim()) continue;
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    const p = e.payload ?? {}, ts = e.timestamp ?? null;
    if (e.type === "event_msg" && p.type === "turn_aborted") { push({ role: "system", ts, text: "⏹ หยุดงานกลางคัน" }); continue; }
    // Codex auto-compact: the model first writes a context summary as an ordinary assistant message ("## Active task …"),
    if (e.type === "event_msg") {
      const err = codexTurnError(p);
      if (err) push({ role: "system", ts, text: err, error: true });
      continue;
    }
    // then a `compacted` record whose message embeds that same summary. It is the model's note to itself, not a reply →
    // turn that bubble into one small system line (matched by text, so a real answer is never hidden).
    if (e.type === "compacted") {
      const note = String(p.message ?? "");
      for (let k = st.items.length - 1; k >= Math.max(0, st.items.length - 6); k--) {
        const it = st.items[k];
        if (it.role === "user") break;
        const head = it.role === "assistant" ? String(it.text ?? "").trim().slice(0, 200) : "";
        if (head && note.includes(head)) { it.role = "system"; it.text = "🗜 Codex ย่อบทสนทนา — สรุปบริบทเก็บไว้ ไม่แสดงในแชท"; break; }
      }
      continue;
    }
    if (e.type !== "response_item") continue;
    if (p.type === "message") {
      const text = (p.content ?? []).map((c: any) => c.text ?? "").join("\n");
      if (p.role === "user") {
        const images = (p.content ?? []).map(imageOf).filter(Boolean) as string[];
        const m = codexUserText(text) ?? (images.length ? { role: "user" as const, text: "" } : null);
        if (m) push({ role: m.role, ts, text: m.text, ...(images.length && m.role === "user" ? { images } : {}) });
      }
      else if (p.role === "assistant" && text.trim()) push({ role: "assistant", ts, text });
    } else if (p.type === "function_call" || p.type === "custom_tool_call") {
      let args: any = p.arguments ?? p.input ?? "";
      try { if (typeof args === "string" && args.startsWith("{")) args = JSON.parse(args); } catch { /* raw */ }
      const cmd = typeof args === "string" ? args : args.cmd ?? args.command ?? "";
      const isShell = p.name === "exec_command" || p.name === "shell" || p.name === "exec";
      const summary = isShell ? String(Array.isArray(cmd) ? cmd.join(" ") : cmd).split("\n")[0]
        : p.name === "apply_patch" ? (String(args).match(/\*\*\* (?:Update|Add|Delete) File: (.+)/)?.[1] ?? "แก้ไฟล์")
        : typeof args === "string" ? args.split("\n")[0] : Object.values(args).filter(v => typeof v === "string").join(" · ");
      const item = push({ role: "tool", ts, tool: {
        name: isShell ? "Bash" : p.name === "apply_patch" ? "Edit" : p.name,
        summary: String(summary).slice(0, 200),
        input: cut(typeof args === "string" ? args : isShell ? String(Array.isArray(cmd) ? cmd.join(" ") : cmd) : JSON.stringify(args, null, 1), IN_MAX),
        output: null, error: false } });
      st.tools.set(p.call_id, item);
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const t = st.tools.get(p.call_id);
      if (t?.tool) { const o = codexOutput(p.output); t.tool.output = o.text; t.tool.error = o.error; }
    } else if (p.type === "agent_message") {
      // Sub-agent traffic: the payload itself is encrypted, show who talked to whom and the visible header.
      const head = (p.content ?? []).filter((c: any) => c.type === "input_text").map((c: any) => c.text).join("\n");
      const task = head.match(/Task name: (\S+)/)?.[1] ?? p.recipient ?? "";
      push({ role: "agent", ts, tool: { name: "Agent", summary: `${String(task).split("/").pop()} · ${p.author ?? ""} → ${p.recipient ?? ""}`, input: head.trim(), output: "(ข้อความระหว่าง agent ถูกเข้ารหัส)", error: false } });
    }
  }
}

/** First line of a rollout is session_meta; sub-agent threads say source.subagent. */
export function isSubagentRollout(file: string): boolean {
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const first = buf.subarray(0, n).toString("utf-8").split("\n")[0];
      const src = JSON.parse(first)?.payload?.source;
      return typeof src === "object" && src !== null && "subagent" in src;
    } finally { closeSync(fd); }
  } catch { return false; }
}

let codexFiles: { at: number; map: Map<string, string> } = { at: 0, map: new Map() };
/** Superset terminal id → the rollout file its running codex process has open. */
export function codexFileFor(terminalId: string): string | null {
  if (Date.now() - codexFiles.at > 15_000) {
    const map = new Map<string, string>();
    try {
      const pids = execFileSync("pgrep", ["-x", "codex"], { encoding: "utf-8", timeout: 2000 }).split("\n").filter(Boolean);
      for (const pid of pids) {
        const tid = envOf(+pid).SUPERSET_TERMINAL_ID;
        if (!tid) continue;
        const files = execFileSync("/usr/sbin/lsof", ["-p", pid, "-Fn"], { encoding: "utf-8", timeout: 3000 });
        const open = [...files.matchAll(/^n(\/.*\/rollout-[^\n]*\.jsonl)$/gm)].map(m => m[1]);
        // A codex process keeps its sub-agents' rollouts open too — pick the thread the person talks to.
        const main = open.find(f => !isSubagentRollout(f)) ?? open[0];
        if (main) map.set(tid, main);
      }
    } catch { /* no codex running */ }
    codexFiles = { at: Date.now(), map };
  }
  return codexFiles.map.get(terminalId) ?? null;
}

/** session_meta payload (first line of a rollout). */
function rolloutMeta(file: string): any {
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const e = JSON.parse(buf.subarray(0, n).toString("utf-8").split("\n")[0]);
      return e?.type === "session_meta" ? { ...e.payload, timestamp: e.payload?.timestamp ?? e.timestamp } : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

const rolloutById = new Map<string, string | null>();
/** Rollout file of a thread id — Codex names it rollout-<time>-<id>.jsonl under <sessions>/YYYY/MM/DD;
 *  <sessions> = the same root the forked file lives in (falls back to ~/.codex/sessions). */
function rolloutFor(id: string, near: string): string | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const root = /\/\d{4}\/\d{2}\/\d{2}\/[^/]+$/.test(near) ? resolve(near, "..", "..", "..", "..") : join(homedir(), ".codex", "sessions");
  const key = root + "|" + id;
  if (rolloutById.has(key)) return rolloutById.get(key)!;
  let f: string | null = null;
  try {
    f = execFileSync("find", [root, "-name", `rollout-*-${id}.jsonl`], { encoding: "utf-8", timeout: 5000 })
      .split("\n").find(Boolean) ?? null;
  } catch { /* not found */ }
  rolloutById.set(key, f);
  return f;
}

/** Codex 0.170 `fork` starts a new rollout that holds only session_meta + forked_from_id — the old turns stay in the parent
 *  file. Show them too: parent's items written before this thread started, then a divider (19 พ.ย. 69 · พี่ Ball สั่ง). */
function codexForkPrefix(file: string, depth: number): ChatItem[] {
  const meta = rolloutMeta(file);
  const parentFile = meta?.forked_from_id && depth < 5 ? rolloutFor(String(meta.forked_from_id), file) : null;
  if (!parentFile || parentFile === file) return [];
  const since = meta.timestamp ? Date.parse(meta.timestamp) : NaN;
  const before = codexTranscriptAt(parentFile, depth + 1).filter(x => !x.ts || !(since <= Date.parse(x.ts)));
  if (!before.length) return [];
  return [...before, { i: before.length, role: "system", ts: meta.timestamp ?? null, text: "— แชทต่อจาก thread เดิม (codex fork) —" } as ChatItem];
}

function codexTranscriptAt(file: string, depth: number): ChatItem[] {
  const own = readIncremental(file, parseCodexLines);
  const prefix = codexForkPrefix(file, depth);
  if (!prefix.length) return own;
  const all = [...prefix, ...own.map((x, k) => ({ ...x, i: prefix.length + k }))];
  if ((own as any).dropped) (all as any).dropped = (own as any).dropped;
  return all;
}

export function codexTranscript(file: string): ChatItem[] {
  return codexTranscriptAt(file, 0);
}


// ── Attachments from the phone: stored on this Mac, the room gets the path in the message ──

/** Message ids the phone sent recently (room-scoped by the caller): a retry of one already typed is not typed again. */
export class SendLedger {
  private seen = new Map<string, number>();
  constructor(private ttlMs = 30 * 60_000, private max = 2000) {}
  /** true = first time (go ahead and type it) · false = already sent within the ttl. */
  claim(id: string, now = Date.now()): boolean {
    for (const [k, at] of this.seen) { if (now - at < this.ttlMs && this.seen.size <= this.max) break; this.seen.delete(k); }
    const at = this.seen.get(id);
    if (at !== undefined && now - at < this.ttlMs) return false;
    this.seen.delete(id); this.seen.set(id, now);   // re-insert → oldest stays first for the sweep above
    return true;
  }
  release(id: string) { this.seen.delete(id); }
}
const sendLedger = new SendLedger();

export const UPLOAD_DIR = join(homedir(), ".maw", "uploads");
const UPLOAD_MAX = 25 * 1024 * 1024;
/** Audio (voice notes / meeting recordings to transcribe) may be long — 1 h of phone m4a ≈ 60 MB. */
const UPLOAD_MAX_AUDIO = 200 * 1024 * 1024;
const AUDIO_EXT = /\.(webm|m4a|mp3|ogg|oga|opus|wav|aac)$/i;
/** Phone videos run ~1–2 MB/s — a minute or two of footage; Bun's own body cap is raised to match in core/server.ts. */
const UPLOAD_MAX_VIDEO = 200 * 1024 * 1024;
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  mp4: "video/mp4", mov: "video/quicktime", webm: "audio/webm", m4a: "audio/mp4", mp3: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", aac: "audio/aac",
  pdf: "application/pdf", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8", csv: "text/csv; charset=utf-8", json: "application/json" };

/** Keep letters (any script), digits, dot, dash, underscore — never a path. */
export function safeName(name: string): string {
  const base = String(name || "file").split(/[\\/]/).pop()!.normalize("NFC");
  const clean = base.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "_").replace(/^\.+/, "").slice(-120);
  return clean || "file";
}

export function saveUpload(name: string, data: Uint8Array, dir = UPLOAD_DIR): string {
  const day = new Date().toISOString().slice(0, 10);
  const folder = join(dir, day);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${randomBytes(4).toString("hex")}-${safeName(name)}`);
  writeFileSync(file, data, { mode: 0o600 });
  return file;
}


// ── Workspace explorer (read-only): folders, files, git — like Superset's sidebar ──

let wsPaths: { at: number; map: Map<string, string> } = { at: 0, map: new Map() };
// ── Push notifications (Web Push into the installed PWA) ───────────

const PUSH_FILE = join(homedir(), ".maw", "push.json"); // VAPID keys + phone subscriptions, mode 600
interface PushStore { vapid: { publicKey: string; privateKey: string }; subs: any[] }
export function loadPush(file = PUSH_FILE): PushStore {
  try { const d = JSON.parse(readFileSync(file, "utf-8")); if (d.vapid?.publicKey) return { vapid: d.vapid, subs: d.subs ?? [] }; } catch { /* first run */ }
  const d: PushStore = { vapid: webpush.generateVAPIDKeys(), subs: [] };
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(d, null, 2), { mode: 0o600 });
  return d;
}
const savePush = (d: PushStore, file = PUSH_FILE) => writeFileSync(file, JSON.stringify(d, null, 2), { mode: 0o600 });

/** What a hook event should say on the phone, or null (only "waiting" and "done" are worth a buzz). No work content is sent. */
export function pushFor(event: string, room: string, message?: string): { title: string; body: string } | null {
  if (event === "Notification" || event === "PermissionRequest")
    return { title: `🟡 รอคำตอบ · ${room}`, body: /permission/i.test(message ?? "") || event === "PermissionRequest" ? "ขออนุญาตใช้ tool — แตะเพื่อตอบ" : "รอพี่ตอบอยู่ — แตะเพื่อเปิดห้อง" };
  if (event === "Stop") return { title: `✅ เสร็จแล้ว · ${room}`, body: "ทำงานรอบนี้เสร็จ — แตะเพื่อดูผล" };
  if (event === "StopFailure") return { title: `🔴 error · ${room}`, body: `${message ? message + " — " : ""}Claude หยุดกลางทาง — แตะเพื่อดู` };
  return null;
}
const lastPush = new Map<string, number>();
/** Send to every subscribed phone; drop subscriptions the push service says are gone. Same session + kind at most once a minute. */
export async function notifyPhones(sid: string, kind: string, msg: { title: string; body: string }, extra: Record<string, unknown> = {}) {
  const key = sid + kind, now = Date.now();
  if (now - (lastPush.get(key) ?? 0) < 60_000) return 0;
  lastPush.set(key, now);
  const d = loadPush(); if (!d.subs.length) return 0;
  webpush.setVapidDetails("mailto:maw-mobile@localhost", d.vapid.publicKey, d.vapid.privateKey);
  const payload = JSON.stringify({ ...msg, kind, tag: sid, url: `/m.html?open=${encodeURIComponent(sid)}`, ...extra });
  let sent = 0; const keep: any[] = [];
  for (const sub of d.subs) {
    try { await webpush.sendNotification(sub, payload, { TTL: 600, urgency: "high" }); sent++; keep.push(sub); }
    catch (e: any) { if (e?.statusCode !== 404 && e?.statusCode !== 410) keep.push(sub); }
  }
  if (keep.length !== d.subs.length) savePush({ ...d, subs: keep });
  return sent;
}

// ── อนุมัติ/ปฏิเสธจากแจ้งเตือน (24 พ.ย. 69) ─────────────────────────────────────────────────────────────
// A Claude permission dialog on screen ("Do you want to …?" + "❯ 1. Yes …") → its block of lines and a fingerprint.
export function permissionDialog(raw: string): { sig: string; yesFirst: boolean } | null {
  const lines = raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n");
  let one = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) if (/^\s*[❯›>]?\s*1[.)]\s+Yes\b/.test(lines[i])) { one = i; break; }
  if (one < 0) return null;
  let q = -1; for (let i = one - 1; i >= Math.max(0, one - 12); i--) if (/(Do you want|Would you like|Allow\b)/i.test(lines[i])) { q = i; break; }
  if (q < 0) return null;
  let end = one; while (end + 1 < lines.length && /^\s*[❯›>]?\s*\d[.)]\s+\S/.test(lines[end + 1])) end++;
  const block = lines.slice(Math.max(0, q - 8), end + 1).map(l => l.replace(/^\s*[❯›>]\s*/, "").replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  return { sig: createHash("sha1").update(block).digest("hex"), yesFirst: /^\s*[❯›>]\s*1[.)]\s+Yes\b/.test(lines[one]) };
}
const approvals = new Map<string, { sid: string; sig: string; exp: number }>();
/** Permission push with ✓/✕ buttons: only when the dialog is on screen now (up to 3 looks), bound to that exact dialog. */
const chOfSid = (sid: string): ReplyChannel | undefined => readLiveRooms().get(sid)?.channel ?? undefined;
export async function notifyPermission(sid: string, kind: string, msg: { title: string; body: string }, read = readScreen, chOf = chOfSid, send = notifyPhones) {
  const ch = chOf(sid);
  let dlg: ReturnType<typeof permissionDialog> = null;
  for (let k = 0; ch && k < 3 && !dlg; k++) { if (k) await sleep(1000); dlg = permissionDialog(await read(ch, 40).catch(() => "")); }
  if (!dlg) return send(sid, kind, msg);
  const now = Date.now(); for (const [t, a] of approvals) if (a.exp < now) approvals.delete(t);
  const t = randomBytes(24).toString("base64url");
  approvals.set(t, { sid, sig: dlg.sig, exp: now + 10 * 60_000 });
  return send(sid, kind, msg, { act: t, actions: [{ action: "allow", title: "✓ อนุมัติ" }, { action: "deny", title: "✕ ปฏิเสธ" }] });
}
/** Tap on ✓/✕: single-use token · not expired · the same dialog still on screen · allow only when "1. Yes" is the highlighted choice. */
export async function actOnApproval(token: string, action: string, read = readScreen, press = pressKey, chOf = chOfSid): Promise<{ ok: boolean; error?: string }> {
  const a = approvals.get(token); approvals.delete(token);
  if (!a || a.exp < Date.now() || (action !== "allow" && action !== "deny")) return { ok: false, error: "ลิงก์อนุมัติหมดอายุหรือใช้ไปแล้ว" };
  const ch = chOf(a.sid); if (!ch) return { ok: false, error: "ไม่พบห้องนี้แล้ว" };
  const dlg = permissionDialog(await read(ch, 40).catch(() => ""));
  if (!dlg || dlg.sig !== a.sig) return { ok: false, error: "คำถามเปลี่ยนไปแล้ว — เปิดแอปเพื่อดู" };
  if (action === "allow" && !dlg.yesFirst) return { ok: false, error: "ตัวเลือกบนจอไม่ได้อยู่ที่ Yes — เปิดแอปเพื่อเลือกเอง" };
  await press(ch, action === "allow" ? "enter" : "esc");
  return { ok: true };
}

// ── Context, plan limits and Mac health for the phone header ───────

const STATUS_DIR = join(homedir(), ".maw", "status"); // written by ~/.claude/statusline.sh on every redraw
type Limit = { pct: number; resetsAt: number | null } | null;
export interface Usage { context: { pct: number | null; used: number; size: number | null } | null; limits: { h5: Limit; d7: Limit } | null; model?: string | null; at?: number }

const limitOf = (x: any): Limit => x && typeof x.used_percentage === "number" ? { pct: Math.round(x.used_percentage), resetsAt: x.resets_at ?? null } : null;

/** Claude's own numbers (same as its status line) for one session. */
export function claudeUsage(sid: string, dir = STATUS_DIR): Usage | null {
  if (!/^[\w-]{8,80}$/.test(sid)) return null;
  const f = join(dir, sid + ".json");
  try {
    const d = JSON.parse(readFileSync(f, "utf-8")), cw = d.context_window ?? {}, u = cw.current_usage ?? {};
    const used = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    const size = cw.context_window_size ?? null;
    return {
      context: { pct: typeof cw.used_percentage === "number" ? Math.round(cw.used_percentage) : size ? Math.round(used * 100 / size) : null, used, size },
      limits: d.rate_limits ? { h5: limitOf(d.rate_limits.five_hour), d7: limitOf(d.rate_limits.seven_day) } : null,
      model: d.model?.display_name ?? null, at: statSync(f).mtimeMs,
    };
  } catch { return null; }
}
/** Account-wide Claude limits = the most recently written status file that has them. */
export function claudeLimits(dir = STATUS_DIR, now = Date.now()): (Usage["limits"] & { at: number }) | null {
  let best: any = null, newest = 0;
  try {
    for (const n of readdirSync(dir)) {
      if (!n.endsWith(".json")) continue;
      const u = claudeUsage(n.slice(0, -5), dir);
      newest = Math.max(newest, u?.at ?? 0);
      if (u?.limits && (!best || (u.at ?? 0) > best.at)) best = { ...u.limits, at: u.at ?? 0 };
    }
  } catch { /* no dir yet */ }
  // Claude through Mind writes no rate_limits → the last file that had them can be days old (seen: 13 พ.ย. shown on 26 พ.ย.).
  // Only a recent reading counts: ≤ 6 h old. (No "behind other rooms" rule: one room on the main account next to
  // several Mind rooms must keep showing its limits.)
  void newest;
  if (best && now - best.at > LIMIT_FRESH_MS) return null;
  return best;
}

/** Codex writes token_count events (context + rate limits) into its rollout file. */
export function codexUsage(file: string): Usage | null {
  try {
    const size = statSync(file).size, fd = openSync(file, "r");
    const len = Math.min(size, 512 * 1024), buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len); closeSync(fd);
    const lines = buf.toString("utf-8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"token_count"')) continue;
      let p: any; try { p = JSON.parse(lines[i]).payload; } catch { continue; }
      if (p?.type !== "token_count") continue;
      const win = p.info?.model_context_window ?? null, used = p.info?.last_token_usage?.input_tokens ?? 0;
      const lim: { h5: Limit; d7: Limit } = { h5: null, d7: null };
      for (const w of [p.rate_limits?.primary, p.rate_limits?.secondary]) {
        if (!w) continue;
        const v = { pct: Math.round(w.used_percent), resetsAt: w.resets_at ?? null };
        if (w.window_minutes <= 600) lim.h5 = v; else lim.d7 = v;
      }
      return { context: p.info ? { pct: win ? Math.round(used * 100 / win) : null, used, size: win } : null, limits: p.rate_limits ? lim : null, at: statSync(file).mtimeMs };
    }
  } catch { /* unreadable */ }
  return null;
}
/** Account-wide Codex limits from the newest rollout file. */
/** Account-wide Codex limits: the newest rollout (≤ 6 h old) that has real numbers — rooms through Mind write
 *  rate_limits with primary/secondary null, so those are skipped instead of hiding a main-account room further down. */
export function codexLimits(root = join(homedir(), ".codex", "sessions"), now = Date.now()) {
  const newest = (dir: string) => { try { return readdirSync(dir).filter(n => /^\d+$/.test(n)).sort().reverse(); } catch { return []; } };
  const files: { f: string; t: number }[] = [];
  let days = 0;
  for (const y of newest(root)) for (const m of newest(join(root, y))) for (const d of newest(join(root, y, m))) {
    if (days++ >= 2) break;   // today + yesterday cover the 6 h window across midnight
    const day = join(root, y, m, d);
    try { for (const n of readdirSync(day)) if (n.endsWith(".jsonl")) { const f = join(day, n), t = statSync(f).mtimeMs; if (now - t <= LIMIT_FRESH_MS) files.push({ f, t }); } } catch { /* unreadable day */ }
  }
  files.sort((a, b) => b.t - a.t);
  for (const { f } of files.slice(0, 40)) { const u = codexUsage(f); if (u?.limits && (u.limits.h5 || u.limits.d7)) return { ...u.limits, at: u.at ?? 0 }; }
  return null;
}
const LIMIT_FRESH_MS = 6 * 3600_000;

const sh = async (cmd: string[]) => { const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" }); const out = await new Response(p.stdout).text(); await p.exited; return out; };
let macCache: { at: number; v: any } | null = null;
const THERMAL_BIN = join(homedir(), ".maw", "bin", "thermal");
const TEMPS_BIN = join(homedir(), ".maw", "bin", "temps");   // scripts/temps.swift — chip / battery / SSD °C without sudo
/** temps JSON → { cpu, cpuMax, gpu, battery, ssd } in °C (1 decimal), or null */
export function parseTemps(out: string): { cpu: number | null; cpuMax: number | null; gpu: number | null; battery: number | null; ssd: number | null } | null {
  let j: any; try { j = JSON.parse(out); } catch { return null; }
  const r = (x: any) => (typeof x === "number" && x > 0 && x < 130 ? Math.round(x * 10) / 10 : null);
  const v = { cpu: r(j?.cpu?.avg), cpuMax: r(j?.cpu?.max), gpu: r(j?.gpu?.avg), battery: r(j?.battery), ssd: r(j?.ssd) };
  return Object.values(v).some(x => x != null) ? v : null;
}
/** CPU % (of one core, like Activity Monitor) and RAM of maw itself and of all Claude / Codex agents. */
export function processUsage(psOut: string, selfPid: number) {
  const out = { maw: { cpu: 0, ramMB: 0 }, claude: { cpu: 0, ramMB: 0, n: 0 }, codex: { cpu: 0, ramMB: 0, n: 0 } };
  for (const line of psOut.split("\n").slice(1)) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line); if (!m) continue;
    const name = m[4].trim().split("/").pop()!, cpu = +m[2], mb = +m[3] / 1024;
    const g = +m[1] === selfPid ? out.maw : name === "claude" ? out.claude : /^codex/.test(name) ? out.codex : null;
    if (!g) continue;
    g.cpu += cpu; g.ramMB += mb; if ("n" in g && (name === "claude" || name === "codex")) (g as any).n++;
  }
  for (const g of Object.values(out)) { g.cpu = Math.round(g.cpu); g.ramMB = Math.round(g.ramMB); }
  return out;
}
/** Battery, CPU, RAM, disk of this Mac (cached 10 s; CPU needs a 1 s sample). */
export async function macHealth() {
  if (macCache && Date.now() - macCache.at < 10_000) return macCache.v;
  const [batt, top, mem, total, df] = await Promise.all([
    // absolute paths: maw runs under launchd, whose PATH has no /usr/sbin
    sh(["/usr/bin/pmset", "-g", "batt"]), sh(["/usr/bin/top", "-l", "2", "-n", "0", "-s", "1"]), sh(["/usr/bin/memory_pressure", "-Q"]),
    sh(["/usr/sbin/sysctl", "-n", "hw.memsize"]), sh(["/bin/df", "-k", "/System/Volumes/Data"]),
  ].map(p => p.catch(() => "")));
  // heat: macOS thermal state via scripts/thermal.swift (0 ปกติ · 1 อุ่น · 2 ร้อน · 3 ร้อนจัด); and who uses the machine
  const [therm, procs, temps] = await Promise.all([
    existsSync(THERMAL_BIN) ? sh([THERMAL_BIN]).catch(() => "") : Promise.resolve(""),
    sh(["/bin/ps", "-axo", "pid,pcpu,rss,comm"]).catch(() => ""),
    existsSync(TEMPS_BIN) ? sh([TEMPS_BIN]).catch(() => "") : Promise.resolve(""),
  ]);
  const b = /(\d+)%;\s*([\w ]+?);\s*(?:(\d+:\d+) remaining)?/.exec(batt);
  const cpuL = [...top.matchAll(/CPU usage:.*?([\d.]+)% idle/g)].pop();
  const freePct = Number(/free percentage:\s*(\d+)%/.exec(mem)?.[1] ?? NaN);
  const memTotal = Number(total.trim()) || Number(/system has (\d+)/.exec(mem)?.[1] ?? 0);
  const dfl = df.trim().split("\n")[1]?.split(/\s+/) ?? [];
  const v = {
    battery: b ? { pct: +b[1], state: b[2].trim(), remaining: b[3] ?? null, ac: /AC Power/.test(batt) } : null,
    cpu: cpuL ? Math.round(100 - Number(cpuL[1])) : null,
    ram: memTotal && !isNaN(freePct) ? { pct: 100 - freePct, totalGB: +(memTotal / 2 ** 30).toFixed(0), usedGB: +((memTotal / 2 ** 30) * (100 - freePct) / 100).toFixed(1) } : null,
    heat: /^[0-3]$/.test(therm.trim()) ? +therm.trim() : null,
    temps: parseTemps(temps),
    usage: processUsage(procs, process.pid),
    disk: dfl.length > 3 ? { totalGB: Math.round(+dfl[1] / 2 ** 20), freeGB: Math.round(+dfl[3] / 2 ** 20), pct: Math.round(100 - (+dfl[3] / +dfl[1]) * 100) } : null,
  };
  macCache = { at: Date.now(), v };
  return v;
}

// ── Slash commands & skills for the "/" picker ───────────────────

export interface SlashCmd { name: string; insert: string; desc: string; source: "builtin" | "user" | "project" | "plugin" | "prompt" | "skill" }

const CLAUDE_BUILTIN: [string, string][] = [
  ["clear", "ล้างบทสนทนา เริ่มใหม่"], ["compact", "ย่อบทสนทนาให้สั้นลง"], ["context", "ดูการใช้ context"], ["cost", "ดูค่าใช้จ่าย session นี้"],
  ["model", "เปลี่ยนโมเดล"], ["resume", "กลับไปคุย session เก่า"], ["rewind", "ย้อนกลับไปข้อความก่อนหน้า"], ["status", "สถานะ Claude Code"],
  ["memory", "แก้ไฟล์ความจำ CLAUDE.md"], ["agents", "จัดการ subagent"], ["mcp", "จัดการ MCP server"], ["hooks", "ดู/แก้ hooks"],
  ["permissions", "สิทธิ์ของ tool"], ["review", "รีวิว PR"], ["init", "สร้าง CLAUDE.md ให้โปรเจค"], ["usage", "ดูโควต้าการใช้งาน"],
  ["todos", "ดูรายการงาน"], ["export", "ส่งออกบทสนทนา"], ["add-dir", "เพิ่มโฟลเดอร์ที่ทำงานได้"], ["doctor", "ตรวจการติดตั้ง"],
  ["plugin", "จัดการ plugin"], ["config", "ตั้งค่า"], ["help", "วิธีใช้"],
];
const CODEX_BUILTIN: [string, string][] = [
  ["model", "เปลี่ยนโมเดล/ระดับการคิด"], ["approvals", "ระดับการขออนุญาต"], ["new", "เริ่มบทสนทนาใหม่"], ["compact", "ย่อบทสนทนา"],
  ["diff", "ดู git diff"], ["status", "สถานะ session"], ["review", "รีวิวงานที่แก้"], ["init", "สร้าง AGENTS.md"], ["mention", "อ้างถึงไฟล์"], ["undo", "ย้อนการแก้ล่าสุด"],
];

/** name/description from a SKILL.md or command .md front matter (handles quoted and folded values). */
export function frontMatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: Record<string, string> = {};
  if (!m) { const first = text.split("\n").find(l => l.trim() && !l.startsWith("#")); if (first) out.description = first.trim(); return out; }
  const lines = m[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(lines[i]); if (!kv) continue;
    let v = kv[2].trim();
    if (v === ">" || v === "|" || v === ">-" || v === "|-") { const buf = []; while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) buf.push(lines[++i].trim()); v = buf.join(" "); }
    out[kv[1]] = v.replace(/^(['"])([\s\S]*)\1$/, "$2");
  }
  return out;
}
const tidyDesc = (d = "") => d.replace(/^\[[^\]]*\]\s*v[\w.\-]+\s*[\w-]*\s*\|\s*/, "").replace(/\s+/g, " ").trim().slice(0, 160);

function readSkills(dir: string, source: SlashCmd["source"], prefix = "", insert = (n: string) => "/" + n): SlashCmd[] {
  let ents: any[] = []; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out: SlashCmd[] = [];
  for (const d of ents) {
    const f = join(dir, d.name, "SKILL.md");
    if (!existsSync(f)) continue;
    let fm: Record<string, string> = {}; try { fm = frontMatter(readFileSync(f, "utf-8").slice(0, 6000)); } catch { /* unreadable */ }
    if (fm["user-invocable"] === "false") continue;
    const name = prefix + (fm.name || d.name);
    out.push({ name, insert: insert(name), desc: tidyDesc(fm.description), source });
  }
  return out;
}
function readCommands(dir: string, source: SlashCmd["source"], prefix = "", sub = ""): SlashCmd[] {
  let ents: any[] = []; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out: SlashCmd[] = [];
  for (const d of ents) {
    if (d.isDirectory()) { out.push(...readCommands(join(dir, d.name), source, prefix, sub + d.name + ":")); continue; }
    if (!d.name.endsWith(".md")) continue;
    let fm: Record<string, string> = {}; try { fm = frontMatter(readFileSync(join(dir, d.name), "utf-8").slice(0, 6000)); } catch { /* unreadable */ }
    const name = prefix + sub + d.name.replace(/\.md$/, "");
    out.push({ name, insert: "/" + name, desc: tidyDesc(fm.description), source });
  }
  return out;
}
function enabledPlugins(): { name: string; path: string }[] {
  try {
    const on = JSON.parse(readFileSync(join(homedir(), ".claude/settings.json"), "utf-8")).enabledPlugins ?? {};
    const inst = JSON.parse(readFileSync(join(homedir(), ".claude/plugins/installed_plugins.json"), "utf-8")).plugins ?? {};
    return Object.keys(on).filter(k => on[k] && inst[k]?.[0]?.installPath).map(k => ({ name: k.split("@")[0], path: inst[k][0].installPath }));
  } catch { return []; }
}

const cmdCache = new Map<string, { at: number; list: SlashCmd[] }>();
/** Everything the "/" picker can offer for one agent + working folder (deduped, cached 30 s). */
export function slashCommands(agent: string, cwd: string | null, home = homedir()): SlashCmd[] {
  const key = agent + "|" + (cwd ?? "");
  const c = cmdCache.get(key); if (c && Date.now() - c.at < 30_000) return c.list;
  let list: SlashCmd[] = [];
  if (agent === "codex") {
    list.push(...CODEX_BUILTIN.map(([n, d]) => ({ name: n, insert: "/" + n, desc: d, source: "builtin" as const })));
    list.push(...readCommands(join(home, ".codex/prompts"), "prompt", "prompts:"));
    list.push(...readSkills(join(home, ".codex/skills"), "skill", "", n => "$" + n));
  } else {
    list.push(...CLAUDE_BUILTIN.map(([n, d]) => ({ name: n, insert: "/" + n, desc: d, source: "builtin" as const })));
    if (cwd) { list.push(...readSkills(join(cwd, ".claude/skills"), "project")); list.push(...readCommands(join(cwd, ".claude/commands"), "project")); }
    list.push(...readSkills(join(home, ".claude/skills"), "user"));
    list.push(...readCommands(join(home, ".claude/commands"), "user"));
    for (const p of enabledPlugins()) { list.push(...readSkills(join(p.path, "skills"), "plugin", p.name + ":")); list.push(...readCommands(join(p.path, "commands"), "plugin", p.name + ":")); }
  }
  const seen = new Set<string>(); list = list.filter(x => !seen.has(x.insert) && seen.add(x.insert));
  cmdCache.set(key, { at: Date.now(), list });
  return list;
}

let wsPathsRefreshing = false;
export function workspacePath(wsId: string): string | null {
  if (wsId === "tmux" || wsId.startsWith("herdr:")) return null;
  if (wsId.startsWith("dir:")) return dirFromId(wsId);
  const fill = (out: string) => {
    const map = new Map<string, string>(), list = JSON.parse(out);
    for (const w of Array.isArray(list) ? list : list.workspaces ?? []) if (w.worktreePath && w.worktreeExists !== false) map.set(w.id, w.worktreePath);
    wsPaths = { at: Date.now(), map };
  };
  const stale = Date.now() - wsPaths.at > 30_000;
  // known id + stale list → answer from the old list and refresh in the background (a sync run blocks the server)
  if (stale && wsPaths.map.has(wsId)) {
    if (!wsPathsRefreshing) { wsPathsRefreshing = true; ssAsync(["workspaces", "list", "--local", "--json"]).then(fill).catch(() => {}).finally(() => { wsPathsRefreshing = false; }); }
  } else if (stale || !wsPaths.map.has(wsId) && Date.now() - wsPaths.at > 3_000) {
    try { fill(ss(["workspaces", "list", "--local", "--json"])); } catch { wsPaths = { at: Date.now(), map: wsPaths.map }; /* Superset not running */ }
  }
  return wsPaths.map.get(wsId) ?? null;
}

/** Resolve a path inside the workspace; refuses anything that escapes it (../, symlinks out). */
export function insideWorkspace(root: string, rel: string): string | null {
  const rootReal = realpathSync(root);
  const full = resolve(rootReal, "." + "/" + String(rel ?? "").replace(/^\/+/, ""));
  let real: string;
  try { real = realpathSync(full); } catch { real = full; }
  return real === rootReal || real.startsWith(rootReal + "/") ? real : null;
}

const HIDE = new Set([".git", ".DS_Store"]);
export function listDir(root: string, rel: string) {
  const dir = insideWorkspace(root, rel);
  if (!dir) return null;
  const items = readdirSync(dir, { withFileTypes: true }).filter(d => !HIDE.has(d.name)).map(d => {
    const isDir = d.isDirectory() || (d.isSymbolicLink() && (() => { try { return statSync(join(dir, d.name)).isDirectory(); } catch { return false; } })());
    let size = 0; if (!isDir) { try { size = statSync(join(dir, d.name)).size; } catch { /* broken link */ } }
    return { name: d.name, dir: isDir, size };
  });
  items.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  return { path: dir.slice(realpathSync(root).length).replace(/^\//, ""), items };
}

const git = (cwd: string, args: string[], max = 4_000_000, timeout = 10_000) =>
  execFileSync("git", ["-C", cwd, "-c", "core.quotepath=false", ...args], { encoding: "utf-8", timeout, maxBuffer: max, stdio: ["ignore", "pipe", "pipe"] });

/** Names in `dirAbs` that .gitignore hides (VS Code dims them). */
export function ignoredNames(dirAbs: string, names: string[]): Set<string> {
  if (!names.length) return new Set();
  try {
    const out = execFileSync("git", ["-C", dirAbs, "check-ignore", "--stdin", "-z"], { input: names.join("\0") + "\0", encoding: "utf-8", timeout: 5_000, stdio: ["pipe", "pipe", "pipe"] });
    return new Set(out.split("\0").filter(Boolean));
  } catch { return new Set(); } // exit 1 = nothing ignored, or not a repo
}

/** Repo that contains `dir` (nested repos win), or null. */
export function repoRoot(dir: string): string | null {
  try { return realpathSync(git(dir, ["rev-parse", "--show-toplevel"]).trim()); } catch { return null; }
}

export interface GitEntry { path: string; x: string; y: string }
const statusCache = new Map<string, { at: number; entries: GitEntry[] }>();
/** `git status --porcelain` for a repo, cached for 3 s (the tree asks once per folder it shows). */
export function gitStatus(repo: string): GitEntry[] {
  const c = statusCache.get(repo);
  if (c && Date.now() - c.at < 3_000) return c.entries;
  const entries = git(repo, ["status", "--porcelain=v1", "-uall", "-z"]).split("\0").filter(Boolean).reduce((acc: GitEntry[], rec, i, arr) => {
    if ((arr as any)._skip === i) return acc;
    const x = rec[0], y = rec[1]; const path = rec.slice(3);
    if (x === "R" || x === "C") (arr as any)._skip = i + 1; // renamed: next record is the old path
    acc.push({ path, x, y }); return acc;
  }, []);
  statusCache.set(repo, { at: Date.now(), entries });
  return entries;
}

/** VS Code-style letter for a file: U untracked · A added · M modified · D deleted · R renamed · ! conflict. */
export function decoLetter(e: GitEntry): string {
  if (e.x === "?" ) return "U";
  if (e.x === "U" || e.y === "U" || (e.x === "A" && e.y === "A") || (e.x === "D" && e.y === "D")) return "!";
  if (e.x === "D" || e.y === "D") return "D";
  if (e.x === "R") return "R";
  if (e.x === "A") return "A";
  return "M";
}
const RANK: Record<string, number> = { "!": 5, D: 4, M: 3, R: 3, A: 2, U: 1 };

/** Status letters for the entries of one folder (folders get the strongest letter of their contents + a count). */
export function decorateDir(dirAbs: string): Map<string, { letter: string; count: number }> {
  const out = new Map<string, { letter: string; count: number }>();
  const repo = repoRoot(dirAbs);
  if (!repo) return out;
  const rel = dirAbs === repo ? "" : dirAbs.slice(repo.length + 1) + "/";
  for (const e of gitStatus(repo)) {
    if (!e.path.startsWith(rel)) continue;
    const rest = e.path.slice(rel.length);
    const name = rest.split("/")[0];
    const isDir = rest.includes("/");
    const l = decoLetter(e), prev = out.get(name);
    if (!prev) out.set(name, { letter: l, count: 1 });
    else { prev.count++; if (isDir && RANK[l] > RANK[prev.letter]) prev.letter = l; }
  }
  return out;
}

export const forgetGitStatus = (repo: string) => statusCache.delete(repo);

/** Summary for a nested repo folder: strongest letter + number of changed files, or null when clean. */
export function nestedDeco(repo: string): { letter: string; count: number } | null {
  let entries: GitEntry[] = []; try { entries = gitStatus(repo); } catch { return null; }
  if (!entries.length) return null;
  const letter = entries.map(decoLetter).reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
  return { letter, count: entries.length };
}

/** Same as nestedDeco + repoBranch, but async (git runs in parallel, the server keeps serving) and kept 10 s. */
const nestedCache = new Map<string, { at: number; v: { git: ReturnType<typeof nestedDeco>; repo: string } }>();
async function gitAsync(repo: string, args: string[]): Promise<string> {
  const p = Bun.spawn(["git", "-C", repo, "-c", "core.quotepath=false", ...args], { stdout: "pipe", stderr: "ignore" });
  const t = setTimeout(() => p.kill(), 10_000);
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]); clearTimeout(t);
  if (code !== 0) throw new Error(`git exit ${code}`);
  return out;
}
export async function nestedInfo(repo: string): Promise<{ git: ReturnType<typeof nestedDeco>; repo: string }> {
  const c = nestedCache.get(repo);
  if (c && Date.now() - c.at < 10_000 && statusCache.has(repo)) return c.v;
  const [st, br] = await Promise.all([gitAsync(repo, ["status", "--porcelain=v1", "-uall", "-z"]).catch(() => ""), gitAsync(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")]);
  const entries: GitEntry[] = [], recs = st.split("\0").filter(Boolean);
  for (let i = 0; i < recs.length; i++) { const r = recs[i]; entries.push({ path: r.slice(3), x: r[0], y: r[1] }); if (r[0] === "R" || r[0] === "C") i++; }
  statusCache.set(repo, { at: Date.now(), entries });
  const v = { git: entries.length ? { letter: entries.map(decoLetter).reduce((a, b) => (RANK[b] > RANK[a] ? b : a)), count: entries.length } : null, repo: br.trim() };
  nestedCache.set(repo, { at: Date.now(), v });
  return v;
}

/** Git repos inside a workspace (the workspace itself + nested ones up to 3 levels down). */
export function findRepos(root: string): string[] {
  const rootReal = realpathSync(root), repos: string[] = [];
  if (repoRoot(rootReal) === rootReal) repos.push("");
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let ents: any[] = []; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of ents) {
      if (!d.isDirectory() || d.name === ".git" || d.name === "node_modules" || d.name.startsWith(".")) continue;
      const sub = join(dir, d.name);
      if (existsSync(join(sub, ".git"))) repos.push(sub.slice(rootReal.length + 1));
      walk(sub, depth + 1);
    }
  };
  walk(rootReal, 1);
  return repos;
}

export function repoBranch(repo: string): string {
  try { return git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(); } catch { return "?"; }
}

/** Commit graph rows: HEAD (+ its upstream) in topo order, with parents and ref names. */
export function gitGraph(repo: string, limit = 60) {
  let up = false; try { git(repo, ["rev-parse", "--verify", "-q", "@{upstream}"]); up = true; } catch { /* none */ }
  const remotes = git(repo, ["remote"]).split("\n").filter(Boolean);
  // VS Code style: one badge per branch; a branch that also exists on a remote gets the cloud mark
  const refsOf = (raw: string) => {
    const out: { name: string; kind: "head" | "branch" | "remote" | "tag"; synced?: boolean }[] = [];
    for (let r of raw ? raw.split(", ") : []) {
      if (r === "HEAD" || r.endsWith("/HEAD")) continue;
      if (r.startsWith("tag: ")) { out.push({ name: r.slice(5), kind: "tag" }); continue; }
      const head = r.startsWith("HEAD -> "); if (head) r = r.slice(8);
      const rem = remotes.find(x => r.startsWith(x + "/"));
      if (rem) {
        const local = out.find(o => (o.kind === "branch" || o.kind === "head") && o.name === r.slice(rem.length + 1));
        if (local) local.synced = true; else out.push({ name: r, kind: "remote" });
      } else {
        const remote = out.findIndex(o => o.kind === "remote" && o.name.replace(/^[^/]+\//, "") === r);
        if (remote >= 0) out.splice(remote, 1);
        out.push({ name: r, kind: head ? "head" : "branch", synced: remote >= 0 });
      }
    }
    return out;
  };
  return git(repo, ["log", "--topo-order", `-${limit}`, "--date=iso-strict", "--format=%h%x1f%p%x1f%s%x1f%an%x1f%ad%x1f%D", "HEAD", ...(up ? ["@{upstream}"] : [])])
    .split("\n").filter(Boolean).map(l => {
      const [sha, parents, subject, author, date, refs] = l.split("\x1f");
      return { sha, parents: parents ? parents.split(" ") : [], subject, author, date, refs: refsOf(refs) };
    });
}

/** Write actions from the phone's Source Control view. No force, no history rewrite. */
export function gitAction(root: string, repoRel: string, action: string, body: { paths?: string[]; message?: string; all?: boolean }) {
  const repo = insideWorkspace(root, repoRel);
  if (!repo || repoRoot(repo) !== repo) throw new Error("ไม่ใช่ git repo");
  const paths = (body.paths ?? []).map(String);
  for (const p of paths) if (p.startsWith("-") || !insideWorkspace(repo, p)) throw new Error("bad path: " + p);
  statusCache.delete(repo);
  switch (action) {
    case "stage": return git(repo, ["add", "-A", "--", ...(paths.length ? paths : ["."])]);
    case "unstage": return paths.length ? git(repo, ["restore", "--staged", "--", ...paths]) : git(repo, ["reset", "-q"]);
    case "discard": {
      // tracked files only — untracked files are never deleted from the phone
      if (!paths.length) throw new Error("ต้องระบุไฟล์");
      const tracked = paths.filter(p => { try { git(repo, ["ls-files", "--error-unmatch", "--", p]); return true; } catch { return false; } });
      if (tracked.length !== paths.length) throw new Error("ไฟล์ใหม่ (U) ทิ้งจากมือถือไม่ได้ — ลบเองที่เครื่อง");
      return git(repo, ["restore", "--worktree", "--", ...paths]);
    }
    case "commit": {
      const msg = String(body.message ?? "").trim();
      if (!msg) throw new Error("ใส่ข้อความ commit ก่อน");
      if (body.all) git(repo, ["add", "-A"]);
      return git(repo, ["commit", "-m", msg]);
    }
    case "pull": return git(repo, ["pull", "--ff-only"], 4_000_000, 60_000);
    case "push": return git(repo, ["push"], 4_000_000, 60_000);
    case "fetch": return git(repo, ["fetch", "--prune"], 4_000_000, 60_000);
    default: throw new Error("unknown action");
  }
}

export function gitInfo(root: string, repoRel = "") {
  const repo = insideWorkspace(root, repoRel);
  if (!repo) throw new Error("bad path");
  const branch = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  let ahead = 0, behind = 0;
  try { [behind, ahead] = git(repo, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]).trim().split(/\s+/).map(Number); } catch { /* no upstream */ }
  const all = gitStatus(repo);
  const staged = all.filter(e => e.x !== " " && e.x !== "?").map(e => ({ path: e.path, letter: e.x === "R" ? "R" : e.x === "D" ? "D" : e.x === "A" ? "A" : "M" }));
  const changes = all.filter(e => e.y !== " " || e.x === "?").map(e => ({ path: e.path, letter: e.x === "?" ? "U" : e.y === "D" ? "D" : "M" }));
  const log = git(repo, ["log", "-30", "--date=iso-strict", "--pretty=format:%h%x1f%s%x1f%an%x1f%ad"]).split("\n").filter(Boolean)
    .map(l => { const [sha, subject, author, date] = l.split("\x1f"); return { sha, subject, author, date }; });
  return { repo: repoRel, branch, ahead, behind, staged, changes, log, graph: gitGraph(repo), repos: findRepos(root).map(p => ({ path: p, branch: repoBranch(insideWorkspace(root, p)!) })) };
}

export function gitFileDiff(root: string, repoRel: string, rel: string, staged = false): string {
  const repo = insideWorkspace(root, repoRel);
  const full = repo && insideWorkspace(repo, rel);
  if (!repo || !full) throw new Error("bad path");
  const tracked = (() => { try { git(repo, ["ls-files", "--error-unmatch", "--", rel]); return true; } catch { return false; } })();
  if (!tracked) {
    const body = existsSync(full) ? readFileSync(full, "utf-8").slice(0, 200_000) : "";
    const lines = body.replace(/\n$/, "").split("\n");
    return `new file\n@@ -0,0 +1,${lines.length} @@\n` + lines.map(l => "+" + l).join("\n");
  }
  return git(repo, ["diff", ...(staged ? ["--cached"] : []), "--", rel]).slice(0, 400_000) || "(ไม่มีความต่าง)";
}

// ── Routes ───────────────────────────────────────────────────────

const MAX_DIFF = 200_000;

/** Keys the phone may send (label → tmux key name). */
export const QUICK_KEYS: Record<string, string> = {
  enter: "Enter", esc: "Escape", up: "Up", down: "Down", tab: "Tab", ctrlc: "C-c",
  btab: "BTab", left: "Left", right: "Right", ctrlu: "C-u", space: "Space", bspace: "BSpace",
  "1": "1", "2": "2", "3": "3", "4": "4", "5": "5", "6": "6", "7": "7", "8": "8", "9": "9", y: "y", n: "n",
};
/** Same labels in Superset CLI key names. */
export const SUPERSET_KEYS: Record<string, string> = {
  enter: "enter", esc: "esc", up: "up", down: "down", tab: "tab", ctrlc: "ctrl+c",
  btab: "shift+tab", left: "left", right: "right", ctrlu: "ctrl+u", space: "space", bspace: "backspace",
  "1": "1", "2": "2", "3": "3", "4": "4", "5": "5", "6": "6", "7": "7", "8": "8", "9": "9", y: "y", n: "n",
};

const perfLog: { at: number; ua: string; rows: { k: string; n: number; med: number; max: number }[] }[] = [];
const legacyRoomChannel = roomChannel;
const legacyReadScreen = readScreen;
/** Direct mobile input DI for send and agent reply/keys; defaults preserve existing transports. */
export interface MobileSendIO {
  roomChannel: typeof roomChannel;
  readScreen: typeof readScreen;
  clearInputBox: typeof clearInputBox;
  pressKey: typeof pressKey;
  typeInto: typeof typeInto;
}
export function createMobileApi(cfg: MobileConfig = loadMobileConfig(), options: { herdr?: HerdrRuntime; continuity?: ContinuityFeatureOptions & ContinuityWriteOptions; sendIO?: Partial<MobileSendIO>; featureIO?: FeatureIO; findAgentRoom?: typeof findRoom; wakeIO?: {run: typeof ssAsync}; /** Trusted read-only inventory source. Not selectable by HTTP/config. */ projectInventory?:()=>Promise<Project[]> } = {}) {
  const runtime = options.herdr ?? herdrRuntime;
  const writeGuard = createContinuityWriteGuard(options.continuity);
  const findAgentRoom = options.findAgentRoom ?? findRoom;
  // Configured continuity legacy-send attempts only: process/instance-local, bounded, no automatic uncertain eviction.
  const continuitySends=new Map<string,{hash:string;state:'dispatching'|'acknowledged'|'uncertain'}>();
  const roomChannel = (ws: string, room: string): ReplyChannel | null => ws.startsWith("herdr:") ? runtime.resolve(ws, room) : legacyRoomChannel(ws, room);
  const readScreen = (ch: ReplyChannel, lines: number) => ch.kind === "herdr" ? runtime.screen(ch, lines) : legacyReadScreen(ch, lines);
  const sendIO: MobileSendIO = { roomChannel, readScreen, clearInputBox, pressKey, typeInto, ...options.sendIO };
  const app = new Elysia({ prefix: "/mobile" })
    // Local hook receiver — guarded by its own token, never by Tailscale identity.
    .post("/hook", ({ body, headers, set }) => {
      if (!sameSecret(headers["x-mobile-hook-token"], cfg.hookToken)) { set.status = 401; return { ok: false }; }
      const b = body as Record<string, any>;
      const status = statusFromHook(String(b.hook_event_name ?? ""));
      if (!b.session_id || !status) return { ok: true, ignored: true };
      hookStates.set(String(b.session_id), { status, event: b.hook_event_name, message: clip(b.message, 200) ?? undefined, at: Date.now() });
      const room = readLiveRooms().get(String(b.session_id))?.name || String(b.cwd ?? "").split("/").filter(Boolean).pop() || "Claude";
      const ev = String(b.hook_event_name);
      // StopFailure: the error kind only ("rate_limit", "overloaded"…), never conversation text
      const why = ev === "StopFailure" ? clip(String(b.error_type ?? (typeof b.error === "string" ? b.error : b.error?.type ?? b.error?.message) ?? b.reason ?? "").replace(/\s+/g, " "), 80) ?? undefined : b.message;
      const msg = pushFor(ev, room, why);
      if (msg) (/permission/i.test(String(b.message ?? "")) && (ev === "Notification" || ev === "PermissionRequest")
        ? notifyPermission(String(b.session_id), status, msg) : notifyPhones(String(b.session_id), ev === "StopFailure" ? "error" : status, msg)).catch(() => {});
      return { ok: true };
    })
    // ✓/✕ on a permission push: the service worker has no bearer token — the single-use token from the push is the proof
    .post("/push/act", async ({ body, set }) => {
      const b = body as any;
      if (typeof b?.t !== "string" || typeof b?.action !== "string") { set.status = 400; return { ok: false }; }
      const r = await actOnApproval(b.t, b.action);
      if (!r.ok) set.status = 409;
      return r;
    })
    .onBeforeHandle(({ request, path, set }) => {
      if (path.endsWith("/hook") || path.endsWith("/push/act")) return;
      if (/\/vault\/dl(-zip|\/[0-9a-z]+)$/.test(path)) return;      // signed short-lived links — the route checks the signature
      if (!isAuthorized(request.headers, cfg)) { set.status = 401; return { ok: false, error: "unauthorized" }; }
    })
    // ประหยัดเน็ต: poll ที่ข้อมูลไม่เปลี่ยน (projects ทุก 2.5 วิ · system · แชท) ตอบ 304 ไม่มีเนื้อหา — browser ส่ง If-None-Match เอง
    .mapResponse(({ request, response, set }) => etagJson(request, response, set))
    // ประหยัดเน็ต: มือถือรวม GET ที่ออกพร้อมกัน (projects · แชท · suggestion · mode · prompt) เป็นคำขอเดียว
    // แต่ละอันวิ่งผ่าน route เดิมของมันเอง (app.handle) ด้วย header เดิม → ผลเหมือนขอแยกทุกอย่าง
    .get("/batch", async ({ request, set }) => {
      const sp = new URL(request.url).searchParams, paths = sp.getAll("p"), tags = sp.getAll("e");
      if (!paths.length || paths.length > 8 || !paths.every(p => BATCH_PATH.test(p))) { set.status = 400; return { ok: false, error: "bad batch" }; }
      // e (same order as p) = the ETag the phone holds for that part → an unchanged part comes back {status: 304} without body,
      // so one busy part (projects of another room) does not resend the rest (the chat)
      const results = await Promise.all(paths.map(async (p, k) => {
        const headers = new Headers(request.headers); headers.delete("if-none-match");
        if (tags[k]) headers.set("if-none-match", tags[k]);
        const r = await app.handle(new Request(new URL("/mobile" + p, request.url), { headers }));
        const etag = r.headers.get("etag") ?? undefined;
        if (r.status === 304) return { status: 304, etag };
        const text = await r.text();
        let body: any = null; try { body = text ? JSON.parse(text) : null; } catch { body = { ok: false, error: "bad json" }; }
        return { status: r.status, etag, body };
      }));
      return { ok: true, results };
    })
    .get("/health", () => ({ ok: true, hooks: hookStates.size }))
    .get("/agents", async () => ({ agents: await listAgents() }))
    .get("/agents/:id/screen", async ({ params, query, set }) => {
      const x = await findRoom(params.id);
      if (!x) { set.status = 404; return { ok: false, error: "not found" }; }
      const ch = x.room?.channel;
      if (!ch || x.agent.status === "ended") return { ok: true, live: false, content: x.agent.lastAssistant ?? "" };
      try { return { ok: true, live: true, content: await readScreen(ch, Math.min(+(query.lines || 120), 400)) }; }
      catch { return { ok: true, live: false, content: x.agent.lastAssistant ?? "" }; }
    }, { query: t.Object({ lines: t.Optional(t.String()) }) })
    .post("/agents/:id/reply", async ({ params, body, set }) => {
      if (options.continuity !== undefined && !options.continuity?.resolveChannel) return continuityWriteFailure(set);
      let x: Awaited<ReturnType<typeof findRoom>>;
      try { x = await findAgentRoom(params.id); } catch (error) { if (options.continuity !== undefined) return continuityWriteFailure(set); throw error; }
      if (!x) { set.status = 404; return { ok: false, error: "not found" }; }
      const ch = x.room?.channel;
      if (!ch || !x.agent.canReply) { set.status = 409; return { ok: false, error: "this room cannot be typed into" }; }
      try { await writeGuard.assertChannel(ch); } catch { return continuityWriteFailure(set); }
      await sendIO.typeInto(ch, body.text);
      return { ok: true, via: ch.kind };
    }, { body: t.Object({ text: t.String({ minLength: 1, maxLength: 8000 }) }) })
    // Quick keys for permission prompts / menus — whitelist only, never raw tmux key names from the client.
    .post("/agents/:id/keys", async ({ params, body, set }) => {
      if (!QUICK_KEYS[body.key]) { set.status = 400; return { ok: false, error: "unknown key" }; }
      if (options.continuity !== undefined && !options.continuity?.resolveChannel) return continuityWriteFailure(set);
      let x: Awaited<ReturnType<typeof findRoom>>;
      try { x = await findAgentRoom(params.id); } catch (error) { if (options.continuity !== undefined) return continuityWriteFailure(set); throw error; }
      if (!x) { set.status = 404; return { ok: false, error: "not found" }; }
      const ch = x.room?.channel;
      if (!ch || !x.agent.canReply) { set.status = 409; return { ok: false, error: "this room cannot be typed into" }; }
      try { await writeGuard.assertChannel(ch); } catch { return continuityWriteFailure(set); }
      await sendIO.pressKey(ch, body.key);
      return { ok: true };
    }, { body: t.Object({ key: t.String() }) })
    // ── projects / rooms ──
    .get("/projects", async ({set}) => {
      const owned=async(rows:any[])=>{
        if(!options.continuity?.owned?.inventory)return {projects:rows};
        try{return {projects:mergeOwnedInventory(rows,await options.continuity.owned.inventory()),continuity:{available:true}};}
        catch{return {projects:rows,continuity:{available:false,error:'อ่านสถานะห้อง protocol ไม่สำเร็จ'}};}
      };
      if(options.projectInventory){
        try{
          const rows=await options.projectInventory();
          if(!Array.isArray(rows))throw new Error('invalid_inventory');
          return await owned(rows);
        }catch{set.status=503;return {ok:false,code:'project_inventory_unavailable',error:'อ่านรายชื่อห้องไม่สำเร็จ'};}
      }
      const projects = buildProjects(supersetSnapshot(), readLiveRooms(), { folders: loadFolders(), panes: listTmuxPanes() });
      try {
        const hp = await runtime.listProjects();
        // Lifecycle controller is mounted only in the real host. Display capability never bypasses fresh route guards.
        if (!options.herdr && process.env.NODE_ENV !== "test" && !process.env.MAW_TEST_MODE) for (const p of hp) for (const w of p.workspaces) for (const r of w.rooms) {
          r.capabilities.create = true; r.capabilities.close = ["codex", "claude"].includes(r.agent || "");
        }
        return { ...await owned([...projects,...hp]), herdr: { available: true } };
      }
      catch { return { ...await owned(projects), herdr: { available: false, error: "Herdr ไม่พร้อมหรืออ่านสถานะไม่ได้" } }; }
    })
    .get("/local/repos", () => {
      const pinned = new Set(loadFolders().map(f => f.path));
      return { ok: true, repos: scanRepos().slice(0, 200).map(r => ({ ...r, pinned: pinned.has(r.path) })) };
    })
    .get("/local/dirs", ({ query, set }) => {
      const dir = allowedDir(String(query.path || homedir()));
      if (!dir) { set.status = 400; return { ok: false, error: "เปิดโฟลเดอร์นี้ไม่ได้" }; }
      const pinned = new Set(loadFolders().map(f => f.path));
      let ents: any[] = []; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { /* */ }
      const dirs = ents.filter(d => d.isDirectory() && !d.name.startsWith(".") && !(dir === realpathSync(homedir()) && d.name === "Library"))
        .map(d => { const p = join(dir, d.name); return { name: d.name, path: p, git: existsSync(join(p, ".git")), pinned: pinned.has(p) }; })
        .sort((a, b) => a.name.localeCompare(b.name));
      return { ok: true, path: dir, home: realpathSync(homedir()), parent: dir === realpathSync(homedir()) ? null : join(dir, ".."), git: existsSync(join(dir, ".git")), pinned: pinned.has(dir), dirs };
    }, { query: t.Object({ path: t.Optional(t.String()) }) })
    .post("/local/folders", ({ body, set }) => {
      const path = allowedDir(String((body as any).path ?? ""));
      if (!path) { set.status = 400; return { ok: false, error: "เปิดโฟลเดอร์นี้ไม่ได้" }; }
      const list = loadFolders().filter(f => f.path !== path);
      if ((body as any).pin !== false) list.unshift({ name: String((body as any).name || path.split("/").pop()).slice(0, 60), path });
      saveFolders(list);
      return { ok: true, id: dirId(path), folders: list };
    })
    // new empty folder inside a folder the phone may browse
    .post("/local/mkdir", ({ body, set }) => {
      const parent = allowedDir(String((body as any).parent ?? "")), name = safeFolderName((body as any).name);
      if (!parent || !name) { set.status = 400; return { ok: false, error: "ชื่อหรือที่อยู่ไม่ถูกต้อง" }; }
      const path = join(parent, name);
      if (existsSync(path)) { set.status = 409; return { ok: false, error: "มีชื่อนี้อยู่แล้ว" }; }
      try { mkdirSync(path); } catch (e: any) { set.status = 500; return { ok: false, error: String(e?.message || e).slice(0, 200) }; }
      return { ok: true, path };
    })
    // git clone <https|ssh url> into a folder the phone may browse (no prompts: private repos need the Mac's saved credentials)
    .post("/local/clone", async ({ body, set }) => {
      const parent = allowedDir(String((body as any).parent ?? "")), url = cloneUrlOk((body as any).url);
      if (!parent || !url) { set.status = 400; return { ok: false, error: "ใช้ได้เฉพาะลิงก์ https:// หรือ git@… ของ repo" }; }
      const name = safeFolderName((body as any).name || repoNameFromUrl(url));
      if (!name) { set.status = 400; return { ok: false, error: "ชื่อโฟลเดอร์ไม่ถูกต้อง" }; }
      const path = join(parent, name);
      if (existsSync(path)) { set.status = 409; return { ok: false, error: `มีโฟลเดอร์ ${name} อยู่แล้ว` }; }
      const proc = Bun.spawn(["git", "clone", "--", url, path], { cwd: parent, stdout: "ignore", stderr: "pipe",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" } });
      const timer = setTimeout(() => proc.kill(), 300_000);
      const code = await proc.exited; clearTimeout(timer);
      if (code !== 0) {
        const err = (await new Response(proc.stderr).text()).trim().split("\n").filter(l => /fatal|error/i.test(l)).pop() || `git clone ล้มเหลว (${code})`;
        set.status = 502; return { ok: false, error: err.slice(0, 200) };
      }
      reposCache.at = 0;
      return { ok: true, path, name };
    })
    .post("/local/superset-import", ({ body, set }) => {
      const path = allowedDir(String((body as any).path ?? ""));
      if (!path || !existsSync(join(path, ".git"))) { set.status = 400; return { ok: false, error: "ต้องเป็น git repo ใน home" }; }
      const name = String((body as any).name || path.split("/").pop()).replace(/[^\w.\- ]/g, "").slice(0, 60) || "project";
      try { const out = ss(["projects", "create", "--local", "--import", path, "--name", name, "--json"]); snapCache.at = 0; return { ok: true, result: JSON.parse(out) }; }
      catch (e: any) { set.status = 502; return { ok: false, error: String(e?.stderr || e?.message || e).slice(0, 300) }; }
    })
    .get("/rooms/:ws/:room/commands", async ({ params, query }) => {
      // working folder: Superset workspace path, or the tmux pane's current folder
      let cwd: string | null = null;
      if (params.ws === "tmux") { try { cwd = execFileSync("tmux", ["display", "-p", "-t", params.room, "#{pane_current_path}"], { encoding: "utf-8", timeout: 3_000 }).trim() || null; } catch { /* gone */ } }
      else cwd = workspacePath(params.ws);
      return { ok: true, cwd, commands: slashCommands(String(query.agent ?? "claude"), cwd) };
    }, { query: t.Object({ agent: t.Optional(t.String()) }) })
    .get("/agent-presets", () => {
      try {
        const d = JSON.parse(ss(["agents", "list", "--local", "--json"]));
        const list = Array.isArray(d) ? d : d.agents ?? [];
        return { presets: list.map((a: any) => ({ id: a.presetId ?? a.id, label: a.label ?? a.presetId })) };
      } catch { return { presets: [] }; }
    })
    // ── explorer ──
    .get("/workspaces/:ws/tree", async ({ params, query, set }) => {
      const root = workspacePath(params.ws);
      if (!root) { set.status = 404; return { ok: false, error: "ไม่พบโฟลเดอร์ของ workspace นี้" }; }
      const r = listDir(root, String(query.path ?? ""));
      if (!r) { set.status = 400; return { ok: false, error: "bad path" }; }
      const abs = join(realpathSync(root), r.path);
      const deco = decorateDir(abs), ign = ignoredNames(abs, r.items.map(it => it.name));
      return { ok: true, root, ...r, items: await Promise.all(r.items.map(async it => {
        // a folder that is its own repo: show ITS changes + branch, not the parent's "untracked" (matches what you see inside)
        const nested = it.dir && existsSync(join(abs, it.name, ".git")) ? join(abs, it.name) : null;
        if (nested) { const n = await nestedInfo(nested); return { ...it, git: n.git, repo: n.repo, ignored: ign.has(it.name) }; }
        return { ...it, git: deco.get(it.name) ?? null, ignored: ign.has(it.name) };
      })) };
    }, { query: t.Object({ path: t.Optional(t.String()) }) })
    .get("/workspaces/:ws/file", ({ params, query, set }) => {
      const root = workspacePath(params.ws);
      const f = root && insideWorkspace(root, String(query.path ?? ""));
      if (!f || !existsSync(f) || statSync(f).isDirectory()) { set.status = 404; return { ok: false, error: "not found" }; }
      const ext = f.split(".").pop()!.toLowerCase();
      if (query.raw === "1") return new Response(Bun.file(f), { headers: { "content-type": MIME[ext] ?? "application/octet-stream" } });
      const size = statSync(f).size;
      if (/^(png|jpe?g|gif|webp|svg|heic)$/.test(ext)) return { ok: true, kind: "image", size };
      const head = readFileSync(f).subarray(0, Math.min(size, 512 * 1024));
      if (head.includes(0)) return { ok: true, kind: "binary", size };
      return { ok: true, kind: "text", size, truncated: size > head.length, text: head.toString("utf-8") };
    }, { query: t.Object({ path: t.Optional(t.String()), raw: t.Optional(t.String()) }) })
    .get("/workspaces/:ws/git", ({ params, query, set }) => {
      const root = workspacePath(params.ws);
      if (!root) { set.status = 404; return { ok: false, error: "ไม่พบโฟลเดอร์ของ workspace นี้" }; }
      try { return { ok: true, root, ...gitInfo(root, String(query.repo ?? "")) }; } catch { return { ok: false, error: "โฟลเดอร์นี้ไม่ใช่ git repo" }; }
    }, { query: t.Object({ repo: t.Optional(t.String()) }) })
    .get("/workspaces/:ws/git/diff", ({ params, query, set }) => {
      const root = workspacePath(params.ws);
      if (!root) { set.status = 404; return { ok: false, error: "not found" }; }
      try { return { ok: true, diff: gitFileDiff(root, String(query.repo ?? ""), String(query.path ?? ""), query.staged === "1") }; }
      catch (e: any) { set.status = 400; return { ok: false, error: String(e.message) }; }
    }, { query: t.Object({ path: t.Optional(t.String()), repo: t.Optional(t.String()), staged: t.Optional(t.String()) }) })
    .post("/workspaces/:ws/git/:action", ({ params, body, set }) => {
      const root = workspacePath(params.ws);
      if (!root) { set.status = 404; return { ok: false, error: "ไม่พบโฟลเดอร์ของ workspace นี้" }; }
      try { return { ok: true, output: gitAction(root, String(body.repo ?? ""), params.action, body).slice(0, 20_000) }; }
      catch (e: any) { set.status = 400; return { ok: false, error: String(e.stderr || e.stdout || e.message).trim().slice(0, 4000) }; }
    }, { body: t.Object({ repo: t.Optional(t.String()), paths: t.Optional(t.Array(t.String())), message: t.Optional(t.String()), all: t.Optional(t.Boolean()) }) })
    .get("/workspaces/:ws/git/commit/:sha", ({ params, query, set }) => {
      const root0 = workspacePath(params.ws);
      const root = root0 && insideWorkspace(root0, String(query.repo ?? ""));
      if (!root || !/^[0-9a-f]{4,40}$/i.test(params.sha)) { set.status = 400; return { ok: false, error: "bad request" }; }
      try { return { ok: true, show: git(root, ["show", "--stat", "--patch", "--format=%H%n%an · %ad%n%n%B", "--date=iso", params.sha]).slice(0, 400_000) }; }
      catch { set.status = 404; return { ok: false, error: "ไม่พบ commit" }; }
    }, { query: t.Object({ repo: t.Optional(t.String()) }) })
    .post("/upload", async ({ request, query, set }) => {
      const buf = new Uint8Array(await request.arrayBuffer());
      if (!buf.length) { set.status = 400; return { ok: false, error: "empty file" }; }
      const audio = AUDIO_EXT.test(String(query.name ?? "")), video = VIDEO_EXT.test(String(query.name ?? ""));
      if (buf.length > (audio ? UPLOAD_MAX_AUDIO : video ? UPLOAD_MAX_VIDEO : UPLOAD_MAX)) { set.status = 413; return { ok: false, error: audio ? "ไฟล์เสียงใหญ่เกิน 200 MB" : video ? "วิดีโอใหญ่เกิน 200 MB" : "ไฟล์ใหญ่เกิน 25 MB" }; }
      const path = saveUpload(String(query.name ?? "file"), buf);
      const stills = video ? await videoFrames(path) : null;
      return { ok: true, path, url: "/mobile/uploads/" + path.slice(UPLOAD_DIR.length + 1), ...(stills ? { frames: stills.frames, every: stills.every } : {}) };
    }, { parse: "none" })
    .get("/img/:file", ({ params, set }) => {
      if (!/^[0-9a-f]{20}\.(png|jpg|gif|webp)$/.test(params.file)) { set.status = 400; return "bad path"; }
      const f = join(UPLOAD_DIR, "img", params.file);
      if (!existsSync(f)) { set.status = 404; return "not found"; }
      set.headers["cache-control"] = "private, max-age=31536000, immutable";
      return Bun.file(f);
    })
    .get("/uploads/:day/:file", ({ params, set }) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(params.day) || params.file !== safeName(params.file)) { set.status = 400; return "bad path"; }
      const f = join(UPLOAD_DIR, params.day, params.file);
      if (!existsSync(f)) { set.status = 404; return "not found"; }
      const ext = params.file.split(".").pop()!.toLowerCase();
      return new Response(Bun.file(f), { headers: { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "private, max-age=86400" } });
    })
    .get("/rooms/:ws/:room/chat", async ({ params, query, set }) => {
      if (params.ws.startsWith("herdr:")) {
        try {
          await runtime.refresh();
          const hc = runtime.resolve(params.ws, params.room);
          if (!hc) { set.status = 404; return { ok: false, error: "ไม่พบห้อง Herdr" }; }
          return await runtime.history(hc, query);
        } catch (e) { return herdrFailure(e, set); }
      }
      const ch = roomChannel(params.ws, params.room);
      if (!ch) { set.status = 400; return { ok: false, error: "bad room" }; }
      const live = [...readLiveRooms().values()].find(r => r.channel && (
        (r.channel.kind === "tmux" && ch.kind === "tmux" && r.channel.pane === ch.pane) ||
        (r.channel.kind === "superset" && ch.kind === "superset" && r.channel.terminalId === ch.terminalId)));
      const codex = !live && ch.kind === "superset" ? codexFileFor(ch.terminalId) : null;
      let items = live ? claudeTranscript(live.sessionId) : codex ? codexTranscript(codex) : null;
      let fork = (items as any)?.dropped ?? 0;
      if (items && live) {
        const cut = rewindCut(await readScreen(ch, 60).catch(() => ""), items);
        if (cut >= 0) { fork += 1000 + items.length - cut; items = items.slice(0, cut); }
      }
      if (items) {
        // Page from the end: newest `limit` messages, or the ones before `before`.
        const limit = Math.min(+(query.limit || 150), 500);
        const end = query.before ? Math.max(0, Math.min(+query.before, items.length)) : items.length;
        const start = Math.max(0, end - limit);
        // epoch changes when maw restarts (numbering may differ after a re-parse) → the phone drops its cached items
        let page = items.slice(start, end);
        // Esc on the Mac before Claude answered pulls the message back into the input box and writes nothing more:
        // a trailing user turn while the session is idle never reached Claude
        const last = items.at(-1);
        if (live?.status === "idle" && end === items.length && last?.role === "user" && !last.queued && last.ts && Date.now() - Date.parse(last.ts) > 8000)
          page = page.map(x => (x === last ? { ...x, canceled: true } : x));
        // a rewind renumbers the items → a different epoch makes the phone drop what it cached and take the page fresh
        // lite=1: tool steps come without their command/output (most stay folded) → the phone fetches one with /chat/item when opened
        if (query.lite === "1") page = page.map(liteItem);
        return { ok: true, kind: "messages", epoch: fork ? `${BOOT_ID}.r${fork}` : BOOT_ID, total: items.length, start, items: page };
      }
      if (ch.kind === "superset") {
        try {
          const out = JSON.parse(ss(["agents", "read", "--local", "--workspace", ch.workspaceId, "--terminal", ch.terminalId, "--json"]));
          if (out.text?.trim()) return { ok: true, kind: "text", text: String(out.text) };
        } catch { /* not an agent terminal */ }
      }
      return { ok: true, kind: "none" };
    }, { query: t.Object({ before: t.Optional(t.String()), limit: t.Optional(t.String()), epoch: t.Optional(t.String()), lite: t.Optional(t.String()) }) })
    // ⌘K ค้นข้อความทุกห้อง: คำที่พิมพ์ (≥ 2 ตัว) ในข้อความเรา/agent ของห้อง Claude/Codex ที่อ่านแชทได้ · ห้องละ ≤ 3 · รวม ≤ 40
    .get("/search", ({ query }) => {
      const q = String(query.q ?? "").trim().toLowerCase();
      if (q.length < 2) return { ok: true, results: [] };
      const live = readLiveRooms(), results: any[] = [];
      for (const p of buildProjects(supersetSnapshot(), live, { folders: loadFolders(), panes: listTmuxPanes() })) for (const w of p.workspaces) for (const r of w.rooms) {
        if (!r.agent || results.length >= 40) continue;
        const items = roomItems(w.id, r.id, live); if (!items) continue;
        const hits: any[] = [];
        for (let k = items.length - 1; k >= Math.max(0, items.length - 600) && hits.length < 3; k--) {
          const it: any = items[k]; if (it.role !== "user" && it.role !== "assistant") continue;
          const text = String(it.text ?? ""), at = text.toLowerCase().indexOf(q); if (at < 0) continue;
          const a = Math.max(0, at - 50), z = Math.min(text.length, at + q.length + 80);
          hits.push({ i: it.i, role: it.role, ts: it.ts, snippet: (a ? "…" : "") + text.slice(a, z).replace(/\s+/g, " ") + (z < text.length ? "…" : "") });
        }
        if (hits.length) results.push({ project: p.name, ws: w.id, room: r.id, title: r.title, agent: r.agent, hits });
      }
      return { ok: true, results };
    }, { query: t.Object({ q: t.Optional(t.String({ maxLength: 200 })) }) })
    // one chat item in full (a tool step the phone got from chat?lite=1 and the user just opened)
    .get("/rooms/:ws/:room/chat/item", async ({ params, query, set }) => {
      if (params.ws.startsWith("herdr:") || !roomChannel(params.ws, params.room)) { set.status = 400; return { ok: false, error: "bad room" }; }
      const item = roomItems(params.ws, params.room)?.find((x: any) => x.i === +query.i);
      if (!item) { set.status = 404; return { ok: false, error: "ไม่พบข้อความนี้แล้ว" }; }
      return { ok: true, item };
    }, { query: t.Object({ i: t.String() }) })
    .post("/rooms/:ws/:room/delivery/:id/resolve", async ({ params, body, set }) => {
      try { await writeGuard.assertRoom(params.ws, params.room); } catch { return continuityWriteFailure(set); }
      set.headers["cache-control"] = "no-store";
      if (!params.ws.startsWith("herdr:") || body.confirmed !== true) { set.status = 400; return { ok: false, error: "ต้องยืนยันว่าตรวจข้อความแล้ว" }; }
      try {
        await runtime.refresh();
        const ch = runtime.resolve(params.ws, params.room);
        if (!ch || ch.generation !== body.generation) { set.status = 409; return { ok: false, error: "agent เดิมปิดหรือเปลี่ยนแล้ว" }; }
        try { await writeGuard.assertRoom(params.ws, params.room); } catch { return continuityWriteFailure(set); }
        return { ...runtime.resolveDelivery(params.id, ch), ok: true };
      } catch (e) { return herdrFailure(e, set); }
    }, { body: t.Object({ confirmed: t.Boolean(), generation: t.String({ maxLength: 256 }) }) })
    .get("/rooms/:ws/:room/delivery/:id", async ({ params, set }) => {
      set.headers["cache-control"] = "no-store";
      if (!params.ws.startsWith("herdr:")) { set.status = 404; return { ok: false, error: "ไม่พบสถานะการส่ง" }; }
      try {
        await runtime.refresh();
        const ch = runtime.resolve(params.ws, params.room);
        if (!ch) { set.status = 409; return { ok: false, code: "agent_changed", error: "agent เดิมปิดหรือเปลี่ยนแล้ว" }; }
        // Query response is successful even when delivery itself is unknown/uncertain.
        return { ...runtime.deliveryStatus(params.id, ch), ok: true };
      } catch (e) { return herdrFailure(e, set); }
    })
    .get("/rooms/:ws/:room/screen", async ({ params, query, set }) => {
      const ch = roomChannel(params.ws, params.room);
      if (!ch) { set.status = 400; return { ok: false, error: "bad room" }; }
      try { return { ok: true, content: await readScreen(ch, Math.min(+(query.lines || 150), 1500)) }; }
      catch { set.status = 502; return { ok: false, error: "cannot read this room" }; }
    }, { query: t.Object({ lines: t.Optional(t.String()) }) })
    .get("/rooms/:ws/:room/suggestion", async ({ params, query, set }) => {
      const ch = roomChannel(params.ws, params.room);
      if (!ch) { set.status = 400; return { ok: false, error: "bad room" }; }
      const usage = query.agent === "codex" ? (f => f ? codexUsage(f) : null)(codexFileFor(params.room)) : query.sid ? claudeUsage(String(query.sid)) : null;
      try {
        const scr = await readScreen(ch, 60), spinner = agentSpinner(scr);
        const el = spinner && /^compact/i.test(spinner.verb) ? elapsedSeconds(spinner.detail) : null;
        const compact = el != null ? compactProgress(el, usage?.context?.used ?? null) : null;
        return { ok: true, suggestion: promptSuggestion(scr), draft: inputDraft(scr), spinner, compact, queued: queuedMessages(scr), usage };
      }
      catch { return { ok: true, suggestion: null, spinner: null, queued: [], usage }; }
    }, { query: t.Object({ agent: t.Optional(t.String()), sid: t.Optional(t.String()) }) })
    // phone UI version = newest mtime of the deployed page + feature packs (the page reloads itself when it changes)
    // what the phone measured (ms per route: network + Mac) — debugging only, kept in memory
    .post("/perf", ({ body }) => {
      const rows = Array.isArray((body as any)?.rows) ? (body as any).rows.slice(0, 60) : [];
      perfLog.push({ at: Date.now(), ua: String((body as any)?.ua ?? "").slice(0, 80), rows: rows.map((r: any) => ({ k: String(r.k).slice(0, 80), n: +r.n || 0, med: +r.med || 0, max: +r.max || 0 })) });
      while (perfLog.length > 60) perfLog.shift();
      return { ok: true };
    })
    .get("/perf", () => ({ ok: true, log: perfLog }))
    .get("/version", () => {
      const dir = process.env.MAW_UI_DIR ?? join(homedir(), ".maw", "ui", "dist");
      const files = ["m.html", "sw.js", ...(() => { try { return readdirSync(join(dir, "m-ext")).map(f => join("m-ext", f)); } catch { return []; } })()];
      let v = 0; for (const f of files) { try { v = Math.max(v, statSync(join(dir, f)).mtimeMs); } catch { /* missing */ } }
      return { ok: true, v: Math.round(v) };
    })
    .get("/push/key", () => ({ ok: true, key: loadPush().vapid.publicKey }))
    .post("/push/subscribe", ({ body }) => {
      const sub = (body as any).subscription;
      if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint)) return { ok: false, error: "bad subscription" };
      const d = loadPush(); d.subs = [...d.subs.filter(x => x.endpoint !== sub.endpoint), sub]; savePush(d);
      return { ok: true, count: d.subs.length };
    })
    .post("/push/unsubscribe", ({ body }) => { const d = loadPush(); d.subs = d.subs.filter(x => x.endpoint !== (body as any).endpoint); savePush(d); return { ok: true }; })
    .post("/push/test", async () => { lastPush.delete("test" + "test"); return { ok: true, sent: await notifyPhones("test", "test", { title: "🔔 maw แจ้งเตือนได้แล้ว", body: "จะเด้งเมื่อ agent รอคำตอบ หรือทำงานเสร็จ" }) }; })
    .get("/system", async () => ({ ok: true, mac: await macHealth(), limits: { claude: claudeLimits(), codex: codexLimits() } }))
    .post("/rooms/:ws/:room/send", async ({ params, body, set }) => {
      const attempt=createContinuityWriteAttempt(writeGuard,params.ws,params.room);
      const localId=options.continuity!==undefined && !params.ws.startsWith('herdr:') && body.text && body.id ? JSON.stringify([params.ws,params.room,body.id]) : '';
      const localHash=createHash('sha256').update(JSON.stringify(Object.keys(body).sort().map(k=>[k,(body as any)[k]]))).digest('hex');
      const prior=localId?continuitySends.get(localId):undefined;
      if(prior && prior.state!=='acknowledged')return attempt.uncertain(set);
      const guardedKey=(ch:ReplyChannel,key:string)=>attempt.run(()=>sendIO.pressKey(ch,key));
      const guardedType=(ch:ReplyChannel,text:string)=>attempt.run(()=>sendIO.typeInto(ch,text));
      const guardedClear=(ch:ReplyChannel)=>attempt.run(()=>sendIO.clearInputBox(ch,async c=>{await attempt.check();return sendIO.readScreen(c,60);},guardedKey));
      try {
        await attempt.check();
      if (params.ws.startsWith("herdr:")) {
        try {
          await runtime.refresh();
          const hc = runtime.resolve(params.ws, params.room);
          if (!hc) { set.status = 409; return { ok: false, code: "agent_changed", error: "agent เดิมปิดหรือเปลี่ยนแล้ว" }; }
          if (body.clear || body.merge || body.key === "clearbox") { set.status = 409; return { ok: false, code: "unsupported", error: "แก้ข้อความค้างบนจอ Herdr ก่อนส่ง" }; }
          const result = await attempt.run(() => runtime.dispatch(hc, {
            id: body.id || "", action: body.key === "ctrlc" ? "stop" : body.key ? "key" : "prompt", expectedGeneration: body.generation || "",
            ...(body.key ? { key: body.key } : { text: body.text }), continuityToken: body.continuityToken,
            offline: body.offline, createdAt: body.createdAt, parentId: body.parentId, resolveParent: body.resolveParent,
          }));
          if (!result.ok) set.status = result.state === "uncertain" || result.state === "dispatching" ? 409 : 422;
          return { ...result, error: result.ok ? undefined : result.state === "uncertain" ? "ยังยืนยันการส่งไม่ได้" : ["room_changed", "agent_continuity_unverified"].includes(result.code || "") ? "agent เดิมปิดหรือเปลี่ยนแล้ว" : "พักข้อความ — ตรวจสถานะ agent ก่อนส่ง" };
        } catch (e) { return attempt.failure(e,set) ?? herdrFailure(e, set); }
      }
      const ch = sendIO.roomChannel(params.ws, params.room);
      if (!ch) { set.status = 400; return { ok: false, error: "bad room" }; }
      if (body.key === "clearbox") {
        const empty = await guardedClear(ch);
        snapCache.at = 0;
        return empty ? { ok: true } : { ok: false, error: "ล้างช่องพิมพ์ไม่หมด" };
      } else if (body.key) {
        if (!QUICK_KEYS[body.key]) { set.status = 400; return { ok: false, error: "unknown key" }; }
        await guardedKey(ch, body.key);
      } else if (body.text) {
        // a message queued on the phone while offline is retried when the link comes back; the reply to a send that did
        // reach the Mac may have been lost → the same id within 30 min is answered "ok" without typing it twice
        const sid = body.id ? `${params.ws}/${params.room}/${body.id}` : "";
        if(localId){
          const existing=continuitySends.get(localId);
          if(existing){if(existing.state!=='acknowledged')return attempt.uncertain(set);if(existing.hash!==localHash){set.status=409;return {ok:false,code:'continuity_request_conflict',state:'definitely-rejected'};}return {ok:true,dup:true};}
          if(continuitySends.size>=2000){set.status=409;return {ok:false,code:'continuity_attempt_capacity',state:'definitely-rejected'};}
          continuitySends.set(localId,{hash:localHash,state:'dispatching'});
        }else if (sid && !sendLedger.claim(sid)) return { ok: true, dup: true };
        const untyped = (r:any) => {
          if(localId){if(attempt.hasStarted()){continuitySends.set(localId,{hash:localHash,state:'uncertain'});return attempt.uncertain(set);}continuitySends.delete(localId);}
          else if(sid)sendLedger.release(sid);
          return r;
        };
        try {
          // never type onto something already sitting in the box (it would go out glued to it) unless the phone said so:
          // clear = the phone holds that text itself (pulled back) · merge = the person chose "send together"
          if (!body.merge) {
            const d = inputDraft(await sendIO.readScreen(ch, 60).catch(() => ""));
            if (d?.sure) {
              if (!body.clear) { set.status = 409; return untyped({ ok: false, code: "draft", draft: d.text, error: "ช่องพิมพ์ที่คอมมีข้อความค้าง" }); }
              if (!(await guardedClear(ch))) { set.status = 409; return untyped({ ok: false, code: "draft", draft: d.text, error: "ล้างช่องพิมพ์ที่คอมไม่หมด" }); }
            }
          }
          await guardedType(ch, body.text);
        } catch (e) { const failure=untyped(null);if(failure)return failure;throw e; }
        if(localId)continuitySends.set(localId,{hash:localHash,state:'acknowledged'});
      } else { set.status = 400; return { ok: false, error: "text or key required" }; }
      snapCache.at = 0;
      return { ok: true };
      } catch(error) { const failure=attempt.failure(error,set);if(failure)return failure;throw error; }
    }, { body: t.Object({ text: t.Optional(t.String({ maxLength: 8000 })), key: t.Optional(t.String()), clear: t.Optional(t.Boolean()), merge: t.Optional(t.Boolean()), id: t.Optional(t.String({ maxLength: 128 })), generation: t.Optional(t.String({ maxLength: 256 })), continuityToken: t.Optional(t.String({ maxLength: 256 })), offline: t.Optional(t.Boolean()), createdAt: t.Optional(t.Number()), parentId: t.Optional(t.String({ maxLength: 128 })), resolveParent: t.Optional(t.Boolean()) }) })
    // Start a Superset tab that has not run since the Mac restarted: opening its workspace and focusing its pane makes the
    // desktop app start the terminal (and the agent it held — Claude/Codex continue the same chat). Its terminal id may change → answer with the id the room has now.
    .post("/workspaces/:ws/rooms/:room/wake", async ({ params, set }) => {
      try { await writeGuard.assertRoom(params.ws, params.room); } catch { return continuityWriteFailure(set); }
      if (!/^[0-9a-f-]{36}$/i.test(params.ws)) { set.status = 400; return { ok: false, error: "bad workspace" }; }
      const run=options.wakeIO?.run??ssAsync;
      const attempt=createContinuityWriteAttempt(writeGuard,params.ws,params.room);
      const read = async () => (JSON.parse(await run(["snapshot", "--workspace", params.ws, "--json"])).workspaces ?? [])[0];
      try {
        const w = await read();
        const pane = (w?.layout?.tabs ?? []).flatMap((t: any) => t.panes ?? []).find((p: any) => p.terminalId === params.room);
        if (!pane) { set.status = 404; return { ok: false, error: "ไม่พบห้องนี้ใน Superset" }; }
        if ((w.terminals ?? []).some((t: any) => t.id === params.room)) return { ok: true, room: params.room };
        // the desktop app only starts terminals of the workspace it shows → open that workspace, then its tab
        await attempt.run(()=>run(["workspaces", "open", params.ws, "--local"]));
        await attempt.run(()=>run(["panes", "focus", "--workspace", params.ws, "--pane", String(pane.id)]));
        const until = Date.now() + 7_000;                       // answer before Bun's 10 s idle timeout drops the request
        while (Date.now() < until) {
          await new Promise(r => setTimeout(r, 500));
          const now = await read();
          const p = (now?.layout?.tabs ?? []).flatMap((t: any) => t.panes ?? []).find((x: any) => x.id === pane.id);
          if (p?.terminalId && (now.terminals ?? []).some((t: any) => t.id === p.terminalId)) { snapCache.at = 0; return { ok: true, room: String(p.terminalId) }; }
        }
        snapCache.at = 0;
        set.status = 504; return { ok: false, error: "Superset ยังเปิดห้องนี้ไม่เสร็จ — รอสักครู่แล้วดูอีกที หรือเปิดแท็บในแอปบน Mac" };
      } catch (e: any) { const failure=attempt.failure(e,set);if(failure)return failure;set.status = 502; return { ok: false, error: String(e?.stderr || e?.message || e).slice(0, 300) }; }
    })
    // Open a new room in a Superset workspace: an agent with a first prompt, or a plain shell.
    .post("/workspaces/:ws/rooms", async ({ params, body, set }) => {
      try { await writeGuard.assertChannel(null); } catch { return continuityWriteFailure(set); }
      if (params.ws.startsWith("dir:")) {
        const dir = dirFromId(params.ws);
        if (!dir) { set.status = 400; return { ok: false, error: "เปิดโฟลเดอร์นี้ไม่ได้" }; }
        try { return { ok: true, result: await openTmuxRoom(dir, body.agent, body.prompt) }; }
        catch (e: any) { set.status = 502; return { ok: false, error: String(e?.message || e).slice(0, 300) }; }
      }
      if (!/^[0-9a-f-]{36}$/i.test(params.ws)) { set.status = 400; return { ok: false, error: "bad workspace" }; }
      try {
        const out = body.agent === "shell"
          ? ss(["terminals", "create", "--local", "--workspace", params.ws, "--json"])
          : ss(["agents", "create", "--local", "--workspace", params.ws, "--agent", body.agent, "--prompt", body.prompt || "", "--json"]);
        snapCache.at = 0;
        return { ok: true, result: JSON.parse(out) };
      } catch (e: any) { set.status = 502; return { ok: false, error: String(e?.stderr || e?.message || e).slice(0, 300) }; }
    }, { body: t.Object({ agent: t.String({ pattern: "^[a-z0-9-]{1,40}$" }), prompt: t.Optional(t.String({ maxLength: 8000 })) }) })
    .get("/agents/:id/diff", async ({ params, set }) => {
      const a = (await findRoom(params.id))?.agent;
      if (!a) { set.status = 404; return { ok: false, error: "not found" }; }
      try {
        const git = (...args: string[]) => execFileSync("git", ["-C", a.projectPath, ...args], { encoding: "utf-8", timeout: 5000, maxBuffer: 8 * MAX_DIFF });
        const stat = git("diff", "--stat", "HEAD");
        const diff = git("diff", "HEAD");
        return { ok: true, stat, diff: diff.slice(0, MAX_DIFF), truncated: diff.length > MAX_DIFF };
      } catch (e: any) {
        return { ok: false, error: "not a git repo or git failed" };
      }
    });
  // feature packs (src/mobile/features/*) add their routes after the auth guard above
  mountFeatures(app, { herdr: runtime, test: !!options.herdr, continuity: options.continuity, writeGuard, featureIO: options.featureIO });
  setTimeout(() => compactMsPerToken(), 30_000).unref?.(); // warm the /compact estimate in the background
  return app;
}
