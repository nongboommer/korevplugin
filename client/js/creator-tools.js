/* Creator Automation: Beat-Sync Auto-Montage, 1-Click Short Factory & Auto Titles/Chapters/Memes */
(function (global) {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };
    var fs = global.CepBridge.nodeFs;
    var path = global.CepBridge.nodePath;

    var deps = {
        setFooter: function () {},
        setProgress: function () {},
        getSourceMedia: function () { return null; },
        getSeqContext: function () { return null; },
        getSubCues: function () { return null; },
        getHighlights: function () { return null; },
        getBeatResult: function () { return null; },
        getCombatMode: function () { return "all"; },
        getSpeechTrack: function () { return "0"; }
    };

    var lastMemeHits = [];

    function fmtTime(sec) {
        var s = Math.max(0, Number(sec || 0));
        var m = Math.floor(s / 60);
        var rem = (s % 60).toFixed(1);
        return (m < 10 ? "0" : "") + m + ":" + (Number(rem) < 10 ? "0" : "") + rem;
    }

    function escapeHtml(s) {
        return String(s || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function collectAvailableHighlights() {
        var killItems = (global.KillScanner && global.KillScanner.getEnabledHighlights)
            ? global.KillScanner.getEnabledHighlights()
            : [];
        if (killItems && killItems.length > 0) {
            return { sourceLabel: "Kill Scanner (" + killItems.length + " ช็อต)", items: killItems, kind: "kill" };
        }
        var src = deps.getSourceMedia();
        var hlRes = deps.getHighlights();
        var aiItems = ((hlRes && hlRes.highlights) || []).filter(function (h) { return h._enabled !== false; });
        if (aiItems.length > 0 && src && src.path) {
            var mapped = aiItems.map(function (h) {
                return {
                    media_path: src.path,
                    media_in: Math.max(0, Number(h.start || 0)),
                    media_out: Math.max(Number(h.start || 0) + 2.5, Number(h.end || 0)),
                    trigger_media_times: [Number(h.peak_time || h.start || 0)],
                    kill_count: 1,
                    peak_score: Number(h.score || 75),
                    label: h.label || "Highlight"
                };
            });
            return { sourceLabel: "AI Highlight (" + mapped.length + " ช็อต)", items: mapped, kind: "ai" };
        }
        return { sourceLabel: "ยังไม่มีไฮไลท์ (สแกนแท็บ Cut/Kill ก่อน)", items: [], kind: "none" };
    }

    function refreshSourceLists() {
        var avail = collectAvailableHighlights();
        var sumEl = $("montageSourceSummary");
        if (sumEl) {
            var musicSel = (global.MusicManager && global.MusicManager.getSelectedTrack) ? global.MusicManager.getSelectedTrack() : null;
            var songName = (musicSel && musicSel.item) ? (" · เพลง: " + musicSel.item.title) : "";
            sumEl.textContent = avail.sourceLabel + songName;
        }
    }

    /* ---------------- 1. BEAT-SYNC AUTO-MONTAGE BUILDER ---------------- */
    function runBeatSyncMontage() {
        var avail = collectAvailableHighlights();
        if (avail.items.length === 0) {
            deps.setFooter("ยังไม่มีคลิปไฮไลท์ — กรุณาสแกน Kill (🎯) หรือ Highlight (✂) ก่อนสร้าง Montage", true);
            return;
        }
        var musicSel = (global.MusicManager && global.MusicManager.getSelectedTrack) ? global.MusicManager.getSelectedTrack() : null;
        var beatRes = deps.getBeatResult();
        var src = deps.getSourceMedia();
        var musicPath = (musicSel && musicSel.filePath) ? musicSel.filePath : (src ? src.path : "");

        if (!beatRes && !musicPath) {
            deps.setFooter("กรุณาวิเคราะห์ Beat หรือเลือกเพลงจากหมวด Music ก่อนครับ", true);
            return;
        }
        if (!fs || !path) { return; }

        var cacheDir = path.join(global.CepBridge.getExtensionRoot(), ".cache");
        fs.mkdirSync(cacheDir, { recursive: true });
        var cfgPath = path.join(cacheDir, "montage_plan_cfg.json");
        var ctx = deps.getSeqContext();
        var fps = (ctx && ctx.fps) ? ctx.fps : 60;

        fs.writeFileSync(cfgPath, JSON.stringify({
            highlights: avail.items,
            beats_data: beatRes || null,
            music_path: musicPath,
            mode: $("selMontageMode").value || "drops_and_kicks",
            beats_per_clip: Number($("selMontageBeatsPerClip").value || 4),
            intro_buildup_sec: 2.8,
            fps: fps
        }), "utf8");

        deps.setProgress(true, 20, "กำลังคำนวณจุดตัด Kill ให้ชน Beat / Drop เพลงพอดี...");
        global.AiClient.runCommand("montage-plan", ["--config-json", cfgPath]).then(function (res) {
            var plan = res.data;
            var fxChoice = $("selMontageFx").value;
            var prfpsetId = $("selKillPrfpset") ? $("selKillPrfpset").value : "";
            var fetchPreset = (fxChoice === "use_kill_prfpset" && prfpsetId && global.PrfpsetBrowser)
                ? global.PrfpsetBrowser.getDetailById(prfpsetId)
                : Promise.resolve(null);

            return fetchPreset.then(function (presetDetail) {
                var fxType = fxChoice === "use_kill_prfpset" ? ($("selKillAutoFx") ? $("selKillAutoFx").value || "zoom_punch" : "zoom_punch") : fxChoice;
                deps.setProgress(true, 78, "กำลังประกอบ Sequence Beat-Sync Montage ใน Premiere...");
                return global.CepBridge.callHost("buildBeatSyncMontage", [
                    plan,
                    {
                        autoFx: fxType,
                        autoPrfpset: presetDetail,
                        musicPath: musicPath,
                        musicTrackIndex: 1,
                        gainDb: -6,
                        duckUnderSpeech: false
                    }
                ]);
            });
        }).then(function (out) {
            deps.setProgress(false);
            deps.setFooter(
                "สร้าง Beat-Sync Montage '" + out.sequenceName + "' สำเร็จ (" + out.builtCount + " คลิป | FX " + out.fxApplied + " จุด" +
                (out.musicPlaced ? " + เพลงตรง Drop" : "") + ")"
            );
        }).catch(function (err) {
            deps.setProgress(false);
            deps.setFooter(err.message, true);
        });
    }

    /* ---------------- 2. AUTO-TITLE, CHAPTERS & MEME CALLOUT ---------------- */
    function renderMemeReview(src) {
        var list = $("memeReviewList");
        if (!list) { return; }
        list.innerHTML = "";

        if (!lastMemeHits || lastMemeHits.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่พบคำฮา / Callout — ลองถอดซับไทยหรือสแกน Highlight ด้านบนก่อนครับ</div>';
            $("btnApplyMemeFxBatch").disabled = true;
            return;
        }

        $("btnApplyMemeFxBatch").disabled = false;
        lastMemeHits.forEach(function (mm) {
            mm._enabled = mm._enabled !== false;
            var offset = src ? (src.clipSeqStart - src.clipMediaIn) : 0;
            var seqT = Math.max(0, Number(mm.time || 0) + offset);

            var row = document.createElement("div");
            row.className = "review-row";
            row.style.borderLeftColor = mm.category === "kill_brag" ? "#787878" : (mm.category === "panic_laugh" ? "#b8b8b8" : "#9c9c9c");
            row.innerHTML =
                '<input type="checkbox" ' + (mm._enabled ? "checked" : "") + ' />' +
                '<span class="time-link">' + fmtTime(seqT) + '</span>' +
                '<input class="sub-edit-input" type="text" value="' + escapeHtml(mm.callout_text) + '" />' +
                '<span class="conf-pill">' + escapeHtml(mm.fx_type) + '</span>';

            var chk = row.querySelector('input[type="checkbox"]');
            chk.addEventListener("click", function (ev) {
                ev.stopPropagation();
                mm._enabled = chk.checked;
            });
            var inp = row.querySelector(".sub-edit-input");
            inp.addEventListener("input", function () {
                mm.callout_text = inp.value;
            });
            inp.addEventListener("click", function (ev) {
                ev.stopPropagation();
            });
            row.addEventListener("click", function () {
                global.CepBridge.callHost("seekPlayhead", [seqT]).catch(function () {});
            });
            list.appendChild(row);
        });
    }

    function runGenerateCreatorMeta() {
        var subRes = deps.getSubCues();
        var hlRes = deps.getHighlights();
        var cues = (subRes && subRes.cues) ? subRes.cues : null;
        var hls = (hlRes && hlRes.highlights) ? hlRes.highlights : null;
        if (!cues && !hls) {
            deps.setFooter("กรุณาถอดซับไทย หรือสแกน Highlight ก่อนสร้าง Title / Chapters ครับ", true);
            return;
        }
        if (!fs || !path) { return; }

        var cacheDir = path.join(global.CepBridge.getExtensionRoot(), ".cache");
        fs.mkdirSync(cacheDir, { recursive: true });
        var args = ["--combat-mode", deps.getCombatMode() || "all"];

        if (cues) {
            var cuesPath = path.join(cacheDir, "creator_cues_tmp.json");
            fs.writeFileSync(cuesPath, JSON.stringify(cues), "utf8");
            args.push("--cues-json", cuesPath);
        }
        if (hls) {
            var hlPath = path.join(cacheDir, "creator_hls_tmp.json");
            fs.writeFileSync(hlPath, JSON.stringify(hls), "utf8");
            args.push("--highlights-json", hlPath);
        }
        var ctx = deps.getSeqContext();
        if (ctx && ctx.sequenceName) {
            args.push("--title-hint", ctx.sequenceName);
        }

        global.AiClient.runCommand("creator-meta", args).then(function (res) {
            var data = res.data || {};
            lastMemeHits = data.memes || [];
            renderMemeReview(deps.getSourceMedia());
            $("txtCreatorBundle").value = data.bundle_text || "";
            $("btnCopyCreatorMeta").disabled = !data.bundle_text;
            deps.setFooter("สร้าง Title, Chapters (" + (data.chapters ? data.chapters.length : 0) + " ช่วง) และ Meme (" + lastMemeHits.length + " จุด) สำเร็จ");
        }).catch(function (err) {
            deps.setFooter(err.message, true);
        });
    }

    function applyMemeBatch() {
        var enabled = (lastMemeHits || []).filter(function (m) { return m._enabled !== false; });
        if (enabled.length === 0) { return; }
        var src = deps.getSourceMedia();
        var offset = src ? (src.clipSeqStart - src.clipMediaIn) : 0;

        var events = enabled.map(function (m) {
            return {
                time: Math.max(0, Number(m.time || 0) + offset),
                fx_type: m.fx_type || "zoom_punch",
                callout_text: m.callout_text || m.label || "Hype",
                label: m.label || "Meme",
                full_text: m.full_text || ""
            };
        });

        var mogrtPath = $("txtMogrtPath") ? $("txtMogrtPath").value.trim() : "";
        var mogrtTrack = $("numMogrtTrack") ? Number($("numMogrtTrack").value || 1) : 1;

        global.CepBridge.callHost("applyFxBatchAtTimes", [
            events,
            {
                mogrtPath: mogrtPath,
                mogrtTrack: mogrtTrack
            }
        ]).then(function (out) {
            deps.setFooter(
                "ใส่ Meme FX + Marker สำเร็จ " + out.fxApplied + " จุด" +
                (out.mogrtPlaced > 0 ? (" + Pop-up MOGRT " + out.mogrtPlaced + " คำ") : "")
            );
        }).catch(function (err) {
            deps.setFooter(err.message, true);
        });
    }

    function copyCreatorBundle() {
        var ta = $("txtCreatorBundle");
        if (!ta || !ta.value) { return; }
        var text = ta.value;
        var done = function () {
            deps.setFooter("คัดลอก YouTube Titles, Chapters และ Hashtags แล้ว!");
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(function () {
                ta.select();
                document.execCommand("copy");
                done();
            });
        } else {
            ta.select();
            document.execCommand("copy");
            done();
        }
    }

    /* ---------------- 3. FAST CUT (SMART FIT SPEED < 00:00:30) ---------------- */
    var lastFastCutSel = null;

    function fmtClock(sec) {
        var s = Math.max(0, Number(sec || 0));
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        var rem = (s % 60).toFixed(2);
        var pad2 = function (n) { return (n < 10 ? "0" : "") + n; };
        var remStr = (Number(rem) < 10 ? "0" : "") + rem;
        return pad2(h) + ":" + pad2(m) + ":" + remStr;
    }

    function updateFastCutPreview() {
        var box = $("fastCutSummaryBox");
        var spdInput = $("txtFastCutPreviewSpeed");
        var target = Math.max(0.5, Number($("numFastCutTargetSec") ? $("numFastCutTargetSec").value : 29) || 29);
        var mode = $("selFastCutMode") ? $("selFastCutMode").value : "uniform";
        var keepUnder = Number($("numFastCutKeepUnder") ? $("numFastCutKeepUnder").value : 1.5) || 1.5;

        if (!lastFastCutSel || !lastFastCutSel.clipCount) {
            if (spdInput) { spdInput.value = "— %"; }
            if (box) {
                box.innerHTML = 'ยังไม่พบคลิปที่ถูกเลือก — คลิกเลือกคลิปใน Timeline แล้วกด <strong>↻ เช็กคลิปที่เลือก</strong> หรือกดปุ่ม Fast Cut ได้เลย';
            }
            return;
        }

        var total = Number(lastFastCutSel.totalDuration || 0);
        if (total <= target) {
            if (spdInput) { spdInput.value = "100% (สั้นกว่าเป้าแล้ว)"; }
            if (box) {
                box.innerHTML =
                    'เลือกอยู่ <strong>' + lastFastCutSel.clipCount + ' คลิป</strong> · ความยาวรวม <strong>' + fmtClock(total) + '</strong> ' +
                    '<span style="color:#bdbdbd;">(ต่ำกว่า ' + fmtClock(target) + ' อยู่แล้ว ไม่ต้องเร่ง)</span>';
            }
            return;
        }

        if (mode === "perclip") {
            // Per-clip: keep short clips at 100%, compress the rest
            var clips = lastFastCutSel.clips || [];
            var keepTotal = 0;
            var compressTotal = 0;
            var compressCount = 0;
            for (var i = 0; i < clips.length; i++) {
                var d = Number(clips[i].duration || 0);
                if (d <= keepUnder) { keepTotal += d; }
                else { compressTotal += d; compressCount++; }
            }
            if (compressCount === 0) {
                compressTotal = total;
                keepTotal = 0;
                compressCount = clips.length;
            }
            var budget = target - keepTotal;
            if (budget < 0.1) { budget = 0.1; }
            var lines = [];
            var spdSummary = [];
            for (var j = 0; j < clips.length; j++) {
                var cd = Number(clips[j].duration || 0);
                var sp;
                if (cd <= keepUnder && compressCount < clips.length) {
                    sp = 100;
                } else {
                    var alloc = budget * (cd / compressTotal);
                    if (alloc < 0.05) { alloc = 0.05; }
                    sp = cd / alloc * 100;
                    if (sp < 10) { sp = 10; }
                    if (sp > 10000) { sp = 10000; }
                }
                spdSummary.push(Math.round(sp * 10) / 10 + "%");
                lines.push('<div style="font-size:11px;">' + (clips[j].name || ("Clip " + (j + 1))) + ': ' + fmtClock(cd) + ' → ' + (Math.round(sp * 10) / 10) + '%</div>');
            }
            if (spdInput) { spdInput.value = spdSummary.join(", "); }
            if (box) {
                box.innerHTML =
                    'เลือกอยู่ <strong>' + lastFastCutSel.clipCount + ' คลิป</strong> · ความยาวเดิม <strong>' + fmtClock(total) + '</strong> ' +
                    '→ Per-clip จบที่ <strong style="color:#bebebe;">' + fmtClock(target) + '</strong>' +
                    '<div style="margin-top:6px;">' + lines.join("") + '</div>';
            }
            return;
        }

        var mult = total / target;
        var pct = (mult * 100).toFixed(1);
        if (spdInput) { spdInput.value = pct + "% (" + mult.toFixed(2) + "x)"; }
        if (box) {
            box.innerHTML =
                'เลือกอยู่ <strong>' + lastFastCutSel.clipCount + ' คลิป</strong> · ความยาวเดิม <strong>' + fmtClock(total) + '</strong> ' +
                '→ เร่ง <strong>' + pct + '%</strong> จบที่ <strong style="color:#bebebe;">' + fmtClock(target) + '</strong>';
        }
    }

    function refreshFastCutSelection(silent) {
        return global.CepBridge.callHost("getSelectedClipsInfo", []).then(function (info) {
            lastFastCutSel = info;
            updateFastCutPreview();
            if (!silent) {
                deps.setFooter(info.clipCount > 0
                    ? ("เลือกอยู่ " + info.clipCount + " คลิป (รวม " + fmtClock(info.totalDuration) + ")")
                    : "ยังไม่ได้คลิกเลือกคลิปใน Timeline");
            }
            return info;
        }).catch(function (err) {
            if (!silent) { deps.setFooter(err.message, true); }
        });
    }

    var lastFastCutUndoClips = null;

    /* ---------------- FAST CUT UNDO HISTORY ---------------- */
    var FAST_CUT_UNDO_LOG_MAX = 8;
    var FAST_CUT_UNDO_LOG_KEY = "korev_fastcut_undo_log";
    var fastCutUndoLog = [];
    var fastCutUndoLogLoaded = false;

    function fastCutUndoStorage() {
        try { return global.localStorage || null; } catch (e) { return null; }
    }

    function loadFastCutUndoLog() {
        if (fastCutUndoLogLoaded) { return; }
        fastCutUndoLogLoaded = true;
        var store = fastCutUndoStorage();
        if (!store) { return; }
        var raw = null;
        try { raw = store.getItem(FAST_CUT_UNDO_LOG_KEY); } catch (e) { return; }
        if (!raw) { return; }
        var saved = null;
        try { saved = JSON.parse(raw); } catch (e) { return; }
        if (!saved || !saved.length) { return; }
        var kept = [];
        for (var i = 0; i < saved.length && kept.length < FAST_CUT_UNDO_LOG_MAX; i++) {
            var item = saved[i];
            if (!item || !item.clips || !item.clips.length) { continue; }
            kept.push({
                day: (typeof item.day === "string") ? item.day : "",
                time: (typeof item.time === "string") ? item.time : "",
                mode: (typeof item.mode === "string") ? item.mode : "perclip",
                report: (typeof item.report === "string") ? item.report : "",
                clips: item.clips,
                undone: item.undone === true
            });
        }
        fastCutUndoLog = kept;
    }

    function saveFastCutUndoLog() {
        var store = fastCutUndoStorage();
        if (!store) { return; }
        try { store.setItem(FAST_CUT_UNDO_LOG_KEY, JSON.stringify(fastCutUndoLog)); } catch (e) {}
    }

    function escFcText(s) {
        return String(s === undefined || s === null ? "" : s)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
    }

    function fastCutDayStamp() {
        var d = new Date();
        var pad2 = function (n) { return (n < 10 ? "0" : "") + n; };
        return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    }

    function fastCutClockStamp() {
        var d = new Date();
        var pad2 = function (n) { return (n < 10 ? "0" : "") + n; };
        return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
    }

    function canUndoFastCutEntry(entry) {
        return !!(entry && entry.clips && entry.clips.length && !entry.undone);
    }

    function renderFastCutUndoLog() {
        loadFastCutUndoLog();
        var list = $("fastCutUndoLogList");
        if (!list) { return; }
        if (fastCutUndoLog.length === 0) {
            list.innerHTML = '<li class="muted">ยังไม่มีประวัติ Fast Cut</li>';
            return;
        }
        var rows = [];
        for (var i = 0; i < fastCutUndoLog.length; i++) {
            var entry = fastCutUndoLog[i];
            var undoBtn = canUndoFastCutEntry(entry)
                ? ' <button type="button" class="btn-xs btn-glass" data-fcundo="' + i + '">↩ ย้อนกลับ</button>'
                : (entry.undone ? ' <span class="muted">ย้อนกลับแล้ว</span>' : "");
            var label = entry.time || "";
            if (entry.day && entry.day !== fastCutDayStamp()) { label = entry.day + " " + label; }
            rows.push('<li><strong>' + escFcText(label) + '</strong> · ' + escFcText(entry.report || "Fast Cut") + undoBtn + '</li>');
        }
        list.innerHTML = rows.join("");
    }

    function recordFastCutUndo(out, mode) {
        if (!out || !out.undoClips || !out.undoClips.length) { return; }
        loadFastCutUndoLog();
        var entry = {
            day: fastCutDayStamp(),
            time: fastCutClockStamp(),
            mode: mode || "perclip",
            report: (out.mode === "per_clip")
                ? ("Fast Cut Per-clip " + out.spedUpCount + " คลิป (" + (out.originalDuration || 0) + "s → " + (out.estimatedDuration || 0) + "s)")
                : ("Fast Cut " + out.spedUpCount + " คลิป @ " + (out.speedPct || 100) + "%"),
            clips: out.undoClips,
            undone: false
        };
        fastCutUndoLog.unshift(entry);
        if (fastCutUndoLog.length > FAST_CUT_UNDO_LOG_MAX) { fastCutUndoLog.length = FAST_CUT_UNDO_LOG_MAX; }
        saveFastCutUndoLog();
        renderFastCutUndoLog();
        return entry;
    }

    function undoFastCutEntry(index) {
        loadFastCutUndoLog();
        var entry = fastCutUndoLog[index];
        if (!entry || !entry.clips || !entry.clips.length) { return; }
        var clips = entry.clips;
        global.CepBridge.callHost("restoreFastCutSpeeds", [{ clips: clips }]).then(function (out) {
            entry.undone = true;
            saveFastCutUndoLog();
            renderFastCutUndoLog();
            var msg = "ย้อน Fast Cut แล้ว " + out.restoredCount + " คลิป";
            deps.setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "success", title: "↩ ย้อนกลับ Fast Cut แล้ว", message: msg });
            }
            return refreshFastCutSelection(true);
        }).catch(function (err) {
            deps.setFooter(err.message, true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "error", title: "ย้อนกลับ Fast Cut ไม่สำเร็จ", message: err.message });
            }
        });
    }

    function clearFastCutUndoLog() {
        fastCutUndoLog = [];
        fastCutUndoLogLoaded = true;
        saveFastCutUndoLog();
        renderFastCutUndoLog();
    }

    function findFastCutUndoEntryIndex(clips) {
        loadFastCutUndoLog();
        for (var i = 0; i < fastCutUndoLog.length; i++) {
            if (fastCutUndoLog[i].clips === clips) { return i; }
        }
        // Fall back to matching by length + first clip name
        for (var j = 0; j < fastCutUndoLog.length; j++) {
            var e = fastCutUndoLog[j];
            if (e.clips && e.clips.length === (clips ? clips.length : 0) &&
                (!e.clips.length || !clips.length || e.clips[0].name === clips[0].name)) {
                return j;
            }
        }
        return -1;
    }

    function undoFastCut() {
        if (!lastFastCutUndoClips || !lastFastCutUndoClips.length) { return; }
        var clips = lastFastCutUndoClips;
        lastFastCutUndoClips = null;
        // Prefer the persisted entry path so it gets marked undone (no double restore).
        var idx = findFastCutUndoEntryIndex(clips);
        if (idx >= 0) {
            undoFastCutEntry(idx);
            return;
        }
        // Fallback: no persisted entry; restore directly.
        global.CepBridge.callHost("restoreFastCutSpeeds", [{ clips: clips }]).then(function (out) {
            var msg = "ย้อน Fast Cut แล้ว " + out.restoredCount + " คลิป";
            deps.setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "success", title: "↩ ย้อนกลับ Fast Cut แล้ว", message: msg });
            }
            return refreshFastCutSelection(true);
        }).catch(function (err) {
            deps.setFooter(err.message, true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "error", title: "ย้อนกลับ Fast Cut ไม่สำเร็จ", message: err.message });
            }
        });
    }

    function runFastCutFit() {
        if (!lastFastCutUndoClips || !lastFastCutUndoClips.length) {
            return;
        }
        var clips = lastFastCutUndoClips;
        lastFastCutUndoClips = null;
        global.CepBridge.callHost("restoreFastCutSpeeds", [{ clips: clips }]).then(function (out) {
            var msg = "ย้อน Fast Cut แล้ว " + out.restoredCount + " คลิป";
            deps.setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "success", title: "↩ ย้อนกลับ Fast Cut แล้ว", message: msg });
            }
            return refreshFastCutSelection(true);
        }).catch(function (err) {
            deps.setFooter(err.message, true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "error", title: "ย้อนกลับ Fast Cut ไม่สำเร็จ", message: err.message });
            }
        });
    }

    function runFastCutFit() {
        var target = Math.max(0.5, Number($("numFastCutTargetSec") ? $("numFastCutTargetSec").value : 29) || 29);
        var ripple = $("chkFastCutRipple") ? $("chkFastCutRipple").checked : true;
        var mode = $("selFastCutMode") ? $("selFastCutMode").value : "uniform";
        var keepUnder = Number($("numFastCutKeepUnder") ? $("numFastCutKeepUnder").value : 1.5) || 1.5;
        var speedRamp = $("chkFastCutSpeedRamp") ? $("chkFastCutSpeedRamp").checked : false;
        var btn = $("btnApplyFastCut");
        if (btn) { btn.disabled = true; }

        var hostFn = (mode === "perclip") ? "applyFastCutPerClip" : "applyFastCutFitDuration";
        var opts = { rippleCloseGaps: ripple, forceStretch: false };
        if (mode === "perclip") {
            opts.keepUnderSec = keepUnder;
            opts.speedRamp = speedRamp;
        }

        global.CepBridge.callHost(hostFn, [
            target,
            opts
        ]).then(function (out) {
            if (out.skipped) {
                lastFastCutUndoClips = null;
                var skipMsg = "คลิปที่เลือกยาว " + fmtClock(out.originalDuration) + " (ต่ำกว่า " + fmtClock(target) + " อยู่แล้ว)";
                deps.setFooter(skipMsg);
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({ type: "info", title: "ไม่ต้องเร่งความเร็ว", message: skipMsg });
                }
            } else {
                lastFastCutUndoClips = (out.undoClips && out.undoClips.length) ? out.undoClips : null;
                recordFastCutUndo(out, mode);
                var okMsg;
                if (out.mode === "per_clip" && out.perClip) {
                    var speeds = out.perClip.map(function (pc) { return pc.name + " " + pc.speedPct + "%"; }).join(", ");
                    okMsg = "Fast Cut (Per-clip) " + out.spedUpCount + " คลิป (" + fmtClock(out.originalDuration) + " → " + fmtClock(out.estimatedDuration) + ") " + speeds;
                } else {
                    okMsg = "Fast Cut สำเร็จ " + out.spedUpCount + " คลิป (" + fmtClock(out.originalDuration) + " → " + fmtClock(out.estimatedDuration) + " @ " + out.speedPct + "%)";
                }
                deps.setFooter(okMsg);
                if (global.GlassUI && global.GlassUI.showToast) {
                    var toastOpts = { type: "success", title: "⚡ Fast Cut สำเร็จ!", message: okMsg };
                    if (lastFastCutUndoClips && lastFastCutUndoClips.length) {
                        toastOpts.actions = [{ label: "↩ ย้อนกลับ", onClick: undoFastCut }];
                    }
                    global.GlassUI.showToast(toastOpts);
                }
            }
            return refreshFastCutSelection(true);
        }).catch(function (err) {
            deps.setFooter(err.message, true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "error", title: "Fast Cut ไม่สำเร็จ", message: err.message });
            }
        }).then(function () {
            if (btn) { btn.disabled = false; }
        });
    }

    function init(initDeps) {
        deps = Object.assign(deps, initDeps || {});
        if ($("btnBuildBeatMontage")) { $("btnBuildBeatMontage").addEventListener("click", runBeatSyncMontage); }
        if ($("btnGenerateCreatorMeta")) { $("btnGenerateCreatorMeta").addEventListener("click", runGenerateCreatorMeta); }
        if ($("btnApplyMemeFxBatch")) { $("btnApplyMemeFxBatch").addEventListener("click", applyMemeBatch); }
        if ($("btnCopyCreatorMeta")) { $("btnCopyCreatorMeta").addEventListener("click", copyCreatorBundle); }

        if ($("btnFastCutRefresh")) {
            $("btnFastCutRefresh").addEventListener("click", function () { refreshFastCutSelection(false); });
        }
        if ($("btnApplyFastCut")) {
            $("btnApplyFastCut").addEventListener("click", runFastCutFit);
        }
        if ($("btnClearFastCutUndoLog")) {
            $("btnClearFastCutUndoLog").addEventListener("click", function () {
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({
                        type: "warn",
                        title: "ล้างประวัติ Fast Cut?",
                        message: "ต้องการล้างประวัติ Fast Cut ทั้งหมด?",
                        actions: [
                            { label: "ล้าง", variant: "btn-neg", onClick: clearFastCutUndoLog },
                            { label: "ยกเลิก" }
                        ]
                    });
                } else {
                    clearFastCutUndoLog();
                }
            });
        }
        if ($("fastCutUndoLogList")) {
            $("fastCutUndoLogList").addEventListener("click", function (ev) {
                var target = ev && ev.target;
                var btn = target && target.closest ? target.closest("[data-fcundo]") : null;
                if (!btn) { return; }
                undoFastCutEntry(parseInt(btn.getAttribute("data-fcundo"), 10));
            });
        }
        renderFastCutUndoLog();
        if ($("numFastCutTargetSec")) {
            $("numFastCutTargetSec").addEventListener("input", updateFastCutPreview);
        }
        if ($("selFastCutMode")) {
            $("selFastCutMode").addEventListener("change", updateFastCutPreview);
        }
        if ($("numFastCutKeepUnder")) {
            $("numFastCutKeepUnder").addEventListener("input", updateFastCutPreview);
        }
        if ($("fastCutPresetPills")) {
            $("fastCutPresetPills").addEventListener("click", function (ev) {
                var p = ev.target && ev.target.closest("[data-fc-sec]");
                if (!p) { return; }
                var sec = p.getAttribute("data-fc-sec");
                if ($("numFastCutTargetSec")) { $("numFastCutTargetSec").value = sec; }
                $("fastCutPresetPills").querySelectorAll(".pill").forEach(function (el) {
                    el.classList.toggle("active", el === p);
                });
                updateFastCutPreview();
            });
        }
        refreshSourceLists();
    }

    global.CreatorTools = {
        init: init,
        refreshSourceLists: refreshSourceLists,
        refreshFastCutSelection: refreshFastCutSelection,
        runFastCutFit: runFastCutFit
    };
}(window));
