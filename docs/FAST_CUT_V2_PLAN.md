# Plan: Fast Cut v2 — Per-clip Speed Mode

## Goal
Add a new Fast Cut mode where each selected clip gets its own speed based on its
length, instead of one uniform %. Short punchy clips stay at 100%; long clips
get compressed. Total duration ends up at or under the target.

## User-facing changes

### UI (client/index.html, Fast Cut card)
- Add a mode selector: `Uniform (ปัจจุบัน)` / `Per-clip Smart (ใหม่)`.
- Add threshold input: "เก็บคลิปสั้นกว่า (วิ) ไว้ที่ 100%" (default 1.5).
- Add checkbox: "Speed Ramp บนคลิปที่เร่ง".
- Preview box shows per-clip speeds when in Per-clip mode.

### Host (host/fivem_host.jsx)
- Add `applyFastCutPerClip(targetSec, optionsJson)`:
  - Collect selected clips.
  - Total T. If T <= target: skip.
  - Split into keep (dur <= threshold) and compress (dur > threshold).
  - Keep clips at 1.0x. Compress group total becomes (target - keepTotal).
  - speed_i = clipDur_i / allocated_i, allocated_i = (target - keepTotal) * clipDur_i / compressTotal.
  - Cap speed between 0.1x and 100x.
  - Apply via QE setSpeed (fallback: Time Remapping Speed).
  - Optional Speed Ramp keyframes when enabled.
  - Return per-clip: { name, originalDur, speed, newDur }.
- Expose in $._QOREX.

### Client (client/js/creator-tools.js)
- Wire mode selector, threshold, ramp checkbox.
- runFastCutFit branches on mode.
- Show per-clip speed preview.

## Tests
- Host: applyFastCutPerClip exists, returns ok in mock.
- HTML/JS binding: new ids added to index.html.

## Risks
- Per-clip speed changes clip duration; ripple handling via rippleEdit option.
- Speed Ramp needs Time Remapping enabled on clip; fall back to uniform speed if unavailable.
- Mock test stays simple (assert ok + spedUpCount).

## Effort
Medium. Host ~90 lines, client ~70 lines, HTML ~20 lines.