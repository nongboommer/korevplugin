/* Job Queue Drawer, 1-Click Safe Auto-Apply Pipeline & Multi-File/Clip Batch Runner */
(function (global) {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };
    var fs = global.CepBridge && global.CepBridge.nodeFs;
    var path = global.CepBridge && global.CepBridge.nodePath;

    var deps = {
        setFooter: function () {},
        setProgress: function () {},
        getSourceMedia: function () { return null; },
        getSeqContext: function () { return null; },
        runVadStep: function () { return Promise.reject(new Error("VAD step not wired")); },
        runHighlightStep: function () { return Promise.reject(new Error("Highlight step not wired")); },
        runTranscribeStep: function () { return Promise.reject(new Error("Transcribe step not wired")); },
        runCensorStep: function () { return Promise.reject(new Error("Censor step not wired")); },
        applyVadStep: function () { return Promise.resolve(); },
        placeHighlightMarkersStep: function () { return Promise.resolve(); },
        importSrtStep: function () { return Promise.resolve(); }
    };

    var isOpen = false;
    var activeDrawerTab = "queue"; // "queue" | "pipeline" | "batch"
    var pipelineRunning = false;
    var batchRunning = false;
    var batchItems = []; // { id, path, name, status, note }
    var batchIdSeq = 0;

    function escapeHtml(s) {
        return String(s || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function fmtDurationMs(ms) {
        var sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
        if (sec < 60) { return sec + "s"; }
        return Math.floor(sec / 60) + "m " + (sec % 60) + "s";
    }

    function openDrawer(tabName) {
        if (tabName) {
            switchDrawerTab(tabName);
        }
        isOpen = true;
        var backdrop = $("queueDrawerBackdrop");
        var drawer = $("queueDrawer");
        if (backdrop) { backdrop.classList.remove("hidden"); }
        if (drawer) { drawer.classList.add("open"); }
        renderQueueView(global.AiClient.getQueueSnapshot());
        renderBatchList();
    }

    function closeDrawer() {
        isOpen = false;
        var backdrop = $("queueDrawerBackdrop");
        var drawer = $("queueDrawer");
        if (backdrop) { backdrop.classList.add("hidden"); }
        if (drawer) { drawer.classList.remove("open"); }
    }

    function toggleDrawer(tabName) {
        if (isOpen && (!tabName || tabName === activeDrawerTab)) {
            closeDrawer();
        } else {
            openDrawer(tabName);
        }
    }

    function switchDrawerTab(tabName) {
        activeDrawerTab = tabName || "queue";
        document.querySelectorAll(".qdrawer-tab").forEach(function (btn) {
            btn.classList.toggle("active", btn.getAttribute("data-qtab") === activeDrawerTab);
        });
        document.querySelectorAll(".qdrawer-pane").forEach(function (pane) {
            pane.classList.toggle("active", pane.id === "qpane-" + activeDrawerTab);
        });
    }

    function updateQuickBarBadge(snap) {
        var badge = $("queueCountBadge");
        var btn = $("btnOpenQueue");
        if (!badge || !btn) { return; }
        var totalActive = (snap.active ? 1 : 0) + (snap.pending ? snap.pending.length : 0);
        if (totalActive > 0) {
            badge.textContent = String(totalActive);
            badge.classList.remove("hidden");
            btn.classList.add("has-queue");
        } else {
            badge.textContent = "0";
            badge.classList.add("hidden");
            btn.classList.remove("has-queue");
        }
    }

    function renderQueueView(snap) {
        if (!snap) { return; }
        updateQuickBarBadge(snap);

        var activeEl = $("qActiveContainer");
        var pendingEl = $("qPendingList");
        var histEl = $("qHistoryList");
        if (!activeEl || !pendingEl || !histEl) { return; }

        if (snap.active) {
            var a = snap.active;
            activeEl.innerHTML =
                '<div class="q-job-card is-running">' +
                    '<div class="q-job-top">' +
                        '<div><strong>⚙ ' + escapeHtml(a.label) + '</strong>' +
                        (a.detail ? '<div class="q-job-sub">' + escapeHtml(a.detail) + '</div>' : '') + '</div>' +
                        '<button type="button" class="btn-xs btn-danger" data-qcancel="' + escapeHtml(a.id) + '">Cancel</button>' +
                    '</div>' +
                    '<div class="progress-track" style="margin-top:6px;"><div class="progress-fill" style="width:' + Math.max(4, Math.min(100, a.pct || 0)) + '%;"></div></div>' +
                    '<div class="q-job-sub" style="margin-top:4px;">' + escapeHtml(a.msg || "กำลังประมวลผล...") + ' (' + Math.round(a.pct || 0) + '%)</div>' +
                '</div>';
            var cancelBtn = activeEl.querySelector("[data-qcancel]");
            if (cancelBtn) {
                cancelBtn.addEventListener("click", function () {
                    global.AiClient.cancelJob(a.id);
                    deps.setFooter("ยกเลิกงาน: " + a.label);
                });
            }
        } else {
            activeEl.innerHTML = '<div class="empty-state">ไม่มีงานกำลังรันอยู่ — Persistent Worker พร้อมทำงานทันที</div>';
        }

        var pend = snap.pending || [];
        if ($("qPendingCount")) { $("qPendingCount").textContent = pend.length + " งาน"; }
        pendingEl.innerHTML = "";
        if (pend.length === 0) {
            pendingEl.innerHTML = '<div class="empty-state">ยังไม่มีงานรอคิว (กดสั่งงานจากแท็บไหนก็ได้ จะต่อคิวให้อัตโนมัติ)</div>';
        } else {
            pend.forEach(function (j, idx) {
                var row = document.createElement("div");
                row.className = "q-job-row";
                row.innerHTML =
                    '<div class="q-job-main">' +
                        '<span class="q-idx">#' + (idx + 1) + '</span>' +
                        '<div><div class="q-title">' + escapeHtml(j.label) + '</div>' +
                        (j.detail ? '<div class="q-job-sub">' + escapeHtml(j.detail) + '</div>' : '') + '</div>' +
                    '</div>' +
                    '<div class="q-job-acts">' +
                        '<button type="button" class="icon-btn" data-qmove="-1" title="เลื่อนขึ้น">↑</button>' +
                        '<button type="button" class="icon-btn" data-qmove="1" title="เลื่อนลง">↓</button>' +
                        '<button type="button" class="icon-btn btn-neg" data-qdel="1" title="นำออกจากคิว">×</button>' +
                    '</div>';
                row.querySelector('[data-qmove="-1"]').addEventListener("click", function () {
                    global.AiClient.movePendingJob(j.id, -1);
                });
                row.querySelector('[data-qmove="1"]').addEventListener("click", function () {
                    global.AiClient.movePendingJob(j.id, 1);
                });
                row.querySelector('[data-qdel="1"]').addEventListener("click", function () {
                    global.AiClient.cancelJob(j.id);
                });
                pendingEl.appendChild(row);
            });
        }

        var hist = snap.history || [];
        histEl.innerHTML = "";
        if (hist.length === 0) {
            histEl.innerHTML = '<div class="empty-state">ยังไม่มีประวัติงานในเซสชันนี้</div>';
        } else {
            hist.forEach(function (h) {
                var dur = (h.startedAt && h.finishedAt) ? fmtDurationMs(h.finishedAt - h.startedAt) : "—";
                var badgeCls = h.status === "done" ? "ok" : (h.status === "error" ? "err" : "warn");
                var badgeTxt = h.status === "done" ? "Done" : (h.status === "error" ? "Error" : "Cancel");
                var row = document.createElement("div");
                row.className = "q-job-row is-hist";
                row.innerHTML =
                    '<div class="q-job-main">' +
                        '<span class="q-status-pill ' + badgeCls + '">' + badgeTxt + '</span>' +
                        '<div><div class="q-title">' + escapeHtml(h.label) + '</div>' +
                        '<div class="q-job-sub">' + escapeHtml(h.error || h.detail || ("ใช้เวลา " + dur)) + '</div></div>' +
                    '</div>' +
                    '<span class="q-dur">' + dur + '</span>';
                histEl.appendChild(row);
            });
        }
    }

    /* ---------------- 1-CLICK PIPELINE MACRO (SAFE AUTO-APPLY) ---------------- */
    function runPipelineMacro() {
        if (pipelineRunning) { return; }
        var src = deps.getSourceMedia();
        if (!src) {
            deps.setFooter("กรุณาเลือกคลิปใน Timeline หรือกด 'เลือกไฟล์...' ก่อนรัน Pipeline ครับ", true);
            return;
        }

        var doVad = $("chkPipeVad") && $("chkPipeVad").checked;
        var doHl = $("chkPipeHighlight") && $("chkPipeHighlight").checked;
        var doSub = $("chkPipeSub") && $("chkPipeSub").checked;
        var doCensor = $("chkPipeCensor") && $("chkPipeCensor").checked;
        var autoMarkers = $("chkPipeAutoMarkers") && $("chkPipeAutoMarkers").checked;
        var autoSrt = $("chkPipeAutoSrt") && $("chkPipeAutoSrt").checked;
        var autoRipple = $("chkPipeAutoRipple") && $("chkPipeAutoRipple").checked;

        if (!doVad && !doHl && !doSub && !doCensor) {
            deps.setFooter("กรุณาติ๊กเลือกอย่างน้อย 1 ขั้นตอนใน Pipeline ครับ", true);
            return;
        }

        pipelineRunning = true;
        var btn = $("btnRunPipeline");
        if (btn) {
            btn.disabled = true;
            btn.textContent = "⏳ กำลังรัน Pipeline...";
        }

        var logEl = $("pipelineStatusLog");
        var summary = [];
        var setPipeLog = function (msg) {
            if (logEl) { logEl.textContent = msg; }
            deps.setFooter("[Pipeline] " + msg);
        };

        var chain = Promise.resolve();

        if (doVad) {
            chain = chain.then(function () {
                setPipeLog("1/4 กำลังวิเคราะห์ Auto-Cut Silence (Silero VAD)...");
                return deps.runVadStep();
            }).then(function (vadData) {
                var cnt = (vadData && vadData.cut_segments) ? vadData.cut_segments.length : 0;
                summary.push("VAD " + cnt + " ช่วง");
                if (cnt > 0 && autoRipple) {
                    setPipeLog("กำลังตัด Ripple Delete ตามผล VAD...");
                    return deps.applyVadStep("ripple");
                }
                if (cnt > 0 && autoMarkers) {
                    setPipeLog("กำลังปัก Marker จุดตัด Preview...");
                    return deps.applyVadStep("markers");
                }
            });
        }

        if (doSub) {
            chain = chain.then(function () {
                setPipeLog("2/4 กำลังถอดซับไทย (Whisper GPU + PyThaiNLP)...");
                return deps.runTranscribeStep();
            }).then(function (subData) {
                var cnt = (subData && subData.cue_count) ? subData.cue_count : 0;
                summary.push("ซับ " + cnt + " บรรทัด");
                if (cnt > 0 && autoSrt) {
                    setPipeLog("กำลังนำเข้า SRT เข้า Premiere...");
                    return deps.importSrtStep();
                }
            });
        }

        if (doHl) {
            chain = chain.then(function () {
                setPipeLog("3/4 กำลังสแกน Auto Highlight (ใช้ซับที่ถอดแล้วช่วยจับคำสำคัญ)...");
                return deps.runHighlightStep();
            }).then(function (hlData) {
                var cnt = Number((hlData && hlData.highlight_count) || 0);
                summary.push("Highlight " + cnt + " จุด");
                if (cnt > 0 && autoMarkers) {
                    setPipeLog("กำลังปัก Highlight Markers ลง Timeline...");
                    return deps.placeHighlightMarkersStep();
                }
            });
        }

        if (doCensor) {
            chain = chain.then(function () {
                setPipeLog("4/4 กำลังสแกนคำหยาบ (Auto-Censor)...");
                return deps.runCensorStep();
            }).then(function (cenData) {
                var cnt = Number((cenData && cenData.censor_count) || 0);
                summary.push("Censor " + cnt + " จุด");
            });
        }

        chain.then(function () {
            var doneMsg = "Pipeline เสร็จครบทุกขั้น: " + summary.join(" · ");
            setPipeLog(doneMsg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "success",
                    title: "🚀 1-Click Pipeline เสร็จสมบูรณ์!",
                    message: doneMsg
                });
            }
        }).catch(function (err) {
            setPipeLog("หยุดกลางคัน: " + err.message);
            deps.setFooter("[Pipeline] " + err.message, true);
        }).then(function () {
            pipelineRunning = false;
            if (btn) {
                btn.disabled = false;
                btn.textContent = "🚀 รัน 1-Click Pipeline";
            }
        });
    }

    /* ---------------- MULTI-FILE / MULTI-CLIP BATCH RUNNER ---------------- */
    function addBatchFilePath(filePath) {
        if (!filePath) { return; }
        var exists = batchItems.some(function (it) { return it.path === filePath; });
        if (exists) { return; }
        batchItems.push({
            id: "b_" + (++batchIdSeq),
            path: filePath,
            name: String(filePath).split(/[\\/]/).pop(),
            status: "pending",
            note: "รอเริ่ม"
        });
    }

    function renderBatchList() {
        var list = $("batchFileList");
        if (!list) { return; }
        if ($("batchCountBadge")) {
            $("batchCountBadge").textContent = batchItems.length + " ไฟล์";
        }
        var btnRun = $("btnRunBatch");
        if (btnRun && !batchRunning) {
            btnRun.disabled = batchItems.length === 0;
        }

        list.innerHTML = "";
        if (batchItems.length === 0) {
            list.innerHTML = '<div class="empty-state">ยังไม่มีไฟล์ในคิว Batch — กด "+ เพิ่มไฟล์" หรือ "+ ดึงจาก Timeline"</div>';
            return;
        }

        batchItems.forEach(function (it) {
            var badgeCls = it.status === "done" ? "ok" : (it.status === "error" ? "err" : (it.status === "running" ? "run" : "warn"));
            var badgeTxt = it.status === "done" ? "เสร็จ" : (it.status === "error" ? "พลาด" : (it.status === "running" ? "กำลังทำ" : "รอ"));
            var row = document.createElement("div");
            row.className = "q-job-row";
            row.innerHTML =
                '<div class="q-job-main">' +
                    '<span class="q-status-pill ' + badgeCls + '">' + badgeTxt + '</span>' +
                    '<div><div class="q-title">' + escapeHtml(it.name) + '</div>' +
                    '<div class="q-job-sub">' + escapeHtml(it.note || it.path) + '</div></div>' +
                '</div>' +
                '<button type="button" class="icon-btn btn-neg" title="ลบออก">×</button>';
            row.querySelector(".btn-neg").addEventListener("click", function () {
                if (batchRunning && it.status === "running") { return; }
                batchItems = batchItems.filter(function (x) { return x.id !== it.id; });
                renderBatchList();
            });
            list.appendChild(row);
        });
    }

    function buildBatchSrtPath(mediaPath) {
        if (!path) { return "batch_sub.srt"; }
        var dir = path.dirname(mediaPath);
        var ext = path.extname(mediaPath);
        var base = path.basename(mediaPath, ext);
        return path.join(dir, base + "_qorex.srt");
    }

    function runBatchForSingleItem(item, actionMode) {
        var st = global.AppState.get();
        var speechTrack = $("selectSpeechTrack") ? $("selectSpeechTrack").value : "0";
        var whisperModel = $("selWhisperModel") ? $("selWhisperModel").value : st.whisperModel;
        var glossaryFile = global.AiClient.writeCustomGlossaryFile(st.customGlossary || []);

        var runVad = function () {
            var args = [
                "--input", item.path,
                "--track", speechTrack,
                "--threshold", String(st.vadThreshold || 0.45),
                "--pre-pad", String(st.prePadMs || 150),
                "--post-pad", String(st.postPadMs || 300),
                "--min-silence", String(st.minSilenceMs || 450)
            ];
            if (st.actionGuard !== false) { args.push("--action-guard"); }
            return global.AiClient.runCommand("vad-cut", args, function (pct, _s, msg) {
                item.note = "VAD " + Math.round(pct) + "% · " + msg;
                renderBatchList();
            }, { label: "Batch VAD", detail: item.name });
        };

        var runHl = function () {
            var args = [
                "--input", item.path,
                "--track", speechTrack,
                "--combat-mode", st.combatMode || "all",
                "--min-score", String(st.highlightMinScore || 52),
                "--cooldown", String(st.highlightCooldown || 8),
                "--no-video"
            ];
            return global.AiClient.runCommand("highlight", args, function (pct, _s, msg) {
                item.note = "Highlight " + Math.round(pct) + "% · " + msg;
                renderBatchList();
            }, { label: "Batch Highlight", detail: item.name });
        };

        var runSub = function () {
            var outSrt = buildBatchSrtPath(item.path);
            var args = [
                "--input", item.path,
                "--track", speechTrack,
                "--model", whisperModel,
                "--language", "th",
                "--max-words", String(st.maxWordsPerCue || 4),
                "--speakers", st.speakerColoring ? "2" : "1",
                "--out-srt", outSrt
            ];
            if (glossaryFile) { args.push("--glossary", glossaryFile); }
            return global.AiClient.runCommand("transcribe", args, function (pct, _s, msg) {
                item.note = "Sub " + Math.round(pct) + "% · " + msg;
                renderBatchList();
            }, { label: "Batch Subtitles", detail: item.name }).then(function (res) {
                return { res: res, outSrt: outSrt };
            });
        };

        var runBeat = function () {
            var args = [
                "--input", item.path,
                "--track", speechTrack,
                "--fps", "60",
                "--subdivision", st.beatSubdivision || "1/1",
                "--mode", st.beatMode || "all"
            ];
            return global.AiClient.runCommand("beat", args, function (pct, _s, msg) {
                item.note = "Beat " + Math.round(pct) + "% · " + msg;
                renderBatchList();
            }, { label: "Batch Beat Sync", detail: item.name });
        };

        if (actionMode === "vad") {
            return runVad().then(function (r) {
                return "VAD ตัดเงียบ " + ((r.data.cut_segments || []).length) + " ช่วง (แคชพร้อมใช้)";
            });
        }
        if (actionMode === "highlight") {
            return runHl().then(function (r) {
                return "พบ Highlight " + Number(r.data.highlight_count || 0) + " จุด (แคชพร้อมใช้)";
            });
        }
        if (actionMode === "sub") {
            return runSub().then(function (o) {
                return "ซับ " + Number(o.res.data.cue_count || 0) + " บรรทัด → " + path.basename(o.outSrt);
            });
        }
        if (actionMode === "beat") {
            return runBeat().then(function (r) {
                return "~" + r.data.bpm + " BPM (" + r.data.beat_count + " จุด)";
            });
        }
        // "full": VAD + Sub + Highlight
        var notes = [];
        return runVad().then(function (r) {
            notes.push("VAD " + ((r.data.cut_segments || []).length));
            return runSub();
        }).then(function (o) {
            notes.push("Sub " + Number(o.res.data.cue_count || 0));
            return runHl();
        }).then(function (r) {
            notes.push("HL " + Number(r.data.highlight_count || 0));
            return notes.join(" · ") + " (พร้อมแคช + SRT)";
        });
    }

    function runBatchQueue() {
        if (batchRunning || batchItems.length === 0) { return; }
        var actionMode = $("selBatchAction") ? $("selBatchAction").value : "sub";
        batchRunning = true;
        var btn = $("btnRunBatch");
        if (btn) {
            btn.disabled = true;
            btn.textContent = "⏳ กำลังรัน Batch...";
        }

        var doneCount = 0;
        var errCount = 0;
        var chain = Promise.resolve();

        batchItems.forEach(function (item) {
            if (item.status === "done") { return; }
            chain = chain.then(function () {
                item.status = "running";
                item.note = "กำลังประมวลผล...";
                renderBatchList();
                return runBatchForSingleItem(item, actionMode).then(function (summaryNote) {
                    item.status = "done";
                    item.note = summaryNote;
                    doneCount++;
                    renderBatchList();
                }).catch(function (err) {
                    item.status = "error";
                    item.note = err.message;
                    errCount++;
                    renderBatchList();
                });
            });
        });

        chain.then(function () {
            batchRunning = false;
            if (btn) {
                btn.disabled = batchItems.length === 0;
                btn.textContent = "▶ เริ่มรัน Batch ทั้งหมด";
            }
            var msg = "Batch เสร็จสิ้น: สำเร็จ " + doneCount + " ไฟล์" + (errCount ? (" · พลาด " + errCount + " ไฟล์") : "");
            deps.setFooter(msg, errCount > 0 && doneCount === 0);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: errCount > 0 ? "warn" : "success",
                    title: "Batch Processing เสร็จสิ้น",
                    message: msg
                });
            }
        });
    }

    function init(initDeps) {
        deps = Object.assign(deps, initDeps || {});

        if ($("btnOpenQueue")) {
            $("btnOpenQueue").addEventListener("click", function () { toggleDrawer(); });
        }
        if ($("btnCloseQueueDrawer")) {
            $("btnCloseQueueDrawer").addEventListener("click", closeDrawer);
        }
        if ($("queueDrawerBackdrop")) {
            $("queueDrawerBackdrop").addEventListener("click", closeDrawer);
        }

        document.querySelectorAll(".qdrawer-tab").forEach(function (btn) {
            btn.addEventListener("click", function () {
                switchDrawerTab(btn.getAttribute("data-qtab"));
            });
        });

        if ($("btnQueueCancelAll")) {
            $("btnQueueCancelAll").addEventListener("click", function () {
                global.AiClient.cancelAll();
                deps.setFooter("ยกเลิกคิวงาน AI ทั้งหมดแล้ว");
            });
        }
        if ($("btnQueueClearHist")) {
            $("btnQueueClearHist").addEventListener("click", function () {
                global.AiClient.clearHistory();
            });
        }

        if ($("btnRunPipeline")) {
            $("btnRunPipeline").addEventListener("click", runPipelineMacro);
        }

        if ($("btnBatchAddFile")) {
            $("btnBatchAddFile").addEventListener("click", function () {
                global.CepBridge.openDialog({
                    title: "เลือกไฟล์วิดีโอ/เสียงเพื่อเข้าคิว Batch",
                    fileTypes: ["mp4", "mkv", "mov", "wav", "mp3"]
                }).then(function (filePath) {
                    if (filePath) {
                        addBatchFilePath(filePath);
                        renderBatchList();
                    }
                });
            });
        }

        if ($("btnBatchPullTimeline")) {
            $("btnBatchPullTimeline").addEventListener("click", function () {
                global.CepBridge.callHost("getTimelineClips", [0]).then(function (res) {
                    var clips = (res && res.clips) || [];
                    var added = 0;
                    clips.forEach(function (c) {
                        if (c && c.mediaPath) {
                            var before = batchItems.length;
                            addBatchFilePath(c.mediaPath);
                            if (batchItems.length > before) { added++; }
                        }
                    });
                    if (added === 0) {
                        var src = deps.getSourceMedia();
                        if (src && src.path) {
                            addBatchFilePath(src.path);
                            added = 1;
                        }
                    }
                    renderBatchList();
                    deps.setFooter(added > 0 ? ("ดึงไฟล์จาก Timeline เข้า Batch แล้ว " + added + " ไฟล์") : "ไม่พบคลิปเพิ่มเติมใน Timeline");
                }).catch(function () {
                    var src = deps.getSourceMedia();
                    if (src && src.path) {
                        addBatchFilePath(src.path);
                        renderBatchList();
                        deps.setFooter("เพิ่มคลิปหลักเข้า Batch แล้ว");
                    } else {
                        deps.setFooter("ไม่พบคลิปใน Timeline — กด '+ เพิ่มไฟล์' แทนได้ครับ", true);
                    }
                });
            });
        }

        if ($("btnBatchClear")) {
            $("btnBatchClear").addEventListener("click", function () {
                if (batchRunning) { return; }
                batchItems = [];
                renderBatchList();
            });
        }

        if ($("btnRunBatch")) {
            $("btnRunBatch").addEventListener("click", runBatchQueue);
        }

        if (global.AiClient && global.AiClient.onQueueChange) {
            global.AiClient.onQueueChange(renderQueueView);
        }

        document.addEventListener("keydown", function (ev) {
            if (ev.key === "Escape" && isOpen) {
                closeDrawer();
            }
        });
    }

    global.JobQueue = {
        init: init,
        open: openDrawer,
        close: closeDrawer,
        toggle: toggleDrawer,
        runPipeline: runPipelineMacro
    };
}(window));
