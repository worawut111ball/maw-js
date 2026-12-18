// Phone UI pack "settings" (28 พ.ย. 69) — เมนู "ตั้งค่า" รวมของหลังบ้านไว้หน้าเดียว (พี่ Ball สั่ง: อะไรที่เป็นหลังบ้านไปไว้ใน setting ทั้งหมด)
// · ปรับจูน AI: สวิตช์ของที่จูนเพื่อประหยัดโทเคน → GET/POST /mobile/settings/tuning (src/mobile/features/tuning.ts)
// · หลังบ้าน: หน้าของแพ็กอื่นที่อยู่ใน BACKEND ถูกซ่อนจากหน้าแรก (tile:false) แล้วเปิดจากที่นี่แทน + แผ่น Plugin · MCP · Hooks (ext/context.js)
// ย้ายหน้าไหนกลับหน้าแรก = เอา key ออกจาก BACKEND
// · ขนาดตัวอักษร (8 ธ.ค. 69): ตัวหนังสือเป็น px ตายตัว ~170 จุด → ย่อ/ขยายทั้งหน้าด้วย CSS zoom · จำแยกต่อเครื่อง (localStorage)
(() => {
  if (!window.mawExt) return;
  const SCALES = [80, 90, 100, 110, 120];
  const getScale = () => { try { const v = +localStorage.getItem("maw-text-scale"); return SCALES.includes(v) ? v : 100; } catch { return 100; } };
  const applyScale = v => { document.documentElement.style.zoom = v === 100 ? "" : String(v / 100); };
  applyScale(getScale());
  const BACKEND = ["knowledge", "autostart", "vault"];
  const css = `.st-wrap { padding: 4px 12px 24px; display: grid; gap: 14px; }
  .st-sec h3 { margin: 4px 2px 8px; font: 600 12px var(--font); color: var(--dim); letter-spacing: .04em; }
  .st-card { border: 1px solid var(--line); background: var(--card); border-radius: 14px; overflow: hidden; }
  .st-row { display: flex; gap: 10px; align-items: center; padding: 12px; border-top: 1px solid var(--line); }
  .st-row:first-child { border-top: 0; } .st-row .tx { flex: 1; min-width: 0; } .st-row b { display: block; font-size: 14px; }
  .st-row small { display: block; margin-top: 2px; color: var(--dim); font-size: 12px; line-height: 1.45; }
  .st-row select { height: 30px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: inherit; font: 12px var(--font); }
  .st-sw { flex: none; width: 46px; height: 28px; border-radius: 99px; border: 0; background: var(--line); position: relative; transition: background .15s; }
  .st-sw::after { content: ""; position: absolute; top: 3px; left: 3px; width: 22px; height: 22px; border-radius: 50%; background: #fff; transition: left .15s; }
  .st-sw.on { background: #22c55e; } .st-sw.on::after { left: 21px; } .st-sw:disabled { opacity: .5; }
  button.st-row { width: 100%; text-align: left; background: none; color: inherit; border-left: 0; border-right: 0; border-bottom: 0; font: inherit; }
  .st-ic { flex: none; width: 30px; text-align: center; font-size: 18px; } .st-go { color: var(--dim); }
  .st-foot { color: var(--dim); font-size: 11.5px; padding: 0 2px; }
  .st-row.wrap { flex-wrap: wrap; } .st-row.wrap .tx { flex-basis: 100%; }
  .st-seg { flex: 1; display: flex; border: 1px solid var(--line); border-radius: 9px; overflow: hidden; }
  .st-seg button { border: 0; border-left: 1px solid var(--line); background: none; color: inherit; font: 12px var(--font); padding: 7px 0; flex: 1; }
  .st-seg button:first-child { border-left: 0; } .st-seg button.on { background: #22c55e; color: #fff; font-weight: 600; }`;
  if (!document.getElementById("st-style")) { const s = document.createElement("style"); s.id = "st-style"; s.textContent = css; document.head.appendChild(s); }

  // แตะครั้งแรก = ถามยืนยันในแถวเดิม (4 วิ) · แตะซ้ำ = POST แล้วรอ /health กลับมา
  function restartRow(row) {
    const label = row.querySelector("b"), note = row.querySelector("small"), orig = [label.textContent, note.textContent];
    let armed = 0, busy = false;
    row.onclick = async () => {
      if (busy) return;
      if (Date.now() - armed > 4000) { armed = Date.now(); label.textContent = "แตะอีกครั้งเพื่อรีสตาร์ท"; note.textContent = "ภายใน 4 วินาที · ไม่แตะ = ยกเลิก"; setTimeout(() => { if (!busy && Date.now() - armed >= 4000) [label.textContent, note.textContent] = orig; }, 4100); return; }
      busy = true; label.textContent = "กำลังรีสตาร์ท…"; note.textContent = "รอ maw เปิดใหม่";
      let pid0 = null;
      try { pid0 = (await api("/settings/restart-maw", { method: "POST", body: JSON.stringify({ confirm: true }) })).pid; }
      catch (e) { busy = false; [label.textContent, note.textContent] = orig; toast(e.message || "รีสตาร์ทไม่สำเร็จ"); return; }
      const t0 = Date.now();
      await new Promise(r => setTimeout(r, 2500));
      for (;;) {
        try { const r = await fetch("/mobile/health", { cache: "no-store", signal: AbortSignal.timeout(2500), headers: { authorization: "Bearer " + ((typeof store !== "undefined" ? store.get("maw-mobile-token") : localStorage.getItem("maw-mobile-token")) || "") } }); if (r.ok) break; } catch {}
        if (Date.now() - t0 > 60000) { busy = false; label.textContent = "ยังไม่กลับมาใน 60 วินาที"; note.textContent = "ดูบน Mac: bash ~/my-project/maw-js/scripts/maw-service.sh status"; return; }
        await new Promise(r => setTimeout(r, 1500));
      }
      busy = false; label.textContent = `กลับมาแล้ว (${Math.round((Date.now() - t0) / 1000)} วินาที)`; note.textContent = orig[1];
      toast("maw รีสตาร์ทแล้ว");
      setTimeout(() => { [label.textContent] = orig; }, 5000);
    };
  }
  const fmt = (key, v) => key === "compact" ? `${Math.round(v / 1000)}k` : key === "autoSwitch" ? `${v}%` : String(v);
  let items = null;
  async function drawTuning(card) {
    try { items = (await api("/settings/tuning")).items; } catch (e) { card.innerHTML = `<div class="st-row"><div class="tx"><small>โหลดไม่ได้: ${esc(e.message)} (maw ต้องรีสตาร์ทหลังอัปเดต)</small></div></div>`; return; }
    card.innerHTML = items.map(it => `<div class="st-row" data-k="${esc(it.key)}"><div class="tx"><b>${esc(it.title)}</b><small>${esc(it.note)}</small></div>
      ${it.options ? `<select ${it.on ? "" : "disabled"}>${it.options.map(o => `<option value="${esc(o)}" ${String(o) === String(it.value) ? "selected" : ""}>${esc(fmt(it.key, o))}</option>`).join("")}</select>` : ""}
      <button class="st-sw ${it.on ? "on" : ""}" aria-label="${esc(it.title)}"></button></div>`).join("");
    card.querySelectorAll(".st-row").forEach(row => {
      const key = row.dataset.k, sw = row.querySelector(".st-sw"), sel = row.querySelector("select");
      const save = async (on, value) => {
        sw.disabled = true;
        try { items = (await api("/settings/tuning", { method: "POST", body: JSON.stringify({ key, on, value }) })).items; toast("บันทึกแล้ว · มีผลกับห้องที่เปิดใหม่/รีสตาร์ท"); }
        catch (e) { toast(e.message); }
        drawTuning(card);
      };
      sw.onclick = () => save(!sw.classList.contains("on"), sel?.value);
      if (sel) sel.onchange = () => save(true, sel.value);
    });
  }
  function backendRows() {
    const rows = BACKEND.map(k => mawExt.pages.find(p => p.key === k)).filter(Boolean).map(pg => {
      let sm = {}; try { sm = pg.summary?.() || {}; } catch {}
      return `<button class="st-row" data-page="${esc(pg.key)}"><span class="st-ic">${esc(pg.icon || "•")}</span><span class="tx"><b>${esc(pg.title)}</b><small>${esc(sm.text || "")}</small></span><span class="st-go">›</span></button>`;
    });
    if (mawExt.openMcp) rows.push(`<button class="st-row" data-mcp><span class="st-ic">🔌</span><span class="tx"><b>Plugin · MCP · Hooks</b><small>เปิด/ปิด MCP · เพิ่ม/ลบ</small></span><span class="st-go">›</span></button>`);
    return rows.join("");
  }

  mawExt.pages.push({
    key: "settings", icon: "⚙", title: "ตั้งค่า",
    summary() { return { text: "ปรับจูน AI · หลังบ้าน" }; },
    mount(el) {
      const seg = () => SCALES.map(v => `<button data-scale="${v}" class="${v === getScale() ? "on" : ""}">${v}%</button>`).join("");
      el.innerHTML = `<div class="st-wrap"><div class="st-sec"><h3>หน้าจอ</h3><div class="st-card"><div class="st-row wrap"><div class="tx"><b>ขนาดตัวอักษร</b><small>ทั้งหน้า · จำแยกเครื่องนี้</small></div><div class="st-seg" id="st-scale">${seg()}</div></div></div></div>
        <div class="st-sec"><h3>ปรับจูน AI (ประหยัดโทเคน)</h3><div class="st-card" id="st-tune"><div class="st-row"><small>กำลังโหลด…</small></div></div></div>
        <div class="st-sec"><h3>หลังบ้าน</h3><div class="st-card" id="st-back">${backendRows()}</div></div>
        <div class="st-sec"><h3>ระบบ</h3><div class="st-card"><button class="st-row" id="st-restart"><span class="st-ic">🔄</span><div class="tx"><b>รีสตาร์ท maw</b><small>ใช้หลังอัปเดตโค้ดฝั่ง server · แอปหลุดราว 5–10 วินาทีแล้วต่อเอง · ห้องที่เปิดอยู่ไม่ปิด</small></div><span class="st-go">›</span></button></div></div>
        <div class="st-foot">สวิตช์แก้ไฟล์ตั้งค่าในเครื่อง (สำรองไฟล์เดิมวันละครั้ง) · มีผลกับห้อง Claude ที่เปิดใหม่หรือรีสตาร์ท</div></div>`;
      el.querySelector("#st-scale").onclick = e => {
        const v = +e.target.closest("[data-scale]")?.dataset.scale; if (!v) return;
        try { localStorage.setItem("maw-text-scale", String(v)); } catch {}
        applyScale(v); e.currentTarget.innerHTML = seg();
      };
      drawTuning(el.querySelector("#st-tune"));
      restartRow(el.querySelector("#st-restart"));
      el.querySelector("#st-back").onclick = e => {
        const b = e.target.closest("[data-page],[data-mcp]"); if (!b) return;
        if (b.dataset.mcp !== undefined) return mawExt.openMcp();
        history.pushState({ v: "pg" }, ""); renderPage(b.dataset.page);
      };
    },
  });
  // backend pages leave the home grid (packs load deferred → hide once all have registered)
  const hide = () => { for (const pg of mawExt.pages) if (BACKEND.includes(pg.key)) pg.tile = false; mawExt.refreshTiles?.(); };
  hide(); window.addEventListener("load", hide);
})();
