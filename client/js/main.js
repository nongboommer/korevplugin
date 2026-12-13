/* Main Studio UI Controller for FiveM Edit Assistant */
(function (global) {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };
    var seqContext = null;
    var manualMediaPath = "";
    var manualMediaSeqOffset = 0;

    var lastVadResult = null;
    var lastHighlightResult = null;
    var lastBeatResult = null;
    var lastSubResult = null;
    var lastCensorResult = null;
    var sfxCatalog = { categories: ["All", "Favorites"], items: [] };
    var activeSfxCategory = "All";

    function fmtTime(sec) {
        var s = Math.max(0, Number(sec || 0));
        var m = Math.floor(s / 60);
        var rem = (s % 60).toFixed(2);
        return (m < 10 ? "0" : "") + m + ":" + (Number(rem) < 10 ? "0" : "") + rem;
    }

    function setFooter(msg, isError) {
        var el = $("footerLog");
        if (!el) { return; }
        el.textContent = msg;
        el.style.color = isError ? "#b8b8b8" : "#a1a1a1";
    }

    function showBanner(msg, isError) {
        var el = $("preflightBanner");
        if (!el) { return; }
        if (!msg) {
            el.classList.add("hidden");
            el.textContent = "";
            return;
        }
        el.classList.remove("hidden", "error");
        if (isError) { el.classList.add("error"); }
        el.textContent = msg;
    }

    function setProgress(active, pct, text) {
        var wrap = $("progressBarWrap");
        if (!wrap) { return; }
        if (!active) {
            wrap.classList.add("hidden");
            return;
        }
        wrap.classList.remove("hidden");
        $("progressFill").style.width = Math.max(2, Math.min(100, pct || 0)) + "%";
        $("progressText").textContent = text || "Processing...";
    }

    function getActiveSourceMedia() {
        if (manualMediaPath) {
            return {
                path: manualMediaPath,
                clipSeqStart: manualMediaSeqOffset || 0,
                clipMediaIn: 0
            };
        }
        var clip = seqContext && seqContext.primaryClip;
        if (clip && clip.mediaPath) {
            return {
                path: clip.mediaPath,
                clipSeqStart: Number(clip.start || 0),
                clipMediaIn: Number(clip.inPoint || 0)
            };
        }
        return null;
    }

    function seekPremiere(seconds) {
        global.CepBridge.callHost("seekPlayhead", [Number(seconds || 0)]).then(function () {
            setFooter("Playhead -> " + fmtTime(seconds));
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    function refreshEngineStatus() {
        var st = global.AiClient.checkStatus();
        var dot = $("engineStatusDot");
        var badge = $("aiBadge");
        badge.textContent = st.message;
        if (st.ready) {
            dot.classList.add("ok");
            badge.classList.add("ok");
        } else {
            dot.classList.remove("ok");
            badge.classList.remove("ok");
        }
    }

    function refreshContext() {
        refreshEngineStatus();
        global.CepBridge.callHost("getSequenceContext", []).then(function (ctx) {
            seqContext = ctx;
            renderSeqContextPanel(ctx);
            if (ctx.audioClockInvalid) {
                var autoFixOn = global.AppState.get().seqAutoFix !== false;
                var seqKey = String(ctx.sequenceID || ctx.sequenceName || "");
                if (autoFixOn && !seqAutoFix.busy && seqAutoFix.doneFor !== seqKey) {
                    runAutoFixSequence(seqKey);
                    return;
                }
                showBanner("⚠️ Sequence '" + (ctx.sequenceName || "") + "' มี Audio Sample Rate ผิดปกติ (อาจกด Play ไม่ขยับ) — กด 'ซ่อม Sequence ค้าง' ในแท็บ Seq", true);
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({
                        type: "warn",
                        title: "พบ Audio Clock ผิดปกติใน Sequence",
                        message: "Sequence นี้อาจค้างตอนกด Play เพราะ Sample Rate ไม่ใช่ Time object",
                        actionLabel: "🔧 ซ่อม Sequence",
                        onAction: function () {
                            activateSubTab("fivem", "seq");
                            repairSequencePlayback();
                        }
                    });
                }
            } else {
                showBanner("", false);
            }
            if (!manualMediaPath) {
                $("sourceMediaName").textContent = (ctx.primaryClip && ctx.primaryClip.name)
                    ? ctx.primaryClip.name
                    : "ยังไม่มีคลิปใน Timeline";
            }

            // Populate audio track selectors
            var audioTracks = ctx.audioTracks || [];
            if (audioTracks.length > 0) {
                var speechSel = $("selectSpeechTrack");
                var actSel = $("selectActionTrack");
                var sfxSel = $("selSfxTrack");
                var musicSel = $("selMusicTargetTrack");
                var prevSpeech = speechSel.value;
                var prevSfx = sfxSel.value;
                var prevMusic = musicSel ? musicSel.value : "1";

                speechSel.innerHTML = "";
                actSel.innerHTML = '<option value="-1">Same as Speech</option>';
                sfxSel.innerHTML = "";
                if (musicSel) { musicSel.innerHTML = ""; }

                audioTracks.forEach(function (tr) {
                    var label = "A" + (tr.index + 1) + " (" + tr.name + ")";
                    speechSel.add(new Option(label, String(tr.index)));
                    actSel.add(new Option(label, String(tr.index)));
                    sfxSel.add(new Option(label, String(tr.index)));
                    if (musicSel) { musicSel.add(new Option(label, String(tr.index))); }
                });
                speechSel.add(new Option("All Mix", "-1"));
                if (prevSpeech) { speechSel.value = prevSpeech; }
                if (prevSfx && sfxSel.querySelector('option[value="' + prevSfx + '"]')) {
                    sfxSel.value = prevSfx;
                }
                if (musicSel && prevMusic && musicSel.querySelector('option[value="' + prevMusic + '"]')) {
                    musicSel.value = prevMusic;
                }
            }
            if (global.KillScanner && global.KillScanner.syncVideoTracks) {
                global.KillScanner.syncVideoTracks(ctx);
            }
            if (global.FreeFireTools && global.FreeFireTools.syncVideoTracks) {
                global.FreeFireTools.syncVideoTracks(ctx);
            }
            setFooter("Synced sequence: " + ctx.sequenceName);
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    var GAME_CATEGORIES = {
        fivem: { label: "FiveM", defaultTab: "kill" },
        freefire: { label: "Free Fire", defaultTab: "ff-headshot" },
        subtitles: { label: "Subtitles", defaultTab: "sub-scan" },
        music: { label: "Music", defaultTab: "music-fetch" },
        performance: { label: "Performance", defaultTab: "perf-tune" },
        "other-games": { label: "เกมอื่นๆ", defaultTab: "other-roadmap" }
    };

    function activateSubTab(gameId, tabId) {
        var resolvedGame = GAME_CATEGORIES[gameId] ? gameId : "fivem";
        var group = document.querySelector('.subtab-group[data-game="' + resolvedGame + '"]');
        var subBtns = group ? group.querySelectorAll(".tab-btn") : [];
        var fallbackTab = GAME_CATEGORIES[resolvedGame].defaultTab;
        var chosenTab = tabId || fallbackTab;

        var hasVisibleBtn = group && Boolean(group.querySelector('.tab-btn[data-tab="' + chosenTab + '"]'));
        if (!$("tab-" + chosenTab) || (subBtns.length > 0 && !hasVisibleBtn)) {
            chosenTab = fallbackTab;
        }

        document.querySelectorAll(".game-btn").forEach(function (gBtn) {
            var isMatch = gBtn.getAttribute("data-game") === resolvedGame;
            gBtn.classList.toggle("active", isMatch);
            gBtn.setAttribute("aria-selected", isMatch ? "true" : "false");
        });
        document.querySelectorAll(".subtab-group").forEach(function (grp) {
            grp.classList.toggle("active", grp.getAttribute("data-game") === resolvedGame);
        });
        subBtns.forEach(function (b) {
            b.classList.toggle("active", b.getAttribute("data-tab") === chosenTab);
        });
        document.querySelectorAll(".tab-pane").forEach(function (p) {
            p.classList.remove("active");
        });
        var pane = $("tab-" + chosenTab);
        if (pane) { pane.classList.add("active"); }

        var st = global.AppState.get();
        var nextMap = Object.assign({}, st.activeSubTabs || {});
        nextMap[resolvedGame] = chosenTab;
        global.AppState.update({ activeGame: resolvedGame, activeSubTabs: nextMap });

        if (chosenTab === "kill" && global.KillScanner && global.KillScanner.renderCanvas) {
            global.KillScanner.renderCanvas();
        } else if (chosenTab === "montage" && global.CreatorTools) {
            if (global.CreatorTools.refreshSourceLists) { global.CreatorTools.refreshSourceLists(); }
            if (global.CreatorTools.refreshFastCutSelection) { global.CreatorTools.refreshFastCutSelection(true); }
        } else if ((chosenTab === "perf-tune" || chosenTab === "perf-cache") && global.PerfManager && global.PerfManager.refresh) {
            global.PerfManager.refresh();
        } else if (chosenTab === "ff-headshot" && global.FreeFireTools && global.FreeFireTools.renderCanvas) {
            global.FreeFireTools.renderCanvas();
        }
    }

    function bindTabs() {
        document.querySelectorAll(".game-btn").forEach(function (gBtn) {
            gBtn.addEventListener("click", function () {
                var gameId = gBtn.getAttribute("data-game");
                var st = global.AppState.get();
                var savedTab = st.activeSubTabs && st.activeSubTabs[gameId];
                activateSubTab(gameId, savedTab);
            });
        });

        document.querySelectorAll(".tab-btn").forEach(function (btn) {
            btn.addEventListener("click", function () {
                var gameId = btn.getAttribute("data-game") || "fivem";
                var target = btn.getAttribute("data-tab");
                activateSubTab(gameId, target);
            });
        });

        document.querySelectorAll("[data-jump-tab]").forEach(function (el) {
            el.addEventListener("click", function () {
                var jumpGame = el.getAttribute("data-jump-game") || "fivem";
                var jumpTab = el.getAttribute("data-jump-tab");
                activateSubTab(jumpGame, jumpTab);
            });
        });

        var st = global.AppState.get();
        var initGame = GAME_CATEGORIES[st.activeGame] ? st.activeGame : "fivem";
        var initTab = st.activeSubTabs && st.activeSubTabs[initGame];
        activateSubTab(initGame, initTab);
    }

    function syncControlsWithState() {
        var st = global.AppState.get();
        $("rngVadThresh").value = st.vadThreshold;
        $("lblVadThresh").textContent = st.vadThreshold;
        $("rngPrePad").value = st.prePadMs;
        $("lblPrePad").textContent = st.prePadMs;
        $("rngPostPad").value = st.postPadMs;
        $("lblPostPad").textContent = st.postPadMs;
        $("rngMinSilence").value = st.minSilenceMs;
        $("lblMinSilence").textContent = st.minSilenceMs;
        $("chkActionGuard").checked = st.actionGuard;
        $("chkIsolateCut").checked = st.isolateVocals;
        $("selCutActionMode").value = st.cutActionMode || "markers";
        $("selCutTravelSpeed").value = st.cutTravelSpeed || "6";
        $("selCombatMode").value = st.combatMode || "all";
        $("txtKillfeedRoi").value = st.killfeedRoi;
        $("rngHlScore").value = st.highlightMinScore;
        $("lblHlScore").textContent = st.highlightMinScore;
        $("rngHlCooldown").value = st.highlightCooldown;
        $("lblHlCooldown").textContent = st.highlightCooldown;
        $("selBeatMode").value = st.beatMode;
        $("selBeatSub").value = st.beatSubdivision;
        $("rngBeatOffset").value = st.beatOffsetMs;
        $("lblBeatOffset").textContent = st.beatOffsetMs;
        $("selWhisperModel").value = st.whisperModel;
        $("rngMaxWords").value = st.maxWordsPerCue;
        $("lblMaxWords").textContent = st.maxWordsPerCue;
        $("chkHlVerifyWhisper").checked = st.hlVerifyWhisper !== false;
        if ($("selHlScanSpeed")) { $("selHlScanSpeed").value = st.hlScanSpeed || "balanced"; }
        $("chkSubVadGate").checked = st.subVadGate !== false;
        $("chkIsolateSub").checked = st.isolateVocals;
        $("chkSpeakerColor").checked = st.speakerColoring;
        $("txtMogrtPath").value = st.customMogrtPath || "";
        $("rngSfxGain").value = st.sfxGainDb;
        $("lblSfxGain").textContent = st.sfxGainDb;
        $("chkSfxDucking").checked = st.sfxDucking;
        $("rngDuckDb").value = st.sfxDuckDb;
        $("lblDuckDb").textContent = st.sfxDuckDb;
        renderSeqPresetOptions();
        if ($("selSeqPreset")) {
            var presetId = st.seqPreset === "custom" ? "custom" : (KOREV_SEQ_PRESETS[st.seqPreset] ? st.seqPreset : SEQ_PRESET_DEFAULT);
            $("selSeqPreset").value = presetId;
        }
        if ($("chkSeqAutoFix")) { $("chkSeqAutoFix").checked = st.seqAutoFix !== false; }
        if ($("chkCompactPanel")) { $("chkCompactPanel").checked = Boolean(st.compactPanel); }
        document.body.classList.toggle("compact-panel", Boolean(st.compactPanel));
        if ($("txtSeqCustomWidth")) { $("txtSeqCustomWidth").value = st.seqCustomWidth || 2560; }
        if ($("txtSeqCustomHeight")) { $("txtSeqCustomHeight").value = st.seqCustomHeight || 1440; }
        if ($("txtSeqCustomFps")) { $("txtSeqCustomFps").value = st.seqCustomFps || 60; }
        if ($("txtSeqCustomAudio")) { $("txtSeqCustomAudio").value = st.seqCustomAudio || 48000; }
        if ($("selSeqApplyMode")) { $("selSeqApplyMode").value = st.seqApplyMode || "apply_current"; }
        if ($("selSeqScaleMode")) { $("selSeqScaleMode").value = st.seqScaleMode || "fit_1080_to_2k"; }
        updateSeqSetupUi();
        renderGlossaryTags();
        renderCensorTags();

        if (st.sfxFolder) {
            loadSfxFolder(st.sfxFolder);
        }
    }

    function bindRangeMirror(rangeId, labelId, stateKey) {
        var el = $(rangeId);
        if (!el) { return; }
        el.addEventListener("input", function () {
            $(labelId).textContent = el.value;
            if (stateKey) {
                var patch = {};
                patch[stateKey] = Number(el.value);
                global.AppState.update(patch);
            }
        });
    }

    /* ---------------- TAB 1: CUT & HIGHLIGHT ---------------- */
    function runVadAnalyze() {
        var src = getActiveSourceMedia();
        if (!src) {
            setFooter("กรุณาเลือกคลิปใน Timeline หรือกด 'เลือกไฟล์...' ก่อนครับ", true);
            return;
        }
        showBanner(null);
        var args = [
            "--input", src.path,
            "--track", $("selectSpeechTrack").value,
            "--action-track", $("selectActionTrack").value,
            "--threshold", $("rngVadThresh").value,
            "--pre-pad", $("rngPrePad").value,
            "--post-pad", $("rngPostPad").value,
            "--min-silence", $("rngMinSilence").value
        ];
        if ($("chkActionGuard").checked) { args.push("--action-guard"); }
        if ($("chkIsolateCut").checked) { args.push("--isolate-vocals"); }

        setProgress(true, 5, "กำลังเตรียมวิเคราะห์ Auto-Cut (Silero VAD)...");
        return global.AiClient.runCommand("vad-cut", args, function (pct, _st, msg) {
            setProgress(true, pct, msg);
        }).then(function (res) {
            setProgress(false);
            lastVadResult = res.data;
            renderVadReview(res.data, src);
            $("btnApplyCut").disabled = false;
            var cutLen = (res.data.cut_segments || []).length;
            setFooter((res.cached ? "[Cached] " : "") + "วิเคราะห์ Silence เสร็จแล้ว (" + cutLen + " ช่วง)");
            if (cutLen === 0 && global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "info",
                    title: "ไม่พบช่วงเงียบที่ต้องตัด (0 ช่วง)",
                    message: "คลิปมีเสียงพูด/Action ต่อเนื่องตลอด หรือสามารถเพิ่ม VAD Sensitivity / ลด Min Silence ได้"
                });
            }
            return res.data;
        }).catch(function (err) {
            setProgress(false);
            setFooter(err.message, true);
            throw err;
        });
    }

    function renderVadReview(data, src) {
        var stats = $("vadStats");
        stats.classList.remove("hidden");
        stats.innerHTML =
            "<span>ตัดออก: <strong>" + data.cut_duration.toFixed(1) + "s</strong> (" + data.time_saved_pct + "%)</span>" +
            "<span>Method: <strong>" + data.method + "</strong></span>";

        global.WaveformView.render($("cutWaveformCanvas"), {
            peaks: data.waveform_peaks || [],
            duration: data.total_duration || 1,
            keepSegments: data.keep_segments || [],
            cutSegments: data.cut_segments || [],
            onSeek: function (sec) {
                seekPremiere(src.clipSeqStart + (sec - src.clipMediaIn));
            }
        });

        var list = $("cutReviewList");
        list.innerHTML = "";
        var cuts = data.cut_segments || [];
        $("cutReviewCount").textContent = cuts.length + " ช่วงตัด";
        if (cuts.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่พบช่วงเงียบที่ต้องตัด</div>';
            return;
        }
        cuts.forEach(function (c, idx) {
            c._enabled = c._enabled !== false;
            var row = document.createElement("div");
            row.className = "review-row cut-seg";
            row.innerHTML =
                '<input type="checkbox" ' + (c._enabled ? "checked" : "") + ' />' +
                '<span class="time-link">' + fmtTime(c.start) + ' - ' + fmtTime(c.end) + '</span>' +
                '<span>ตัดเงียบ (' + c.duration.toFixed(2) + 's)</span>' +
                '<span class="conf-pill">' + Math.round((c.confidence || 0.9) * 100) + '%</span>';
            var chk = row.querySelector("input");
            chk.addEventListener("click", function (ev) {
                ev.stopPropagation();
                c._enabled = chk.checked;
            });
            row.addEventListener("click", function () {
                seekPremiere(src.clipSeqStart + (c.start - src.clipMediaIn));
            });
            list.appendChild(row);
        });
    }

    function applyVadToTimeline(overrideMode) {
        if (!lastVadResult) { return Promise.resolve(); }
        var src = getActiveSourceMedia();
        var enabledCuts = (lastVadResult.cut_segments || []).filter(function (c) { return c._enabled !== false; });
        var mode = (typeof overrideMode === "string" && overrideMode) ? overrideMode : $("selCutActionMode").value;
        var speedMult = Number($("selCutTravelSpeed").value || 6);

        return global.CepBridge.callHost("preflightCheck", [{ action: mode === "markers" ? "markers" : "cut" }]).then(function (pre) {
            if (pre.warnings && pre.warnings.length > 0) {
                showBanner(pre.warnings.join(" | "), false);
            } else {
                showBanner(null);
            }
            if (!pre.canProceed) {
                showBanner(pre.blockers.join(" | "), true);
                return;
            }
            if (mode === "fast_forward") {
                return global.CepBridge.callHost("applyFastForwardTravel", [
                    enabledCuts,
                    speedMult,
                    {
                        clipSeqStart: src ? src.clipSeqStart : 0,
                        clipMediaIn: src ? src.clipMediaIn : 0
                    }
                ]);
            }
            return global.CepBridge.callHost("applyAutoCutRipple", [
                enabledCuts,
                {
                    clipSeqStart: src ? src.clipSeqStart : 0,
                    clipMediaIn: src ? src.clipMediaIn : 0,
                    markersOnly: mode === "markers"
                }
            ]);
        }).then(function (out) {
            if (out) {
                if (mode === "fast_forward") {
                    setFooter("Fast-Forward Travel " + speedMult + "x สำเร็จ (" + (out.spedUpCount || 0) + " ช่วง)");
                } else {
                    setFooter(mode === "markers"
                        ? "ปัก Marker จุดตัด Preview เรียบร้อย (" + (out.created || 0) + " จุด)"
                        : "Auto-Cut & Ripple Delete สำเร็จ (" + (out.cutCount || 0) + " ช่วง)");
                }
            }
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    function runHighlightScan() {
        var src = getActiveSourceMedia();
        if (!src) {
            setFooter("กรุณาเลือกคลิปใน Timeline หรือไฟล์วิดีโอก่อนครับ", true);
            return;
        }
        var hlSpeed = $("selHlScanSpeed") ? $("selHlScanSpeed").value : "balanced";
        var hlStepSec = hlSpeed === "eco" ? "1.0" : (hlSpeed === "fine" ? "0.25" : "0.5");
        var args = [
            "--input", src.path,
            "--track", $("selectSpeechTrack").value,
            "--combat-mode", $("selCombatMode").value,
            "--min-score", $("rngHlScore").value,
            "--cooldown", $("rngHlCooldown").value,
            "--step-sec", hlStepSec
        ];
        var roiVal = $("txtKillfeedRoi").value.trim();
        if (roiVal) {
            args.push("--roi", roiVal);
        } else {
            args.push("--no-video");
        }
        if ($("chkHlVerifyWhisper").checked) {
            args.push("--verify-whisper", "--whisper-model", $("selWhisperModel").value);
        }

        // Attach cached subtitle cues if already transcribed
        var fs = global.CepBridge.nodeFs;
        var path = global.CepBridge.nodePath;
        var cuesTmp = "";
        if (lastSubResult && lastSubResult.cues && fs && path) {
            cuesTmp = path.join(global.CepBridge.getExtensionRoot(), ".cache", "last_cues_tmp.json");
            try {
                fs.mkdirSync(path.dirname(cuesTmp), { recursive: true });
                fs.writeFileSync(cuesTmp, JSON.stringify(lastSubResult.cues), "utf8");
                args.push("--cues-json", cuesTmp);
            } catch (e) {}
        }

        setProgress(true, 10, "กำลังวิเคราะห์ Highlight (Audio + Text + Kill-Feed ROI)...");
        return global.AiClient.runCommand("highlight", args, function (pct, _st, msg) {
            setProgress(true, pct, msg);
        }).then(function (res) {
            setProgress(false);
            lastHighlightResult = res.data;
            renderHighlightReview(res.data, src);
            var hCount = Number(res.data.highlight_count || 0);
            $("btnPlaceHighlightMarkers").disabled = hCount === 0;
            if (hCount > 0) {
                setFooter("พบ Highlight ทั้งหมด " + hCount + " จุด");
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({
                        type: "success",
                        title: "พบ Highlight " + hCount + " จุด!",
                        message: "คลิกแถวเพื่อวาร์ปตรวจสอบ หรือกด 'ปัก Highlight Markers'"
                    });
                }
            } else {
                var maxSeen = Number(res.data.max_score_seen || 0);
                var minScore = Number(res.data.min_score || $("rngHlScore").value || 52);
                setFooter("สแกน Highlight เสร็จสิ้น — ไม่พบจุดที่ถึง " + minScore + " (สูงสุดที่เจอ: " + maxSeen + "pt)", true);
                if (global.GlassUI && global.GlassUI.showToast) {
                    var sugScore = Math.max(25, Math.min(minScore - 5, Math.floor(maxSeen - 3)));
                    var canSug = maxSeen >= 28 && sugScore < minScore;
                    global.GlassUI.showToast({
                        type: "warn",
                        title: "ไม่พบ Highlight (0 จุด)",
                        message: "AI เจอคะแนนสูงสุด " + maxSeen + "pt (ตั้ง Min Score ไว้ที่ " + minScore + ")",
                        actionLabel: canSug ? ("ลดเป็น " + sugScore + " & สแกนซ้ำ") : undefined,
                        onAction: function () {
                            if (canSug) {
                                $("rngHlScore").value = sugScore;
                                $("lblHlScore").textContent = sugScore;
                                global.AppState.update({ highlightMinScore: sugScore });
                                runHighlightScan();
                            }
                        }
                    });
                }
            }
            return res.data;
        }).catch(function (err) {
            setProgress(false);
            setFooter(err.message, true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "error", title: "สแกน Highlight ไม่สำเร็จ", message: err.message });
            }
            throw err;
        });
    }

    function renderHighlightReview(data, src) {
        var list = $("hlReviewList");
        list.innerHTML = "";
        var items = data.highlights || [];
        if (items.length === 0) {
            var maxSeen = Number(data.max_score_seen || 0);
            var maxT = Number(data.max_score_time || 0);
            var minScore = Number(data.min_score || $("rngHlScore").value || 52);
            var sugScore = Math.max(25, Math.min(minScore - 5, Math.floor(maxSeen - 3)));
            var diag = document.createElement("div");
            diag.className = "scan-empty-diag";
            diag.innerHTML =
                '<strong>ไม่พบจุด Highlight ที่คะแนนถึง ' + minScore + ' (พบ 0 จุด)</strong>' +
                '<span class="muted">คะแนนสูงสุดที่ AI เจอ: <strong>' + maxSeen + 'pt</strong> ที่ ' + fmtTime(maxT) + '</span>' +
                '<div class="btn-row">' +
                    (maxSeen > 0 ? '<button type="button" class="btn-xs btn-glass btn-hl-jump">🎯 วาร์ปไป ' + fmtTime(maxT) + '</button>' : '') +
                    (maxSeen >= 28 && sugScore < minScore ? '<button type="button" class="btn-xs btn-primary btn-hl-retry">⚡ ลด Min Score เป็น ' + sugScore + ' &amp; สแกนใหม่</button>' : '') +
                '</div>';
            var jBtn = diag.querySelector(".btn-hl-jump");
            if (jBtn) {
                jBtn.addEventListener("click", function () {
                    seekPremiere(src.clipSeqStart + (maxT - src.clipMediaIn));
                });
            }
            var rBtn = diag.querySelector(".btn-hl-retry");
            if (rBtn) {
                rBtn.addEventListener("click", function () {
                    $("rngHlScore").value = sugScore;
                    $("lblHlScore").textContent = sugScore;
                    global.AppState.update({ highlightMinScore: sugScore });
                    runHighlightScan();
                });
            }
            list.appendChild(diag);
            return;
        }
        items.forEach(function (hl) {
            hl._enabled = hl._enabled !== false;
            var row = document.createElement("div");
            row.className = "review-row";
            row.style.borderLeftColor = hl.category === "kill_combat" ? "#787878" : (hl.category === "quote_rp" ? "#898989" : "#c5c5c5");
            row.innerHTML =
                '<input type="checkbox" ' + (hl._enabled ? "checked" : "") + ' />' +
                '<span class="time-link">' + fmtTime(hl.peak_time) + '</span>' +
                '<span><strong>' + hl.label + '</strong> — ' + (hl.reasons || []).join(", ") + '</span>' +
                '<span class="conf-pill">' + Math.round(hl.score) + 'pt</span>';
            var chk = row.querySelector("input");
            chk.addEventListener("click", function (ev) {
                ev.stopPropagation();
                hl._enabled = chk.checked;
            });
            row.addEventListener("click", function () {
                seekPremiere(src.clipSeqStart + (hl.peak_time - src.clipMediaIn));
            });
            list.appendChild(row);
        });
        if (global.CreatorTools && global.CreatorTools.refreshSourceLists) {
            global.CreatorTools.refreshSourceLists();
        }
    }

    function placeHighlightMarkers() {
        if (!lastHighlightResult) { return Promise.resolve(); }
        var src = getActiveSourceMedia();
        var markers = (lastHighlightResult.highlights || []).filter(function (h) {
            return h._enabled !== false;
        }).map(function (h) {
            var seqTime = (src ? src.clipSeqStart : 0) + (h.peak_time - (src ? src.clipMediaIn : 0));
            return {
                time: seqTime,
                name: "[QX-HL] " + h.label + " (" + Math.round(h.score) + ")",
                comments: (h.reasons || []).join(" | "),
                colorIndex: h.color_index
            };
        });
        return global.CepBridge.callHost("placeMarkers", [markers, "[QX-HL]"]).then(function (out) {
            setFooter("ปัก Highlight Markers ลง Timeline แล้ว (" + out.created + " จุด)");
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    function clearHighlightMarkers() {
        global.CepBridge.callHost("clearMarkersByPrefix", ["[QX-HL]"]).then(function (out) {
            setFooter("ลบ Highlight Markers แล้ว (" + out.removed + " จุด)");
        }).catch(function (err) { setFooter(err.message, true); });
    }

    /* ---------------- TAB 2: FX & MOGRT ---------------- */
    function bindFxTab() {
        document.querySelectorAll(".fx-btn[data-fx]").forEach(function (btn) {
            btn.addEventListener("click", function () {
                var fxType = btn.getAttribute("data-fx");
                var frames = Number($("rngFxFrames").value);
                var params = {
                    scale_peak: Number($("rngFxZoom").value),
                    intensity_px: Number($("rngFxShake").value),
                    duration_frames: frames,
                    attack_frames: Math.max(2, Math.round(frames * 0.3)),
                    release_frames: Math.max(4, frames),
                    slow_speed_pct: Number($("rngFxSlow").value),
                    fast_speed_pct: 220,
                    ramp_frames: frames
                };
                global.CepBridge.callHost("applyFiveMFx", [fxType, params]).then(function (out) {
                    setFooter("ใส่เอฟเฟกต์ " + fxType + " สำเร็จ (" + out.appliedClips + " คลิป)");
                }).catch(function (err) {
                    setFooter(err.message, true);
                });
            });
        });

        $("btnFxSmartZoom").addEventListener("click", function () {
            var src = getActiveSourceMedia();
            if (!src) {
                setFooter("กรุณาเลือกคลิปใน Timeline ก่อนใช้ Smart Impact Zoom ครับ", true);
                return;
            }
            global.CepBridge.callHost("getSequenceContext", []).then(function (ctx) {
                var playhead = Number(ctx.playheadSeconds || 0);
                var mediaTime = Math.max(0, src.clipMediaIn + (playhead - src.clipSeqStart));
                setFooter("AI กำลังหาพิกัดตัวละครที่ " + fmtTime(playhead) + "...");
                return global.AiClient.runCommand("impact-point", [
                    "--input", src.path,
                    "--time", String(mediaTime)
                ]);
            }).then(function (res) {
                var pt = res.data || { x_norm: 0.5, y_norm: 0.5 };
                var frames = Number($("rngFxFrames").value);
                return global.CepBridge.callHost("applyFiveMFx", [
                    "smart_impact_zoom",
                    {
                        focus_x: pt.x_norm,
                        focus_y: pt.y_norm,
                        scale_peak: Number($("rngFxZoom").value) + 8,
                        attack_frames: Math.max(2, Math.round(frames * 0.35)),
                        release_frames: Math.max(6, frames)
                    }
                ]).then(function (out) {
                    setFooter("Smart Impact Zoom (" + pt.method + " @ " + Math.round(pt.x_norm * 100) + "%," + Math.round(pt.y_norm * 100) + "%) สำเร็จ (" + out.appliedClips + " คลิป)");
                });
            }).catch(function (err) {
                setFooter(err.message, true);
            });
        });

        $("btnBrowseMogrt").addEventListener("click", function () {
            global.CepBridge.openDialog({ title: "เลือกไฟล์ .mogrt", fileTypes: ["mogrt"] }).then(function (filePath) {
                if (filePath) {
                    $("txtMogrtPath").value = filePath;
                    global.AppState.update({ customMogrtPath: filePath });
                }
            });
        });

        $("btnInsertMogrt").addEventListener("click", function () {
            var mogrtPath = $("txtMogrtPath").value.trim();
            if (!mogrtPath) {
                setFooter("กรุณาเลือกไฟล์ .mogrt ก่อนครับ", true);
                return;
            }
            var textOverride = $("txtMogrtOverride").value.trim();
            var trackIdx = Number($("numMogrtTrack").value || 1);
            global.CepBridge.callHost("importMogrtAtPlayhead", [
                mogrtPath,
                trackIdx,
                1,
                textOverride ? { text: textOverride } : null
            ]).then(function (out) {
                setFooter("วาง MOGRT สำเร็จ: " + out.clipName);
            }).catch(function (err) {
                setFooter(err.message, true);
            });
        });
    }

    /* ---------------- TAB 3: BEAT SYNC ---------------- */
    function runBeatAnalyze() {
        var src = getActiveSourceMedia();
        if (!src) {
            setFooter("กรุณาเลือกคลิปเพลง/วิดีโอใน Timeline หรือเลือกไฟล์ก่อนครับ", true);
            return;
        }
        var fps = (seqContext && seqContext.fps) ? seqContext.fps : 60;
        var isStandaloneAudio = /\.(wav|mp3|m4a|flac|ogg|aac)$/i.test(src.path || "");
        var args = [
            "--input", src.path,
            "--track", isStandaloneAudio ? "0" : $("selectSpeechTrack").value,
            "--fps", String(fps),
            "--subdivision", $("selBeatSub").value,
            "--offset-ms", $("rngBeatOffset").value,
            "--mode", $("selBeatMode").value
        ];
        setProgress(true, 10, "กำลังวิเคราะห์จังหวะเพลง Kick / Snare / BPM...");
        global.AiClient.runCommand("beat", args, function (pct, _st, msg) {
            setProgress(true, pct, msg);
        }).then(function (res) {
            setProgress(false);
            lastBeatResult = res.data;
            $("beatBpmBadge").textContent = "BPM: " + res.data.bpm + " | Drops: " + res.data.drop_count;
            $("btnPlaceBeatMarkers").disabled = false;
            $("btnBeatApplyPreset").disabled = false;
            renderBeatReview(res.data, src);
            setFooter("วิเคราะห์ Beat สำเร็จ: ~" + res.data.bpm + " BPM (" + res.data.beat_count + " จุด)");
        }).catch(function (err) {
            setProgress(false);
            setFooter(err.message, true);
        });
    }

    function renderBeatReview(data, src) {
        var peaks = data.waveform_peaks || [];
        var dur = (data.beats && data.beats.length) ? Math.max(1, data.beats[data.beats.length - 1].time + 2) : 60;
        global.WaveformView.render($("beatWaveformCanvas"), {
            peaks: peaks,
            duration: dur,
            beats: data.beats || [],
            onSeek: function (sec) {
                seekPremiere(src.clipSeqStart + (sec - src.clipMediaIn));
            }
        });

        var list = $("beatReviewList");
        list.innerHTML = "";
        var beats = (data.beats || []).slice(0, 120);
        if (beats.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่พบจังหวะ Beat</div>';
            return;
        }
        beats.forEach(function (b) {
            var row = document.createElement("div");
            row.className = "review-row";
            row.style.borderLeftColor = b.is_drop ? "#787878" : (b.kind === "Snare" ? "#808080" : "#9c9c9c");
            row.innerHTML =
                '<span class="time-link">' + fmtTime(b.time) + '</span>' +
                '<span>#' + b.index + ' — <strong>' + b.kind + '</strong> (Frame ' + b.frame + ')</span>';
            row.addEventListener("click", function () {
                seekPremiere(src.clipSeqStart + (b.time - src.clipMediaIn));
            });
            list.appendChild(row);
        });
    }

    function placeBeatMarkers() {
        if (!lastBeatResult) { return; }
        var src = getActiveSourceMedia();
        var markers = (lastBeatResult.beats || []).map(function (b) {
            var t = (src ? src.clipSeqStart : 0) + (b.time - (src ? src.clipMediaIn : 0));
            return {
                time: t,
                name: "[QX-Beat] " + b.kind + " #" + b.index,
                comments: "BPM " + lastBeatResult.bpm + " | Frame " + b.frame,
                colorIndex: b.color_index
            };
        });
        global.CepBridge.callHost("placeMarkers", [markers, "[QX-Beat]"]).then(function (out) {
            setFooter("ปัก Beat Markers (Tick-Exact) สำเร็จ " + out.created + " จุด");
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    function clearBeatMarkers() {
        global.CepBridge.callHost("clearMarkersByPrefix", ["[QX-Beat]"]).then(function (out) {
            setFooter("ลบ Beat Markers แล้ว (" + out.removed + " จุด)");
        }).catch(function (err) { setFooter(err.message, true); });
    }

    /* ---------------- TAB 4: THAI SUBTITLE ---------------- */
    function renderGlossaryTags() {
        var st = global.AppState.get();
        var container = $("glossaryList");
        container.innerHTML = "";
        (st.customGlossary || []).forEach(function (g, idx) {
            var tag = document.createElement("span");
            tag.className = "g-tag";
            tag.innerHTML = g.wrong + " → <strong>" + g.correct + '</strong> <a href="#" style="color:#787878;">×</a>';
            tag.querySelector("a").addEventListener("click", function (ev) {
                ev.preventDefault();
                var next = st.customGlossary.slice();
                next.splice(idx, 1);
                global.AppState.update({ customGlossary: next });
                renderGlossaryTags();
            });
            container.appendChild(tag);
        });
    }

    function runTranscribe() {
        var src = getActiveSourceMedia();
        if (!src) {
            setFooter("กรุณาเลือกคลิปใน Timeline หรือเลือกไฟล์ก่อนครับ", true);
            return;
        }
        var st = global.AppState.get();
        var glossaryFile = global.AiClient.writeCustomGlossaryFile(st.customGlossary || []);
        var path = global.CepBridge.nodePath;
        var outSrt = path
            ? path.join(global.CepBridge.getExtensionRoot(), ".cache", "qorex_subtitles.srt")
            : "qorex_subtitles.srt";

        var args = [
            "--input", src.path,
            "--track", $("selectSpeechTrack").value,
            "--model", $("selWhisperModel").value,
            "--language", "th",
            "--max-words", $("rngMaxWords").value,
            "--speakers", $("chkSpeakerColor").checked ? "2" : "1",
            "--out-srt", outSrt
        ];
        if (glossaryFile) { args.push("--glossary", glossaryFile); }
        if ($("chkIsolateSub").checked) { args.push("--isolate-vocals"); }
        if (!$("chkSubVadGate").checked) { args.push("--no-vad-gate"); }

        setProgress(true, 8, "กำลังโหลดโมเดล Whisper & PyThaiNLP (RTX GPU)...");
        return global.AiClient.runCommand("transcribe", args, function (pct, _st, msg) {
            setProgress(true, pct, msg);
        }).then(function (res) {
            setProgress(false);
            lastSubResult = res.data;
            if (lastSubResult && Array.isArray(lastSubResult.cues)) {
                lastSubResult.cues = normalizeSubtitleCues(lastSubResult.cues);
                lastSubResult.cues = dedupeSubtitleCues(lastSubResult.cues);
            }
            renderSubReview(res.data, src);
            if (global.SubtitlesManager && global.SubtitlesManager.setExternalCues) {
                global.SubtitlesManager.setExternalCues(res.data);
            }
            $("btnExportSrt").disabled = false;
            $("btnApplyPopupMogrt").disabled = false;
            $("btnScanCensor").disabled = false;
            setFooter("ถอดซับสำเร็จ " + res.data.cue_count + " บรรทัด (Low-confidence: " + res.data.low_confidence_count + ")");
            return res.data;
        }).catch(function (err) {
            setProgress(false);
            setFooter(err.message, true);
            throw err;
        });
    }

    function renderSubReview(data, src) {
        var list = $("subReviewList");
        list.innerHTML = "";
        var cues = data.cues || [];
        $("subStatsText").textContent = cues.length + " บรรทัด (เตือน " + data.low_confidence_count + ")";
        if (cues.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่พบเสียงพูดในคลิป</div>';
            return;
        }

        cues.forEach(function (cue) {
            var row = document.createElement("div");
            row.className = "review-row" + (cue.low_confidence ? " low-conf" : "");
            var confPct = Math.round((cue.confidence || 0.85) * 100);
            row.innerHTML =
                '<span class="spk-dot" style="background:' + (cue.color || "#9c9c9c") + '" title="' + (cue.speaker_label || "") + '"></span>' +
                '<span class="time-link">' + fmtTime(cue.start) + '</span>' +
                '<input class="sub-edit-input" type="text" value="' + String(cue.text || "").replace(/"/g, "&quot;") + '" />' +
                '<span class="conf-pill ' + (cue.low_confidence ? "warn" : "") + '">' + confPct + '%</span>';

            var input = row.querySelector("input");
            input.addEventListener("input", function () {
                cue.text = input.value;
            });
            input.addEventListener("click", function (ev) {
                ev.stopPropagation();
                seekPremiere(src.clipSeqStart + (cue.start - src.clipMediaIn));
            });
            row.addEventListener("click", function () {
                seekPremiere(src.clipSeqStart + (cue.start - src.clipMediaIn));
            });
            list.appendChild(row);
        });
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

    function writeEditedSrtAndImport() {
        if (!lastSubResult || !lastSubResult.cues) { return; }
        var src = getActiveSourceMedia();
        var offset = src ? (src.clipSeqStart - src.clipMediaIn) : 0;
        var lines = [];
        var srtIndex = 1;
        (lastSubResult.cues || []).forEach(function (c) {
            var nc = normalizeSubtitleCue(c);
            if (!nc || !nc.text) { return; }
            lines.push(String(srtIndex));
            srtIndex += 1;
            lines.push(formatSrtTime(Math.max(0, nc.start + offset)) + " --> " + formatSrtTime(Math.max(0.2, nc.end + offset)));
            lines.push(nc.text);
            lines.push("");
        });

        var fs = global.CepBridge.nodeFs;
        var path = global.CepBridge.nodePath;
        var srtPath = lastSubResult.srt_path || (path
            ? path.join(global.CepBridge.getExtensionRoot(), ".cache", "qorex_subtitles.srt")
            : "qorex_subtitles.srt");
        if (fs && path) {
            fs.mkdirSync(path.dirname(srtPath), { recursive: true });
            fs.writeFileSync(srtPath, lines.join("\n"), "utf8");
        }

        return global.CepBridge.callHost("importSrtCaptions", [srtPath, true]).then(function (out) {
            setFooter(out.captionTrackCreated
                ? "นำเข้า SRT และสร้าง Caption Track เรียบร้อย!"
                : "นำเข้าไฟล์ SRT เข้า Project Bin (QoreX_Captions) แล้ว — ลากลง Caption Track ได้เลย");
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    function renderCensorTags() {
        var st = global.AppState.get();
        var container = $("censorWordTags");
        if (!container) { return; }
        container.innerHTML = "";
        (st.customCensorWords || []).forEach(function (word, idx) {
            var tag = document.createElement("span");
            tag.className = "g-tag";
            tag.innerHTML = word + ' <a href="#" style="color:#787878;">×</a>';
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

    function runCensorScan() {
        if (!lastSubResult || !lastSubResult.cues || lastSubResult.cues.length === 0) {
            setFooter("กรุณาถอดซับด้านบนก่อนสแกนคำหยาบครับ", true);
            return;
        }
        var fs = global.CepBridge.nodeFs;
        var path = global.CepBridge.nodePath;
        var root = global.CepBridge.getExtensionRoot();
        var cacheDir = path ? path.join(root, ".cache") : ".";
        var cuesJsonPath = path ? path.join(cacheDir, "censor_cues_tmp.json") : "censor_cues_tmp.json";
        var customPath = path ? path.join(cacheDir, "censor_custom_tmp.json") : "censor_custom_tmp.json";
        var beepOut = path ? path.join(cacheDir, "censor_beep.wav") : "censor_beep.wav";
        var st = global.AppState.get();

        if (fs && path) {
            fs.mkdirSync(cacheDir, { recursive: true });
            fs.writeFileSync(cuesJsonPath, JSON.stringify(lastSubResult.cues), "utf8");
            fs.writeFileSync(customPath, JSON.stringify(st.customCensorWords || []), "utf8");
        }

        return global.AiClient.runCommand("censor-scan", [
            "--cues-json", cuesJsonPath,
            "--custom-words-json", customPath,
            "--beep-out", beepOut
        ]).then(function (res) {
            lastCensorResult = res.data;
            renderCensorReview();
            setFooter("พบคำต้องเซ็นเซอร์ทั้งหมด " + res.data.censor_count + " จุด");
            return res.data;
        }).catch(function (err) {
            setFooter(err.message, true);
            throw err;
        });
    }

    function renderCensorReview() {
        var list = $("censorReviewList");
        var hits = (lastCensorResult && lastCensorResult.hits) || [];
        var src = getActiveSourceMedia();
        var offset = src ? (src.clipSeqStart - src.clipMediaIn) : 0;
        var enabled = hits.filter(function (h) { return h._enabled !== false; });

        $("btnApplyCensorBeeps").textContent = "2. วางเสียง Beep + Mute (" + enabled.length + ")";
        $("btnApplyCensorBeeps").disabled = enabled.length === 0;

        list.innerHTML = "";
        if (hits.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่พบคำต้องเซ็นเซอร์ในซับไตเติล</div>';
            return;
        }
        hits.forEach(function (h) {
            h._enabled = h._enabled !== false;
            var row = document.createElement("div");
            row.className = "review-row low-conf";
            row.innerHTML =
                '<input type="checkbox" ' + (h._enabled ? "checked" : "") + ' />' +
                '<span class="time-link">' + fmtTime(Math.max(0, h.start + offset)) + '</span>' +
                '<span><strong>' + (h.matched_words || []).join(", ") + '</strong> — ' + h.context_text + '</span>';
            row.querySelector("input").addEventListener("click", function (ev) {
                ev.stopPropagation();
                h._enabled = ev.target.checked;
                renderCensorReview();
            });
            row.addEventListener("click", function () {
                seekPremiere(Math.max(0, h.start + offset));
            });
            list.appendChild(row);
        });
    }

    function applyCensorBeepsToTimeline() {
        if (!lastCensorResult || !lastCensorResult.hits) { return; }
        var src = getActiveSourceMedia();
        var offset = src ? (src.clipSeqStart - src.clipMediaIn) : 0;
        var events = lastCensorResult.hits.filter(function (h) { return h._enabled !== false; }).map(function (h) {
            return {
                start: Math.max(0, h.start + offset),
                end: Math.max(0.2, h.end + offset)
            };
        });
        if (events.length === 0) { return; }

        var sfxTrack = Number($("selSfxTrack").value || 2);
        var dlgTrack = Number($("selectSpeechTrack").value >= 0 ? $("selectSpeechTrack").value : 0);
        global.CepBridge.callHost("applyCensorBeeps", [
            events,
            lastCensorResult.beep_wav_path,
            sfxTrack,
            dlgTrack
        ]).then(function (out) {
            setFooter("วางเสียง Beep + Mute สำเร็จ " + out.beepCount + " จุด ลง " + out.track);
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    /* ---------------- TAB 5: SFX SOUNDBOARD ---------------- */
    function loadSfxFolder(folderPath) {
        sfxCatalog = global.SfxManager.scanFolder(folderPath);
        $("sfxFolderLabel").textContent = folderPath;
        renderSfxCategories();
        renderSfxGrid();
    }

    function renderSfxCategories() {
        var bar = $("sfxCategoryPills");
        bar.innerHTML = "";
        sfxCatalog.categories.forEach(function (cat) {
            var pill = document.createElement("span");
            pill.className = "pill" + (cat === activeSfxCategory ? " active" : "");
            pill.textContent = cat === "Favorites" ? "★ Favorites" : cat;
            pill.addEventListener("click", function () {
                activeSfxCategory = cat;
                renderSfxCategories();
                renderSfxGrid();
            });
            bar.appendChild(pill);
        });
    }

    function renderSfxGrid() {
        var grid = $("sfxGrid");
        var query = $("txtSfxSearch").value.trim().toLowerCase();
        var favs = global.AppState.get().sfxFavorites || [];
        var filtered = sfxCatalog.items.filter(function (item) {
            if (activeSfxCategory === "Favorites" && favs.indexOf(item.path) < 0) { return false; }
            if (activeSfxCategory !== "All" && activeSfxCategory !== "Favorites" && item.category !== activeSfxCategory) { return false; }
            if (query && item.name.toLowerCase().indexOf(query) < 0) { return false; }
            return true;
        });

        grid.innerHTML = "";
        if (filtered.length === 0) {
            grid.innerHTML = '<div class="empty-state" style="grid-column:span 2;">ไม่พบไฟล์เสียงในหมวดหมู่นี้</div>';
            return;
        }

        filtered.forEach(function (item) {
            var isFav = favs.indexOf(item.path) >= 0;
            var card = document.createElement("div");
            card.className = "sfx-card";
            card.title = "คลิกเพื่อวางลง Timeline ทันที: " + item.path;
            card.innerHTML =
                '<span class="sfx-name">' + item.name + '</span>' +
                '<div class="sfx-actions">' +
                '<button class="icon-btn btn-preview" title="ฟังตัวอย่าง">▶</button>' +
                '<button class="icon-btn btn-fav ' + (isFav ? "fav" : "") + '" title="Favorite">★</button>' +
                '</div>';

            card.querySelector(".btn-preview").addEventListener("click", function (ev) {
                ev.stopPropagation();
                global.SfxManager.togglePreview(item.path, $("rngSfxGain").value);
            });
            card.querySelector(".btn-fav").addEventListener("click", function (ev) {
                ev.stopPropagation();
                var cur = global.AppState.get().sfxFavorites || [];
                var idx = cur.indexOf(item.path);
                var next = idx >= 0 ? cur.filter(function (p) { return p !== item.path; }) : cur.concat([item.path]);
                global.AppState.update({ sfxFavorites: next });
                renderSfxGrid();
            });
            card.addEventListener("click", function () {
                global.CepBridge.callHost("insertSfxAtPlayhead", [
                    item.path,
                    Number($("selSfxTrack").value || 2),
                    Number($("rngSfxGain").value || 0),
                    $("chkSfxDucking").checked,
                    Number($("rngDuckDb").value || -10),
                    Number($("selectSpeechTrack").value >= 0 ? $("selectSpeechTrack").value : 0)
                ]).then(function (out) {
                    setFooter("วาง SFX '" + item.name + "' ลง " + out.track + (out.ducked ? " (Auto-Ducked)" : ""));
                }).catch(function (err) {
                    setFooter(err.message, true);
                });
            });
            grid.appendChild(card);
        });
    }

    /* ---------------- TAB 6: KOREV SEQUENCE PRESETS + AUTO HEALTH ---------------- */
    var KOREV_SEQ_PRESETS = {
        korev_4k60: { label: "KoreV 4K 60fps", width: 3840, height: 2160, fps: 60, audio: 48000 },
        korev_4k30: { label: "KoreV 4K 30fps", width: 3840, height: 2160, fps: 30, audio: 48000 },
        korev_2k60: { label: "KoreV 2K 60fps", width: 2560, height: 1440, fps: 60, audio: 48000 },
        korev_1080p60: { label: "KoreV Full HD 60fps", width: 1920, height: 1080, fps: 60, audio: 48000 },
        korev_1080p30: { label: "KoreV Full HD 30fps", width: 1920, height: 1080, fps: 30, audio: 48000 },
        korev_vertical60: { label: "KoreV Vertical 60fps", width: 1080, height: 1920, fps: 60, audio: 48000 }
    };
    var KOREV_SEQ_PRESET_ORDER = [
        "korev_4k60",
        "korev_4k30",
        "korev_2k60",
        "korev_1080p60",
        "korev_1080p30",
        "korev_vertical60"
    ];
    var SEQ_PRESET_DEFAULT = "korev_2k60";
    var seqAutoFix = { busy: false, doneFor: "" };

    function renderSeqPresetOptions() {
        var sel = $("selSeqPreset");
        if (!sel) { return; }
        var prev = sel.value;
        sel.innerHTML = "";
        KOREV_SEQ_PRESET_ORDER.forEach(function (id) {
            var preset = KOREV_SEQ_PRESETS[id];
            if (!preset) { return; }
            sel.add(new Option(
                preset.label + " — " + preset.width + "×" + preset.height + " @ " + preset.fps + "fps · " + (preset.audio / 1000) + " kHz",
                id
            ));
        });
        sel.add(new Option("Custom — ค่าที่กำหนดเอง", "custom"));
        sel.value = (KOREV_SEQ_PRESETS[prev] || prev === "custom") ? prev : SEQ_PRESET_DEFAULT;
    }

    function getSeqPresetId() {
        var sel = $("selSeqPreset");
        var id = sel ? sel.value : "";
        if (id === "custom") { return "custom"; }
        return KOREV_SEQ_PRESETS[id] ? id : SEQ_PRESET_DEFAULT;
    }

    function getSeqTargetSpec() {
        var id = getSeqPresetId();
        if (id === "custom") {
            var st = global.AppState.get();
            return {
                id: "custom",
                label: "Custom",
                width: Number(st.seqCustomWidth || 2560),
                height: Number(st.seqCustomHeight || 1440),
                fps: Number(st.seqCustomFps || 60),
                audio: Number(st.seqCustomAudio || 48000)
            };
        }
        var preset = KOREV_SEQ_PRESETS[id];
        return {
            id: id,
            label: preset.label,
            width: preset.width,
            height: preset.height,
            fps: preset.fps,
            audio: preset.audio
        };
    }

    function fpsMatchesPreset(presetFps, seqFps) {
        if (Math.abs(presetFps - seqFps) < 0.1) { return true; }
        // NTSC rates come as the 1000/1001 form: 29.97 for 30, 59.94 for 60.
        return Math.abs((presetFps * 1000 / 1001) - seqFps) < 0.1;
    }

    function findMatchingSeqPreset(ctx) {
        if (!ctx) { return null; }
        var width = Number(ctx.width || 0);
        var height = Number(ctx.height || 0);
        var fps = Number(ctx.fps || 0);
        if (!width || !height || !fps) { return null; }
        for (var i = 0; i < KOREV_SEQ_PRESET_ORDER.length; i++) {
            var preset = KOREV_SEQ_PRESETS[KOREV_SEQ_PRESET_ORDER[i]];
            if (preset && preset.width === width && preset.height === height && fpsMatchesPreset(preset.fps, fps)) {
                return {
                    id: KOREV_SEQ_PRESET_ORDER[i],
                    label: preset.label,
                    width: preset.width,
                    height: preset.height,
                    fps: preset.fps,
                    audio: preset.audio
                };
            }
        }
        return null;
    }

    // Paint the Seq tab header, the sequence info line and the badge from one host context.
    function renderSeqContextPanel(ctx) {
        var nameEl = $("seqName");
        if (nameEl) { nameEl.textContent = ctx.sequenceName || "No Sequence"; }
        var metaEl = $("seqMeta");
        if (metaEl) {
            metaEl.textContent = (ctx.width || 2560) + "x" + (ctx.height || 1440) + " @ " + Math.round(ctx.fps || 60) + "fps";
        }
        if ($("seqSetupCurrentInfo")) {
            $("seqSetupCurrentInfo").innerHTML = seqInfoLine(ctx);
        }
        renderSeqMatchBadge(ctx);
    }

    // Pick the preset id that matches the open sequence, or "" when none matches.
    function matchedPresetId(ctx) {
        var match = findMatchingSeqPreset(ctx);
        return match ? match.id : "";
    }

    function selectMatchedSeqPreset(ctx) {
        var id = matchedPresetId(ctx);
        var sel = $("selSeqPreset");
        if (!id) {
            var missMsg = "Sequence " + (ctx.width || 0) + "×" + (ctx.height || 0) + " @ " +
                Math.round(ctx.fps || 0) + "fps ไม่ตรงกับพรีเซ็ต KoreV ใด — เลือกเองได้ด้านบน";
            setFooter(missMsg, true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "warn", title: "ไม่พบพรีเซ็ตที่ตรง", message: missMsg });
            }
            return "";
        }
        if (sel) { sel.value = id; }
        global.AppState.update({ seqPreset: id });
        updateSeqSetupUi();
        var match = findMatchingSeqPreset(ctx);
        var okMsg = "เลือกพรีเซ็ต '" + match.label + "' ที่ตรงกับ Sequence นี้แล้ว (ยังไม่แก้ Sequence — กด 'ใช้พรีเซ็ต KoreV' เมื่อพร้อม)";
        setFooter(okMsg);
        if (global.GlassUI && global.GlassUI.showToast) {
            global.GlassUI.showToast({ type: "success", title: "เลือกพรีเซ็ตที่ตรงแล้ว", message: okMsg });
        }
        return id;
    }

    function useMatchedSeqPreset() {
        var btn = $("btnSeqUseMatchedPreset");
        if (btn) { btn.disabled = true; }
        var done = function () { if (btn) { btn.disabled = false; } };
        global.CepBridge.callHost("getSequenceContext", []).then(function (ctx) {
            seqContext = ctx;
            renderSeqContextPanel(ctx || {});
            selectMatchedSeqPreset(ctx || {});
            done();
        }, function (err) {
            setFooter(err.message, true);
            done();
        });
    }

    function seqInfoLine(ctx) {
        var hzLabel = ctx.audioClockInvalid
            ? '<span style="color:#b8b8b8;">⚠ Audio Clock ผิดปกติ</span>'
            : ((ctx.audioSampleRateHz || 48000) + " Hz");
        return "<span>Sequence: <strong>" + (ctx.sequenceName || "—") + "</strong></span>" +
            "<span>" + (ctx.width || 0) + "×" + (ctx.height || 0) + " @ " + Math.round(ctx.fps || 60) + "fps (ดิบ " + rawFpsLabel(ctx) + ") · " + hzLabel + "</span>";
    }

    function rawFpsLabel(ctx) {
        var fps = ctx ? Number(ctx.fps) : 0;
        if (!fps) { return "0"; }
        return String(parseFloat(fps.toFixed(3)));
    }

    function seqClockLabel(ctx) {
        if (ctx && ctx.audioClockInvalid) { return "⚠ Audio Clock ผิดปกติ"; }
        var hz = (ctx && ctx.audioSampleRateHz) ? ctx.audioSampleRateHz : 48000;
        return Math.round(hz / 1000) + " kHz ปกติ";
    }

    function renderSeqMatchBadge(ctx) {
        var badge = $("seqPresetBadge");
        if (!badge) { return; }
        if (!ctx || !ctx.sequenceName) {
            badge.textContent = "ยังไม่พบ Sequence";
            badge.title = "เปิด Sequence ใน Timeline แล้วกด ↻ Sync";
            badge.className = "chip chip-ai";
            return;
        }
        var dims = (ctx.width || 0) + "×" + (ctx.height || 0) + " @ " + Math.round(ctx.fps || 0) + "fps";
        var clock = seqClockLabel(ctx);
        var raw = "FPS ดิบ: " + rawFpsLabel(ctx) + " · " + (ctx.width || 0) + "×" + (ctx.height || 0) + " · " + clock;
        var match = findMatchingSeqPreset(ctx);
        if (match) {
            badge.textContent = "ตรงกับ " + match.label + " · " + clock;
            badge.title = "Sequence นี้ตรงกับพรีเซ็ต " + match.label + " — " + dims + " · " + raw;
        } else {
            badge.textContent = "ไม่ตรงพรีเซ็ต KoreV · " + dims + " · " + clock;
            badge.title = (ctx.audioClockInvalid
                ? "Sequence นี้ไม่ตรงพรีเซ็ต KoreV ตัวใดเลย และ Audio Clock ผิดปกติ — ซ่อมก่อนหรือเลือกพรีเซ็ตแล้วกด 'ใช้พรีเซ็ต KoreV'"
                : "Sequence นี้ไม่ตรงกับพรีเซ็ต KoreV ตัวใดเลย — เลือกพรีเซ็ตแล้วกด 'ใช้พรีเซ็ต KoreV' เพื่อปรับ") + " · " + raw;
        }
        badge.className = ctx.audioClockInvalid ? "chip chip-warn" : "chip chip-ai";
    }

    function updateSeqSetupUi() {
        renderSeqMatchBadge(seqContext);
    }

    function applySeqSetup(scaleOnly) {
        var spec = getSeqTargetSpec();
        var src = getActiveSourceMedia();
        var mode = $("selSeqApplyMode") ? $("selSeqApplyMode").value : "apply_current";
        var scaleMode = $("selSeqScaleMode") ? $("selSeqScaleMode").value : "keep";
        if (scaleOnly && scaleMode === "keep") {
            scaleMode = "auto_fit";
            if ($("selSeqScaleMode")) { $("selSeqScaleMode").value = scaleMode; }
        }
        var customScalePct = 0;
        if (scaleMode === "auto_fit") {
            customScalePct = Math.round(Math.max(spec.width / 1920, spec.height / 1080) * 10000) / 100;
            scaleMode = "custom";
        }
        var opts = {
            mode: mode,
            width: spec.width,
            height: spec.height,
            fps: spec.fps,
            audioSampleRate: spec.audio,
            sequenceName: $("txtSeqNewName") ? $("txtSeqNewName").value.trim() : "",
            scaleMode: scaleMode,
            customScalePct: customScalePct,
            presetId: spec.id,
            presetLabel: spec.label,
            scaleOnly: Boolean(scaleOnly),
            fallbackMediaPath: src ? src.path : ""
        };
        global.CepBridge.callHost("configureSequence2K", [opts]).then(function (out) {
            var scaleNote = out.scaledClips > 0 ? (" | ปรับ Scale คลิป " + out.scaledClips + " ชิ้น (" + out.scaleApplied + "%)") : "";
            var fixNote = "";
            if (out.autoRepaired) {
                fixNote = " | ซ่อม Clock อัตโนมัติ: " + (out.issues || []).join(", ");
            } else if (out.remainingIssues && out.remainingIssues.length > 0) {
                fixNote = " | ยังค้าง: " + out.remainingIssues.join(", ");
            }
            var head = scaleOnly
                ? ("ปรับ Scale คลิปเป็น " + (out.scaleApplied || 100) + "% (" + out.scaledClips + " คลิป)")
                : ((out.createdNew ? "สร้าง Sequence ใหม่ '" : "ตั้งค่า '") + out.sequenceName + "' เป็น " + out.width + "×" + out.height + " @ " + out.fps + "fps" + scaleNote);
            head += fixNote;
            seqAutoFix.doneFor = "";
            setFooter(head);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "success",
                    title: "อัปเดต Sequence สำเร็จ",
                    message: head + (out.repairedClock ? " (ซ่อม Audio Clock เป็น Time object 48kHz แล้ว)" : "")
                });
            }
            refreshContext();
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    /* ---------------- AUDIO CLOCK REPAIR LOG ---------------- */
    var SEQ_REPAIR_LOG_MAX = 8;
    var SEQ_REPAIR_LOG_KEY = "korev_seq_repair_log";
    var seqRepairLog = [];
    var seqRepairLogLoaded = false;

    function seqRepairStorage() {
        try { return global.localStorage || null; } catch (e) { return null; }
    }

    function storedText(value) {
        return typeof value === "string" ? value : "";
    }

    function storedSnapshot(value) {
        if (!value || typeof value !== "object") { return null; }
        var width = parseInt(value.width, 10) || 0;
        var height = parseInt(value.height, 10) || 0;
        if (!(width > 0) || !(height > 0)) { return null; }
        return {
            width: width,
            height: height,
            fps: parseFloat(value.fps) || 0,
            audioSampleRate: parseInt(value.audioSampleRate, 10) || 0
        };
    }

    // Read the saved history once, so it survives closing the panel.
    function loadSeqRepairLog() {
        if (seqRepairLogLoaded) { return; }
        seqRepairLogLoaded = true;
        var store = seqRepairStorage();
        if (!store) { return; }
        var raw = null;
        try { raw = store.getItem(SEQ_REPAIR_LOG_KEY); } catch (e) { return; }
        if (!raw) { return; }
        var saved = null;
        try { saved = JSON.parse(raw); } catch (e) { return; }
        if (!saved || !saved.length) { return; }
        var kept = [];
        for (var i = 0; i < saved.length && kept.length < SEQ_REPAIR_LOG_MAX; i++) {
            var item = saved[i];
            if (!item || typeof item.report !== "string") { continue; }
            kept.push({
                day: storedText(item.day),
                time: storedText(item.time),
                source: storedText(item.source),
                sequenceName: storedText(item.sequenceName),
                report: item.report,
                before: storedSnapshot(item.before),
                undone: item.undone === true,
                rebuiltClean: item.rebuiltClean === true
            });
        }
        seqRepairLog = kept;
    }

    function saveSeqRepairLog() {
        var store = seqRepairStorage();
        if (!store) { return; }
        try { store.setItem(SEQ_REPAIR_LOG_KEY, JSON.stringify(seqRepairLog)); } catch (e) {}
    }

    function escSeqText(s) {
        return String(s === undefined || s === null ? "" : s)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
    }

    // Say what the clock was before the repair, and what it is now.
    function seqClockChange(out) {
        var fromHz = Number((out && out.previousAudioHz) || 0);
        var toHz = Number((out && out.appliedAudioHz) || 0);
        if (!toHz) { return "ไม่ทราบความถี่ใหม่"; }
        if (fromHz > 0 && fromHz !== toHz) { return fromHz + " → " + toHz + " Hz"; }
        if (fromHz > 0) { return toHz + " Hz (แก้ค่าให้เป็น Time object)"; }
        return "ตั้งค่า " + toHz + " Hz";
    }

    // One line: what changed, and what stayed the same.
    function seqRepairReport(out) {
        var keeps = out.keptWidth && out.keptHeight
            ? "คง " + out.keptWidth + "×" + out.keptHeight + " @ " + Math.round(out.keptFps || 0) + "fps เดิม"
            : "host ไม่ได้ส่งขนาด/FPS เดิมกลับมา";
        return "Audio Clock " + seqClockChange(out) + " · " + keeps;
    }

    function clockStamp() {
        var d = new Date();
        var pad2 = function (n) { return (n < 10 ? "0" : "") + n; };
        return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
    }

    // Local day as YYYY-MM-DD, so a repair on another day is easy to spot.
    function dayStamp(d) {
        var now = d || new Date();
        var pad2 = function (n) { return (n < 10 ? "0" : "") + n; };
        return now.getFullYear() + "-" + pad2(now.getMonth() + 1) + "-" + pad2(now.getDate());
    }

    // What the sequence looked like before the repair, so the row can be undone.
    function seqRepairSnapshot(out) {
        if (!out) { return null; }
        // A rebuilt clean sequence cannot be undone onto the original sequence.
        if (out.rebuiltCleanSequence === true || out.rebuiltClean === true) { return null; }
        return storedSnapshot({
            width: out.previousWidth,
            height: out.previousHeight,
            fps: out.previousFps,
            audioSampleRate: out.previousAudioHz
        });
    }

    function seqUndoPayload(entry) {
        var before = entry && entry.before ? storedSnapshot(entry.before) : null;
        if (!before) { return null; }
        return {
            sequenceName: entry.sequenceName || "",
            width: before.width,
            height: before.height,
            fps: before.fps,
            audioSampleRate: before.audioSampleRate
        };
    }

    function canUndoSeqRepair(entry) {
        if (!entry || !entry.before || entry.undone) { return false; }
        if (entry.rebuiltClean === true) { return false; }
        return true;
    }

    function markSeqRepairUndone(index) {
        var entry = seqRepairLog[index];
        if (!entry) { return null; }
        entry.undone = true;
        saveSeqRepairLog();
        renderSeqRepairLog();
        return entry;
    }

    function undoSeqRepair(index) {
        var entry = seqRepairLog[index];
        var payload = seqUndoPayload(entry);
        if (!payload) {
            setFooter("แถวนี้ไม่มีค่าก่อนหน้าให้ย้อนกลับ", true);
            return;
        }
        setFooter("กำลังย้อนกลับ '" + payload.sequenceName + "' เป็น " + payload.width + "×" + payload.height + " @ " +
            Math.round(payload.fps) + "fps...");
        global.CepBridge.callHost("restoreSequenceSettings", [payload]).then(function (out) {
            markSeqRepairUndone(index);
            var msg = "ย้อนกลับ '" + out.sequenceName + "' เป็น " + out.width + "×" + out.height + " @ " +
                Math.round(out.fps) + "fps · " + out.audioSampleRateHz + " Hz แล้ว";
            setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "success",
                    title: "ย้อนกลับการซ่อมแล้ว",
                    message: msg,
                    durationMs: 7000
                });
            }
            refreshContext();
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    // Show the day only when the repair was not today.
    function seqLogTimeLabel(entry) {
        var time = storedText(entry && entry.time);
        var day = storedText(entry && entry.day);
        if (!day || day === dayStamp()) { return time; }
        return time ? (day + " " + time) : day;
    }

    function renderSeqRepairLog() {
        loadSeqRepairLog();
        var list = $("seqRepairLogList");
        if (!list) { return; }
        if (seqRepairLog.length === 0) {
            list.innerHTML = '<li class="muted">ยังไม่มีการซ่อม Audio Clock ในรอบนี้</li>';
            return;
        }
        var rows = [];
        for (var i = 0; i < seqRepairLog.length; i++) {
            var entry = seqRepairLog[i];
            var undoBtn = canUndoSeqRepair(entry)
                ? ' <button type="button" class="btn-xs btn-glass" data-sequndo="' + i + '">↩ ย้อนกลับ</button>'
                : (entry.rebuiltClean ? ' <span class="muted">สร้าง Sequence ใหม่แล้ว</span>'
                    : (entry.undone ? ' <span class="muted">ย้อนกลับแล้ว</span>' : ""));
            rows.push('<li><strong>' + escSeqText(seqLogTimeLabel(entry)) + "</strong> · " + escSeqText(entry.source) +
                " · " + escSeqText(entry.sequenceName || "—") + undoBtn +
                '<div class="muted">' + escSeqText(entry.report) + "</div></li>");
        }
        list.innerHTML = rows.join("");
    }

    function recordSeqRepair(out, source) {
        loadSeqRepairLog();
        var entry = {
            day: dayStamp(),
            time: clockStamp(),
            source: source || "อัตโนมัติ",
            sequenceName: out.sequenceName || "",
            report: seqRepairReport(out),
            before: seqRepairSnapshot(out),
            undone: false,
            rebuiltClean: out.rebuiltCleanSequence === true || out.rebuiltClean === true
        };
        seqRepairLog.unshift(entry);
        if (seqRepairLog.length > SEQ_REPAIR_LOG_MAX) { seqRepairLog.length = SEQ_REPAIR_LOG_MAX; }
        saveSeqRepairLog();
        renderSeqRepairLog();
        return entry;
    }

    function clearSeqRepairLog() {
        seqRepairLog = [];
        seqRepairLogLoaded = true;
        saveSeqRepairLog();
        renderSeqRepairLog();
        setFooter("ล้างประวัติการซ่อม Audio Clock แล้ว");
    }

    // Ask first: the history is saved, so a misclick would lose it.
    function requestClearSeqRepairLog() {
        if (seqRepairLog.length === 0) {
            setFooter("ยังไม่มีประวัติให้ล้าง");
            return;
        }
        if (global.GlassUI && global.GlassUI.showToast) {
            global.GlassUI.showToast({
                type: "warn",
                title: "ล้างประวัติการซ่อมทั้งหมด?",
                message: "ประวัติที่บันทึกไว้จะหายถาวร",
                durationMs: 0,
                actions: [
                    { label: "ล้างประวัติ", variant: "btn-danger", onClick: clearSeqRepairLog },
                    { label: "ยกเลิก", onClick: function () {} }
                ]
            });
            return;
        }
        clearSeqRepairLog();
    }

    // Make a cue safe to render, write to SRT, and place on the Timeline.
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

    function undoLastSeqRepair() {
        for (var i = 0; i < seqRepairLog.length; i++) {
            if (canUndoSeqRepair(seqRepairLog[i])) {
                undoSeqRepair(i);
                return true;
            }
        }
        setFooter("ไม่มีรายการที่ย้อนกลับได้", true);
        return false;
    }

    function buildDiagnosticsBundle(hostData) {
        var appState = null;
        try { if (global.AppState && global.AppState.get) { appState = global.AppState.get(); } } catch (e) {}
        return {
            generatedAt: new Date().toISOString(),
            plugin: "KoreV Tools",
            sequenceContext: seqContext,
            repairHistory: seqRepairLog,
            appState: appState,
            manualMediaPath: manualMediaPath,
            lastResults: {
                vad: lastVadResult,
                highlight: lastHighlightResult,
                beat: lastBeatResult,
                subtitles: lastSubResult,
                censor: lastCensorResult
            },
            host: hostData || null
        };
    }

    function writeDiagnosticsBundle(outPath, bundle) {
        var fs = global.CepBridge.nodeFs;
        try {
            if (fs) { fs.writeFileSync(outPath, JSON.stringify(bundle, null, 2), "utf8"); }
        } catch (e) {}
        if (global.SeqPresetCatalog && global.SeqPresetCatalog.diagnostics) {
            global.SeqPresetCatalog.diagnostics.lastPath = outPath;
        }
        return outPath;
    }

    function exportDiagnosticsBundle(hostData) {
        var fs = global.CepBridge.nodeFs;
        var path = global.CepBridge.nodePath;
        var root = global.CepBridge.getExtensionRoot();
        var cacheDir = path ? path.join(root, ".cache") : ".";
        try { if (fs) { fs.mkdirSync(cacheDir, { recursive: true }); } } catch (e) {}
        var outPath = path ? path.join(cacheDir, "korev_diagnostics.json") : "korev_diagnostics.json";

        // Host data may arrive synchronously (tests) or as a promise (Premiere).
        var syncHostData = hostData || null;
        var hostPromise = null;
        if (!syncHostData && global.CepBridge && global.CepBridge.callHost) {
            try {
                var hostRes = global.CepBridge.callHost("getDiagnostics", []);
                if (hostRes && typeof hostRes.then === "function") {
                    hostPromise = hostRes;
                } else if (hostRes) {
                    syncHostData = hostRes.data ? hostRes.data : hostRes;
                }
            } catch (e) {}
        }

        var bundle = buildDiagnosticsBundle(syncHostData);
        writeDiagnosticsBundle(outPath, bundle);

        if (hostPromise) {
            hostPromise.then(function (res) {
                var resolved = (res && res.data) ? res.data : res;
                writeDiagnosticsBundle(outPath, buildDiagnosticsBundle(resolved));
            }).catch(function () {});
        }

        setFooter("บันทึกข้อมูลวินิจฉัยไว้ที่: " + outPath);
        if (global.GlassUI && global.GlassUI.showToast) {
            global.GlassUI.showToast({
                type: "info",
                title: "ส่งออกข้อมูลวินิจฉัยแล้ว",
                message: outPath,
                durationMs: 7000
            });
        }
        return outPath;
    }

    function previewSeqRepair() {
        global.CepBridge.callHost("previewSequenceRepair", [{}]).then(function (out) {
            var msg = "Sequence '" + out.sequenceName + "': " + out.width + "×" + out.height + " @ " + Math.round(out.fps) + "fps, Audio " + (out.audioSampleRateHz || 0) + " Hz";
            if (out.audioClockInvalid) {
                msg += " — พบ Audio Clock ผิดปกติ (กดซ่อมได้)";
            } else {
                msg += " — Audio Clock ปกติ";
            }
            setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: out.audioClockInvalid ? "warn" : "info",
                    title: "ตรวจ Sequence",
                    message: msg,
                    durationMs: 7000
                });
            }
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    function runAutoFixSequence(seqKey) {
        var spec = getSeqTargetSpec();
        seqAutoFix.busy = true;
        seqAutoFix.doneFor = String(seqKey || "");
        showBanner("⚠️ ตรวจพบ Audio Clock เพี้ยน — KoreV กำลังซ่อมเฉพาะ Audio Clock...", true);
        setFooter("ตรวจพบ Audio Clock เพี้ยน — กำลังซ่อมเฉพาะ Audio Clock (ไม่แตะความละเอียด/FPS)...");
        global.CepBridge.callHost("repairAudioClockOnly", [{
            audioSampleRate: spec.audio
        }]).then(function (out) {
            seqAutoFix.busy = false;
            if (out.repaired) { recordSeqRepair(out, "อัตโนมัติ"); }
            var msg = "ซ่อม Audio Clock ของ '" + out.sequenceName + "' แล้ว — " + seqRepairReport(out) +
                " · เหตุผล: " + (out.reason || "Audio Clock ผิดปกติ") +
                " · ไม่ได้สร้าง Sequence ใหม่";
            setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "success",
                    title: "ซ่อม Sequence อัตโนมัติสำเร็จ",
                    message: msg,
                    durationMs: 7000
                });
            }
            refreshContext();
        }).catch(function (err) {
            seqAutoFix.busy = false;
            setFooter(err.message, true);
        });
    }

    function repairSequencePlayback() {
        if (global.GlassUI && global.GlassUI.showToast) {
            setFooter("เลือกวิธีซ่อม Sequence ก่อน");
            global.GlassUI.showToast({
                type: "warn",
                title: "จะซ่อม Sequence อย่างไร?",
                message: "ซ่อมในที่เดิม = แก้เฉพาะ Audio Clock คงความละเอียด/FPS/คลิปเดิม · สร้างสำเนาสะอาด = ได้ Sequence ใหม่ clock ใหม่",
                durationMs: 0,
                actions: [
                    {
                        label: "🔧 ซ่อมในที่เดิม",
                        onClick: function () { runSequenceRepair(false); }
                    },
                    {
                        label: "📄 สร้างสำเนาสะอาด",
                        variant: "btn-primary",
                        onClick: function () { runSequenceRepair(true); }
                    }
                ]
            });
            return;
        }
        runSequenceRepair(false);
    }

    function runSequenceRepair(createCleanCopy) {
        var spec = getSeqTargetSpec();
        if (!createCleanCopy) {
            setFooter("กำลังซ่อมเฉพาะ Audio Clock ของ Sequence เดิม...");
            global.CepBridge.callHost("repairAudioClockOnly", [{ audioSampleRate: spec.audio }]).then(function (out) {
                if (out.repaired) { recordSeqRepair(out, "กดซ่อมเอง"); }
                var msg = out.repaired
                    ? ("ซ่อม Audio Clock ของ '" + out.sequenceName + "' ในที่เดิมแล้ว — " + seqRepairReport(out))
                    : ("Audio Clock ของ '" + out.sequenceName + "' ปกติอยู่แล้ว (" + out.appliedAudioHz + " Hz) — ไม่ได้เปลี่ยนค่าใด");
                setFooter(msg);
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({
                        type: "success",
                        title: "ซ่อม Audio Clock ในที่เดิมแล้ว",
                        message: msg,
                        durationMs: 7500
                    });
                }
                seqAutoFix.doneFor = "";
                refreshContext();
            }).catch(function (err) {
                setFooter(err.message, true);
            });
            return;
        }

        var opts = {
            width: spec.width,
            height: spec.height,
            fps: spec.fps,
            audioSampleRate: spec.audio,
            sequenceName: $("txtSeqNewName") ? $("txtSeqNewName").value.trim() : "",
            createCleanCopy: true
        };
        setFooter("กำลังซ่อม Audio Clock และสร้าง Sequence สำเนาสะอาด...");
        global.CepBridge.callHost("repairActiveSequence", [opts]).then(function (out) {
            var msg = out.rebuiltCleanSequence
                ? ("ซ่อมและสร้าง Sequence สะอาด '" + out.sequenceName + "' (" + out.appliedAudioHz + " Hz · ย้ายคลิป " + out.restoredClips + " ชิ้น) แล้ว")
                : ("ซ่อม Audio Clock ของ '" + out.sequenceName + "' เป็น " + out.appliedAudioHz + " Hz แล้ว — ลองสลับแท็บ Timeline หรือกด Play ดูครับ");
            setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "success",
                    title: "ซ่อม Sequence Audio Clock สำเร็จ",
                    message: msg,
                    durationMs: 7500
                });
            }
            refreshContext();
        }).catch(function (err) {
            setFooter(err.message, true);
        });
    }

    /* ---------------- BOOTSTRAP ---------------- */
    document.addEventListener("DOMContentLoaded", function () {
        bindTabs();
        syncControlsWithState();
        refreshEngineStatus();
        refreshContext();
        bindFxTab();

        bindRangeMirror("rngVadThresh", "lblVadThresh", "vadThreshold");
        bindRangeMirror("rngMinSilence", "lblMinSilence", "minSilenceMs");
        bindRangeMirror("rngPrePad", "lblPrePad", "prePadMs");
        bindRangeMirror("rngPostPad", "lblPostPad", "postPadMs");
        bindRangeMirror("rngHlScore", "lblHlScore", "highlightMinScore");
        bindRangeMirror("rngHlCooldown", "lblHlCooldown", "highlightCooldown");
        bindRangeMirror("rngFxZoom", "lblFxZoom");
        bindRangeMirror("rngFxShake", "lblFxShake");
        bindRangeMirror("rngFxFrames", "lblFxFrames");
        bindRangeMirror("rngFxSlow", "lblFxSlow");
        bindRangeMirror("rngBeatOffset", "lblBeatOffset", "beatOffsetMs");
        bindRangeMirror("rngMaxWords", "lblMaxWords", "maxWordsPerCue");
        bindRangeMirror("rngSfxGain", "lblSfxGain", "sfxGainDb");
        bindRangeMirror("rngDuckDb", "lblDuckDb", "sfxDuckDb");

        $("btnRefreshContext").addEventListener("click", refreshContext);
        $("btnCancelAi").addEventListener("click", function () {
            if (global.AiClient.cancel()) {
                setProgress(false);
                setFooter("ยกเลิกงาน AI แล้ว");
            }
        });
        $("btnClearCache").addEventListener("click", function () {
            global.AiClient.runCommand("clear-cache", []).then(function (r) {
                setFooter("ล้างแคชแล้ว " + r.data.cleared_files + " ไฟล์");
            }).catch(function (err) {
                setFooter(err.message, true);
            });
        });

        function renderWorkerVramButton(ws, eventName) {
            var btn = $("btnUnloadVram");
            if (!btn || !ws) { return; }
            btn.classList.remove("is-warm", "is-loaded", "is-busy");
            var models = ws.loaded_models || [];
            if (ws.state === "busy") {
                btn.classList.add("is-busy");
                btn.textContent = "⚙ AI Busy";
                btn.title = "Persistent AI Worker กำลังทำงานอยู่" + (models.length ? (" · โมเดลในหน่วยความจำ: " + models.join(", ")) : "");
            } else if (ws.has_vram_models) {
                btn.classList.add("is-loaded");
                var mb = Number(ws.vram_reserved_mb || ws.vram_allocated_mb || 0);
                btn.textContent = mb >= 100 ? ("🧹 " + (mb / 1024).toFixed(1) + "GB") : "🧹 VRAM";
                btn.title = "โมเดลค้างใน VRAM: " + models.join(", ") + " — คลิกเพื่อคืน VRAM ทันที (Auto-Unload เมื่อว่าง 8 นาที)";
            } else if (ws.state === "warm") {
                btn.classList.add("is-warm");
                btn.textContent = "⚡ Warm";
                btn.title = "Persistent AI Worker พร้อมทำงานทันที (VRAM ว่าง)" + (ws.has_silero_vad ? " · Silero VAD พร้อมใน RAM" : "");
            } else if (ws.state === "starting") {
                btn.textContent = "⏳ Boot...";
                btn.title = "กำลังสตาร์ท Persistent AI Worker...";
            } else {
                btn.textContent = "⚡ Worker";
                btn.title = "Persistent AI Worker (จะสตาร์ทอัตโนมัติเมื่อใช้งาน)";
            }

            if (eventName === "auto_unloaded" && global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "info",
                    title: "คืน VRAM อัตโนมัติแล้ว",
                    message: "AI Worker พักครบกำหนด จึงเคลียร์โมเดลออกจาก VRAM ให้ Premiere Pro แล้ว"
                });
            }
        }

        if (global.AiClient && global.AiClient.onWorkerStateChange) {
            global.AiClient.onWorkerStateChange(renderWorkerVramButton);
        }
        if ($("btnUnloadVram")) {
            $("btnUnloadVram").addEventListener("click", function () {
                global.AiClient.unloadVram(false).then(function (res) {
                    var unloaded = (res && res.data && res.data.unloaded) || [];
                    var msg = unloaded.length > 0
                        ? ("คืน VRAM สำเร็จ: " + unloaded.join(", "))
                        : "VRAM ว่างอยู่แล้ว (Persistent Worker ยังพร้อมใช้งาน)";
                    setFooter(msg);
                    if (global.GlassUI && global.GlassUI.showToast) {
                        global.GlassUI.showToast({
                            type: "success",
                            title: "VRAM Clean",
                            message: msg
                        });
                    }
                }).catch(function (err) {
                    setFooter(err.message, true);
                });
            });
        }
        // Pre-warm Python AI Worker quietly after UI paints (zero VRAM used until first GPU model call)
        setTimeout(function () {
            if (global.AiClient && global.AiClient.warmStart) {
                global.AiClient.warmStart();
            }
        }, 600);

        $("btnPickMediaFallback").addEventListener("click", function () {
            global.CepBridge.openDialog({
                title: "เลือกไฟล์วิดีโอ/เสียง FiveM",
                fileTypes: ["mp4", "mkv", "mov", "wav", "mp3"]
            }).then(function (p) {
                if (p) {
                    manualMediaPath = p;
                    manualMediaSeqOffset = 0;
                    $("sourceMediaName").textContent = p.split(/[\\/]/).pop();
                    setFooter("เลือกไฟล์อ้างอิง: " + p);
                }
            });
        });

        $("selRoiPreset").addEventListener("change", function () {
            $("txtKillfeedRoi").value = $("selRoiPreset").value;
            global.AppState.update({ killfeedRoi: $("selRoiPreset").value });
        });
        if ($("selHlScanSpeed")) {
            $("selHlScanSpeed").addEventListener("change", function () {
                global.AppState.update({ hlScanSpeed: $("selHlScanSpeed").value });
            });
        }

        $("btnAnalyzeVad").addEventListener("click", runVadAnalyze);
        $("btnApplyCut").addEventListener("click", applyVadToTimeline);
        $("btnScanHighlights").addEventListener("click", runHighlightScan);
        $("btnPlaceHighlightMarkers").addEventListener("click", placeHighlightMarkers);
        if ($("btnClearHighlightMarkers")) { $("btnClearHighlightMarkers").addEventListener("click", clearHighlightMarkers); }

        $("btnAnalyzeBeat").addEventListener("click", runBeatAnalyze);
        $("btnPlaceBeatMarkers").addEventListener("click", placeBeatMarkers);
        if ($("btnClearBeatMarkers")) { $("btnClearBeatMarkers").addEventListener("click", clearBeatMarkers); }
        $("btnBeatApplyPreset").addEventListener("click", function () {
            if (!lastBeatResult || !global.PrfpsetBrowser) { return; }
            global.PrfpsetBrowser.getSelectedPresetDetail().then(function (detail) {
                if (!detail) {
                    setFooter("กรุณาคลิกเลือกพรีเซ็ตในแท็บ ⚡ FX (JayZ Studio) ก่อน 1 ตัวครับ", true);
                    return;
                }
                var src = getActiveSourceMedia();
                var dropBeats = (lastBeatResult.beats || []).filter(function (b) { return b.is_drop; });
                if (dropBeats.length === 0) {
                    dropBeats = (lastBeatResult.beats || []).filter(function (b) { return b.kind === "Kick"; }).slice(0, 12);
                }
                if (dropBeats.length === 0) {
                    dropBeats = (lastBeatResult.beats || []).slice(0, 8);
                }
                var times = dropBeats.map(function (b) {
                    return (src ? src.clipSeqStart : 0) + (b.time - (src ? src.clipMediaIn : 0));
                });
                return global.CepBridge.callHost("applyPrfpsetAtTimes", [
                    detail,
                    times,
                    { sapphireFallback: $("chkPrfpsetFallback").checked }
                ]).then(function (out) {
                    setFooter("วางพรีเซ็ต '" + detail.name + "' ลงจุด Drop สำเร็จ " + out.appliedTimes + " จุด");
                });
            }).catch(function (err) {
                setFooter(err.message, true);
            });
        });

        $("btnAddGlossary").addEventListener("click", function () {
            var wrong = $("txtGlossaryWrong").value.trim();
            var right = $("txtGlossaryRight").value.trim();
            if (!wrong || !right) { return; }
            var cur = global.AppState.get().customGlossary || [];
            global.AppState.update({ customGlossary: cur.concat([{ wrong: wrong, correct: right }]) });
            $("txtGlossaryWrong").value = "";
            $("txtGlossaryRight").value = "";
            renderGlossaryTags();
        });

        $("btnTranscribe").addEventListener("click", runTranscribe);
        $("btnExportSrt").addEventListener("click", writeEditedSrtAndImport);
        $("btnAddCensorWord").addEventListener("click", function () {
            var w = $("txtCensorAdd").value.trim();
            if (!w) { return; }
            var cur = global.AppState.get().customCensorWords || [];
            global.AppState.update({ customCensorWords: cur.concat([w]) });
            $("txtCensorAdd").value = "";
            renderCensorTags();
        });
        $("btnScanCensor").addEventListener("click", runCensorScan);
        $("btnApplyCensorBeeps").addEventListener("click", applyCensorBeepsToTimeline);
        $("selCutActionMode").addEventListener("change", function () {
            global.AppState.update({ cutActionMode: $("selCutActionMode").value });
        });
        $("selCutTravelSpeed").addEventListener("change", function () {
            global.AppState.update({ cutTravelSpeed: $("selCutTravelSpeed").value });
        });
        $("selCombatMode").addEventListener("change", function () {
            global.AppState.update({ combatMode: $("selCombatMode").value });
        });
        $("chkHlVerifyWhisper").addEventListener("change", function () {
            global.AppState.update({ hlVerifyWhisper: $("chkHlVerifyWhisper").checked });
        });
        $("chkSubVadGate").addEventListener("change", function () {
            global.AppState.update({ subVadGate: $("chkSubVadGate").checked });
        });
        $("btnApplyPopupMogrt").addEventListener("click", function () {
            var mogrtPath = $("txtMogrtPath").value.trim();
            if (!mogrtPath) {
                setFooter("กรุณาเลือกไฟล์ .mogrt ในแท็บ FX ก่อนวาง Pop-up MOGRT ครับ", true);
                return;
            }
            if (!lastSubResult || !lastSubResult.cues) { return; }
            var src = getActiveSourceMedia();
            var offset = src ? (src.clipSeqStart - src.clipMediaIn) : 0;
            var shiftedCues = lastSubResult.cues.map(function (c) {
                return Object.assign({}, c, {
                    start: Math.max(0, c.start + offset),
                    end: Math.max(0.2, c.end + offset)
                });
            });
            global.CepBridge.callHost("createPopupCaptionMogrts", [
                shiftedCues,
                mogrtPath,
                Number($("numMogrtTrack").value || 1)
            ]).then(function (out) {
                setFooter("สร้าง Pop-up MOGRT สำเร็จ " + out.placed + " บรรทัด");
            }).catch(function (err) {
                setFooter(err.message, true);
            });
        });

        $("btnPickSfxFolder").addEventListener("click", function () {
            global.CepBridge.openDialog({ title: "เลือกโฟลเดอร์เก็บเสียง SFX", chooseDirectory: true }).then(function (dir) {
                if (dir) {
                    global.AppState.update({ sfxFolder: dir });
                    loadSfxFolder(dir);
                    setFooter("โหลดคลังเสียง SFX: " + dir);
                }
            });
        });
        $("txtSfxSearch").addEventListener("input", renderSfxGrid);

        renderSeqPresetOptions();
        if ($("selSeqPreset")) {
            $("selSeqPreset").addEventListener("change", function () {
                global.AppState.update({ seqPreset: getSeqPresetId() });
                updateSeqSetupUi();
            });
        }
        if ($("chkSeqAutoFix")) {
            $("chkSeqAutoFix").addEventListener("change", function () {
                global.AppState.update({ seqAutoFix: $("chkSeqAutoFix").checked });
                if ($("chkSeqAutoFix").checked) { seqAutoFix.doneFor = ""; }
            });
        }
        if ($("chkCompactPanel")) {
            $("chkCompactPanel").addEventListener("change", function () {
                global.AppState.update({ compactPanel: $("chkCompactPanel").checked });
                document.body.classList.toggle("compact-panel", $("chkCompactPanel").checked);
            });
        }
        ["txtSeqCustomWidth", "txtSeqCustomHeight", "txtSeqCustomFps", "txtSeqCustomAudio"].forEach(function (id) {
            var el = $(id);
            if (!el) { return; }
            el.addEventListener("change", function () {
                var patch = {};
                if (id === "txtSeqCustomWidth") { patch.seqCustomWidth = Number(el.value) || 2560; }
                if (id === "txtSeqCustomHeight") { patch.seqCustomHeight = Number(el.value) || 1440; }
                if (id === "txtSeqCustomFps") { patch.seqCustomFps = Number(el.value) || 60; }
                if (id === "txtSeqCustomAudio") { patch.seqCustomAudio = Number(el.value) || 48000; }
                global.AppState.update(patch);
            });
        });
        if ($("selSeqApplyMode")) {
            $("selSeqApplyMode").addEventListener("change", function () {
                global.AppState.update({ seqApplyMode: $("selSeqApplyMode").value });
            });
        }
        if ($("selSeqScaleMode")) {
            $("selSeqScaleMode").addEventListener("change", function () {
                global.AppState.update({ seqScaleMode: $("selSeqScaleMode").value });
            });
        }
        if ($("btnApplySeq2K")) {
            $("btnApplySeq2K").addEventListener("click", function () { applySeqSetup(false); });
        }
        if ($("btnScaleClips2K")) {
            $("btnScaleClips2K").addEventListener("click", function () { applySeqSetup(true); });
        }
        if ($("btnRepairSeqClock")) {
            $("btnRepairSeqClock").addEventListener("click", repairSequencePlayback);
        }
        if ($("btnPreviewSeqRepair")) {
            $("btnPreviewSeqRepair").addEventListener("click", previewSeqRepair);
        }
        if ($("btnSeqUseMatchedPreset")) {
            $("btnSeqUseMatchedPreset").addEventListener("click", useMatchedSeqPreset);
        }
        if ($("btnClearSeqRepairLog")) {
            $("btnClearSeqRepairLog").addEventListener("click", requestClearSeqRepairLog);
        }
        if ($("btnExportDiagnostics")) {
            $("btnExportDiagnostics").addEventListener("click", exportDiagnosticsBundle);
        }
        if ($("seqRepairLogList")) {
            $("seqRepairLogList").addEventListener("click", function (ev) {
                var target = ev && ev.target;
                var btn = target && target.closest ? target.closest("[data-sequndo]") : null;
                if (!btn) { return; }
                undoSeqRepair(parseInt(btn.getAttribute("data-sequndo"), 10));
            });
        }
        renderSeqRepairLog();

        global.WaveformView.render($("cutWaveformCanvas"), { peaks: [], duration: 1 });
        global.WaveformView.render($("beatWaveformCanvas"), { peaks: [], duration: 1 });
        if (global.KillScanner && global.KillScanner.init) {
            global.KillScanner.init({
                setFooter: setFooter,
                setProgress: setProgress,
                getSeqContext: function () { return seqContext; }
            });
        }
        if (global.PrfpsetBrowser && global.PrfpsetBrowser.init) {
            global.PrfpsetBrowser.init({
                setFooter: setFooter
            });
        }
        if (global.MusicManager && global.MusicManager.init) {
            global.MusicManager.init({
                setFooter: setFooter,
                setProgress: setProgress,
                switchSubTab: activateSubTab,
                getSpeechTrack: function () { return $("selectSpeechTrack").value; },
                getSeqContext: function () { return seqContext; },
                onRepairSequence: repairSequencePlayback,
                sendAudioToBeat: function (audioPath, title, placedSeqStartSec) {
                    manualMediaPath = audioPath;
                    manualMediaSeqOffset = Number(placedSeqStartSec || 0);
                    $("sourceMediaName").textContent = "🎵 " + title;
                    activateSubTab("fivem", "beat");
                    runBeatAnalyze();
                }
            });
        }
        if (global.CreatorTools && global.CreatorTools.init) {
            global.CreatorTools.init({
                setFooter: setFooter,
                setProgress: setProgress,
                getSourceMedia: getActiveSourceMedia,
                getSeqContext: function () { return seqContext; },
                getSubCues: function () {
                    return lastSubResult || (global.SubtitlesManager && global.SubtitlesManager.getLastResult ? global.SubtitlesManager.getLastResult() : null);
                },
                getHighlights: function () { return lastHighlightResult; },
                getBeatResult: function () { return lastBeatResult; },
                getCombatMode: function () { return $("selCombatMode") ? $("selCombatMode").value : "all"; },
                getSpeechTrack: function () { return $("selectSpeechTrack").value; }
            });
        }
        if (global.SubtitlesManager && global.SubtitlesManager.init) {
            global.SubtitlesManager.init({
                setFooter: setFooter,
                setProgress: setProgress,
                getSeqContext: function () { return seqContext; },
                getSourceMedia: getActiveSourceMedia,
                seekPremiere: seekPremiere,
                switchSubTab: activateSubTab,
                getSpeechTrack: function () { return $("selectSpeechTrack").value; },
                renderSharedGlossary: renderGlossaryTags,
                onSubtitlesUpdated: function (d) {
                    lastSubResult = d;
                    if (global.CreatorTools && global.CreatorTools.refreshSourceLists) {
                        global.CreatorTools.refreshSourceLists();
                    }
                }
            });
        }
        if (global.JobQueue && global.JobQueue.init) {
            global.JobQueue.init({
                setFooter: setFooter,
                setProgress: setProgress,
                getSourceMedia: getActiveSourceMedia,
                getSeqContext: function () { return seqContext; },
                runVadStep: function () { return runVadAnalyze(); },
                runHighlightStep: function () { return runHighlightScan(); },
                runTranscribeStep: function () { return runTranscribe(); },
                runCensorStep: function () { return runCensorScan(); },
                applyVadStep: function (mode) { return applyVadToTimeline(mode); },
                placeHighlightMarkersStep: function () { return placeHighlightMarkers(); },
                importSrtStep: function () { return writeEditedSrtAndImport(); }
            });
        }
        if (global.PerfManager && global.PerfManager.init) {
            global.PerfManager.init({
                setFooter: setFooter,
                setProgress: setProgress,
                getSourceMedia: getActiveSourceMedia,
                onRepairSequence: repairSequencePlayback
            });
        }
        if (global.FreeFireTools && global.FreeFireTools.init) {
            global.FreeFireTools.init({
                setFooter: setFooter,
                setProgress: setProgress,
                getSeqContext: function () { return seqContext; },
                getSourceMedia: getActiveSourceMedia,
                seekPremiere: seekPremiere,
                switchSubTab: activateSubTab,
                refreshContext: refreshContext,
                getSpeechTrack: function () { return $("selectSpeechTrack").value; },
                getWhisperModel: function () { return $("selWhisperModel") ? $("selWhisperModel").value : "Systran/faster-whisper-large-v3-turbo"; },
                getCustomMogrtPath: function () { return $("txtMogrtPath") ? $("txtMogrtPath").value.trim() : ""; }
            });
        }
    });
    // Read-only handle for tests and future panels: one list, one matcher.
    global.SeqPresetCatalog = {
        presets: KOREV_SEQ_PRESETS,
        order: KOREV_SEQ_PRESET_ORDER,
        defaultId: SEQ_PRESET_DEFAULT,
        findMatching: findMatchingSeqPreset,
        fpsMatches: fpsMatchesPreset,
        clockLabel: seqClockLabel,
        rawFps: rawFpsLabel,
        seqLine: seqInfoLine,
        matchedPresetId: matchedPresetId,
        renderPanel: renderSeqContextPanel,
        repairLog: {
            clockChange: seqClockChange,
            snapshot: seqRepairSnapshot,
            undoPayload: seqUndoPayload,
            canUndo: canUndoSeqRepair,
            markUndone: markSeqRepairUndone,
            undo: undoSeqRepair,
            day: dayStamp,
            timeLabel: seqLogTimeLabel,
            report: seqRepairReport,
            record: recordSeqRepair,
            entries: function () { loadSeqRepairLog(); return seqRepairLog; },
            load: loadSeqRepairLog,
            save: saveSeqRepairLog,
            storageKey: SEQ_REPAIR_LOG_KEY,
            render: renderSeqRepairLog,
            clear: clearSeqRepairLog,
            requestClear: requestClearSeqRepairLog,
            undoLast: undoLastSeqRepair,
            normalizeCue: normalizeSubtitleCue
        },
        diagnostics: {
            build: buildDiagnosticsBundle,
            export: exportDiagnosticsBundle,
            bundle: buildDiagnosticsBundle,
            lastPath: ""
        }
    };
}(window));
