// Feature "tuning" (28 พ.ย. 69) — หน้าตั้งค่า "ปรับจูน AI": สวิตช์เปิด/ปิดของที่จูนเพื่อประหยัดโทเคน 28 พ.ย. 69
//   GET  /settings/tuning              → { items: [{ key, title, on, value?, note }] }
//   POST /settings/tuning { key, on, value? }
//   POST /settings/restart-maw { confirm: true } → ออกจาก process ให้ launchd เปิดใหม่ (17 ธ.ค. 69)
// แก้ไฟล์ตั้งค่าของ Claude Code / caveman / maw ตรงๆ (สำรองก่อนเขียนครั้งแรกของวัน · มีผลกับห้องที่เปิด/รีสตาร์ทหลังจากนี้):
//   compact   ~/.claude/settings.json env.CLAUDE_CODE_AUTO_COMPACT_WINDOW (ย่อห้องเมื่อ context ถึง N โทเคน)
//   index     ~/.claude/settings.json hooks.SessionEnd → knowledge-index.py (สร้างสารบัญ ψ ใหม่ทุกครั้งที่ปิด session)
//   rrrCompact ~/.claude/settings.json hooks.PreCompact(auto) → rrr-precompact.sh (เขียน /rrr --light ก่อนย่อห้องอัตโนมัติ · 3 ธ.ค. 69)
//   caveman   ~/.config/caveman/config.json defaultMode (ย่อคำตอบ · off | lite | full | ultra)
//   autoSwitch ~/.maw/account-auto.json (สลับห้อง Mind ไปบัญชีหลักเองเมื่อโควตาถึง N% — ดู account.ts)
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { readAuto } from "./account";

export interface TuningPaths { claude: string; caveman: string; auto: string }
const HOME = homedir();
export const PATHS: TuningPaths = {
  claude: join(HOME, ".claude", "settings.json"),
  caveman: join(HOME, ".config", "caveman", "config.json"),
  auto: join(HOME, ".maw", "account-auto.json"),
};
const INDEX_CMD = 'python3 "$HOME/oracle/bin/knowledge-index.py" >/dev/null 2>&1 || true';
const RRR_CMD = '"$HOME/oracle/bin/rrr-precompact.sh"';
const MODES = ["off", "lite", "full", "ultra"];

const readJson = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
function writeJson(f: string, data: any) {
  mkdirSync(dirname(f), { recursive: true });
  const bak = `${f}.bak-tuning-${new Date().toISOString().slice(0, 10)}`;
  if (existsSync(f) && !existsSync(bak)) copyFileSync(f, bak);
  writeFileSync(f, JSON.stringify(data, null, 2) + "\n");
}
const isRrr = (g: any) => (g.hooks ?? []).some((h: any) => String(h.command).includes("rrr-precompact.sh"));
const hasRrrHook = (s: any) => (s?.hooks?.PreCompact ?? []).some(isRrr);
const hasIndexHook = (s: any) => (s?.hooks?.SessionEnd ?? []).some((g: any) => (g.hooks ?? []).some((h: any) => String(h.command).includes("knowledge-index.py")));

export function readTuning(p: TuningPaths = PATHS) {
  const s = readJson(p.claude) ?? {};
  const win = Number(s.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW) || 0;
  const mode = readJson(p.caveman)?.defaultMode ?? "full";
  const auto = readAuto(p.auto);
  return [
    { key: "compact", title: "ย่อห้องอัตโนมัติ", on: win > 0, value: win || 400000, options: [200000, 300000, 400000, 600000],
      note: "Claude ย่อแชทเองเมื่อ context ถึงค่านี้ (แทนรอถึง 1M) · ห้องใหม่/รีสตาร์ทได้ผล" },
    { key: "rrrCompact", title: "เขียน retro ก่อนย่อห้อง", on: hasRrrHook(s),
      note: "ก่อนย่ออัตโนมัติ สำเนาห้องเขียน /rrr --light ลง ψ เบื้องหลัง (ห้องจริงไม่ต้องรอ) · ใช้โทเคนเท่า context ห้องต่อครั้ง · ห้องใหม่/รีสตาร์ทได้ผล" },
    { key: "caveman", title: "ตอบสั้น (caveman)", on: mode !== "off", value: mode === "off" ? "full" : mode, options: MODES.slice(1),
      note: "ย่อคำตอบของ Claude ลดโทเคนขาออกที่ Mind นับ · Codex ไม่เกี่ยว" },
    { key: "index", title: "สร้างสารบัญความรู้อัตโนมัติ", on: hasIndexHook(s),
      note: "ปิด session Claude แล้วสร้าง ψ/INDEX.md + กราฟใหม่ (~1 วิ · ไม่ใช้ LLM)" },
    { key: "autoSwitch", title: "สลับไปบัญชีหลักเมื่อ Mind ใกล้เต็ม", on: auto.on, value: auto.at, options: [80, 90, 95],
      note: "ห้องผ่าน Mind ย้ายไปบัญชีหลักเองวันละครั้ง (ห้องที่ทำงานอยู่รอว่าง) · สลับกลับต้องกดเอง" },
  ];
}

export function setTuning(key: string, on: boolean, value: any, p: TuningPaths = PATHS): { ok: boolean; error?: string } {
  if (key === "compact") {
    const s = readJson(p.claude) ?? {}; s.env = s.env ?? {};
    const v = Number(value) || Number(s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) || 400000;
    if (on) s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(Math.min(1_000_000, Math.max(100_000, v))); else delete s.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    writeJson(p.claude, s); return { ok: true };
  }
  if (key === "index") {
    const s = readJson(p.claude) ?? {}; s.hooks = s.hooks ?? {};
    const groups = (s.hooks.SessionEnd ?? []).filter((g: any) => !(g.hooks ?? []).some((h: any) => String(h.command).includes("knowledge-index.py")));
    if (on) groups.push({ hooks: [{ type: "command", command: INDEX_CMD, timeout: 20, async: true }] });
    s.hooks.SessionEnd = groups; writeJson(p.claude, s); return { ok: true };
  }
  if (key === "rrrCompact") {
    const s = readJson(p.claude) ?? {}; s.hooks = s.hooks ?? {};
    const groups = (s.hooks.PreCompact ?? []).filter((g: any) => !isRrr(g));
    if (on) groups.push({ matcher: "auto", hooks: [{ type: "command", command: RRR_CMD, timeout: 10 }] });
    if (groups.length) s.hooks.PreCompact = groups; else delete s.hooks.PreCompact;
    writeJson(p.claude, s); return { ok: true };
  }
  if (key === "caveman") {
    const c = readJson(p.caveman) ?? {};
    c.defaultMode = on ? (MODES.includes(String(value)) && value !== "off" ? String(value) : "full") : "off";
    writeJson(p.caveman, c); return { ok: true };
  }
  if (key === "autoSwitch") {
    const a = readAuto(p.auto);
    writeJson(p.auto, { ...a, on, at: Math.min(99, Math.max(50, Number(value) || a.at)) }); return { ok: true };
  }
  return { ok: false, error: "ไม่รู้จักค่านี้" };
}

export function mount(app: any, exit: (code: number) => void = c => process.exit(c)): void {
  app.get("/settings/tuning", () => ({ ok: true, items: readTuning() }));
  // ปุ่ม "รีสตาร์ท maw" ในหน้าตั้งค่า (17 ธ.ค. 69 · พี่ Ball สั่ง): ตอบก่อน แล้วออกจาก process — launchd (homebrew.maw · KeepAlive)
  // เปิดตัวใหม่เองภายในไม่กี่วินาที · ต้องส่ง {confirm:true} (หน้าแอปถามยืนยันก่อน) · ไม่แตะเครื่องอื่น ไม่รีบูตเครื่อง
  app.post("/settings/restart-maw", ({ body, set }: any) => {
    if (body?.confirm !== true) { set.status = 400; return { ok: false, error: "ต้องยืนยันก่อนรีสตาร์ท" }; }
    setTimeout(() => exit(0), 700);
    return { ok: true, pid: process.pid };
  });
  app.post("/settings/tuning", ({ body, set }: any) => {
    const r = setTuning(String(body?.key), !!body?.on, body?.value);
    if (!r.ok) set.status = 400;
    return { ...r, items: readTuning() };
  });
}
