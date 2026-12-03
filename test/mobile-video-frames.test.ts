import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { VIDEO_EXT, videoFrames } from "../src/mobile/video-frames";

const ffmpeg = Bun.which("ffmpeg");
function clip(dir: string, seconds: number): string {
  const f = join(dir, "ab12cd34-VID_20261201_115721.mp4");
  const r = Bun.spawnSync([ffmpeg!, "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=320x180:rate=2:duration=${seconds}`, "-pix_fmt", "yuv420p", f]);
  if (r.exitCode !== 0) throw new Error("ffmpeg could not make the test clip");
  return f;
}

describe("video uploads → stills the AI can read", () => {
  test("phone video names are videos, voice notes are not", () => {
    expect(["a.mp4", "b.MOV", "c.m4v"].every(n => VIDEO_EXT.test(n))).toBe(true);
    expect(["a.m4a", "b.webm", "c.png"].some(n => VIDEO_EXT.test(n))).toBe(false);
  });

  test.skipIf(!ffmpeg)("short clip: one still every 2 s, named by second, next to the video", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vframes-"));
    try {
      const { frames, every } = await videoFrames(clip(dir, 7));
      expect(every).toBe(2);
      expect(frames.map(f => f.slice(dir.length + 1))).toEqual([0, 2, 4, 6].map(t => `ab12cd34-VID_20261201_115721-t00${t}s.jpg`));
      expect(frames.every(existsSync)).toBe(true);
      expect(readdirSync(dir).some(f => f.includes("-frame"))).toBe(false);  // temp names all renamed
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test.skipIf(!ffmpeg)("long clip: spread out to at most 12 stills", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vframes-"));
    try {
      const { frames, every } = await videoFrames(clip(dir, 60));
      expect(every).toBe(5);
      expect(frames.length).toBe(12);
      expect(frames.at(-1)).toEndWith("-t055s.jpg");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test("not a video / unreadable file: no stills, no throw", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vframes-"));
    try {
      const f = join(dir, "x-broken.mp4"); await Bun.write(f, "not a video");
      expect((await videoFrames(f)).frames).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
