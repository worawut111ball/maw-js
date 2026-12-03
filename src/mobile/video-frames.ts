import { readdirSync, renameSync } from "fs";
import { basename, dirname, join } from "path";

/** Phone videos (screen recordings, a server's lights) — AI can only read images, so each upload also gets stills. */
export const VIDEO_EXT = /\.(mp4|mov|m4v|3gp|mkv)$/i;
const FFMPEG = Bun.which("ffmpeg") ?? "/opt/homebrew/bin/ffmpeg";
const FFPROBE = Bun.which("ffprobe") ?? "/opt/homebrew/bin/ffprobe";

async function run(cmd: string[], timeoutMs: number): Promise<string | null> {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => p.kill(), timeoutMs);
    const out = await new Response(p.stdout).text();
    clearTimeout(timer);
    return (await p.exited) === 0 ? out : null;
  } catch { return null; }  // ffmpeg missing → the video is still saved, just without stills
}

/** One still every `every` s (spread wider on long videos so there are at most `max`), ≤ 720 px wide,
 *  saved next to the video as `<video stem>-t012s.jpg` (seconds into the clip). Returns their paths, oldest first. */
export async function videoFrames(file: string, max = 12, every = 2, timeoutMs = 60_000): Promise<{ frames: string[]; every: number }> {
  const duration = Number((await run([FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], 15_000))?.trim());
  const step = Number.isFinite(duration) && duration > 0 ? Math.max(every, Math.ceil(duration / max)) : every;
  const dir = dirname(file), stem = basename(file).replace(/\.[^.]+$/, "");
  const tmp = `${stem}-frame`;
  const ok = await run([FFMPEG, "-v", "error", "-y", "-i", file, "-vf", `fps=1/${step},scale='min(720,iw)':-2`,
    "-frames:v", String(max), "-q:v", "4", join(dir, `${tmp}%02d.jpg`)], timeoutMs);
  const made = readdirSync(dir).filter(f => f.startsWith(tmp) && /\d{2}\.jpg$/.test(f)).sort();
  if (ok === null && !made.length) return { frames: [], every: step };
  const frames = made.map((f, i) => {
    const to = join(dir, `${stem}-t${String(i * step).padStart(3, "0")}s.jpg`);
    renameSync(join(dir, f), to);
    return to;
  });
  return { frames, every: step };
}
