# maw mobile — แอปมือถือคุมห้อง Claude Code / Codex

PWA หน้าเดียว (`m.html`) ที่ maw เสิร์ฟจาก Mac ให้มือถือ (ผ่าน Tailscale) ใช้คุยกับห้อง agent ใน tmux และ Superset,
ดูไฟล์ / Git / พอร์ต, PR, Mind, สถานะเครื่อง และโหมดเดินทาง (พับจอแล้วงานยังวิ่ง)

> แผนงาน + ประวัติละเอียดทุกการเปลี่ยนแปลง: `~/oracle/ψ/incubate/Soul-Brews-Studio/maw-js/PLAN-maw-mobile.md` (เครื่องพี่ Ball)

## ใช้งาน / deploy

| ทำอะไร | คำสั่ง |
|---|---|
| ส่งหน้าแอป (m.html · pwa · ext) ไปที่ maw เสิร์ฟ | `bash ui/mobile/deploy.sh` — มือถือโหลดตัวใหม่เองภายใน 1 นาที |
| แก้ฝั่ง server (`src/mobile/**`) | `launchctl kickstart -k gui/$(id -u)/homebrew.maw` (รีสตาร์ท maw) |
| build หน้าเว็บเก่า + ใส่แอปมือถือ | `bun run build:ui` (ที่ root) |
| เทส | `bun test test/mobile-*.test.ts` |
| ตัวอ่านความร้อน (ไม่ต้อง sudo) | `swiftc -O scripts/thermal.swift -o ~/.maw/bin/thermal` · `swiftc -O scripts/temps.swift -o ~/.maw/bin/temps` |
| สิทธิ์โหมดเดินทาง (ครั้งเดียว) | `sudo install -m 0440 -o root -g wheel scripts/maw-travel.sudoers /etc/sudoers.d/maw-travel` |

## โครงสร้าง

```
ui/mobile/
  m.html            ตัวแอปทั้งหมด (HTML + CSS + JS ไฟล์เดียว) · จุดต่อขยาย window.mawExt
  ext/*.js          feature pack ฝั่งหน้าจอ (โหลด defer หลัง m.html) → เสิร์ฟที่ /m-ext/
  pwa/              sw.js (แชร์รูปเข้าแอป · push · ห้ามใช้ cache เก่า) · manifest.json · ไอคอน
  deploy.sh         copy ไป ~/.maw/ui/dist (หรือ MAW_UI_DIR)
src/mobile/
  api.ts            route หลัก /mobile/* (ห้อง · แชท · ไฟล์ · git · สถานะเครื่อง · push · upload)
  features/*.ts     feature pack ฝั่ง server — mount(app) ลงทะเบียนใน features/index.ts · ใช้ helper จาก ctx.ts
```

**จุดต่อขยายของ pack (`window.mawExt`)**: `onRoom` · `onPoll` · `onHome` · `onComposer` · `beforeSend` (await ก่อนส่ง) · `tabs` (แท็บในโปรเจค, `folder: true` = ขึ้นในโปรเจคโฟลเดอร์ด้วย) · `keys` (ปุ่มลัด) · `pages` (`{key, icon, title, summary(), mount(el), tile?: false}` = ช่องในเมนูหน้าแรก หรือในเมนู ⋯ ถ้า `tile: false`)

## Feature pack

| pack | หน้าจอ | route หลัก (ใต้ `/mobile`) |
|---|---|---|
| continuity | ปุ่ม header เปลี่ยน agent/model, reference preview, explicit facts, progress/uncertain และ stored history/held | `GET /continuity/capabilities` · `/rooms/:ws/:room/continuity` · `/facts/preview` · `/facts/selections` · `/switch` · `/operations/:id` · `/events` · `/held` |
| permissions | การ์ดตอบหน้าขออนุญาต + การ์ดหน้าถามอื่น (trust folder, ตัวเลือก) · push เมื่อมีหน้าถามใหม่ | `GET /rooms/:ws/:room/prompt` · `POST …/prompt/answer` · `POST …/prompt/key` |
| modes | ป้ายโหมด (» bypass / auto / ‖ plan) · model · effort | `GET …/mode` · `POST …/mode/cycle` · `POST …/model` |
| activity | todo + วงกลม agent ลอย (งานเบื้องหลังของ Claude และ Codex) | `GET …/activity` |
| resume | แท็บ "ห้องเก่า" เปิดแชทเดิมต่อ | `GET /workspaces/:ws/sessions` · `POST /workspaces/:ws/resume` |
| context | Plugin · MCP · Hooks (อ่านอย่างเดียว) · @ไฟล์ ในช่องพิมพ์ | `GET /settings/agents` · `GET /rooms/:ws/:room/files` |
| superset | แท็บ Superset (workspace, automations, tasks, scripts) | `/superset/*` |
| travel | โหมดเดินทาง (`pmset disablesleep`) · +1/+3 ชม. · ปิดเองเมื่อแบตต่ำ/ร้อน/หมดเวลา/กลับมาที่โต๊ะ | `GET/POST /system/travel` |
| autostart | ⋯ → เปิดห้องอัตโนมัติ: ห้อง tmux ที่ maw สร้างใหม่ให้หลังรีสตาร์ท Mac | `GET/POST /autostart` |
| ports | แท็บ "พอร์ต": พอร์ตที่โปรเซสในโฟลเดอร์โปรเจคเปิดอยู่ · เปิด / หยุด / รันใหม่ | `/workspaces/:ws/ports*` |
| retro | เมนู "สรุปงาน": สั่ง /rrr หรือ /mind-rrr · แมนนวล / กึ่งออโต้ / ออโต้ | `/retro*` |
| prs | เมนู "PR": PR เปิดทุก repo · AI ตรวจ (skill `/review-pr-check` อ่านอย่างเดียว) · merge โดยคนกดเท่านั้น | `/prs*` |
| mind | เมนู "Mind": Mail Box + Mind Chat ของ Artron Mind (token อยู่บน Mac เท่านั้น) | `/mind/*` |
| mind-route | ตัวช่วยของ mind: "📤 ส่งให้ห้อง agent ทำ" ในแผ่นจดหมาย — เรียงห้อง Claude/Codex จาก `/projects` (ห้องที่เคยส่งเรื่องจากผู้ส่งคนนี้ · ชื่อโปรเจกต์/ห้องที่จดหมายพูดถึง · ห้องที่ตื่นอยู่) แนะนำสูงสุด 3 ห้อง → แตะ 2 ครั้งส่งเนื้อจดหมายเป็นแชทเข้าห้อง (`/rooms/:ws/:room/send`) · ติ๊กปิดการ์ดใน Mind ได้ (op close + note · 0 token) · จำห้องล่าสุดต่อผู้ส่งใน localStorage `maw-mind-route` · ฟังก์ชันล้วน เทสต์ `test/mobile-mind-route.test.ts` | `/projects` · `/rooms/:ws/:room/send` · `/mind/mail/:id/act` |
| quick-reply | ปุ่มตอบเร็วเหนือช่องพิมพ์ (ทุก agent · ไม่ใช้ AI/token) จากข้อความล่าสุดของ agent: รายการ 1. 2. / ก. ข. + คำถาม → "ข้อ N" · "ทาง ก/ข" → "ทำ ทาง X" · คำถามใช่/ไม่ใช่ → "ทำเลย" · "ยังไม่ต้อง" · มีคำว่า commit push → "commit push" · โชว์เมื่อ agent ตอบจบ ช่องพิมพ์ว่าง และ Claude ไม่มีคำแนะนำของตัวเอง · แตะ = ใส่ในช่องพิมพ์ · เทสต์ `test/mobile-quick-reply.test.ts` | — (อ่าน `state.chat`) |
| vault | เมนู "📦 คลังไฟล์": ฝากรูป/ไฟล์ต้นฉบับ (ไม่ย่อ) จากมือถือเครื่องไหนก็ได้ ≤4 GB/ไฟล์ · สตรีมลงดิสก์ · ปฏิเสธเมื่อ Mac เหลือ <5 GB · รูปย่อ (sips / pdftoppm / ffmpeg) · โหลด ≤5 ไฟล์ทีละไฟล์ · มากกว่านั้นเป็น zip · "บันทึก/แชร์" (share sheet → คลังภาพ iPhone) · ลิงก์โหลดเซ็นชื่ออายุ 15 นาที (ไม่ต้องแนบ token) · ลบ = ย้ายไป `.trash` 30 วัน · ข้อมูลอยู่ `~/.maw/vault/` | `GET /vault` · `POST /vault/upload` · `/vault/thumb/:id` · `POST /vault/link` · `GET /vault/dl/:id` · `POST /vault/zip` · `POST /vault/delete` |
| docs | เมนู "📄 เอกสาร": เอกสาร ISO (โฟลเดอร์ `WP05 …`) ทุก repo · อ่านทีละหน้า (Mac แปลง Word/Excel/PDF → ภาพด้วย LibreOffice + pdftoppm, cache ใน `~/.maw/docs-cache`) · ไล่ `[TBD]` · ส่งคำตอบเข้าห้อง Claude · ✏️ ปากกาขีดทับหน้า + โน้ต → รายการรอส่ง → ส่งทีเดียวเข้าห้อง (ข้อความบรรทัดเดียว + path ภาพ) → เทียบก่อน/หลังกับรุ่นใหม่ (`~/.maw/docs-marks*`) · รุ่นเก่า (`_V1.0` เมื่อมี `_V1.1`) พับไว้ ไม่นับ TBD · อ่านอย่างเดียว | `GET /docs` · `POST /docs/render` · `GET /docs/page` · `/docs/marks*` · `GET /docs/mark-img` |

## ปุ่มเปลี่ยน agent / โมเดล — 8 พ.ย. 69

`ext/continuity.js` วางปุ่มใน `#ext-room-actions` ของ header จึงแยกจาก native quick keys. ปุ่มปิดเมื่อ capability/current room ยังไม่ยืนยัน; catalog มาจาก `models.agent/id/label` และสถานะปัจจุบันมาจาก room bindings เท่านั้น ไม่มี model/demo fallback และไม่มี picker Mind/Directเพิ่มในรุ่นแรก

ผู้ใช้กดดูบริบทอ้างอิงจาก `GET …/facts/preview` แล้วเลือก goal/facts พร้อม provenanceเอง ไม่มีการ preselect หรือเดา goalจากข้อความ. ต้องบันทึก explicit selection ผ่าน `POST …/facts/selections` ก่อน `POST …/switch`; ทั้งคู่ใช้ operation IDเดียวกัน และ factsSelectionIdเท่ากับIDนั้น. Preview/receiptไม่ตรงหรือ service503จะพัก ไม่ fallbackไปส่งคำขอเก่าแบบไม่มี facts

`scope` omitted/`all-backends` ใช้ gateครบสาม Backendเดิม. `room-backend` ใช้ได้เฉพาะ Backendใน current-room APIที่ hostรับรองพร้อม `ready`; UIไม่เดา Backendจากชื่อworkspaceและไม่เปิดreadyเอง. เปิด-ปิด/rolloutต้องคุมที่ host capability/service ไม่ใช่แก้ค่าบน browser

Browserเก็บ immutable switch/facts intentพร้อม scope/revision/binding และตรวจ storage readbackก่อนแต่ละ POST. ACKหายแสดง uncertain ไม่สร้าง IDใหม่/ส่งซ้ำจากpoll/reload. ปุ่มตรวจคำขอเดิมใช้ scoped `GET …/operations/:id` เท่านั้น ผลเป็น historical receiptไม่ใช่ current native readinessและไม่ advanceให้อัตโนมัติ. ไม่มี receipt lookupของ facts-selectionเดี่ยว: ถ้า selection ACKหายก่อน /switchจะพักชัดว่าไม่เริ่มสลับ ไม่สร้างreceiptเอง

Panelไม่ clear composer/files/native chat cache. Stored logical historyคงพร้อมป้ายข้อมูลก่อนหน้าเมื่อ revisionเปลี่ยนใน logical roomเดิม; ไม่ใช้ historyนี้อ้าง native conversation/epochใหม่. Guard physical generationแยกจาก continuity generation; เปลี่ยนห้อง/bindingระหว่างawaitหยุดก่อน POSTถัดไป. ไม่ส่ง held/draftหลังswitchสำเร็จเอง

**ขอบเขต release:** รอบนี้แก้เฉพาะ working source และ browser fixtures. Productionมี scoped static candidateแยก; ห้าม copyทั้ง working `m.html`/รัน deploy.shทั้งชุดเองหรือ restartserverจากงานนี้. Rootถือการรวมserver/candidateและnative acceptance. ผล fake APIไม่ใช่ live certification

## ข้อมูลที่เก็บบน Mac (`~/.maw/`)

`mobile.json` (token แอป + hook — ห้ามพิมพ์ค่า) · `push.json` (กุญแจ push — ห้ามพิมพ์ค่า) · `travel.json` · `autostart.json` · `prs.json` · `retro.json` · `folders.json` ·
`pr-verdicts/` (ผลตรวจ PR จาก AI) · `docs-cache/` (ภาพหน้าเอกสาร — ลบได้ สร้างใหม่เอง) · `uploads/` (รูป/ไฟล์ที่ส่งจากมือถือ) · `status/` (สถานะจาก statusline ของ Claude) · `bin/thermal`, `bin/temps`

## กติกา (ห้ามพลาด)

1. แก้ source ต้องมี tests/READMEตรงกัน แล้วรวม releaseตามสิทธิ์ที่ได้รับแยกต่างหาก — ไม่ deploy/restartอัตโนมัติ. โดยเฉพาะ working HTMLที่มี unreleased featuresต้องแยกจาก scoped production candidate; การจัดการ serverเป็นงานของผู้ดูแลตามคำสั่งล่าสุด
2. repo นี้ public — ห้ามใส่ token, hostname ของ Tailscale (`*.ts.net`), IP ภายใน, โดเมนบริษัท ลงโค้ด/คอมเมนต์
3. คำสั่ง shell ที่ Mac รัน สร้างฝั่ง server จากตัวเลือกตายตัวเท่านั้น — มือถือส่งคำสั่งเข้ามาไม่ได้ (autostart · ports · clone)
4. อนิเมชันบนมือถือต้องถูก: ห้าม animation วนไม่จบ / ไล่สีทุกเฟรม (เคยทำมือถือร้อนจน Chrome กิน CPU 160%) · หยุดทุกอย่างเมื่อ `document.hidden`
5. ส่งข้อมูลให้มือถือแบบ gzip (ทำใน `src/core/server.ts`) และไฟล์แอปส่ง `Cache-Control: no-cache` — Android เคยเปิดแอปเวอร์ชันเก่าค้างหลายวัน
6. AI ห้าม merge PR / ห้ามส่งข้อความเข้าห้องจริงตอนทดสอบ (ใช้ fake ในเทส)

## พักข้อความระหว่าง continuity — 8 พ.ย. 69

`ext/continuity.js` ใช้ `beforeSend` ที่ core รอผลจริงก่อนตอบ permission ผ่าน composer, upload และ provider send. `roomStateAvailable` มาจาก host แยกจาก `ready`; default ไม่ได้เปิด automatic switch. ห้องที่ host ยืนยันว่า unmanaged ใช้ทางส่งเดิม ส่วน managed room ที่ยังไม่มี operation จะเก็บข้อความในอุปกรณ์โดยไม่ส่ง.

ข้อความ text-only ที่มี operation จะเก็บ intent พร้อม room/operation/revision/generation เดิมใน localStorage และตรวจ readback ก่อน `POST …/held`. Receipt ตรงกันจึงแสดง “ข้อความพักที่ Mac — ยังไม่ส่งถึง agent”. หาก ACK หายจะไม่ส่งซ้ำจาก reload/reconnect; ผู้ใช้กดตรวจคำขอเดิมได้โดยไม่เปลี่ยน ID หรือปลายทาง. ไฟล์แนบพักในอุปกรณ์ ไม่มี upload หรือส่งเฉพาะข้อความแทนไฟล์ที่หาย. Storage ไม่สำเร็จจะแจ้งให้คงหน้าไว้ ไม่รับรอง browser eviction หรือ OS crash.

ข้อจำกัด: ไม่มี held delivery/discard/retarget ในรอบนี้. ข้อความที่เคยเริ่ม native delivery แล้วจะไม่ถูกเปลี่ยนเป็น held ใหม่; สำหรับ Herdr มีปุ่มตรวจ delivery เดิมผ่าน GET โดยตรวจ uid/generation ตรงเท่านั้น. ผลเป็นข้อมูลประกอบจาก ledger ไม่เปลี่ยนรายการเป็น sent ไม่ลบ ไม่ส่งซ้ำ และถ้า generation เปลี่ยนจะบอกว่า API ย้อนตรวจรุ่นเดิมไม่ได้. Mobile permission/raw/feature/lifecycle writers มี per-instance guard เพิ่มแล้ว แต่ keyboard/CLI/raw WebSocket และระบบอื่นนอก Mobile ยังไม่อยู่ใน guard นี้ จึงยังไม่ใช่ all-writer fence และคง production gate ปิด. การเปิดใช้จริงต้องต่อ host และผ่าน native acceptance ไม่ใช่เปลี่ยนค่า `ready` อย่างเดียว.


### Owned protocol บน logical room เดิม — 8 พ.ย. 69

`/projects` row ของ owned room ใช้ `transportKind/logicalRoomId/protocolBinding/revision/transportState` จาก host; identity guard รวม native ID/model/route ของ protocol แม้ Codex generation เดิม และ inventory ไม่ grant ready. Cached room ของปุ่ม header เก็บ `transportKind/logicalRoomId/revision/protocolBinding` ครบด้วย เพื่อให้การเปิด modal ใช้ identity เดียวกับ row ปัจจุบัน โดยไม่ลด stale-room guard

`ext/continuity.js` ใช้ GET `/rooms/:ws/:room/continuity/transport` เป็น authority ของ transport; การสลับสำเร็จหรือ native history เดิมไม่ให้สิทธิ์ส่ง protocol เอง เมื่อ host ประกาศ `kind:owned-protocol` หน้าเดิมแสดง stored `/events` ตาม cursor (เก็บในจอได้ 5000 รายการล่าสุด, อ่านสูงสุด 10 หน้าต่อรอบ) และปิด TUI keys/permissions/raw screen/suggestion ผ่าน awaited API guard ไม่มี native epoch จำลอง

ส่งได้เฉพาะ text เมื่อ transport idle และ `capabilities.textTurn:true`; actual composer บันทึก immutable `{ws,room,roomId,body:{id,text,expectedRevision,binding}}` พร้อม localStorage readback ก่อน POST `/continuity/turns`. ก่อนส่งอ่าน current room/transport อีกครั้งและตรวจ draft/files/scope; receipt ต้องตรง ID/logical room/full binding/native final correlation จึงล้าง draft เดิมได้ ไฟล์แนบและ voice files ยังคงอยู่ใน draft/local pending ไม่ upload ไม่ส่งเฉพาะ text แทน

บันทึก marker ของห้องที่เคยเป็น owned ไว้เพื่อห้าม fallback หลัง reload เท่านั้น marker ไม่ให้สิทธิ์ ready/textTurn; storage ไม่พร้อมอาจเก็บ marker ไม่ได้ แต่ turn intent ต้องผ่าน durable readback จึงส่งได้

Lost ACK/reload ไม่มี auto-send/re-ID/retarget; ผู้ใช้ตรวจด้วย GET `/continuity/turns/:id` ตามคำขอเดิมเท่านั้น Historical completion ไม่ให้ ready authority สำหรับ turn ใหม่ ข้อความที่เคยเริ่ม native delivery และ stored held intent เดิมไม่ถูกเปลี่ยนเป็น owned turn อัตโนมัติ Backend ยังต้อง wire trusted owned registry/inventory และ host admission เอง; UI fixture tests ไม่ใช่ production/live certification และไม่อ้าง all-writer atomic

Working source เท่านั้น ห้าม copy `m.html` นี้ทั้งไฟล์ขึ้น dist แทน scoped production candidate; ไม่ได้ deploy ในงานรอบนี้

### Bounded host acceptance purpose — 8 พ.ย. 69

`capabilities.authorization` มาจาก host เท่านั้น: `purpose:production` ใช้ evidence gate เดิม; `purpose:bounded-acceptance` แสดง “โหมดทดสอบจำกัดขอบเขต” พร้อมห้อง/โมเดล/route/คงเหลือ/หมดอายุ (GMT+7) จาก API; actions ใช้ป้าย “สลับโมเดล”/“ส่งข้อความ” และ production ใช้ “โหมดใช้งานจริง”. Permit ID/opaque hash ใช้ guard ภายใน ไม่แสดง implementation metadata ใน product flow. Advertisement อ่านได้โดยไม่ consume ไม่ใช่ production certification และ UI ไม่ override ready/backends

Fresh switch ต้องมี exact room/action และ advertised profile ที่ unique สำหรับ agent/model; text turn ต้องตรง agent/model/route และ namespace ของ `binding.generation` เพิ่มเติม Full opaque profile hash ให้ service ตรวจ. Missing/expired/revoked/exhausted/wrong-scope/ambiguous profile ปิด POST guards; modal stamp รวม authorization/ready/backends และ local expiry ปิด confirm เก่า โดยยัง revalidate API ก่อน effects จริง

Read-only current/progress/events/exact operation/turn receipt แยกจากสิทธิ์ fresh switch/text: ห้อง managed ยังอ่านได้เมื่อ budget0 หรือ readyfalse ไม่ล้างประวัติเพียงเพราะ permit หมด. Switch0 แต่ text1 ส่ง text ได้เฉพาะ profile ที่ API อนุญาต; หมดทุก permit ยังอ่านผลเดิมได้โดยไม่ grant current delivery. ถ้า permit หมดระหว่างรอ ACK จะคง original draft ตาม guard แม้ exact receipt completed แล้ว ไม่ส่งซ้ำ

## ประวัติ

| วันที่ | ใคร | แก้อะไร |
|---|---|---|
| 23 ต.ค. 69 | ไอ้แดง (Claude Code) | สร้าง README — สรุปโครง pack ทั้งหมด, deploy, ข้อมูลใน ~/.maw, กติกา (ประวัติละเอียดอยู่ใน PLAN-maw-mobile.md) |
| 30 ต.ค. 69 | ไอ้แดง (Claude Code) | เพิ่ม pack docs (เมนูเอกสาร ISO) · ห้อง Superset "ยังไม่เปิด" + wake · autostart เหลือ shell เมื่อ agent ปิด |
| 8 พ.ย. 69 | Codex ทีม1 | เพิ่ม awaited composer gate, durable held intent และเอกสารขอบเขตที่ยังไม่เปิด production |
| 22 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | Mind Mail: ปุ่ม "📤 ส่งให้ห้อง agent ทำ" + ห้องแนะนำ (`ext/mind-route.js` ใหม่ · `ext/mind.js` · close รับ `note`) |
| 15 ธ.ค. 69 | ไอ้แดง (Claude Code) | autostart: โฟลเดอร์ที่มีประวัติ Claude ใช้ `claude --continue` อย่างเดียว ตัด `|| claude` — หลังรีบูต trust prompt ของ ~ ตอบ "No, exit" แล้วเปิดแชทใหม่ทับ ห้อง team2 ดูเหมือนข้อมูลหาย (`features/autostart.ts::claudeHasHistory`) |
| 17 ธ.ค. 69 | ไอ้แดง (Claude Code) | การ์ดคำถาม (AskUserQuestion) บนมือถือ: แถวตัวเลือกล้นจอ (grid item `min-width:auto` + hint บรรทัดเดียว → ข้อความขาด + เลื่อนข้าง) → ตรึงคอลัมน์ `minmax(0,1fr)` · ชื่อ+คำอธิบายขึ้นบรรทัดของตัวเอง ตัดบรรทัดได้ · ตรวจ headless 360px: scrollWidth 760→338 · deploy เฉพาะ `m-ext/permissions.js` |
| 17 ธ.ค. 69 | ไอ้แดง (Claude Code) | การ์ดคำถาม "กดแล้วค้าง": key ถึง Mac ใน 0.24 วิ แต่การ์ดโชว์คำถามเดิม ~4.5 วิ (re-read 350 ms ได้จอ cache เก่าของ server) → กดซ้ำตกคำถามถัดไป · แก้: `followUp()` ล็อกการ์ด "ส่งแล้ว…" + อ่านซ้ำ 0.6/1.3/2.2/3.5 วิ จนหน้าถามเปลี่ยน · server ลบ `ssScreens` หลัง pressKey/typeLiteral (มีผลหลัง restart maw) · E2E headless กับ terminal ทดสอบ: การ์ดหายใน ~2 วิ · พิมพ์ตอบเองส่งถึง |
| 17 ธ.ค. 69 | ไอ้แดง (Claude Code) | ห้อง tmux ที่เปิดจากมือถือ: จุดเทา + "ยังอ่านประวัติแชทไม่ได้" (บั๊กเก่า) — claude ที่ launchd PATH เจอ (`/opt/homebrew/bin` 2.1.220) ไม่เขียน `tmux` ใน sessions json → `tmuxChannelOfPid()` จับคู่จาก pid ของ pane/พ่อ · ชื่อห้อง `<folder> · <window>` · ปุ่ม ตั้งค่า → ระบบ → **รีสตาร์ท maw** (`POST /settings/restart-maw {confirm}` → exit ให้ launchd KeepAlive เปิดใหม่ · ลองจริงกลับมาใน 2 วิ) · สกิล `/maw-test` ที่ `~/.claude/skills/maw-test/` |
| 18 ธ.ค. 69 | ไอ้แดง (Claude Code) | error จาก API ("Can't reach the API server…") ขึ้นบนมือถือ: แถวสถานะขณะ Claude ลองใหม่ = สีแดง (`agentSpinner` → `error:true`) + ข้อความ `isApiErrorMessage` ในประวัติแชท = แถวระบบสีแดง · ห้องใหม่จาก maw ใช้ Claude รุ่นใหม่สุดที่ติดตั้ง (`newestClaude` + `/usr/bin/env PATH=` นำหน้า shim — ลองจริงได้ 2.1.281 แทน 2.1.220) · `typeWhenReady` รอต่อถึง 15 นาทีถ้ามีเมนูเริ่มต้นค้าง (หน้าอัปเดต Codex เคยกลืนคำสั่งแรก) · deploy m.html (รวม Esc = ยกเลิก ที่ยังไม่เคยขึ้น) |


## Herdr chat stability — 8 พ.ย. 69

Status/capability changes ใน session เดิมอัปเดต controls โดยไม่สร้าง chat DOM ใหม่. Cache ผูก workspace/room/agent/generation; native conversation/epoch เปลี่ยนจริงไม่ merge ข้อมูลเดิม. History transient แสดงข้อมูลที่ยืนยันล่าสุดพร้อมป้ายข้อมูลเก่า และ retry แบบอ่านอย่างเดียว. Herdr chat ไม่ใช้ generic offline API cache; latest request ป้องกันคำตอบเก่าทับใหม่ และ pagination signature รวม loaded range. Draft/ไฟล์/ตำแหน่งอ่านคงอยู่ใน same binding; missing capability ปิดทั้งปุ่มและ keyboard shortcut.

ผลทดสอบและ scoped static release ดู vault `plans/cross-provider-handoff/herdr-chat-stability-20261108/RESULT.md`. Browser fixture ไม่ใช่ native inference; ไม่เปิด cross-provider switch และไม่ restart serverจากการแก้ HTML นี้.

| วันที่ | ใคร | แก้อะไร |
|---|---|---|
| 8 พ.ย. 69 | ทีม1 | Herdr capability/transient history/cache ordering/pagination และ composer guards |
| 8 พ.ย. 69 | Codex cmdmap/p5 | เพิ่ม header switch UI, explicit facts API, scoped capability, immutable intent/lookup และ regressions โดยไม่ deploy working source |
| 8 พ.ย. 69 | Codex cmdmap/p5 | ต่อ optional owned transport/text turn/status, ปิด TUI fallback, เก็บไฟล์/draft และแก้ facts reference 1024 พร้อม browser fixtures |
| 8 พ.ย. 69 | Codex cmdmap/p5 | แก้ P1 cached room protocol identity ของ header switch; เพิ่ม actual owned inventory header/stale confirm regression และทวน acceptance fixtures โดยไม่รัน native |
| 8 พ.ย. 69 | Codex cmdmap/p5 | ต่อ bounded authorization purpose/profile/action/expiry/budget guards แยก read-only state/history และเพิ่ม actual API/composition DI browser integration |

## ปรับปรุง 9 พ.ย. 69 — CLOSE one-way

Capabilities `switchDirections` คุมปุ่มสลับ Codex→Claude; Claude→Codex disabled พร้อมข้อความ “ยังพัฒนาอยู่”. Error มี `data-continuity-error`; uncertain ไม่มี automatic resend และรักษา draft. Browser fixture ผ่าน 10 cases ตาม `/tmp/maw-close-p4-browser-final.log`; ยังไม่ deploy.

| วันที่ | ใคร | แก้อะไร |
|---|---|---|
| 9 พ.ย. 69 | Codex root | บันทึก production one-way implementation สำหรับ review ก่อนเปิดใช้ |

### Herdr incremental history — 9 พ.ย. 69

`history_indexing` เป็นสถานะเตรียมประวัติชั่วคราว: แสดงข้อความกำลังเตรียมและ poll ต่อ; แสดงประวัติเดิมได้เฉพาะ verified binding เดิมพร้อมป้ายข้อมูลเก่า ไม่ดึง cache ของ agent/session ใหม่ และไม่ล้าง draft. Backend/pagination tests และ browserผลfinalอยู่ CLOSE review packet.

| วันที่ | ใคร | แก้อะไร |
|---|---|---|
| 9 พ.ย. 69 | Codex root | รักษาประวัติ same binding ระหว่าง bounded indexing |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | หน้าตาแบบคลีน ขั้น 1: หัวจอห้องแถวเดียว (☰ · ชื่อห้อง+สถานะ · แชท/จอ · Mind Mail · ห้องใหม่) + ลิ้นชัก ☰ (ค้น · กำลังทำ/รอคุณ · ห้องทุกโปรเจกต์ · ไฟล์/Git) แทนแถบ branch/แท็บห้อง/seg/roomhead (ยังวาดแต่ซ่อน — `refreshTabs()` ใช้ `#tabs`) · สลับหน้าตาเก่าได้ (localStorage `maw-ui=classic` · ☰ บนหัวจอเก่าเพื่อกลับ) · ตัวแสดงตอน AI ทำงาน (Concocting…) คงเดิม |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | หน้าตาแบบคลีน ขั้น 2: ช่องพิมพ์เป็นการ์ดมน (ข้อความบน · + / ไมค์ / ส่ง ล่าง · placeholder "บอกงานที่ให้ <agent> ทำ") · แถวปุ่มลัด + แนบไฟล์/ถ่ายรูป ย้ายเข้าแผ่น "+" (`openPlusSheet` กดแทนปุ่มเดิมที่ซ่อนอยู่ · ปุ่มลัดกดต่อกันได้โดยแผ่นไม่ปิด) |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | หน้าตาแบบคลีน ขั้น 3: ข้อความ AI ไม่มีกรอบ (15.5px) + ปุ่มคัดลอกใต้ข้อความ (`[data-cpy]`) · ข้อความเราเป็นฟองเทา (ซ่อน "คุณ · เวลา" ยกเว้นสถานะรอส่ง/ยกเลิก/กำลังส่ง) · ขั้นตอน agent (`details.tool` · `details.tgroup`) เป็นบรรทัดบางไม่มีกรอบ · บรรทัด `.who` ที่มีตัวหมุนตอนทำงานคงไว้ |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | หน้าตาแบบคลีน 3b: ขั้นตอน agent ต่อกันหลายขั้น → 3 ขั้นล่าสุดเป็นบรรทัดของตัวเอง ขั้นเก่ากว่ายุบเป็น "ขั้นก่อนหน้า (N) ›" (`renderList` · `details.tgroup.prev`) แทน "รัน N คำสั่ง" · ลองโทนขาวดำแล้วพี่ไม่เอา ย้อนคืนสีเดิม |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ลิ้นชัก: เรียงโปรเจกต์จากเปิดใช้ล่าสุดไปเก่าสุด (จดเวลาตอนเปิดห้องใน localStorage `maw-proj-used` · ต่อเครื่อง) · ส่วน "กำลังทำ · รอคุณ" ยังอยู่บนสุด |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ปุ่มตอบเร็ว `ext/quick-reply.js` + `paintQuick()` ใน `loadSuggestion` (`#qsugg`) — Codex/ตัวอื่นมีคำแนะนำแบบ Claude (ฟรี ไม่ใช้ token) |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ลิ้นชัก: เลิกแยกห้องกำลังทำออกมาเป็นส่วน "กำลังทำ · รอคุณ" → ยกทั้งโปรเจกต์ที่มีห้องรอคุณ/กำลังทำขึ้นบนสุด (หัวโปรเจกต์มีจุดสถานะ) ห้องอยู่ในโปรเจกต์ของมันเอง · ที่เหลือเรียงตามใช้ล่าสุด |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ลิ้นชักแบบกลุ่มพับได้: แต่ละโปรเจกต์เป็นการ์ด (ชื่อหนา · "N รอคุณ · N กำลังทำ · N ห้อง" ไม่ใส่สี) · เปิดเองถ้ามีห้องรอคุณ/กำลังทำ หรือเป็นโปรเจกต์ที่อยู่ · แตะหัวเพื่อพับ/เปิด (`state.drwOpen`) · หน้าแรก/Mind เป็น 2 ปุ่มคู่ · ไฟล์/Git ของโปรเจกต์เป็นชิปแถวเดียว · ค้นจากชื่อห้อง (ตรงชื่อโปรเจกต์ = ทั้งกลุ่ม) · แก้บั๊ก grid บีบกลุ่มจนห้องหาย (`.drw-l` เป็น block) |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ลิ้นชัก: หัวโปรเจกต์ 16px หนา ขาว บนพื้นเทาเข้ม · ห้อง 13.5px สีเทาอ่อน (ห้องที่อยู่ = ขาวหนา) |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ลดขนาดตัวหนังสือ: ข้อความแชท AI/เรา 13.5px · หัวจอชื่อห้อง 14.5px (บรรทัดรอง 11px) · ลิ้นชัก หัวโปรเจกต์ 14.5px · ห้อง 12.5px |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ลดอีกขั้น: แชท 12.5px · ขั้นตอน agent 11px · หัวจอ 13.5px · ลิ้นชัก โปรเจกต์ 13.5px / ห้อง 11.5px |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | หน้าหลักแบบคลีน (แบบ A จาก mockup `share/maw-home-clean`): หัวจอแถวเดียวไม่มีกล่อง · ช่องค้นหาโปรเจค/ห้อง + ปุ่ม ＋ แทนแถบเส้นประ · ทางลัดเป็นไอคอนแถวเดียว (`appsHtml`) · "กำลังทำ" รวมห้องที่ทำ/รอตอบทุกโปรเจค · โปรเจคเป็นรายการแบนเรียงตามใช้ล่าสุด (`homeCleanHtml` · `homeListHtml`) · Plugin · MCP · Hooks ย้ายเข้าเมนู ⋯ · หน้าตาเก่ายังอยู่เมื่อ `maw-ui=classic` |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | หน้าเมนู (Herdr · สรุปงาน · PR · Mind · เอกสาร · คลังไฟล์) แบบคลีน: หัวจอ `header.phd` (← ไม่มีกล่อง · ชื่อหน้าไม่มี emoji · แมวเหลือไอคอน) ใน `renderPage` · หน้า Herdr ปุ่มสองปุ่มเรียงแถว + รายการ operation แบบ `hbox/hrow` (`ext/herdr.js`) |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | หน้า PR แบบคลีน (แบบ A · `ext/prs.js` `drawClean`): แท็บกรอง ทั้งหมด/พร้อม/ติด/อื่นๆ/draft · repo พับได้ · แถวละ PR ไม่มีปุ่ม · แตะแล้วแผ่นล่างมี AI ตรวจ / เปิด GitHub / Merge (squash·merge·rebase · ลบ branch · ยังต้องแตะสองครั้ง) · หน้า Mind แบบคลีน (แบบ B · `ext/mind.js` `mailClean`): "รอพี่" แยกบนสุด · ล่าสุดมีวงกลมอักษรผู้ส่ง/↗ ที่เราส่ง · โหมดตอบพับไว้ "เปลี่ยน ›" · ปุ่มเขียนลอย · ตัด emoji ออกใช้จุด/สีแทน · หน้าตาเก่ายังอยู่เมื่อ `maw-ui=classic` |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | แชทขอ `chat?lite=1` (ไม่ใช่ห้อง Herdr) · ขั้นตอน tool ที่ยังไม่เปิดไม่มีเนื้อหาในเครื่อง · แตะเปิดแล้วโหลดทีละขั้น (`fillLazyTool` · `toolBody`) แล้วเก็บไว้ ไม่โหลดซ้ำตอน poll · server เก่าไม่รู้จัก lite ก็ยังส่งเต็มตามเดิม |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ประหยัดเน็ต: ห้องแชท poll ขอแค่ 30 ข้อความท้าย (มีช่องว่าง/เปลี่ยนบทสนทนา → ขอ 150 ใหม่ครั้งเดียว) วัดจริงห้อง Codex 2,230 → 378 KB/นาที · เครื่องเช่า (`ext/leases.js`) ขอ server ไม่เกินทุก 5 นาที แทนทุกครั้งที่หน้าแรกวาดใหม่ · แผงแมว: แถว Mind โควตา token วันนี้ (`/mind/me` · ทุก 1 นาที) · Codex ที่ผ่าน Mind (rollout ไม่มี rate_limits) บอกว่านับในโควตา Mind แทน "—" |
| 23 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | `pwa/sw.js` ขอไฟล์แอปด้วย `cache: "no-cache"` แทน `no-store` → ยังถาม Mac ทุกครั้ง แต่ไฟล์ไม่เปลี่ยนได้ 304 (ไม่โหลด m.html ~80 KB ซ้ำ) · เมนู ⋯ มีปุ่มสลับ "หน้าตาคลีน / หน้าตาเก่า" (เดิมกลับจากแบบเก่าได้เฉพาะในห้อง) |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ห้อง/หน้าแรกที่นิ่งถามห่างขึ้น (`pollGap` · `pace`): ไม่มีอะไรเปลี่ยนและไม่แตะจอ 30 วิ → ทุก 5 วิ · 2 นาที → ทุก 10 วิ · agent ในจอนี้กำลังทำ/รอตอบ · สถานะห้องในจอนี้เปลี่ยน · แชทมีของใหม่ · แตะ/พิมพ์ · กลับมาเปิดแอป → ทุก 2.5 วิทันที · วัดห้องนิ่ง 3 นาที poll แชท 60 → 36 ครั้ง (ช่วงหลัง 2 นาทีเหลือ 1/4) |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | รวมคำขอ: GET ที่ poll (projects · system · แชท · suggestion · mode · prompt) ที่ออกภายใน 15 ms ส่งเป็น `/batch` คำขอเดียว (`batched` · `flushBatch` ใน `api()`) · แต่ละอันได้ผล/error ของตัวเอง · server ไม่มี `/batch` (404) หรือคำขอรวมล้ม → ขอแยกตามเดิม · `/batch` เป็น live-only ไม่เก็บใน offline cache (มี prompt) · ทดสอบ: ห้อง Farmlink 10 วิ จาก projects+แชท+suggestion 12 คำขอ → batch 4 คำขอ |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | เดสก์ท็อป (กว้าง ≥ 1000px · แบบคลีน): ลิ้นชักเปิดค้างเป็นแถบซ้าย 300px แบบแอป AI (`syncPinnedDrawer` · `openDrawer({pinned:true})`) · เนื้อหากว้างสุด 900px อยู่กลาง · ไฮไลต์ห้องที่เปิด · วาดใหม่ทุก poll เฉพาะเมื่อเนื้อหาเปลี่ยน (คงตำแหน่งเลื่อน) · ☰ บนจอกว้าง = พับ/กางแถบ (`maw-drw-pin`) · จอแคบยังเป็นลิ้นชักเลื่อนออกเหมือนเดิม |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | Ctrl/⌘+V ตอนเคอร์เซอร์ไม่ได้อยู่ในช่องพิมพ์: ลากเลือกข้อความในแชทไว้ → ข้อความนั้นลงช่องพิมพ์เลย · ไม่ได้เลือก → วางคลิปบอร์ด (ข้อความ/รูป) ลงช่องพิมพ์ · ไม่ทำงานตอนแผ่น/ป๊อปอัปเปิด · แถบซ้ายเดสก์ท็อป: บรรทัด Thinking (`.spin`) อยู่กลางตามเนื้อหา · แท็บ ไฟล์/Git/ห้องเก่า/Superset ขึ้นบรรทัดใหม่แทนล้น |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | แถบเลื่อน: เดสก์ท็อปพื้นที่แชทเลื่อนได้เต็มความกว้าง (แถบเลื่อนชิดขอบจอ) ข้อความอยู่คอลัมน์กลาง · แถบเลื่อนบาง 8px ไม่มีรางสีเทา ทั้งแชท แถบซ้าย และหน้าอื่น |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ⌘K แผงค้นทุกอย่าง (`openPalette`): ห้อง · โปรเจค · หน้า · คำสั่ง (/compact /clear /context /cost /model /mcp ใส่ช่องพิมพ์) · ข้อความในทุกห้อง (`/search`) แตะแล้วเปิดห้องและเลื่อนไปที่ข้อความ (`jumpToMessage` · `data-mi`) · มือถือเปิดจากเมนู ⋯ · ปุ่มลัด (`showKeys` ⌘/): ⌥↑/⌥↓ สลับห้อง · ↑ ในช่องว่าง = ข้อความล่าสุด · Esc Esc หยุด agent · ⌥C คัดลอกคำตอบล่าสุด |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | MCP เปิด/ปิด ในแผ่น Plugin · MCP · Hooks (`ext/context.js` `drawSwitches`): Claude ต่อโปรเจคของห้อง · Codex ทั้งเครื่อง · เปิดได้จากแผ่น "+" ในห้อง (ปุ่ม ⚙ MCP) และ ⌘K · `pwa/sw.js` แสดงปุ่ม ✓ อนุมัติ / ✕ ปฏิเสธ บนแจ้งเตือนขออนุญาต แล้วส่ง `/push/act` |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | `/batch` ส่ง ETag รายส่วน (`batchTags`) · ส่วนที่ได้ 304 ใช้ข้อมูลเดิมในเครื่อง |
| 24 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | แผ่น Plugin · MCP · Hooks: ปุ่ม "＋ เพิ่ม MCP" (เลือกที่เพิ่ม: Claude เฉพาะโปรเจค / ทุกโปรเจค / Codex · เลือกจากรายการที่ใช้บ่อย หรือใส่ชื่อ + https URL เอง) · ปุ่ม "ลบ" ทุกแถวที่ไม่ใช่ .mcp.json (แตะสองครั้ง) (`addForm` ใน `ext/context.js`) |
| 26 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | เธรดในโปรเจค (`ext/threads.js` · แบบ B จาก mockup `share/maw-threads-2`): ลิ้นชักมีโปรเจคละ 1 บรรทัด "# เธรด N ›" (`mawExt.threadsRow`) · หน้ารวมเธรด + สร้างเธรด · ในเธรด: โน้ต · คำสั่ง (คัดลอก · ส่งเข้าห้อง → ใส่ช่องพิมพ์ห้อง agent ที่เลือก ไม่ส่งเอง) · 🔒 รหัส (ซ่อน · ดูได้ 30 วิ · คัดลอก) · ไฟล์ (อัปโหลด ≤ 200 MB · เปิด/ดาวน์โหลด) · ปักหมุด · ลบ (แตะสองครั้ง) · ⌘K "# เธรด · โปรเจค" |
| 26 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | เธรด: ปุ่ม "เพิ่ม" ล้นออกนอกจอ (ช่องคำอธิบาย width 100% ในแถวเดียวกับปุ่ม) → `.th-addrow` · เดสก์ท็อปช่องพิมพ์อยู่กลางกว้างเท่าเนื้อหา · Enter ในช่องชื่อ/คำอธิบาย = เพิ่ม · ⌘/Ctrl+Enter ในช่องคำสั่ง |
| 26 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ลิ้นชักลำดับคงที่: โปรเจคไม่เด้งขึ้นบนเมื่อมีงาน · ห้องในโปรเจคไม่สลับตามสถานะ · พี่จัดลำดับเองด้วยปุ่ม "↕ จัดลำดับโปรเจค" (⤒ ↑ ↓ · จำใน localStorage `maw-proj-order` · `drawerOrder`) · โปรเจคใหม่ต่อท้าย · เปิด/พับของแต่ละโปรเจคตัดสินครั้งแรกที่เห็นแล้วคงไว้ (poll ไม่เปิด/พับเอง) |
| 26 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | แผงแมว: Claude ไม่มีลิมิตล่าสุด (ผ่าน Mind) → "ใช้ผ่าน Mind · นับในโควตา Mind ↓" แบบเดียวกับ Codex แทนตัวเลขเก่า |
| 26 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | แผงแมว: Codex ไม่มีลิมิต (null ทั้งก้อน) ก็ขึ้น "ใช้ผ่าน Mind · นับในโควตา Mind ↓" ด้วย (เดิมขึ้นเฉพาะกรณีมีก้อนแต่ค่าว่าง) |
| 27 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | แผงแมว `limRow`: ลิมิตของ CLI เอง (บัญชีหลัก) ก่อน · ไม่มี → ของบัญชีต้นทางจากเกตเวย์ Mind (`/mind/me` → `upstreamLimits` · ขึ้น "ผ่าน Mind") · ไม่มีทั้งคู่ → "ใช้ผ่าน Mind · นับในโควตา Mind ↓" |
| 28 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | `ext/account.js`: ป้าย "Mind / บัญชีหลัก" บนหัวห้อง แตะเพื่อสลับ (แชทเดิมคุยต่อ) · โควตา Mind ≥ 90% → แถบ "สลับทุกห้องไปบัญชีหลัก" บนหน้าแรก/ห้อง · หลังรีเซ็ต (< 50%) เสนอสลับกลับ |
| 28 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | `ext/account.js`: ป้ายบัญชีบอกโทเคนขาออกวันนี้ของห้อง ("Mind 41k") · หน้าแรกมีการ์ด "ห้องที่ใช้โทเคนมากวันนี้" 5 อันดับ + รวมที่ผ่าน Mind (% ของโควตา) · หน้ายืนยันสลับมีสวิตช์ "สลับอัตโนมัติเมื่อถึง 90%" |
| 28 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | เมนู "⚙ ตั้งค่า" ใหม่ (`ext/settings.js`) รวมหลังบ้าน: สวิตช์ปรับจูน AI (`/settings/tuning`) + ทางเข้าหน้าหลังบ้าน (คลังความรู้ · เปิดห้องอัตโนมัติ · คลังไฟล์ ซ่อนจากหน้าแรกด้วย `tile:false` · รายชื่ออยู่ใน `BACKEND`) + แผ่น Plugin · MCP · Hooks (ย้ายจากปุ่มหน้าแรก · `mawExt.openMcp`) · `ext/knowledge.js` ใหม่: หน้าคลังความรู้ฝังกราฟ `/share/knowledge-graph/` + สถิติจาก `stats.json` |
| 28 พ.ย. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง "ข้างบนแออัด" | หัวจอห้องแบบคลีน: เวลาถอยหลัง 🧳 เหลือแค่ไอคอน (แตะแมวดูเวลา) · ป้ายบัญชี "Mind 70k" (`ext/account.js`) ย้ายจากหัวจอลงแถว context (`#ext-room-top`) ให้ชื่อห้องไม่โดนตัด · หน้า "คลังความรู้" มีโหมด 3D (หมุนได้ · ป้ายชื่อโปรเจค · ปุ่มสลับ 2D/3D) จาก `~/oracle/bin/knowledge-graph.html` |
| 8 ธ.ค. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง | ตั้งค่า → หน้าจอ → **ขนาดตัวอักษร** 80–120% (`ext/settings.js`): ตัวหนังสือในหน้าเป็น px ตายตัว ~170 จุด → ย่อ/ขยายทั้งหน้าด้วย CSS `zoom` บน `<html>` · จำแยกต่อเครื่องใน localStorage `maw-text-scale` · ทดสอบ headless 390×844 ที่ 80/120% ไม่ล้นจอ · ทดสอบต้อง block service worker (มันคืน settings.js เก่าจาก cache) |
| 14 ธ.ค. 69 | ไอ้แดง (Claude Code) · พี่ Ball สั่ง "อยากได้ปุ่ม esc ของ maw เป็น ยกเลิกเหมือน claude code" | **Esc = ยกเลิกแบบ Claude Code**: ปุ่ม "■ ยกเลิก" ในแถบปุ่ม · คีย์บอร์ดกดครั้งเดียวเมื่อ agent ทำงาน/มีข้อความค้าง (ห้องว่าง = กด 2 ครั้งใน 0.9 วิ กัน Esc หลง) · กดได้ตอนช่องพิมพ์ว่าง · ข้อความค้างส่งในเครื่อง (waiting/stale) กลับมาในช่องพิมพ์พร้อมไฟล์แนบ ไม่ถูกส่งออก (`pullQueued`) · ข้อความที่ agent ได้แล้วแต่ยังไม่ตอบ กลับมาทาง draft mirror เมื่อ TUI คืนข้อความหลัง Esc (`escCancel`) · backend ไม่เปลี่ยน |
