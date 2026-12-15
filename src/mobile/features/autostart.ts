import { continuityWriteFailure, type ContinuityWriteGuard } from "../continuity/write-guard";
// Feature pack "autostart" — tmux rooms that come back by themselves after the Mac restarts.
// GET  /autostart                         → { ok, rooms: [{session, dir, agent, skipPermissions, running}], live: [tmux sessions not in the list] }
// POST /autostart {session, dir?, agent?, skipPermissions?, on}  → add / update / remove one room
// maw itself is a LaunchAgent (RunAtLoad), so on start it recreates any listed session that is missing.
// The command is built here from a fixed set (claude / codex / shell) — the phone never sends a command line.
import { execFileSync } from "child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { agentBin, allowedDir, listTmuxPanes } from "../api";

export type Agent = "claude" | "codex" | "shell";
export interface AutoRoom { session: string; dir: string; agent: Agent; skipPermissions: boolean }

const FILE = join(homedir(), ".maw", "autostart.json");
const TMUX = existsSync("/opt/homebrew/bin/tmux") ? "/opt/homebrew/bin/tmux" : "tmux";
export const SESSION_RE = /^[\w.-]{1,40}$/;

export function sanitize(x: any, allow = allowedDir): AutoRoom | null {
  const session = String(x?.session ?? "").trim();
  const dir = allow(String(x?.dir ?? ""));
  const agent: Agent = ["claude", "codex", "shell"].includes(x?.agent) ? x.agent : "claude";
  if (!SESSION_RE.test(session) || !dir) return null;
  return { session, dir, agent, skipPermissions: agent === "claude" && x?.skipPermissions === true };
}
export function load(file = FILE, allow = allowedDir): AutoRoom[] {
  try { return (JSON.parse(readFileSync(file, "utf-8")) as any[]).map(x => sanitize(x, allow)).filter(Boolean) as AutoRoom[]; } catch { return []; }
}
function save(list: AutoRoom[], file = FILE) { writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 }); }

/** Claude keeps each folder's chats in ~/.claude/projects/<folder with every non-alphanumeric char as "-">/*.jsonl */
export function claudeHasHistory(dir: string, home = homedir()): boolean {
  try { return readdirSync(join(home, ".claude", "projects", dir.replace(/[^a-zA-Z0-9]/g, "-"))).some(f => f.endsWith(".jsonl")); } catch { return false; }
}

/** Shell command tmux runs in the new session: continue the last chat in that folder, else start fresh.
 *  When the agent quits (e.g. "No, exit" on the trust prompt Claude shows for ~ on every start) the room drops to a
 *  login shell instead of closing — the tmux session, and the room on the phone, stay.
 *  Claude: a folder with history gets `--continue` only, never `|| claude` — a failed or refused --continue
 *  (trust prompt answered "No, exit" after a reboot, 15 Dec 69) used to open a blank chat and hide the old one. */
export function commandFor(r: AutoRoom, bin: (a: "claude" | "codex") => string = agentBin, hasHistory: (dir: string) => boolean = claudeHasHistory): string | null {
  if (r.agent === "shell") return null;
  const keep = (hint: string) => `; echo "[agent ended — ${hint}]"; exec "\${SHELL:-/bin/zsh}" -l`;
  const q = (s: string) => s.includes("/") ? `'${s.replace(/'/g, `'\\''`)}'` : s;   // shim path (through Mind) or plain name
  if (r.agent === "codex") { const c = q(bin("codex")); return `${c} resume --last || ${c}${keep("type claude / codex to start again")}`; }
  const f = r.skipPermissions ? " --dangerously-skip-permissions" : "", c = q(bin("claude"));
  if (hasHistory(r.dir)) return `${c} --continue${f}${keep(`type claude --continue${f} to get the last chat back`)}`;
  return `${c}${f}${keep("type claude / codex to start again")}`;
}

type Tmux = (args: string[]) => string;
// maw runs under launchd with a bare PATH — the new session must still find `claude` / `codex` (nvm, homebrew)
const nvmBins = () => { try { return readdirSync(join(homedir(), ".nvm/versions/node")).map(v => join(homedir(), ".nvm/versions/node", v, "bin")); } catch { return []; } };
const realTmux: Tmux = args => execFileSync(TMUX, args, { encoding: "utf-8", timeout: 5_000, env: { ...process.env, PATH: [...nvmBins(), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", process.env.PATH ?? ""].join(":") } });
const has = (tmux: Tmux, s: string) => { try { tmux(["has-session", "-t", "=" + s]); return true; } catch { return false; } };

/** Create every listed session that is not running. Returns the ones it started. */
export function ensure(list: AutoRoom[], tmux: Tmux = realTmux, buildCommand: typeof commandFor = commandFor): string[] {
  const started: string[] = [];
  for (const r of list) {
    if (has(tmux, r.session)) continue;
    try { const cmd = buildCommand(r); tmux(["new-session", "-d", "-s", r.session, "-c", r.dir, ...(cmd ? [cmd] : [])]); started.push(r.session); } catch { /* Verification failure never falls back; no session created. A later pass may retry verification. */ }
  }
  return started;
}

/** Resolve policy before loading configuration or starting any terminal. */
export async function ensureGuarded(loadRooms: () => AutoRoom[], tmux: Tmux, buildCommand: typeof commandFor = commandFor, guard?: ContinuityWriteGuard): Promise<string[]> {
  await guard?.assertChannel(null);
  return ensure(loadRooms(), tmux, buildCommand);
}

export function mount(app: any, opts: { file?: string; tmux?: Tmux; commandFor?: typeof commandFor; allow?: typeof allowedDir; panes?: typeof listTmuxPanes } = {}, guard?: ContinuityWriteGuard): void {
  const file = opts.file ?? FILE, tmux = opts.tmux ?? realTmux, allow = opts.allow ?? allowedDir, panes = opts.panes ?? listTmuxPanes;
  // real server only: after a reboot maw starts at login → bring the rooms back (twice, in case tmux was slow)
  if (!opts.file && process.env.NODE_ENV !== "test") { setTimeout(() => { void ensureGuarded(() => load(file, allow), tmux, opts.commandFor, guard).catch(() => {}); }, 5_000); setTimeout(() => { void ensureGuarded(() => load(file, allow), tmux, opts.commandFor, guard).catch(() => {}); }, 60_000); }

  app.get("/autostart", () => {
    const list = load(file, allow), live = panes();
    const running = new Set(live.map(p => p.session));
    const listed = new Set(list.map(r => r.session));
    // tmux sessions you could add: one row per session (first pane's folder + agent)
    const extra = new Map<string, { session: string; dir: string; agent: Agent }>();
    for (const p of live) if (!listed.has(p.session) && !extra.has(p.session) && SESSION_RE.test(p.session))
      extra.set(p.session, { session: p.session, dir: p.cwd, agent: p.agent === "codex" ? "codex" : p.agent === "claude" ? "claude" : "shell" });
    return { ok: true, rooms: list.map(r => ({ ...r, running: running.has(r.session) })), live: [...extra.values()] };
  });

  app.post("/autostart", async ({ body, set }: any) => {
    try { await guard?.assertChannel(null); } catch { return continuityWriteFailure(set); }
    const list = load(file, allow);
    const session = String(body?.session ?? "");
    if (!SESSION_RE.test(session)) { set.status = 400; return { ok: false, error: "ชื่อห้องไม่ถูกต้อง" }; }
    const rest = list.filter(r => r.session !== session);
    if (body?.on === false) { save(rest, file); return { ok: true, rooms: rest }; }
    const old = list.find(r => r.session === session);
    const r = sanitize({ ...old, ...body, session }, allow);
    if (!r) { set.status = 400; return { ok: false, error: "โฟลเดอร์ต้องอยู่ใน home และไม่ใช่โฟลเดอร์ลับ" }; }
    save([...rest, r], file);
    return { ok: true, rooms: [...rest, r] };
  });
}
