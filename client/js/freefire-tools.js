/* Free Fire Workspace Controller: Headshot Scanner, Velocity FX, FF Cut/Sub Glossary & 9:16 Reframe */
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
        refreshContext: function () {},
        getSpeechTrack: function () { return "0"; },
        getWhisperModel: function () { return "Systran/faster-whisper-large-v3-turbo"; },
        getCustomMogrtPath: function () { return ""; }
    };

    var FF_ROI_PRESETS = {
        ff_banner: { box: { x: 0.40, y: 0.66, w: 0.20, h: 0.16 }, roiStr: "0.40,0.66,0.20,0.16", label: "แบนเนอร์ Kill กลางล่าง (Free Fire)" },
        ff_killfeed: { box: { x: 0.70, y: 0.04, w: 0.28, h: 0.18 }, roiStr: "0.70,0.04,0.28,0.18", label: "Kill-Feed มุมขวาบน" },
        ff_crosshair: { box: { x: 0.42, y: 0.36, w: 0.16, h: 0.20 }, roiStr: "0.42,0.36,0.16,0.20", label: "กลางจอ (ตัวเลขแดง/หัวแตก)" }
    };

    var cropper = null;
    var lastFfScanResult = null;
    var lastFfVadResult = null;
    var lastFfHlResult = null;

    function fmtTime(sec) {
        var s = Math.max(0, Number(sec || 0));
        var m = Math.floor(s / 60);
        var rem = (s % 60).toFixed(2);
        return (m < 10 ? "0" : "") + m + ":" + (Number(rem) < 10 ? "0" : "") + rem;
    }

    function getFfGlossaryPath() {
        var root = global.CepBridge.getExtensionRoot();
        return path ? path.join(root, "presets", "freefire_glossary.json") : "presets/freefire_glossary.json";
    }

    function getCacheDir() {
        var root = global.CepBridge.getExtensionRoot();
        return path ? path.join(root, ".cache") : ".cache";
    }

    function ensureCacheDir() {
        var d = getCacheDir();
        if (fs && d && !fs.existsSync(d)) {
            fs.mkdirSync(d, { recursive: true });
        }
        return d;
    }

    function updateStrictHint() {
        var val = Number($("rngFfStrict").value || 70);
        $("lblFfStrict").textContent = val + "%";
        global.AppState.update({ ffStrictness: val });
    }

    function renderTemplateGallery() {
        var gallery = $("ffTemplateGallery");
        if (!gallery) { return; }
        var templates = global.AppState.get().ffTemplates || [];
        gallery.innerHTML = "";

        if (templates.length === 0) {
            gallery.innerHTML = '<span class="muted">ยังไม่มีไอคอนฟีฟาย — ดึงภาพตอนหัวแตกแล้วครอบ หรือเพิ่มจาก PNG</span>';
            return;
        }
        templates.forEach(function (tpl, idx) {
            var card = document.createElement("div");
            card.className = "tpl-thumb" + (tpl.enabled ? " active" : "");
            var imgSrc = tpl.previewDataUrl || ("file:///" + String(tpl.path).replace(/\\/g, "/"));
            card.innerHTML =
                '<input type="checkbox" class="tpl-chk" ' + (tpl.enabled ? "checked" : "") + ' />' +
                '<button class="tpl-del" title="ลบไอคอน">×</button>' +
                '<img src="' + imgSrc + '" alt="' + tpl.name + '" />';
            card.querySelector(".tpl-chk").addEventListener("change", function (ev) {
                var list = (global.AppState.get().ffTemplates || []).slice();
                list[idx] = Object.assign({}, list[idx], { enabled: ev.target.checked });
                global.AppState.update({ ffTemplates: list });
                renderTemplateGallery();
            });
            card.querySelector(".tpl-del").addEventListener("click", function () {
                var list = (global.AppState.get().ffTemplates || []).slice();
                list.splice(idx, 1);
                global.AppState.update({ ffTemplates: list });
                renderTemplateGallery();
            });
            gallery.appendChild(card);
        });
    }

    function syncVideoTracks(seqCtx) {
        var container = $("ffTrackChecks");
        if (!container) { return; }
        var tracks = (seqCtx && seqCtx.videoTracks && seqCtx.videoTracks.length)
            ? seqCtx.videoTracks
            : [{ index: 0, name: "V1" }, { index: 1, name: "V2" }];
        var prevChecked = {};
        container.querySelectorAll("input[type=checkbox]").forEach(function (c) {
            prevChecked[c.value] = c.checked;
        });
        container.innerHTML = "";
        tracks.forEach(function (tr, i) {
            var lbl = document.createElement("label");
            lbl.className = "track-pill";
            var checked = prevChecked.hasOwnProperty(String(tr.index)) ? prevChecked[String(tr.index)] : (i < 2);
            lbl.innerHTML = '<input type="checkbox" value="' + tr.index + '" ' + (checked ? "checked" : "") + ' /><span>V' + (tr.index + 1) + '</span>';
            container.appendChild(lbl);
        });

        if ($("ffSeqStatusInfo") && seqCtx) {
            var hzText = seqCtx.audioClockInvalid
                ? '<span style="color:#b8b8b8;">⚠ Audio Clock ผิดปกติ</span>'
                : ((seqCtx.audioSampleRateHz || 48000) + " Hz");
            $("ffSeqStatusInfo").innerHTML =
                "<span>Sequence: <strong>" + (seqCtx.sequenceName || "—") + "</strong></span>" +
                "<span>" + (seqCtx.width || 0) + "×" + (seqCtx.height || 0) + " @ " + Math.round(seqCtx.fps || 60) + "fps · " + hzText + "</span>";
        }
    }

    function testCurrentFrame() {
        var framePath = cropper ? cropper.getFramePath() : "";
        if (!framePath || (fs && !fs.existsSync(framePath))) {
            deps.setFooter("ยังไม่มีภาพเฟรม — กดดึงภาพจาก Premiere ก่อนทดสอบครับ", true);
            return;
        }
        var st = global.AppState.get();
        var enabled = (st.ffTemplates || []).filter(function (t) { return t.enabled; });
        if (enabled.length === 0) {
            deps.setFooter("กรุณาครอบหรือเพิ่มไอคอน Free Fire อย่างน้อย 1 รูปก่อนทดสอบครับ", true);
            return;
        }
        var cacheDir = ensureCacheDir();
        var cfgPath = path ? path.join(cacheDir, "ff_test_cfg.json") : "ff_test_cfg.json";
        if (fs) {
            fs.writeFileSync(cfgPath, JSON.stringify({
                templates: enabled,
                negatives: st.ffNegativeTemplates || [],
                region_lock: $("chkFfRegionLock").checked
            }), "utf8");
        }
        global.AiClient.runCommand("test-symbol", ["--frame", framePath, "--config-json", cfgPath]).then(function (res) {
            var data = res.data;
            if (cropper) { cropper.setMatchBox(data.best_box_norm || null); }
            var pill = $("ffTestBadge");
            pill.classList.remove("hidden");
            pill.textContent = "Match: " + data.best_score_pct + "%";
            pill.className = "chip " + (data.best_score_pct >= Number($("rngFfStrict").value) ? "chip-ai" : "chip-warn");
            deps.setFooter("ทดสอบ Free Fire เฟรมปัจจุบัน: " + data.best_score_pct + "%");
        }).catch(function (err) {
            deps.setFooter(err.message, true);
        });
    }

    function runFfSymbolScan() {
        var st = global.AppState.get();
        var enabled = (st.ffTemplates || []).filter(function (t) { return t.enabled; });
        if (enabled.length === 0) {
            deps.setFooter("กรุณาครอบหรือเพิ่มไอคอนหัวแตก / Knock ฟีฟายอย่างน้อย 1 รูปก่อนสแกนครับ", true);
            return;
        }
        var checkedTracks = [];
        $("ffTrackChecks").querySelectorAll("input:checked").forEach(function (chk) {
            checkedTracks.push(Number(chk.value));
        });
        if (checkedTracks.length === 0) {
            deps.setFooter("กรุณาเลือกแทร็กวิดีโออย่างน้อย 1 แทร็ก", true);
            return;
        }

        global.CepBridge.callHost("getVideoClipsForTracks", [checkedTracks]).then(function (data) {
            var clips = data.clips || [];
            if (clips.length === 0) {
                var ctx = deps.getSeqContext();
                if (ctx && ctx.primaryClip && ctx.primaryClip.mediaPath) { clips = [ctx.primaryClip]; }
            }
            if (clips.length === 0) {
                throw new Error("ไม่พบคลิปวิดีโอในแทร็กที่เลือก (" + checkedTracks.map(function (i) { return "V" + (i + 1); }).join(", ") + ")");
            }
            var speedMode = $("selFfScanSpeed") ? $("selFfScanSpeed").value : "balanced";
            var coarseFps = speedMode === "eco" ? 2.0 : (speedMode === "fine" ? 5.0 : 3.0);
            var cfgPath = path ? path.join(ensureCacheDir(), "ff_scan_cfg.json") : "ff_scan_cfg.json";
            if (fs) {
                fs.writeFileSync(cfgPath, JSON.stringify({
                    clips: clips,
                    templates: enabled,
                    negatives: st.ffNegativeTemplates || [],
                    strictness: Number($("rngFfStrict").value),
                    pre_sec: Number($("numFfPre").value || 1.5),
                    post_sec: Number($("numFfPost").value || 0.3),
                    merge_gap_sec: Number($("numFfMerge").value || 3.0),
                    region_lock: $("chkFfRegionLock").checked,
                    audio_boost: $("chkFfAudioBoost").checked,
                    coarse_fps: coarseFps
                }), "utf8");
            }
            deps.setProgress(true, 6, "กำลังสแกนหาช็อตหัวแตก Free Fire (NVDEC + ROI " + coarseFps + " fps)...");
            return global.AiClient.runCommand("scan-symbols", ["--config-json", cfgPath], function (pct, _st, msg) {
                deps.setProgress(true, pct, msg);
            });
        }).then(function (res) {
            deps.setProgress(false);
            lastFfScanResult = res.data;
            renderFfScanResults();
            var cnt = Number(res.data.highlight_count || 0);
            var strictVal = Number(res.data.strictness_pct || $("rngFfStrict").value || 70);
            var maxSeen = Number(res.data.max_score_seen || 0);
            var maxTime = Number(res.data.max_score_time || 0);
            var note = res.cached ? " (จากแคช)" : (res.data.decoder_backend && res.data.decoder_backend.indexOf("cuda") >= 0 ? " (NVDEC)" : "");

            if (cnt > 0) {
                deps.setFooter("สแกน Free Fire เสร็จสิ้น" + note + " — พบ " + cnt + " ช็อตหัวแตก");
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({
                        type: "success",
                        title: "พบ " + cnt + " ช็อตหัวแตก Free Fire!" + note,
                        message: "พร้อมสร้างคลิปลง Timeline หรือกดลง Velocity FX ในแท็บถัดไป"
                    });
                }
            } else {
                deps.setFooter("ไม่พบช็อตหัวแตกที่ถึง " + strictVal + "% (สูงสุด: " + maxSeen + "%)", true);
                if (global.GlassUI && global.GlassUI.showToast) {
                    var sug = Math.max(35, Math.min(strictVal - 5, Math.floor(maxSeen - 4)));
                    var canRetry = maxSeen >= 38 && sug < strictVal;
                    global.GlassUI.showToast({
                        type: "warn",
                        title: "สแกน Free Fire พบ 0 ช็อต",
                        message: "ใกล้เคียงสุด " + maxSeen + "% ที่ " + fmtTime(maxTime) + " (เกณฑ์ " + strictVal + "%)",
                        actionLabel: canRetry ? ("ลดเป็น " + sug + "% & สแกนซ้ำ") : undefined,
                        onAction: function () {
                            if (canRetry) {
                                $("rngFfStrict").value = sug;
                                updateStrictHint();
                                runFfSymbolScan();
                            }
                        }
                    });
                }
            }
        }).catch(function (err) {
            deps.setProgress(false);
            deps.setFooter(err.message, true);
        });
    }

    function renderFfScanResults() {
        var list = $("ffReviewList");
        if (!list) { return; }
        var items = (lastFfScanResult && lastFfScanResult.highlights) || [];
        var enabled = items.filter(function (i) { return i._enabled !== false; });
        $("btnFfPlaceMarkers").textContent = "ปักธงบน timeline (" + enabled.length + ")";
        $("btnFfBuildClips").textContent = "สร้างคลิปหัวแตกใน timeline (" + enabled.length + ")";
        $("btnFfPlaceMarkers").disabled = enabled.length === 0;
        $("btnFfBuildClips").disabled = enabled.length === 0;
        if ($("btnFfBatchFxHits")) {
            $("btnFfBatchFxHits").disabled = enabled.length === 0;
        }

        list.innerHTML = "";
        if (items.length === 0) {
            if (!lastFfScanResult) {
                list.innerHTML = '<div class="empty-state">ยังไม่มีข้อมูล — กด "สแกนหาหัวแตก / Knock" เพื่อตรวจจับ</div>';
                return;
            }
            var strictVal = Number(lastFfScanResult.strictness_pct || $("rngFfStrict").value || 70);
            var maxSeen = Number(lastFfScanResult.max_score_seen || 0);
            var maxTime = Number(lastFfScanResult.max_score_time || 0);
            var scanned = Number(lastFfScanResult.scanned_frames || 0);
            var sug = Math.max(35, Math.min(strictVal - 5, Math.floor(maxSeen - 4)));
            var diag = document.createElement("div");
            diag.className = "scan-empty-diag";
            diag.innerHTML =
                '<strong>ไม่พบจุดที่ถึง ' + strictVal + '% (0 ช็อต)</strong>' +
                '<span class="muted">สแกน ' + scanned + ' เฟรม · ใกล้เคียงสุด: <strong>' + maxSeen + '%</strong> ที่ ' + fmtTime(maxTime) + '</span>' +
                '<div class="btn-row">' +
                    (maxSeen > 0 ? '<button type="button" class="btn-xs btn-glass btn-ff-jump">🎯 วาร์ปไป ' + fmtTime(maxTime) + '</button>' : '') +
                    (maxSeen >= 38 && sug < strictVal ? '<button type="button" class="btn-xs btn-primary btn-ff-retry">⚡ ลดเกณฑ์เป็น ' + sug + '% &amp; สแกนใหม่</button>' : '') +
                    ($("chkFfRegionLock").checked ? '<button type="button" class="btn-xs btn-glass btn-ff-unlock">🔓 ปิด Region Lock &amp; สแกนใหม่</button>' : '') +
                '</div>';
            var jBtn = diag.querySelector(".btn-ff-jump");
            if (jBtn) { jBtn.addEventListener("click", function () { deps.seekPremiere(maxTime); }); }
            var rBtn = diag.querySelector(".btn-ff-retry");
            if (rBtn) { rBtn.addEventListener("click", function () { $("rngFfStrict").value = sug; updateStrictHint(); runFfSymbolScan(); }); }
            var uBtn = diag.querySelector(".btn-ff-unlock");
            if (uBtn) { uBtn.addEventListener("click", function () { $("chkFfRegionLock").checked = false; runFfSymbolScan(); }); }
            list.appendChild(diag);
            return;
        }

        items.forEach(function (hl) {
            hl._enabled = hl._enabled !== false;
            var row = document.createElement("div");
            row.className = "review-row";
            row.style.borderLeftColor = hl.kill_count > 1 ? "#909090" : "#a8a8a8";
            row.innerHTML =
                '<input type="checkbox" ' + (hl._enabled ? "checked" : "") + ' />' +
                '<span class="time-link">' + fmtTime(hl.seq_start) + '-' + fmtTime(hl.seq_end) + '</span>' +
                '<span><strong>' + hl.kill_count + (hl.kill_count > 1 ? ' Knock/Kills 🔥' : ' Headshot') + '</strong> (' + hl.duration.toFixed(1) + 's)</span>' +
                '<span class="conf-pill">' + Math.round(hl.peak_score) + '%</span>';
            row.querySelector("input").addEventListener("click", function (ev) {
                ev.stopPropagation();
                hl._enabled = ev.target.checked;
                renderFfScanResults();
            });
            row.addEventListener("click", function () {
                var tJump = (hl.trigger_seq_times && hl.trigger_seq_times[0]) || hl.seq_start;
                deps.seekPremiere(tJump);
            });
            list.appendChild(row);
        });
    }

    function applyFfVelocityFx(fxType) {
        var params = {
            scale_peak: Number($("rngFfZoom") ? $("rngFfZoom").value : 126),
            slow_speed_pct: Number($("rngFfSlow") ? $("rngFfSlow").value : 40),
            fast_speed_pct: 220,
            intensity_px: Number($("rngFfShake") ? $("rngFfShake").value : 20),
            duration_frames: 10,
            ramp_frames: 16
        };
        global.CepBridge.callHost("applyFiveMFx", [fxType, params]).then(function (out) {
            deps.setFooter("ใส่ Free Fire FX '" + fxType + "' สำเร็จ (" + out.appliedClips + " คลิป)");
        }).catch(function (err) {
            deps.setFooter(err.message, true);
        });
    }

    function runFfBatchVelocityOnHits() {
        var items = ((lastFfScanResult && lastFfScanResult.highlights) || []).filter(function (i) { return i._enabled !== false; });
        if (items.length === 0) {
            deps.setFooter("ยังไม่มีจุดหัวแตกจากการสแกน — กดสแกนในแท็บ FF Headshot ก่อนครับ", true);
            return;
        }
        var fxType = $("selFfAutoFx") ? $("selFfAutoFx").value : "ff_onetap_velocity";
        var events = [];
        items.forEach(function (hl) {
            var trigs = hl.trigger_seq_times && hl.trigger_seq_times.length ? hl.trigger_seq_times : [hl.seq_start + 1.0];
            trigs.forEach(function (t) {
                events.push({ time: Number(t), fx_type: fxType, callout_text: "HEADSHOT!" });
            });
        });
        global.CepBridge.callHost("applyFxBatchAtTimes", [events, { mogrtPath: deps.getCustomMogrtPath(), mogrtTrack: 1 }]).then(function (out) {
            deps.setFooter("ลง Velocity FX + ธงจุดหัวแตกสำเร็จ " + out.fxApplied + " จุด!");
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "success",
                    title: "ลง Velocity FX อัตโนมัติสำเร็จ",
                    message: "ใส่เอฟเฟกต์ " + out.fxApplied + " จุดตรงเฟรมหัวแตกเรียบร้อย"
                });
            }
        }).catch(function (err) {
            deps.setFooter(err.message, true);
        });
    }

    function runFfCutAnalyze() {
        var src = deps.getSourceMedia();
        if (!src) {
            deps.setFooter("กรุณาเลือกคลิป Free Fire บน Timeline หรือปุ่มเลือกไฟล์ก่อนครับ", true);
            return;
        }
        deps.setProgress(true, 10, "กำลังวิเคราะห์ช่วงฟาร์มของ / วิ่งเข้าวง Free Fire...");
        global.AiClient.runCommand("vad-cut", [
            "--input", src.path,
            "--track", deps.getSpeechTrack(),
            "--threshold", "0.42",
            "--min-silence", "650",
            "--action-guard"
        ], function (pct, _st, msg) {
            deps.setProgress(true, pct, msg);
        }).then(function (res) {
            deps.setProgress(false);
            lastFfVadResult = res.data;
            var cuts = res.data.cut_segments || [];
            $("btnFfApplyCut").disabled = cuts.length === 0;
            $("btnFfApplyCut").textContent = "ตัด / เร่งช่วงฟาร์มจริง (" + cuts.length + " ช่วง)";
            deps.setFooter("พบช่วงเดินฟาร์ม/เงียบใน Free Fire " + cuts.length + " ช่วง");
        }).catch(function (err) {
            deps.setProgress(false);
            deps.setFooter(err.message, true);
        });
    }

    function applyFfCutTimeline() {
        if (!lastFfVadResult) { return; }
        var src = deps.getSourceMedia();
        var offset = src ? (src.clipSeqStart - src.clipMediaIn) : 0;
        var mode = $("selFfCutMode").value;
        var mapped = (lastFfVadResult.cut_segments || []).map(function (s) {
            return { start: Math.max(0, s.start + offset), end: Math.max(0.1, s.end + offset) };
        });
        if (mapped.length === 0) { return; }

        if (mode === "br_travel") {
            var spd = Number($("selFfTravelSpeed").value || 6);
            global.CepBridge.callHost("applyFastForwardTravel", [mapped, spd, {}]).then(function (out) {
                deps.setFooter("เร่งความเร็ว " + spd + "x ช่วงวิ่งเข้าวง Free Fire สำเร็จ " + (out.spedUpCount || 0) + " ช่วง!");
            }).catch(function (err) { deps.setFooter(err.message, true); });
            return;
        }
        global.CepBridge.callHost("applyAutoCutRipple", [mapped, { markersOnly: mode === "markers" }]).then(function (out) {
            deps.setFooter(mode === "markers" ? ("ปักธงช่วงเงียบ " + out.cutCount + " จุด") : ("ตัดช่วงรอเริ่มรอบ CS/เงียบออก " + out.cutCount + " ช่วง"));
        }).catch(function (err) { deps.setFooter(err.message, true); });
    }

    function runFfHighlightScan() {
        var src = deps.getSourceMedia();
        if (!src) {
            deps.setFooter("กรุณาเลือกคลิป Free Fire ก่อนสแกนครับ", true);
            return;
        }
        var roiCfg = FF_ROI_PRESETS[$("selFfRoiZone") ? $("selFfRoiZone").value : "ff_banner"] || FF_ROI_PRESETS.ff_banner;
        deps.setProgress(true, 12, "กำลังสแกนหาไฟต์ Free Fire (คำศัพท์ฟีฟาย + Kill ROI)...");
        global.AiClient.runCommand("highlight", [
            "--input", src.path,
            "--track", deps.getSpeechTrack(),
            "--combat-mode", $("selFfCombatMode").value,
            "--min-score", $("rngFfMinScore").value,
            "--roi", roiCfg.roiStr,
            "--glossary", getFfGlossaryPath(),
            "--verify-whisper",
            "--whisper-model", deps.getWhisperModel()
        ], function (pct, _st, msg) {
            deps.setProgress(true, pct, msg);
        }).then(function (res) {
            deps.setProgress(false);
            lastFfHlResult = res.data;
            var items = res.data.highlights || [];
            var list = $("ffHlReviewList");
            list.innerHTML = "";
            if (items.length === 0) {
                list.innerHTML = '<div class="empty-state">ไม่พบจังหวะไฟต์ถึงเกณฑ์ (สูงสุด ' + (res.data.max_score_seen || 0) + 'pt)</div>';
                deps.setFooter("ไม่พบไฮไลท์ถึงเกณฑ์ที่ตั้งไว้", true);
                return;
            }
            items.forEach(function (h) {
                var r = document.createElement("div");
                r.className = "review-row";
                r.innerHTML = '<span class="time-link">' + fmtTime(h.peak_time) + '</span><span><strong>' + h.label + '</strong> — ' + (h.reasons || []).join(", ") + '</span><span class="conf-pill">' + Math.round(h.score) + 'pt</span>';
                r.addEventListener("click", function () { deps.seekPremiere(src.clipSeqStart + (h.peak_time - src.clipMediaIn)); });
                list.appendChild(r);
            });
            $("btnFfPlaceHlMarkers").disabled = false;
            deps.setFooter("พบไฮไลท์ Free Fire " + items.length + " จุด");
        }).catch(function (err) {
            deps.setProgress(false);
            deps.setFooter(err.message, true);
        });
    }

    function runFfThaiSub() {
        var src = deps.getSourceMedia();
        if (!src) {
            deps.setFooter("กรุณาเลือกคลิป Free Fire ก่อนถอดซับไทยครับ", true);
            return;
        }
        var outSrt = src.path.replace(/\.[^.]+$/, "") + "_freefire_th.srt";
        deps.setProgress(true, 10, "กำลังถอดซับไทยด้วยพจนานุกรม Free Fire (Whisper RTX)...");
        global.AiClient.runCommand("transcribe", [
            "--input", src.path,
            "--track", deps.getSpeechTrack(),
            "--model", deps.getWhisperModel(),
            "--glossary", getFfGlossaryPath(),
            "--out-srt", outSrt
        ], function (pct, _st, msg) {
            deps.setProgress(true, pct, msg);
        }).then(function (res) {
            deps.setProgress(false);
            return global.CepBridge.callHost("importSrtCaptions", [res.data.srt_path || outSrt, true]);
        }).then(function () {
            deps.setFooter("นำเข้าซับไทย Free Fire (.srt) ลง Sequence เรียบร้อย!");
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "success", title: "ถอดซับไทย Free Fire สำเร็จ", message: "ใช้ศัพท์เฉพาะฟีฟายครบ (ลากหัว, ไอซ์วอ, BOOYAH!)" });
            }
        }).catch(function (err) {
            deps.setProgress(false);
            deps.setFooter(err.message, true);
        });
    }

    function applyFfSequenceOrReframe(runAiReframe) {
        var seqPreset = $("selFfSeqPreset") ? $("selFfSeqPreset").value : "2560x1440@60";
        var isVertical = seqPreset === "1080x1920@60";
        var mode = $("selFfSeqApplyMode") ? $("selFfSeqApplyMode").value : "apply_current";
        var scaleChoice = $("selFfReframeMode") ? $("selFfReframeMode").value : "keep";
        var src = deps.getSourceMedia();

        if (runAiReframe) {
            if (!src) {
                deps.setFooter("กรุณาเลือกคลิปวิดีโอก่อนใช้ AI Auto-Reframe 9:16 ครับ", true);
                return;
            }
            deps.setProgress(true, 12, "กำลังให้ AI จับตำแหน่งตัวละคร Free Fire เพื่อทำแนวตั้ง 9:16 (NVDEC)...");
            global.AiClient.runCommand("reframe-track", ["--input", src.path, "--smoothing", "0.14"], function (pct, _st, msg) {
                deps.setProgress(true, pct, msg);
            }).then(function (res) {
                deps.setProgress(false);
                var kfs = (res.data && res.data.keyframes) || [];
                return global.CepBridge.callHost("applyReframeKeyframes", [
                    kfs,
                    { autoConfigureVertical: true, targetScalePct: 178, panWeight: 0.50, fps: 60, audioSampleRate: 48000 }
                ]);
            }).then(function (out) {
                deps.setFooter("AI Auto-Reframe 9:16 สำเร็จ! (คีย์เฟรมล็อกเป้า " + out.keyframesPlaced + " จุด)");
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({ type: "success", title: "แปลง TikTok 9:16 + AI ล็อกเป้าสำเร็จ", message: "ลง Keyframe " + out.keyframesPlaced + " จุดบน Sequence แล้ว" });
                }
                deps.refreshContext();
            }).catch(function (err) {
                deps.setProgress(false);
                deps.setFooter(err.message, true);
            });
            return;
        }

        var scaleMode = "keep";
        var customScale = null;
        if (scaleChoice === "fill_178" || (isVertical && scaleChoice === "ai_center")) {
            scaleMode = "custom";
            customScale = 177.8;
        } else if (scaleChoice === "fit_1080_2k") {
            scaleMode = "fit_1080_to_2k";
        }
        global.CepBridge.callHost("configureSequence2K", [{
            mode: mode,
            width: isVertical ? 1080 : 2560,
            height: isVertical ? 1920 : 1440,
            fps: 60,
            audioSampleRate: 48000,
            scaleMode: scaleMode,
            customScalePct: customScale,
            fallbackMediaPath: src ? src.path : ""
        }]).then(function (out) {
            deps.setFooter("ตั้งค่า Free Fire Sequence '" + out.sequenceName + "' เป็น " + out.width + "×" + out.height + " @ 60fps สำเร็จ");
            deps.refreshContext();
        }).catch(function (err) {
            deps.setFooter(err.message, true);
        });
    }

    function init(initDeps) {
        deps = Object.assign(deps, initDeps || {});
        if (global.KillScanner && global.KillScanner.createCropperWidget) {
            cropper = global.KillScanner.createCropperWidget({
                canvasId: "ffFrameCanvas",
                loupeId: "ffZoomLoupe",
                initialBox: FF_ROI_PRESETS.ff_banner.box,
                accentColor: "#a8a8a8",
                fillTint: "rgba(144, 144, 144, 0.16)",
                emptyHint: "กดดึงภาพจาก Premiere (ตอนหัวแตก/Knock) เพื่อครอบไอคอน",
                onStatus: deps.setFooter
            });
        }

        var st = global.AppState.get();
        $("rngFfStrict").value = st.ffStrictness || 70;
        updateStrictHint();
        if ($("selFfScanSpeed")) { $("selFfScanSpeed").value = st.ffScanSpeed || "balanced"; }
        if ($("selFfRoiZone")) { $("selFfRoiZone").value = st.ffRoiPreset || "ff_banner"; }
        if ($("selFfAutoFx")) { $("selFfAutoFx").value = st.ffAutoFx || "ff_onetap_velocity"; }
        if ($("rngFfSlow")) { $("rngFfSlow").value = st.ffSlowPct || 40; $("lblFfSlow").textContent = $("rngFfSlow").value; }
        if ($("rngFfZoom")) { $("rngFfZoom").value = st.ffZoomPeak || 126; $("lblFfZoom").textContent = $("rngFfZoom").value; }
        if ($("rngFfShake")) { $("rngFfShake").value = st.ffShakePx || 20; $("lblFfShake").textContent = $("rngFfShake").value; }
        if ($("selFfTravelSpeed")) { $("selFfTravelSpeed").value = st.ffTravelSpeed || "6"; }
        if ($("selFfCombatMode")) { $("selFfCombatMode").value = st.ffCombatMode || "all"; }
        if ($("rngFfMinScore")) { $("rngFfMinScore").value = st.ffMinScore || 50; $("lblFfMinScore").textContent = $("rngFfMinScore").value; }
        if ($("selFfSeqPreset")) { $("selFfSeqPreset").value = st.ffSeqMode || "2560x1440@60"; }
        if ($("selFfReframeMode")) { $("selFfReframeMode").value = st.ffReframeMode || "ai_center"; }

        renderTemplateGallery();
        renderFfScanResults();

        $("btnFfGrabFrame").addEventListener("click", function () {
            if (cropper) { cropper.captureFromPremiere("ff_playhead_frame.png"); }
        });
        $("btnFfSaveCrop").addEventListener("click", function () {
            if (!cropper) { return; }
            var cur = global.AppState.get().ffTemplates || [];
            var item = cropper.extractCrop("ff_templates", "ffsym_", "FF Icon #" + (cur.length + 1));
            if (!item) { return; }
            var next = cur.concat([item]);
            global.AppState.update({ ffTemplates: next });
            renderTemplateGallery();
            deps.setFooter("บันทึกไอคอน Free Fire #" + next.length + " แล้ว");
        });
        $("btnFfAddFile").addEventListener("click", function () {
            global.CepBridge.openDialog({ title: "เลือกไฟล์ไอคอน Free Fire (PNG/JPG)", fileTypes: ["png", "jpg", "jpeg", "webp"] }).then(function (fp) {
                if (!fp) { return; }
                var cur = global.AppState.get().ffTemplates || [];
                global.AppState.update({
                    ffTemplates: cur.concat([{ id: "ff_file_" + Date.now(), name: fp.split(/[\\/]/).pop(), path: fp, roi_norm: null, enabled: true }])
                });
                renderTemplateGallery();
            });
        });
        $("btnFfTestFrame").addEventListener("click", testCurrentFrame);
        $("selFfRoiZone").addEventListener("change", function () {
            var key = $("selFfRoiZone").value;
            global.AppState.update({ ffRoiPreset: key });
            if (cropper && FF_ROI_PRESETS[key]) {
                cropper.setBox(FF_ROI_PRESETS[key].box);
                deps.setFooter("ตั้งกรอบ ROI: " + FF_ROI_PRESETS[key].label);
            }
        });
        $("rngFfStrict").addEventListener("input", updateStrictHint);
        $("btnFfRec70").addEventListener("click", function () { $("rngFfStrict").value = 70; updateStrictHint(); });
        $("selFfScanSpeed").addEventListener("change", function () { global.AppState.update({ ffScanSpeed: $("selFfScanSpeed").value }); });
        $("btnFfScan").addEventListener("click", runFfSymbolScan);

        $("btnFfPlaceMarkers").addEventListener("click", function () {
            var items = ((lastFfScanResult && lastFfScanResult.highlights) || []).filter(function (i) { return i._enabled !== false; });
            var markers = [];
            items.forEach(function (hl, idx) {
                var trigs = hl.trigger_seq_times && hl.trigger_seq_times.length ? hl.trigger_seq_times : [hl.seq_start];
                trigs.forEach(function (t, kIdx) {
                    markers.push({ time: t, name: "[FF-Kill] #" + (idx + 1) + "." + (kIdx + 1) + " (" + Math.round(hl.peak_score) + "%)", comments: "Free Fire Headshot", colorIndex: 3 });
                });
            });
            global.CepBridge.callHost("placeMarkers", [markers, "[FF-Kill]"]).then(function (out) {
                deps.setFooter("ปักธง Free Fire บน Timeline " + out.created + " จุด");
            }).catch(function (err) { deps.setFooter(err.message, true); });
        });

        $("btnFfBuildClips").addEventListener("click", function () {
            var items = ((lastFfScanResult && lastFfScanResult.highlights) || []).filter(function (i) { return i._enabled !== false; });
            if (items.length === 0) { return; }
            global.CepBridge.callHost("buildKillHighlightTimeline", [items, {
                mode: $("selFfOutputMode").value,
                autoFx: $("selFfAutoFx").value,
                sfxTrackIndex: 2,
                enableStreak: true
            }]).then(function (out) {
                deps.setFooter("สร้างคลิป Free Fire สำเร็จ " + out.builtCount + " ช็อต (FX: " + out.fxApplied + ") ใน " + out.sequenceName);
            }).catch(function (err) { deps.setFooter(err.message, true); });
        });

        document.querySelectorAll("[data-ff-fx]").forEach(function (btn) {
            btn.addEventListener("click", function () { applyFfVelocityFx(btn.getAttribute("data-ff-fx")); });
        });
        ["rngFfZoom", "rngFfSlow", "rngFfShake", "rngFfMinScore"].forEach(function (rid) {
            var el = $(rid);
            if (!el) { return; }
            el.addEventListener("input", function () {
                if (rid === "rngFfZoom") { $("lblFfZoom").textContent = el.value; global.AppState.update({ ffZoomPeak: Number(el.value) }); }
                if (rid === "rngFfSlow") { $("lblFfSlow").textContent = el.value; global.AppState.update({ ffSlowPct: Number(el.value) }); }
                if (rid === "rngFfShake") { $("lblFfShake").textContent = el.value; global.AppState.update({ ffShakePx: Number(el.value) }); }
                if (rid === "rngFfMinScore") { $("lblFfMinScore").textContent = el.value; global.AppState.update({ ffMinScore: Number(el.value) }); }
            });
        });
        $("selFfAutoFx").addEventListener("change", function () { global.AppState.update({ ffAutoFx: $("selFfAutoFx").value }); });
        $("btnFfBatchFxHits").addEventListener("click", runFfBatchVelocityOnHits);
        $("btnFfJumpBeat").addEventListener("click", function () { deps.switchSubTab("fivem", "beat"); });
        $("btnFfJumpMusic").addEventListener("click", function () { deps.switchSubTab("music", "music-library"); });
        $("btnFfJumpSfx").addEventListener("click", function () { deps.switchSubTab("fivem", "sfx"); });

        $("btnFfAnalyzeCut").addEventListener("click", runFfCutAnalyze);
        $("btnFfApplyCut").addEventListener("click", applyFfCutTimeline);
        $("btnFfScanHl").addEventListener("click", runFfHighlightScan);
        $("btnFfPlaceHlMarkers").addEventListener("click", function () {
            if (!lastFfHlResult) { return; }
            var src = deps.getSourceMedia();
            var off = src ? (src.clipSeqStart - src.clipMediaIn) : 0;
            var mks = (lastFfHlResult.highlights || []).map(function (h) {
                return { time: Math.max(0, h.peak_time + off), name: "[FF-HL] " + h.label + " (" + Math.round(h.score) + "%)", comments: (h.reasons || []).join(", "), colorIndex: h.color_index || 3 };
            });
            global.CepBridge.callHost("placeMarkers", [mks, "[FF-HL]"]).then(function (out) {
                deps.setFooter("ปัก Highlight Free Fire " + out.created + " จุด");
            }).catch(function (err) { deps.setFooter(err.message, true); });
        });
        $("btnFfGenSub").addEventListener("click", runFfThaiSub);

        document.querySelectorAll("[data-ff-callout]").forEach(function (btn) {
            btn.addEventListener("click", function () {
                var txt = btn.getAttribute("data-ff-callout");
                var mogrt = deps.getCustomMogrtPath();
                if (!mogrt) {
                    deps.setFooter("ใส่ไฟล์ .mogrt ในแท็บ Sub ของระบบก่อนวาง Callout หรือใช้ปักธงแทนครับ", true);
                    if (global.GlassUI && global.GlassUI.showToast) {
                        global.GlassUI.showToast({ type: "warn", title: "ยังไม่ได้เลือกไฟล์ .MOGRT", message: "เลือก Pop-up .mogrt ที่แท็บ Sub ก่อนวางข้อความ '" + txt + "'" });
                    }
                    return;
                }
                global.CepBridge.callHost("importMogrtAtPlayhead", [mogrt, 1, 1, { text: txt }]).then(function () {
                    deps.setFooter("วาง Callout '" + txt + "' ลง Playhead แล้ว!");
                }).catch(function (err) { deps.setFooter(err.message, true); });
            });
        });

        $("selFfSeqPreset").addEventListener("change", function () { global.AppState.update({ ffSeqMode: $("selFfSeqPreset").value }); });
        $("selFfReframeMode").addEventListener("change", function () { global.AppState.update({ ffReframeMode: $("selFfReframeMode").value }); });
        $("btnFfApplySeq").addEventListener("click", function () { applyFfSequenceOrReframe(false); });
        $("btnFfAiReframe916").addEventListener("click", function () { applyFfSequenceOrReframe(true); });
        $("btnFfRepairSeq").addEventListener("click", function () {
            global.CepBridge.callHost("repairActiveSequence", [{ width: 2560, height: 1440, fps: 60, audioSampleRate: 48000, createCleanCopy: true }]).then(function (out) {
                deps.setFooter("ซ่อม Sequence '" + out.sequenceName + "' สำเร็จ (" + out.appliedAudioHz + " Hz)");
                deps.refreshContext();
            }).catch(function (err) { deps.setFooter(err.message, true); });
        });
    }

    global.FreeFireTools = {
        init: init,
        syncVideoTracks: syncVideoTracks,
        renderCanvas: function () { if (cropper) { cropper.render(); } }
    };
}(window));
