/** A Codex turn that fails (rate limit, network, auth) writes no reply — only `task_complete.error`.
 *  Turn it into one chat line, else the chat just goes quiet. */
export function codexTurnError(p: any): string | null {
  const err = p?.type === "task_complete" ? p.error : null;
  const msg = (typeof err === "string" ? err : typeof err?.message === "string" ? err.message : "").trim();
  if (!msg) return null;
  const status = Object.values(err?.codex_error_info ?? {}).map((v: any) => v?.http_status_code).find(Boolean)
    ?? (Number(msg.match(/\bstatus:? (\d{3})\b/)?.[1]) || null);
  const hint = status === 429 ? "\nผู้ให้บริการ model จำกัดจำนวนคำขอชั่วคราว (429) — รอสักครู่แล้วส่งข้อความเดิมใหม่" : "";
  return `⚠️ Codex ตอบไม่ได้ — ${msg.length > 300 ? msg.slice(0, 300) + "…" : msg}${hint}`;
}
