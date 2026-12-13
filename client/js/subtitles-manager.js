/* Dedicated Subtitles Studio Controller: Timeline-Aware Thai Whisper, Quality Review & Direct Video Text Placement */
(function (global) {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };
    var fs = global.CepBridge.nodeFs;
    var path = global.CepBridge.nodePath;

    var deps = {
        setFooter: function () {},
        setProgress: function () {},
        getSeqContext: function () { return null; },
        getSourceMedia: function () { return null; },
        seekPremiere: function () {},
        switchSubTab: function () {},
        getSpeechTrack: function () { return "0"; },
        onSubtitlesUpdated: function () {},
        renderSharedGlossary: function () {}
    };

    var lastSubResult = null;
    var lastCensorResult = null;
    var cueFilter = "all"; // "all" | "low_conf" | "glossary"
    var availableMogrts = [];

    function escapeHtml(value) {
        return String(value == null ? "" : value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function normalizeSubtitleCue(cue) {
        if (!cue || typeof cue !== "object") { return null; }
        var start = Number(cue.start);
        if (!isFinite(start) || start < 0) { start = 0; }
        var end = Number(cue.end);
        if (!isFinite(end) || end <= start) { end = start + 0.14; }
        var text = String(cue.text == null ? "" : cue.text).replace(/\r?\n/g, " ").trim();
        if (!text) { return null; }
        var conf = Number(cue.confidence);
        if (!isFinite(conf)) { conf = 0.85; }
        if (conf < 0) { conf = 0; }
        if (conf > 1) { conf = 1; }
        cue.start = start;
        cue.end = end;
        cue.text = text;
        cue.confidence = conf;
        if (cue.low_confidence === undefined) { cue.low_confidence = conf < 0.7; }
        return cue;
    }

    function normalizeSubtitleCues(cues) {
        if (!Array.isArray(cues)) { return []; }
        var out = [];
        for (var i = 0; i < cues.length; i++) {
            var n = normalizeSubtitleCue(cues[i]);
            if (n) { out.push(n); }
        }
        return out;
    }

    function dedupeSubtitleCues(cues) {
        if (!Array.isArray(cues)) { return []; }
        var out = [];
        var lastText = "";
        for (var i = 0; i < cues.length; i++) {
            var c = cues[i];
            var txt = String(c && c.text ? c.text : "").trim().toLowerCase();
            if (txt && txt === lastText && out.length > 0) {
                var prev = out[out.length - 1];
                if (Math.abs((prev.end || 0) - (c.start || 0)) < 0.05) { continue; }
            }
            out.push(c);
            lastText = txt;
        }
        return out;
    }

    function fmtTime(sec) {
        var s = Math.max(0, Number(sec || 0));
        var m = Math.floor(s / 60);
        var rem = (s % 60).toFixed(2);
        return (m < 10 ? "0" : "") + m + ":" + (Number(rem) < 10 ? "0" : "") + rem;
    }

    function formatSrtTime(sec) {
        var msTotal = Math.max(0, Math.round(sec * 1000));
        var h = Math.floor(msTotal / 3600000);
        var m = Math.floor((msTotal % 3600000) / 60000);
        var s = Math.floor((msTotal % 60000) / 1000);
        var ms = msTotal % 1000;
        var pad = function (n, z) { return ("000" + n).slice(-z); };
        return pad(h, 2) + ":" + pad(m, 2) + ":" + pad(s, 2) + "," + pad(ms, 3);
    }

    function getCacheDir() {
        var root = global.CepBridge.getExtensionRoot();
        return path ? path.join(root, ".cache") : ".cache";
    }

    function ensureDir(dir) {
        if (fs && dir && !fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    function renderGlossaryTags() {
        var container = $("subGlossaryList");
        if (!container) { return; }
        var st = global.AppState.get();
        container.innerHTML = "";
        (st.customGlossary || []).forEach(function (g, idx) {
            var tag = document.createElement("span");
            tag.className = "g-tag";
            tag.innerHTML = g.wrong + " → <strong>" + g.correct + '</strong> <a href="#" style="color:#f87171;">×</a>';
            tag.querySelector("a").addEventListener("click", function (ev) {
                ev.preventDefault();
                var next = (st.customGlossary || []).slice();
                next.splice(idx, 1);
                global.AppState.update({ customGlossary: next });
                renderGlossaryTags();
                deps.renderSharedGlossary();
            });
            container.appendChild(tag);
        });
    }

    function renderCensorTags() {
        var container = $("subCensorWordTags");
        if (!container) { return; }
        var st = global.AppState.get();
        container.innerHTML = "";
        (st.customCensorWords || []).forEach(function (word, idx) {
            var tag = document.createElement("span");
            tag.className = "g-tag";
            tag.innerHTML = word + ' <a href="#" style="color:#f87171;">×</a>';
            tag.querySelector("a").addEventListener("click", function (ev) {
                ev.preventDefault();
                var next = (st.customCensorWords || []).slice();
                next.splice(idx, 1);
                global.AppState.update({ customCensorWords: next });
                renderCensorTags();
            });
            container.appendChild(tag);
        });
    }

    function refreshMogrtPresets() {
        var sel = $("selSubMogrtPreset");
        if (!sel) { return; }
        global.CepBridge.callHost("listAvailableTextMogrts", []).then(function (out) {
            availableMogrts = (out && out.templates) || [];
            var prev = sel.value || global.AppState.get().subMogrtPreset || "auto";
            sel.innerHTML = '<option value="auto">อัตโนมัติ (เลือก Caption .MOGRT ที่สวยสุดในเครื่อง)</option>';
            availableMogrts.forEach(function (tpl) {
                sel.add(new Option(tpl.name + " [" + tpl.category + "]", tpl.path));
            });
            var customP = $("txtSubCustomMogrt") ? $("txtSubCustomMogrt").value.trim() : "";
            if (customP && !availableMogrts.some(function (t) { return t.path === customP; })) {
                sel.add(new Option("Custom: " + customP.split(/[\\/]/).pop(), customP));
            }
            if (prev && sel.querySelector('option[value="' + String(prev).replace(/"/g, '\\"') + '"]')) {
                sel.value = prev;
            }
        }).catch(function () {});
    }

    function updateCueButtons() {
        var cues = (lastSubResult && lastSubResult.cues) || [];
        var hasCues = cues.length > 0;
        $("btnSubPlaceTextClips").disabled = !hasCues;
        $("btnSubImportSrt").disabled = !hasCues;
        $("btnSubExportSrt").disabled = !hasCues;
        $("btnSubCensorScan").disabled = !hasCues;
        if (hasCues) {
            $("btnSubPlaceTextClips").textContent = "🎬 2. ใส่ Text ลงวิดีโอ (" + cues.length + " ช่วง)";
            $("btnSubImportSrt").textContent = "📄 นำเข้า Caption Track (.SRT · " + cues.length + " บรรทัด)";
        } else {
            $("btnSubPlaceTextClips").textContent = "🎬 2. ใส่ Text ลงแทร็กวิดีโอ (Pop-up Text Layer)";
            $("btnSubImportSrt").textContent = "📄 นำเข้า Caption Track (.SRT) เข้า Premiere";
        }
    }

    function renderCueReview() {
        var list = $("subTabReviewList");
        if (!list) { return; }
        list.innerHTML = "";
        var cues = (lastSubResult && lastSubResult.cues) || [];
        var lowCnt = cues.filter(function (c) { return c.low_confidence; }).length;
        var glsCnt = cues.filter(function (c) { return c.glossary_fixed; }).length;
        if ($("subTabStatsText")) {
            $("subTabStatsText").textContent = cues.length + " บรรทัด · เตือน " + lowCnt + " · แก้ศัพท์ " + glsCnt;
        }
        updateCueButtons();

        if (!lastSubResult) {
            list.innerHTML = '<div class="empty-state">กด "1. สแกนคำพูดจากวิดีโอ" แล้วตรวจ/แก้ไขข้อความที่นี่ก่อนวางลง Timeline</div>';
            return;
        }
        if (cues.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่พบเสียงพูดในคลิป — ลองเช็ก Audio Track (A1/A2/All Mix) หรือปิด Silero VAD Gating</div>';
            return;
        }

        var visible = cues.filter(function (c) {
            if (cueFilter === "low_conf") { return Boolean(c.low_confidence); }
            if (cueFilter === "glossary") { return Boolean(c.glossary_fixed); }
            return true;
        });
        if (visible.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่มีข้อความในตัวกรองนี้ (คำทั้งหมดผ่านเกณฑ์แล้ว ✓)</div>';
            return;
        }

        visible.forEach(function (cue) {
            var row = document.createElement("div");
            row.className = "review-row" + (cue.low_confidence ? " low-conf" : "");
            var confPct = Math.round((cue.confidence || 0.85) * 100);
            row.innerHTML =
                '<span class="spk-dot" style="background:' + (cue.color || "#38bdf8") + '" title="' + (cue.speaker_label || "") + '"></span>' +
                '<span class="time-link">' + fmtTime(cue.start) + '</span>' +
                '<input class="sub-edit-input" type="text" value="' + escapeHtml(cue.text || "") + '" />' +
                '<span class="conf-pill ' + (cue.low_confidence ? "warn" : "") + '">' + confPct + '%</span>' +
                '<button type="button" class="btn-xs btn-neg" title="ลบบรรทัดนี้">×</button>';

            var input = row.querySelector("input");
            input.addEventListener("input", function () { cue.text = input.value; });
            input.addEventListener("click", function (ev) {
                ev.stopPropagation();
                deps.seekPremiere(cue.start);
            });
            row.querySelector(".btn-neg").addEventListener("click", function (ev) {
                ev.stopPropagation();
                var idx = lastSubResult.cues.indexOf(cue);
                if (idx >= 0) {
                    lastSubResult.cues.splice(idx, 1);
                    renderCueReview();
                    deps.onSubtitlesUpdated(lastSubResult);
                }
            });
            row.addEventListener("click", function () { deps.seekPremiere(cue.start); });
            list.appendChild(row);
        });
    }

    function runSpeechScan() {
        var st = global.AppState.get();
        var scope = $("selSubScope") ? $("selSubScope").value : "all_timeline_clips";
        var glossaryProfile = $("selSubGlossaryProfile") ? $("selSubGlossaryProfile").value : "general";
        var modelName = $("selSubModel") ? $("selSubModel").value : "Systran/faster-whisper-large-v3-turbo";
        var language = $("selSubLanguage") ? $("selSubLanguage").value : "th";
        var maxWords = Number($("rngSubMaxWords") ? $("rngSubMaxWords").value : 4);
        var maxChars = Number($("rngSubMaxChars") ? $("rngSubMaxChars").value : 24);
        var speakers = $("chkSubSpeakerSt") && $("chkSubSpeakerSt").checked ? 2 : 1;
        var vadGate = $("chkSubVadGateSt") ? $("chkSubVadGateSt").checked : true;
        var isolateVocals = $("chkSubIsolateSt") ? $("chkSubIsolateSt").checked : false;
        var customGlossary = global.AiClient.writeCustomGlossaryFile(st.customGlossary || []);
        var cacheDir = getCacheDir();
        ensureDir(cacheDir);
        var outSrt = path ? path.join(cacheDir, "qorex_subtitles_studio.srt") : "qorex_subtitles_studio.srt";

        if (scope === "full_source") {
            var src = deps.getSourceMedia();
            if (!src) {
                deps.setFooter("กรุณาเลือกคลิปใน Timeline หรือไฟล์วิดีโอก่อนสแกนคำพูดครับ", true);
                return;
            }
            var args = [
                "--input", src.path,
                "--track", deps.getSpeechTrack(),
                "--model", modelName,
                "--language", language,
                "--max-words", String(maxWords),
                "--max-chars", String(maxChars),
                "--speakers", String(speakers),
                "--glossary-profile", glossaryProfile,
                "--out-srt", outSrt
            ];
            if (customGlossary) { args.push("--glossary", customGlossary); }
            if (isolateVocals) { args.push("--isolate-vocals"); }
            if (!vadGate) { args.push("--no-vad-gate"); }

            deps.setProgress(true, 8, "กำลังโหลดโมเดล Whisper & PyThaiNLP ตรวจคำพูด...");
            global.AiClient.runCommand("transcribe", args, function (pct, _st, msg) {
                deps.setProgress(true, pct, msg);
            }).then(function (res) {
                deps.setProgress(false);
                var off = src.clipSeqStart - src.clipMediaIn;
                var d = res.data;
                if (off !== 0 && d.cues) {
                    d.cues.forEach(function (c) {
                        c.start = Math.max(0, Number((c.start + off).toFixed(3)));
                        c.end = Math.max(c.start + 0.14, Number((c.end + off).toFixed(3)));
                    });
                }
                finishScanResult(d, res.cached);
            }).catch(onScanError);
            return;
        }

        // Timeline-aware scan: respects trimmed clip ranges and multi-cut sequences accurately
        var trackVal = Number(deps.getSpeechTrack() || 0);
        global.CepBridge.callHost("getAudioClipsForSubtitles", [{ trackIndex: trackVal }]).then(function (hostData) {
            var chosenClips = [];
            if (scope === "selected_clip") {
                chosenClips = (hostData.selectedClips && hostData.selectedClips.length) ? hostData.selectedClips : [];
                if (chosenClips.length === 0 && hostData.clips && hostData.clips.length) {
                    var ph = Number(hostData.playheadSeconds || 0);
                    chosenClips = hostData.clips.filter(function (cl) { return ph >= cl.start && ph <= cl.end; });
                    if (chosenClips.length === 0) { chosenClips = [hostData.clips[0]]; }
                }
            } else {
                chosenClips = (hostData.clips && hostData.clips.length) ? hostData.clips : (hostData.selectedClips || []);
            }
            if (chosenClips.length === 0) {
                var fallbackSrc = deps.getSourceMedia();
                if (!fallbackSrc) {
                    throw new Error("ไม่พบคลิปเสียง/วิดีโอบนแทร็กที่เลือก (ตรวจสอบ Speech Track ด้านบน)");
                }
                chosenClips = [{
                    name: fallbackSrc.path.split(/[\\/]/).pop(),
                    mediaPath: fallbackSrc.path,
                    inPoint: fallbackSrc.clipMediaIn || 0,
                    start: fallbackSrc.clipSeqStart || 0,
                    trackIndex: trackVal >= 0 ? trackVal : 0
                }];
            }

            var cfgPath = path ? path.join(cacheDir, "tl_sub_cfg.json") : "tl_sub_cfg.json";
            if (fs) {
                fs.writeFileSync(cfgPath, JSON.stringify({
                    clips: chosenClips,
                    model: modelName,
                    language: language,
                    track: trackVal >= 0 ? trackVal : 0,
                    max_words: maxWords,
                    max_chars: maxChars,
                    speakers: speakers,
                    glossary: customGlossary || null,
                    glossary_profile: glossaryProfile,
                    out_srt: outSrt,
                    vad_pre_gate: vadGate,
                    isolate_vocals: isolateVocals
                }), "utf8");
            }
            deps.setProgress(true, 8, "กำลังสแกนคำพูดแม่นยำสูงตามช่วงคลิปจริง (" + chosenClips.length + " ท่อน)...");
            return global.AiClient.runCommand("transcribe-timeline", ["--config-json", cfgPath], function (pct, _st, msg) {
                deps.setProgress(true, pct, msg);
            });
        }).then(function (res) {
            deps.setProgress(false);
            finishScanResult(res.data, res.cached);
        }).catch(onScanError);
    }

    function finishScanResult(data, fromCache) {
        data = data || {};
        if (!Array.isArray(data.cues)) { data.cues = []; }
        data.cues = normalizeSubtitleCues(data.cues);
        data.cues = dedupeSubtitleCues(data.cues);
        lastSubResult = data;
        renderCueReview();
        deps.onSubtitlesUpdated(data);
        var cnt = Number(data.cue_count || (data.cues ? data.cues.length : 0));
        var low = Number(data.low_confidence_count || 0);
        var cacheNote = fromCache ? " (จากแคช)" : "";
        if (cnt > 0) {
            deps.setFooter("สแกนคำพูดสำเร็จ" + cacheNote + " — " + cnt + " บรรทัด (ตรวจคำไม่มั่นใจ " + low + " จุด)");
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "success",
                    title: "ถอดเสียงสำเร็จ " + cnt + " บรรทัด" + cacheNote,
                    message: low > 0 ? ("มี " + low + " บรรทัดที่ควรตรวจเช็ก (กดตัวกรอง '⚠ ไม่มั่นใจ') ก่อนวางลงวิดีโอ") : "ความแม่นยำสูงทุกบรรทัด พร้อมใส่ลงวิดีโอเลย!"
                });
            }
        } else {
            deps.setFooter("ไม่พบเสียงพูดที่ชัดเจนในคลิป", true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "warn",
                    title: "ไม่พบเสียงพูดในคลิป (0 บรรทัด)",
                    message: "ลองเปลี่ยน Speech Track (เช่น A1/A2/All Mix) หรือปิด Silero VAD Gate เพื่อทดสอบ"
                });
            }
        }
    }

    function errorMessage(err) {
        if (!err) { return "เกิดข้อผิดพลาดที่ไม่ทราบสาเหตุ"; }
        if (typeof err === "string") { return err; }
        if (err.message) { return String(err.message); }
        try { return JSON.stringify(err); } catch (e) { return String(err); }
    }

    function onScanError(err) {
        var msg = errorMessage(err);
        deps.setProgress(false);
        deps.setFooter(msg, true);
        if (global.GlassUI && global.GlassUI.showToast) {
            global.GlassUI.showToast({ type: "error", title: "สแกนคำพูดไม่สำเร็จ", message: msg });
        }
    }

    function writeEditedSrtFile(targetPath) {
        var cues = (lastSubResult && lastSubResult.cues) || [];
        var lines = [];
        var srtIndex = 1;
        cues.forEach(function (c) {
            var nc = normalizeSubtitleCue(c);
            if (!nc || !nc.text) { return; }
            var text = nc.text;
            var start = nc.start;
            var end = nc.end;
            lines.push(String(srtIndex));
            srtIndex += 1;
            lines.push(formatSrtTime(start) + " --> " + formatSrtTime(end));
            lines.push(text);
            lines.push("");
        });
        if (fs && path) {
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.writeFileSync(targetPath, lines.join("\n"), "utf8");
        }
        return targetPath;
    }

    function placeTextOverlaysOnVideo() {
        var cues = normalizeSubtitleCues((lastSubResult && lastSubResult.cues) || []);
        if (cues.length === 0) { return; }
        if (lastSubResult) { lastSubResult.cues = cues; }
        var customPath = $("txtSubCustomMogrt") ? $("txtSubCustomMogrt").value.trim() : "";
        var selPath = $("selSubMogrtPreset") ? $("selSubMogrtPreset").value : "auto";
        var chosenPath = customPath || selPath || "auto";
        var vTrack = Number($("selSubVideoTrack") ? $("selSubVideoTrack").value : 1);
        var posOffY = Number($("selSubPosY") ? $("selSubPosY").value : 0);
        var scalePct = Number($("rngSubTextScale") ? $("rngSubTextScale").value : 100);
        var popAnim = $("chkSubPopAnim") ? $("chkSubPopAnim").checked : true;

        global.CepBridge.callHost("createPopupCaptionMogrts", [
            cues,
            chosenPath,
            vTrack,
            { posOffsetY: posOffY, scalePct: scalePct, popAnimation: popAnim }
        ]).then(function (out) {
            var tplLabel = out.templateName ? (" [" + out.templateName + "]") : "";
            var msg = "ใส่ Text ลงแทร็ก " + (out.track || ("V" + (vTrack + 1))) + tplLabel + " สำเร็จ " + out.placed + " ช่วง!";
            deps.setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "success", title: "ใส่ Text ลงวิดีโอเรียบร้อย!", message: msg });
            }
        }).catch(function (err) {
            deps.setFooter(err.message, true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "error", title: "ใส่ Text ลงวิดีโอไม่สำเร็จ", message: err.message });
            }
        });
    }

    function importSrtToTimeline() {
        var cues = (lastSubResult && lastSubResult.cues) || [];
        if (cues.length === 0) { return; }
        var cacheDir = getCacheDir();
        var srtPath = (lastSubResult && lastSubResult.srt_path) || (path ? path.join(cacheDir, "qorex_subtitles_studio.srt") : "qorex_subtitles_studio.srt");
        writeEditedSrtFile(srtPath);
        global.CepBridge.callHost("importSrtCaptions", [srtPath, true]).then(function (out) {
            var msg = out.captionTrackCreated
                ? "นำเข้า SRT และสร้าง Caption Track เรียบร้อย!"
                : "นำเข้าไฟล์ SRT เข้า Project Bin (QoreX_Captions) แล้ว — ลากวางเป็น Caption Track ได้เลย";
            deps.setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "success", title: "นำเข้า .SRT สำเร็จ", message: msg });
            }
        }).catch(function (err) { deps.setFooter(err.message, true); });
    }

    function exportSrtDialog() {
        var cues = (lastSubResult && lastSubResult.cues) || [];
        if (cues.length === 0) { return; }
        var fallbackSrt = path ? path.join(getCacheDir(), "exported_subtitles.srt") : "exported_subtitles.srt";
        writeEditedSrtFile(fallbackSrt);
        deps.setFooter("บันทึกไฟล์ .SRT ล่าสุดไว้ที่: " + fallbackSrt);
        if (global.GlassUI && global.GlassUI.showToast) {
            global.GlassUI.showToast({ type: "info", title: "Export .SRT สำเร็จ", message: fallbackSrt });
        }
    }

    function runSubCensorScan() {
        var cues = (lastSubResult && lastSubResult.cues) || [];
        if (cues.length === 0) { return; }
        var cacheDir = getCacheDir();
        ensureDir(cacheDir);
        var cuesJsonPath = path ? path.join(cacheDir, "sub_censor_cues.json") : "sub_censor_cues.json";
        var customPath = path ? path.join(cacheDir, "sub_censor_custom.json") : "sub_censor_custom.json";
        var beepOut = path ? path.join(cacheDir, "sub_censor_beep.wav") : "sub_censor_beep.wav";
        var st = global.AppState.get();
        if (fs) {
            fs.writeFileSync(cuesJsonPath, JSON.stringify(cues), "utf8");
            fs.writeFileSync(customPath, JSON.stringify(st.customCensorWords || []), "utf8");
        }
        global.AiClient.runCommand("censor-scan", ["--cues-json", cuesJsonPath, "--custom-words-json", customPath, "--beep-out", beepOut]).then(function (res) {
            lastCensorResult = (res && res.data) ? res.data : { hits: [], censor_count: 0 };
            renderSubCensorList();
            deps.setFooter("พบคำต้องเซ็นเซอร์ทั้งหมด " + (lastCensorResult.censor_count || 0) + " จุด");
        }).catch(function (err) { deps.setFooter(errorMessage(err), true); });
    }

    function renderSubCensorList() {
        var list = $("subCensorList");
        if (!list) { return; }
        var hits = (lastCensorResult && lastCensorResult.hits) || [];
        var enabled = hits.filter(function (h) { return h._enabled !== false; });
        $("btnSubCensorApply").textContent = "วางเสียง Beep + Mute (" + enabled.length + ")";
        $("btnSubCensorApply").disabled = enabled.length === 0;
        list.innerHTML = "";
        if (hits.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่พบคำต้องเซ็นเซอร์ในข้อความซับ</div>';
            return;
        }
        hits.forEach(function (h) {
            h._enabled = h._enabled !== false;
            var row = document.createElement("div");
            row.className = "review-row low-conf";
            row.innerHTML =
                '<input type="checkbox" ' + (h._enabled ? "checked" : "") + ' />' +
                '<span class="time-link">' + fmtTime(h.start) + '</span>' +
                '<span><strong>' + (h.matched_words || []).join(", ") + '</strong> — ' + h.context_text + '</span>';
            row.querySelector("input").addEventListener("click", function (ev) {
                ev.stopPropagation();
                h._enabled = ev.target.checked;
                renderSubCensorList();
            });
            row.addEventListener("click", function () { deps.seekPremiere(h.start); });
            list.appendChild(row);
        });
    }

    function init(initDeps) {
        deps = Object.assign(deps, initDeps || {});
        var st = global.AppState.get();

        if ($("selSubScope")) { $("selSubScope").value = st.subScope || "all_timeline_clips"; }
        if ($("selSubModel")) { $("selSubModel").value = st.whisperModel || "Systran/faster-whisper-large-v3-turbo"; }
        if ($("selSubLanguage")) { $("selSubLanguage").value = st.subLanguage || "th"; }
        if ($("selSubGlossaryProfile")) { $("selSubGlossaryProfile").value = st.subGlossaryProfile || "general"; }
        if ($("rngSubMaxWords")) { $("rngSubMaxWords").value = st.maxWordsPerCue || 4; $("lblSubMaxWords").textContent = $("rngSubMaxWords").value; }
        if ($("rngSubMaxChars")) { $("rngSubMaxChars").value = st.subMaxChars || 24; $("lblSubMaxChars").textContent = $("rngSubMaxChars").value; }
        if ($("chkSubVadGateSt")) { $("chkSubVadGateSt").checked = st.subVadGate !== false; }
        if ($("chkSubIsolateSt")) { $("chkSubIsolateSt").checked = Boolean(st.isolateVocals); }
        if ($("chkSubSpeakerSt")) { $("chkSubSpeakerSt").checked = st.speakerColoring !== false; }
        if ($("selSubVideoTrack")) { $("selSubVideoTrack").value = String(st.subVideoTrack !== undefined ? st.subVideoTrack : 1); }
        if ($("selSubPosY")) { $("selSubPosY").value = String(st.subPosOffsetY || "0"); }
        if ($("rngSubTextScale")) { $("rngSubTextScale").value = st.subTextScale || 100; $("lblSubTextScale").textContent = $("rngSubTextScale").value; }
        if ($("chkSubPopAnim")) { $("chkSubPopAnim").checked = st.subPopAnim !== false; }
        if ($("txtSubCustomMogrt")) { $("txtSubCustomMogrt").value = st.customMogrtPath || ""; }

        renderGlossaryTags();
        renderCensorTags();
        renderCueReview();
        refreshMogrtPresets();

        $("selSubScope").addEventListener("change", function () { global.AppState.update({ subScope: $("selSubScope").value }); });
        $("selSubModel").addEventListener("change", function () { global.AppState.update({ whisperModel: $("selSubModel").value }); });
        $("selSubLanguage").addEventListener("change", function () { global.AppState.update({ subLanguage: $("selSubLanguage").value }); });
        $("selSubGlossaryProfile").addEventListener("change", function () { global.AppState.update({ subGlossaryProfile: $("selSubGlossaryProfile").value }); });
        $("rngSubMaxWords").addEventListener("input", function () { $("lblSubMaxWords").textContent = $("rngSubMaxWords").value; global.AppState.update({ maxWordsPerCue: Number($("rngSubMaxWords").value) }); });
        $("rngSubMaxChars").addEventListener("input", function () { $("lblSubMaxChars").textContent = $("rngSubMaxChars").value; global.AppState.update({ subMaxChars: Number($("rngSubMaxChars").value) }); });
        $("chkSubVadGateSt").addEventListener("change", function () { global.AppState.update({ subVadGate: $("chkSubVadGateSt").checked }); });
        $("chkSubIsolateSt").addEventListener("change", function () { global.AppState.update({ isolateVocals: $("chkSubIsolateSt").checked }); });
        $("chkSubSpeakerSt").addEventListener("change", function () { global.AppState.update({ speakerColoring: $("chkSubSpeakerSt").checked }); });

        // Note UI uses clean ID aliases below for checkboxes in Subtitles tab
        $("btnSubGlossAdd").addEventListener("click", function () {
            var wrong = $("txtSubGlossWrong").value.trim();
            var correct = $("txtSubGlossRight").value.trim();
            if (!wrong || !correct) { return; }
            var cur = global.AppState.get().customGlossary || [];
            global.AppState.update({ customGlossary: cur.concat([{ wrong: wrong, correct: correct }]) });
            $("txtSubGlossWrong").value = "";
            $("txtSubGlossRight").value = "";
            renderGlossaryTags();
            deps.renderSharedGlossary();
        });

        $("btnSubCensorWordAdd").addEventListener("click", function () {
            var w = $("txtSubCensorWord").value.trim();
            if (!w) { return; }
            var cur = global.AppState.get().customCensorWords || [];
            if (cur.indexOf(w) < 0) {
                global.AppState.update({ customCensorWords: cur.concat([w]) });
                renderCensorTags();
            }
            $("txtSubCensorWord").value = "";
        });

        $("btnSubRunScan").addEventListener("click", runSpeechScan);
        $("subFilterPills").addEventListener("click", function (ev) {
            var btn = ev.target && ev.target.closest("[data-sub-filter]");
            if (!btn) { return; }
            cueFilter = btn.getAttribute("data-sub-filter");
            $("subFilterPills").querySelectorAll(".pill").forEach(function (p) {
                p.classList.toggle("active", p === btn);
            });
            renderCueReview();
        });

        $("btnSubGoPlaceTab").addEventListener("click", function () { deps.switchSubTab("subtitles", "sub-place"); });
        $("btnSubRefreshMogrts").addEventListener("click", refreshMogrtPresets);
        $("selSubMogrtPreset").addEventListener("change", function () { global.AppState.update({ subMogrtPreset: $("selSubMogrtPreset").value }); });
        $("btnSubBrowseMogrt").addEventListener("click", function () {
            global.CepBridge.openDialog({ title: "เลือกไฟล์เทมเพลต Text (.mogrt)", fileTypes: ["mogrt"] }).then(function (p) {
                if (p) {
                    $("txtSubCustomMogrt").value = p;
                    global.AppState.update({ customMogrtPath: p });
                    refreshMogrtPresets();
                }
            });
        });
        $("selSubVideoTrack").addEventListener("change", function () { global.AppState.update({ subVideoTrack: Number($("selSubVideoTrack").value) }); });
        $("selSubPosY").addEventListener("change", function () { global.AppState.update({ subPosOffsetY: $("selSubPosY").value }); });
        $("rngSubTextScale").addEventListener("input", function () { $("lblSubTextScale").textContent = $("rngSubTextScale").value; global.AppState.update({ subTextScale: Number($("rngSubTextScale").value) }); });
        $("chkSubPopAnim").addEventListener("change", function () { global.AppState.update({ subPopAnim: $("chkSubPopAnim").checked }); });

        $("btnSubPlaceTextClips").addEventListener("click", placeTextOverlaysOnVideo);
        $("btnSubImportSrt").addEventListener("click", importSrtToTimeline);
        $("btnSubExportSrt").addEventListener("click", exportSrtDialog);
        $("btnSubCensorScan").addEventListener("click", runSubCensorScan);
        $("btnSubCensorApply").addEventListener("click", function () {
            if (!lastCensorResult || !lastCensorResult.hits) { return; }
            var evs = lastCensorResult.hits.filter(function (h) { return h._enabled !== false; }).map(function (h) {
                return { start: Math.max(0, h.start), end: Math.max(0.2, h.end) };
            });
            if (evs.length === 0) { return; }
            var dlgTrack = Number(deps.getSpeechTrack() >= 0 ? deps.getSpeechTrack() : 0);
            global.CepBridge.callHost("applyCensorBeeps", [evs, lastCensorResult.beep_wav_path, 2, dlgTrack]).then(function (out) {
                deps.setFooter("วางเสียง Beep + Mute สำเร็จ " + out.beepCount + " จุด ลง " + out.track);
            }).catch(function (err) { deps.setFooter(err.message, true); });
        });
    }

    global.SubtitlesManager = {
        init: init,
        setExternalCues: function (subData) {
            if (!subData) { return; }
            if (!Array.isArray(subData.cues)) { subData.cues = []; }
            subData.cues = normalizeSubtitleCues(subData.cues);
            lastSubResult = subData;
            renderCueReview();
        },
        getLastResult: function () { return lastSubResult; },
        refreshMogrts: refreshMogrtPresets
    };
}(window));
