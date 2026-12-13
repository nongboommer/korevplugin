# QoreX Plugin (Premiere Pro 2026 CEP AI Assistant)

**QoreX Plugin** — ปลั๊กอินตัวช่วยตัดต่อคลิปเกมแนว FiveM (ตีกัน ไม้พูล / ปากฉลาม / สตอรี่ปืน / Montage / Shorts) สำหรับ **Adobe Premiere Pro 2026** พร้อมระบบ GPU AI Engine (CUDA) และ UI สไตล์ Liquid Glass

## คุณสมบัติหลัก
1. **Cut (Auto-Cut Silence & Action-Keep + Highlight Detection)**
   - ใช้ **Silero VAD** แยกเสียงพูดจริงออกจากเสียงรถ/ลมไมค์/เสียงเกม
   - **Action-Keep Guardrail:** ป้องกันไม่ให้ตัดช่วง PvP ที่ผู้เล่นเงียบตั้งใจยิงปะทะ
   - **Asymmetric Padding:** เผื่อหางเสียงยาวกว่าหัวเสียง ป้องกันคำลงท้ายภาษาไทยเบาๆ ขาด
   - **Multi-Signal Highlight Fusion:** รวมคะแนนจาก *Audio Reaction* + *Transcript Keywords* + *Visual Flash / Kill-Feed ROI* แล้วปัก Marker แยกสี (Kill/ปะทะ, ฮา/กรี๊ด, บทพูดเด็ด)
2. **FX (1-Click FiveM Keyframe Presets & MOGRT)**
   - ยิง Keyframe ลง `Motion` และ Built-in Effects ทันที: *Zoom Punch, Screen Shake, Impact Flash, Speed Ramp, CRT/Glitch, Motion Blur* พร้อมสไลเดอร์ปรับความแรง
   - รองรับการเลือกไฟล์ `.mogrt` ของคุณเองเพื่อกดวางบน Timeline
3. **Beat (Pro Beat Sync & Montage Helper)**
   - วิเคราะห์แยกย่าน **Kick/808 Drop** และ **Snare** แสดงบน Waveform พร้อมตัวเลื่อน Offset (ms)
   - Snap ลง Premiere Pro Tick (`254016000000 ticks/sec`) แบบไม่เพี้ยนเฟรมสะสม และตัดคลิปตาม Beat ได้
4. **Sub (Auto Thai Subtitle & Pop-up Caption)**
   - ถอดเสียงภาษาไทยด้วย **faster-whisper** (รองรับรุ่นจูนภาษาไทย / `large-v3-turbo`) ระดับคำ (Word-level timestamps)
   - ตัดคำด้วย **PyThaiNLP** เพื่อจัดบรรทัดซับเด้งทีละ 2–4 คำไม่ฉีกพยางค์
   - แก้ศัพท์แสลง FiveM ผ่าน Custom Glossary และแยกสีตามผู้พูด (Track-based / Diarization)
   - แสดงตาราง Review พร้อมไฮไลต์คำที่ความมั่นใจ `<70%` คลิกแล้ว Playhead วาร์ปไปฟังทันที
5. **SFX (Soundboard)**
   - ชี้ไปที่โฟลเดอร์ SFX ของคุณ แยกหมวดหมู่ตาม Subfolder อัตโนมัติ มี Search, Favorites, Preview เสียงในปลั๊กอิน, ปรับ Gain/Audio Ducking และวางลง Audio Track ตรง Playhead ทันที
6. **Shorts (9:16 Smart Reframe)**
   - สร้าง Sequence แนวตั้ง `1080x1920` พร้อมโหมด AI Auto-Track ตัวละคร, เทมเพลต Split Facecam, Pinned Kill-Feed และเส้น Safe Zone TikTok/Reels/Shorts

## การติดตั้ง (Windows / Premiere Pro 2026)
1. รันสคริปต์ติดตั้งปลั๊กอินเข้า Premiere Pro:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```
2. รันสคริปต์ติดตั้ง Portable FFmpeg + Isolated GPU AI Environment (RTX 5070 CUDA 12.8):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\setup-deps.ps1
   ```
3. เปิด **Adobe Premiere Pro 2026** แล้วไปที่เมนู `Window > Extensions > QoreX Plugin`

## โครงสร้างโปรเจกต์
- `CSXS/manifest.xml` — CEP Extension manifest (`PPRO`, Node.js enabled)
- `client/` — Dark Studio UI (HTML/CSS/JS + Node.js AI client + Waveform Canvas + SFX Manager)
- `host/` — ExtendScript ES3 (`fivem_host.jsx`, `json2.jsx`) ควบคุม Premiere Pro Timeline/Keyframes/Markers/Tracks
- `ai-engine/` — Python GPU AI Pipeline (`Silero VAD`, `faster-whisper`, `Demucs`, `PyThaiNLP`, `librosa`, `OpenCV`)
- `presets/` — FiveM Slang Glossary และ FX Presets
- `tests/` — ชุดทดสอบ AI Pipeline และ ExtendScript ES3
