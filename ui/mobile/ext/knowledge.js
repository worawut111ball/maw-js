// Phone UI pack "knowledge" (28 พ.ย. 69) — เมนู "คลังความรู้": กราฟความรู้แบบ Obsidian ของ ~/oracle/ψ ในแอป
// ข้อมูลมาจาก ~/oracle/bin/knowledge-index.py (ไม่ใช้ LLM · รันเองทุก SessionEnd ของ Claude) ที่เขียน
// ~/.maw/ui/dist/share/knowledge-graph/{index.html,stats.json} — แพ็กนี้แค่อ่าน stats (เล็ก) ทำป้ายเมนู แล้วฝังกราฟเมื่อเปิดหน้า
(() => {
  if (!window.mawExt) return;
  const BASE = "/share/knowledge-graph/";
  const KIND = { learning: "บทเรียน", retro: "retro", plan: "แผน", handoff: "handoff", note: "โน้ต" };
  let stats = null, err = false, at = 0;
  async function load() {
    if (Date.now() - at < 5 * 60_000) return; at = Date.now();
    try { const r = await fetch(BASE + "stats.json", { cache: "no-cache" }); if (!r.ok) throw 0; stats = await r.json(); err = false; }
    catch { err = true; }
    mawExt.refreshTiles?.();
  }
  load();
  const css = `.kg-head { display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; padding: 8px 12px; font-size: 12.5px; color: var(--dim); }
  .kg-head b { color: var(--fg, inherit); } .kg-head a { margin-left: auto; color: var(--acc, #a78bfa); text-decoration: none; font-weight: 600; }
  .kg-frame { display: block; width: 100%; height: calc(100dvh - 150px); border: 0; border-radius: 12px; background: #0f1115; }`;
  if (!document.getElementById("kg-style")) { const s = document.createElement("style"); s.id = "kg-style"; s.textContent = css; document.head.appendChild(s); }

  mawExt.pages.push({
    key: "knowledge", icon: "🕸", title: "คลังความรู้",
    summary() {
      if (err) return { text: "ยังไม่มีกราฟ — รัน knowledge-index.py" };
      if (!stats) return { text: "กำลังโหลด…" };
      return { text: `${stats.notes.toLocaleString()} โน้ต · ${stats.projects} โปรเจค` };
    },
    mount(el) {
      load();
      const k = stats?.kinds || {};
      const when = stats?.at ? new Date(stats.at).toLocaleString("th-TH", { dateStyle: "short", timeStyle: "short" }) : "—";
      el.innerHTML = `<div class="kg-head">${stats ? `<span><b>${stats.notes.toLocaleString()}</b> โน้ต · <b>${stats.projects}</b> โปรเจค</span>
        <span>${Object.entries(KIND).filter(([t]) => k[t]).map(([t, n]) => `${n} ${k[t]}`).join(" · ")}</span><span>อัปเดต ${esc(when)}</span>` : "<span>ยังอ่านสถิติไม่ได้</span>"}
        <a href="${BASE}" target="_blank" rel="noopener">เปิดเต็มจอ ↗</a></div>
        <iframe class="kg-frame" src="${BASE}" title="กราฟความรู้" loading="lazy"></iframe>`;
    },
  });
})();
