/* Interactive Kill/Symbol Cropper, 2x Zoom Loupe, Server Packs & AI Scanner Controller */
(function (global) {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };
    var fs = global.CepBridge.nodeFs;
    var path = global.CepBridge.nodePath;

    var loadedImage = null;
    var currentFramePath = "";
    var cropNorm = { x: 0.45, y: 0.52, w: 0.10, h: 0.14 }; // normalized [0..1]
    var testMatchBox = null;
    var dragState = null; // { mode: 'move'|'nw'|'ne'|'sw'|'se'|'new', startX, startY, origBox }
    var lastScanResult = null;
    var setStatusFn = function () {};
    var setProgressFn = function () {};
    var getSeqContextFn = function () { return null; };

    function getDirs() {
        var root = global.CepBridge.getExtensionRoot();
        return {
            tplDir: path ? path.join(root, ".cache", "kill_templates") : "",
            negDir: path ? path.join(root, ".cache", "kill_negatives") : "",
            tmpDir: path ? path.join(root, ".cache") : ""
        };
    }

    function ensureDir(dir) {
        if (fs && dir && !fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    function clampBox(b) {
        var x = Math.max(0, Math.min(0.96, b.x));
        var y = Math.max(0, Math.min(0.96, b.y));
        var w = Math.max(0.03, Math.min(1.0 - x, b.w));
        var h = Math.max(0.03, Math.min(1.0 - y, b.h));
        return { x: x, y: y, w: w, h: h };
    }

    function renderCanvas() {
        var canvas = $("killFrameCanvas");
        if (!canvas) { return; }
        var rect = canvas.getBoundingClientRect();
        var w = Math.max(260, Math.floor(rect.width || canvas.clientWidth || 380));
        var h = Math.max(146, Math.floor(w * 9 / 16));
        var dpr = global.devicePixelRatio || 1;
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        var ctx = canvas.getContext("2d");
        ctx.scale(dpr, dpr);

        ctx.fillStyle = "#0e0e0e";
        ctx.fillRect(0, 0, w, h);

        if (loadedImage && loadedImage.complete && loadedImage.naturalWidth > 0) {
            ctx.drawImage(loadedImage, 0, 0, w, h);
        } else {
            ctx.fillStyle = "#727272";
            ctx.font = "11px sans-serif";
            ctx.textAlign = "center";
            ctx.fillText("กด 'ใช้ภาพที่ตำแหน่งนี้ใน Premiere' เพื่อดึงเฟรมมาครอบสัญลักษณ์", w / 2, h / 2);
            ctx.textAlign = "left";
        }

        // Draw matched box from Test Current Frame (green)
        if (testMatchBox) {
            ctx.strokeStyle = "#898989";
            ctx.lineWidth = 2;
            ctx.strokeRect(testMatchBox[0] * w, testMatchBox[1] * h, testMatchBox[2] * w, testMatchBox[3] * h);
        }

        // Draw interactive crop box
        var bx = cropNorm.x * w;
        var by = cropNorm.y * h;
        var bw = cropNorm.w * w;
        var bh = cropNorm.h * h;

        ctx.fillStyle = "rgba(156, 156, 156, 0.14)";
        ctx.fillRect(bx, by, bw, bh);
        ctx.strokeStyle = "#b8b8b8";
        ctx.lineWidth = 2;
        ctx.strokeRect(bx, by, bw, bh);

        // Corner handles
        var hs = 7;
        ctx.fillStyle = "#f2f2f2";
        [
            [bx, by],
            [bx + bw, by],
            [bx, by + bh],
            [bx + bw, by + bh]
        ].forEach(function (pt) {
            ctx.fillRect(pt[0] - hs / 2, pt[1] - hs / 2, hs, hs);
        });
    }

    function updateZoomLoupe(normX, normY, visible) {
        var loupe = $("killZoomLoupe");
        if (!loupe) { return; }
        if (!visible || !loadedImage || !loadedImage.complete || loadedImage.naturalWidth === 0) {
            loupe.classList.add("hidden");
            return;
        }
        loupe.classList.remove("hidden");
        var ctx = loupe.getContext("2d");
        var lw = loupe.width;
        var lh = loupe.height;
        ctx.clearRect(0, 0, lw, lh);

        var iw = loadedImage.naturalWidth;
        var ih = loadedImage.naturalHeight;
        var srcSpanX = Math.max(32, iw * 0.12);
        var srcSpanY = Math.max(32, ih * 0.12);
        var sx = Math.max(0, Math.min(iw - srcSpanX, normX * iw - srcSpanX / 2));
        var sy = Math.max(0, Math.min(ih - srcSpanY, normY * ih - srcSpanY / 2));
        ctx.drawImage(loadedImage, sx, sy, srcSpanX, srcSpanY, 0, 0, lw, lh);

        // Crosshair
        ctx.strokeStyle = "rgba(156, 156, 156, 0.85)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(lw / 2, 0);
        ctx.lineTo(lw / 2, lh);
        ctx.moveTo(0, lh / 2);
        ctx.lineTo(lw, lh / 2);
        ctx.stroke();
    }

    function bindCropperMouse() {
        var canvas = $("killFrameCanvas");
        if (!canvas || canvas._cropBound) { return; }
        canvas._cropBound = true;

        function getNormPos(ev) {
            var r = canvas.getBoundingClientRect();
            return {
                x: Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))),
                y: Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height)))
            };
        }

        canvas.addEventListener("mousedown", function (ev) {
            var p = getNormPos(ev);
            var tol = 0.035;
            var corners = [
                { key: "nw", cx: cropNorm.x, cy: cropNorm.y },
                { key: "ne", cx: cropNorm.x + cropNorm.w, cy: cropNorm.y },
                { key: "sw", cx: cropNorm.x, cy: cropNorm.y + cropNorm.h },
                { key: "se", cx: cropNorm.x + cropNorm.w, cy: cropNorm.y + cropNorm.h }
            ];
            var hitCorner = corners.find(function (c) {
                return Math.abs(p.x - c.cx) <= tol && Math.abs(p.y - c.cy) <= tol;
            });

            if (hitCorner) {
                dragState = { mode: hitCorner.key, startX: p.x, startY: p.y, orig: Object.assign({}, cropNorm) };
            } else if (
                p.x >= cropNorm.x && p.x <= cropNorm.x + cropNorm.w &&
                p.y >= cropNorm.y && p.y <= cropNorm.y + cropNorm.h
            ) {
                dragState = { mode: "move", startX: p.x, startY: p.y, orig: Object.assign({}, cropNorm) };
            } else {
                dragState = { mode: "new", startX: p.x, startY: p.y, orig: { x: p.x, y: p.y, w: 0.03, h: 0.03 } };
            }
            updateZoomLoupe(p.x, p.y, true);
        });

        global.addEventListener("mousemove", function (ev) {
            if (!dragState) { return; }
            var p = getNormPos(ev);
            var dx = p.x - dragState.startX;
            var dy = p.y - dragState.startY;
            var o = dragState.orig;

            if (dragState.mode === "move") {
                cropNorm = clampBox({
                    x: Math.min(1 - o.w, Math.max(0, o.x + dx)),
                    y: Math.min(1 - o.h, Math.max(0, o.y + dy)),
                    w: o.w,
                    h: o.h
                });
            } else if (dragState.mode === "new") {
                cropNorm = clampBox({
                    x: Math.min(dragState.startX, p.x),
                    y: Math.min(dragState.startY, p.y),
                    w: Math.max(0.03, Math.abs(p.x - dragState.startX)),
                    h: Math.max(0.03, Math.abs(p.y - dragState.startY))
                });
            } else if (dragState.mode === "se") {
                cropNorm = clampBox({ x: o.x, y: o.y, w: Math.max(0.03, o.w + dx), h: Math.max(0.03, o.h + dy) });
            } else if (dragState.mode === "nw") {
                var nx = Math.min(o.x + o.w - 0.03, Math.max(0, o.x + dx));
                var ny = Math.min(o.y + o.h - 0.03, Math.max(0, o.y + dy));
                cropNorm = clampBox({ x: nx, y: ny, w: o.x + o.w - nx, h: o.y + o.h - ny });
            } else if (dragState.mode === "ne") {
                var ny2 = Math.min(o.y + o.h - 0.03, Math.max(0, o.y + dy));
                cropNorm = clampBox({ x: o.x, y: ny2, w: Math.max(0.03, o.w + dx), h: o.y + o.h - ny2 });
            } else if (dragState.mode === "sw") {
                var nx2 = Math.min(o.x + o.w - 0.03, Math.max(0, o.x + dx));
                cropNorm = clampBox({ x: nx2, y: o.y, w: o.x + o.w - nx2, h: Math.max(0.03, o.h + dy) });
            }
            renderCanvas();
            updateZoomLoupe(p.x, p.y, true);
        });

        global.addEventListener("mouseup", function () {
            if (dragState) {
                dragState = null;
                updateZoomLoupe(0, 0, false);
            }
        });
    }

    function loadFrameImage(pngPath) {
        currentFramePath = pngPath;
        testMatchBox = null;
        var img = new Image();
        img.onload = function () {
            loadedImage = img;
            renderCanvas();
        };
        img.src = "file:///" + String(pngPath).replace(/\\/g, "/") + "?t=" + Date.now();
    }

    function capturePremiereFrame() {
        var dirs = getDirs();
        ensureDir(dirs.tmpDir);
        var outPng = path ? path.join(dirs.tmpDir, "playhead_frame.png") : "playhead_frame.png";

        setStatusFn("กำลังจับภาพจากตำแหน่ง Playhead ใน Premiere...");
        global.CepBridge.callHost("capturePlayheadFrame", [outPng]).then(function (info) {
            var realPng = (info && info.pngPath) ? info.pngPath : outPng;
            if (info.capturedByPremiere && fs && fs.existsSync(realPng)) {
                loadFrameImage(realPng);
                setStatusFn("จับภาพเฟรมที่ " + Number(info.playheadSeconds || 0).toFixed(2) + "s เรียบร้อย");
                return;
            }
            if (info.fallbackMediaPath) {
                return global.AiClient.runCommand("grab-frame", [
                    "--input", info.fallbackMediaPath,
                    "--time", String(info.fallbackMediaTime || 0),
                    "--out", outPng
                ]).then(function (res) {
                    loadFrameImage(res.data.png_path);
                    setStatusFn("ดึงเฟรมจากคลิปต้นฉบับสำเร็จ");
                });
            }
            setStatusFn("ไม่พบคลิปที่ตำแหน่ง Playhead — สามารถใช้ '+ เพิ่มจากไฟล์ภาพ' แทนได้", true);
        }).catch(function (err) {
            setStatusFn(err.message, true);
        });
    }

    function saveCurrentCropAsTemplate() {
        if (!loadedImage || !loadedImage.complete || loadedImage.naturalWidth === 0) {
            setStatusFn("กรุณากด 'ใช้ภาพที่ตำแหน่งนี้ใน Premiere' ก่อนครอบสัญลักษณ์ครับ", true);
            return;
        }
        var iw = loadedImage.naturalWidth;
        var ih = loadedImage.naturalHeight;
        var sx = Math.max(0, Math.round(cropNorm.x * iw));
        var sy = Math.max(0, Math.round(cropNorm.y * ih));
        var sw = Math.max(12, Math.round(cropNorm.w * iw));
        var sh = Math.max(12, Math.round(cropNorm.h * ih));

        var off = document.createElement("canvas");
        off.width = sw;
        off.height = sh;
        off.getContext("2d").drawImage(loadedImage, sx, sy, sw, sh, 0, 0, sw, sh);

        var dataUrl = off.toDataURL("image/png");
        var id = "sym_" + Date.now();
        var dirs = getDirs();
        ensureDir(dirs.tplDir);
        var filePath = path ? path.join(dirs.tplDir, id + ".png") : (id + ".png");

        if (fs) {
            var base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
            fs.writeFileSync(filePath, Buffer.from(base64, "base64"));
        }

        var st = global.AppState.get();
        var cur = st.killTemplates || [];
        var next = cur.concat([{
            id: id,
            name: "Symbol #" + (cur.length + 1),
            path: filePath,
            previewDataUrl: dataUrl,
            roi_norm: [
                Number(cropNorm.x.toFixed(4)),
                Number(cropNorm.y.toFixed(4)),
                Number(cropNorm.w.toFixed(4)),
                Number(cropNorm.h.toFixed(4))
            ],
            source_width: iw,
            source_height: ih,
            enabled: true
        }]);
        global.AppState.update({ killTemplates: next });
        renderTemplateGallery();
        setStatusFn("บันทึกสัญลักษณ์ #" + next.length + " แล้ว");
    }

    function renderTemplateGallery() {
        var gallery = $("killTemplateGallery");
        if (!gallery) { return; }
        var templates = global.AppState.get().killTemplates || [];
        gallery.innerHTML = "";

        if (templates.length === 0) {
            gallery.innerHTML = '<span class="muted">ยังไม่มีสัญลักษณ์ — ลากกรอบด้านบนแล้วกดบันทึก หรือเพิ่มจากไฟล์ภาพ</span>';
            return;
        }

        templates.forEach(function (tpl, idx) {
            var card = document.createElement("div");
            card.className = "tpl-thumb" + (tpl.enabled ? " active" : "");
            var imgSrc = tpl.previewDataUrl || ("file:///" + String(tpl.path).replace(/\\/g, "/"));
            card.innerHTML =
                '<input type="checkbox" class="tpl-chk" ' + (tpl.enabled ? "checked" : "") + ' />' +
                '<button class="tpl-del" title="ลบสัญลักษณ์">×</button>' +
                '<img src="' + imgSrc + '" alt="' + tpl.name + '" />';

            card.querySelector(".tpl-chk").addEventListener("change", function (ev) {
                var list = (global.AppState.get().killTemplates || []).slice();
                list[idx] = Object.assign({}, list[idx], { enabled: ev.target.checked });
                global.AppState.update({ killTemplates: list });
                renderTemplateGallery();
            });
            card.querySelector(".tpl-del").addEventListener("click", function () {
                var list = (global.AppState.get().killTemplates || []).slice();
                list.splice(idx, 1);
                global.AppState.update({ killTemplates: list });
                renderTemplateGallery();
            });
            gallery.appendChild(card);
        });
    }

    function testCurrentFrame() {
        if (!currentFramePath || (fs && !fs.existsSync(currentFramePath))) {
            setStatusFn("ยังไม่มีภาพเฟรมปัจจุบัน — กดดึงภาพจาก Premiere ก่อนทดสอบครับ", true);
            return;
        }
        var st = global.AppState.get();
        var enabled = (st.killTemplates || []).filter(function (t) { return t.enabled; });
        if (enabled.length === 0) {
            setStatusFn("กรุณาเลือก/บันทึกสัญลักษณ์อย่างน้อย 1 รูปก่อนทดสอบครับ", true);
            return;
        }
        var dirs = getDirs();
        ensureDir(dirs.tmpDir);
        var cfgPath = path ? path.join(dirs.tmpDir, "kill_test_cfg.json") : "kill_test_cfg.json";
        if (fs) {
            fs.writeFileSync(cfgPath, JSON.stringify({
                templates: enabled,
                negatives: st.killNegativeTemplates || [],
                region_lock: $("chkKillRegionLock").checked
            }), "utf8");
        }

        global.AiClient.runCommand("test-symbol", [
            "--frame", currentFramePath,
            "--config-json", cfgPath
        ]).then(function (res) {
            var data = res.data;
            testMatchBox = data.best_box_norm || null;
            renderCanvas();
            var pill = $("killTestBadge");
            pill.classList.remove("hidden");
            pill.textContent = "Match: " + data.best_score_pct + "% (" + (data.best_template_name || "—") + ")";
            pill.className = "chip " + (data.best_score_pct >= Number($("rngKillStrict").value) ? "chip-ai" : "chip-warn");
            setStatusFn("ทดสอบเฟรมปัจจุบัน: ความแม่นยำ " + data.best_score_pct + "%");
        }).catch(function (err) {
            setStatusFn(err.message, true);
        });
    }

    function updateStrictnessHint() {
        var val = Number($("rngKillStrict").value);
        $("lblKillStrict").textContent = val + "%";
        var hint = $("killStrictHint");
        if (val < 60) {
            hint.textContent = "จับเยอะ อาจมีที่ไม่ใช่ไฮไลท์ปนมา";
            hint.style.color = "#d0d0d0";
        } else if (val <= 78) {
            hint.textContent = "สมดุลแนะนำ (แม่นยำและจับครบ)";
            hint.style.color = "#c8c8c8";
        } else {
            hint.textContent = "เฉพาะที่ชัวร์มากๆ (อาจพลาดช็อตที่มีเอฟเฟกต์บัง)";
            hint.style.color = "#bebebe";
        }
        global.AppState.update({ killStrictness: val });
    }

    function syncVideoTracks(seqCtx) {
        var container = $("killTrackChecks");
        if (!container) { return; }
        var tracks = (seqCtx && seqCtx.videoTracks && seqCtx.videoTracks.length)
            ? seqCtx.videoTracks
            : [{ index: 0, name: "V1" }, { index: 1, name: "V2" }, { index: 2, name: "V3" }];

        var prevChecked = {};
        container.querySelectorAll("input[type=checkbox]").forEach(function (c) {
            prevChecked[c.value] = c.checked;
        });

        container.innerHTML = "";
        tracks.forEach(function (tr, i) {
            var lbl = document.createElement("label");
            lbl.className = "track-pill";
            var checked = prevChecked.hasOwnProperty(String(tr.index)) ? prevChecked[String(tr.index)] : (i < 3);
            lbl.innerHTML = '<input type="checkbox" value="' + tr.index + '" ' + (checked ? "checked" : "") + ' /><span>V' + (tr.index + 1) + '</span>';
            container.appendChild(lbl);
        });
    }

    function runSymbolScan() {
        var st = global.AppState.get();
        var enabled = (st.killTemplates || []).filter(function (t) { return t.enabled; });
        if (enabled.length === 0) {
            setStatusFn("กรุณาเลือกหรือครอบสัญลักษณ์อย่างน้อย 1 รูปก่อนสแกนครับ", true);
            return;
        }
        var checkedTracks = [];
        $("killTrackChecks").querySelectorAll("input:checked").forEach(function (chk) {
            checkedTracks.push(Number(chk.value));
        });
        if (checkedTracks.length === 0) {
            setStatusFn("กรุณาเลือกแทร็กวิดีโอ (เช่น V1) อย่างน้อย 1 แทร็ก", true);
            return;
        }

        global.CepBridge.callHost("getVideoClipsForTracks", [checkedTracks]).then(function (data) {
            var clips = data.clips || [];
            if (clips.length === 0) {
                var ctx = getSeqContextFn();
                if (ctx && ctx.primaryClip && ctx.primaryClip.mediaPath) {
                    clips = [ctx.primaryClip];
                }
            }
            if (clips.length === 0) {
                throw new Error("ไม่พบคลิปวิดีโอในแทร็กที่เลือก (" + checkedTracks.map(function (i) { return "V" + (i + 1); }).join(", ") + ")");
            }

            var speedMode = $("selKillScanSpeed") ? $("selKillScanSpeed").value : "balanced";
            var coarseFps = speedMode === "eco" ? 2.0 : (speedMode === "ultra" ? 8.0 : (speedMode === "fine" ? 6.0 : 4.0));
            var fineFps = speedMode === "ultra" ? 14.0 : 12.0;

            var dirs = getDirs();
            ensureDir(dirs.tmpDir);
            var cfgPath = path ? path.join(dirs.tmpDir, "kill_scan_cfg.json") : "kill_scan_cfg.json";
            if (fs) {
                fs.writeFileSync(cfgPath, JSON.stringify({
                    clips: clips,
                    templates: enabled,
                    negatives: st.killNegativeTemplates || [],
                    strictness: Number($("rngKillStrict").value),
                    pre_sec: Number($("numKillPre").value || 3.0),
                    post_sec: Number($("numKillPost").value || 0.2),
                    merge_gap_sec: Number($("numKillMerge").value || 3.0),
                    region_lock: $("chkKillRegionLock").checked,
                    audio_boost: $("chkKillAudioBoost").checked,
                    coarse_fps: coarseFps,
                    fine_fps: fineFps
                }), "utf8");
            }

            setProgressFn(true, 5, "กำลังสแกนหาสัญลักษณ์ด้วย NVDEC / ROI AI (" + coarseFps + " fps)...");
            return global.AiClient.runCommand("scan-symbols", [
                "--config-json", cfgPath
            ], function (pct, _stage, msg) {
                setProgressFn(true, pct, msg);
            });
        }).then(function (res) {
            setProgressFn(false);
            lastScanResult = res.data;
            renderScanResults();
            var count = Number(res.data.highlight_count || 0);
            var strictVal = Number(res.data.strictness_pct || $("rngKillStrict").value || 70);
            var maxSeen = Number(res.data.max_score_seen || 0);
            var maxTime = Number(res.data.max_score_time || 0);
            var cacheNote = res.cached ? " (จากแคช)" : (res.data.decoder_backend && res.data.decoder_backend.indexOf("cuda") >= 0 ? " (NVDEC GPU)" : "");

            if (count > 0) {
                setStatusFn("สแกนเสร็จสิ้น" + cacheNote + " — พบ " + count + " คลิปไฮไลท์");
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({
                        type: "success",
                        title: "พบ " + count + " คลิปไฮไลท์!" + cacheNote,
                        message: "พร้อมตรวจสอบ ปักธง หรือสร้างคลิปใน Timeline ได้เลย"
                    });
                }
            } else {
                var detailMsg = res.data.scanned_frames > 0
                    ? ("AI เจอความคล้ายสูงสุด " + maxSeen + "% ที่ " + fmtTime(maxTime) + " (ตั้งเกณฑ์ไว้ที่ " + strictVal + "%)")
                    : "ไม่พบเฟรมวิดีโอที่อ่านได้ในแทร็กที่เลือก";
                setStatusFn("ไม่พบไฮไลท์ที่ถึง " + strictVal + "% (สูงสุดที่เจอ: " + maxSeen + "%)", true);
                if (global.GlassUI && global.GlassUI.showToast) {
                    var suggested = Math.max(35, Math.min(strictVal - 5, Math.floor(maxSeen - 4)));
                    var canRetry = maxSeen >= 38 && suggested < strictVal;
                    global.GlassUI.showToast({
                        type: "warn",
                        title: "สแกนเสร็จแล้ว แต่ไม่พบไฮไลท์ (0 คลิป)",
                        message: detailMsg,
                        actionLabel: canRetry ? ("ลดเกณฑ์เป็น " + suggested + "% & สแกนซ้ำ") : "ดูคำแนะนำด้านล่าง",
                        onAction: function () {
                            if (canRetry) {
                                $("rngKillStrict").value = suggested;
                                updateStrictnessHint();
                                runSymbolScan();
                            }
                        }
                    });
                }
            }
        }).catch(function (err) {
            setProgressFn(false);
            setStatusFn(err.message, true);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({
                    type: "error",
                    title: "สแกนหาไฮไลท์ไม่สำเร็จ",
                    message: err.message
                });
            }
        });
    }

    function fmtTime(sec) {
        var s = Math.max(0, Number(sec || 0));
        var m = Math.floor(s / 60);
        var rem = (s % 60).toFixed(2);
        return (m < 10 ? "0" : "") + m + ":" + (Number(rem) < 10 ? "0" : "") + rem;
    }

    function markFalsePositive(hl, index) {
        var dirs = getDirs();
        ensureDir(dirs.negDir);
        var negId = "neg_" + Date.now();
        var frameOut = path ? path.join(dirs.tmpDir, negId + "_frame.png") : (negId + "_frame.png");
        var negOut = path ? path.join(dirs.negDir, negId + ".png") : (negId + ".png");
        var tMedia = (hl.trigger_media_times && hl.trigger_media_times[0]) || hl.media_in || 0;

        global.AiClient.runCommand("grab-frame", [
            "--input", hl.media_path,
            "--time", String(tMedia),
            "--out", frameOut
        ]).then(function () {
            if (!fs || !fs.existsSync(frameOut)) { return; }
            var img = new Image();
            img.onload = function () {
                var roi = hl.roi_norm || [cropNorm.x, cropNorm.y, cropNorm.w, cropNorm.h];
                var sx = Math.max(0, Math.round(roi[0] * img.naturalWidth));
                var sy = Math.max(0, Math.round(roi[1] * img.naturalHeight));
                var sw = Math.max(12, Math.round(roi[2] * img.naturalWidth));
                var sh = Math.max(12, Math.round(roi[3] * img.naturalHeight));
                var off = document.createElement("canvas");
                off.width = sw;
                off.height = sh;
                off.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
                var b64 = off.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
                fs.writeFileSync(negOut, Buffer.from(b64, "base64"));

                var st = global.AppState.get();
                var negs = (st.killNegativeTemplates || []).concat([{
                    id: negId,
                    name: "FalsePositive",
                    path: negOut,
                    roi_norm: roi,
                    enabled: true
                }]);
                global.AppState.update({ killNegativeTemplates: negs });
                setStatusFn("บันทึกภาพหลอกเข้า Negative Filter แล้ว (สแกนครั้งหน้าจะข้ามภาพแบบนี้)");
            };
            img.src = "file:///" + frameOut.replace(/\\/g, "/");
        }).catch(function () {});

        if (lastScanResult && lastScanResult.highlights) {
            lastScanResult.highlights.splice(index, 1);
            renderScanResults();
        }
    }

    function promoteNearMiss(nm, nmIndex, alsoLearn) {
        if (!lastScanResult) { return; }
        lastScanResult.highlights = lastScanResult.highlights || [];
        lastScanResult.near_misses = lastScanResult.near_misses || [];

        var promoted = Object.assign({}, nm, { _enabled: true });
        lastScanResult.near_misses.splice(nmIndex, 1);
        lastScanResult.highlights.push(promoted);
        lastScanResult.highlights.sort(function (a, b) { return Number(a.seq_start || 0) - Number(b.seq_start || 0); });
        lastScanResult.highlight_count = lastScanResult.highlights.length;
        renderScanResults();

        if (!alsoLearn) {
            setStatusFn("เพิ่มช็อต Near-Miss ที่ " + fmtTime(nm.seq_start) + " เข้าไฮไลท์แล้ว");
            return;
        }

        // Crop this exact frame's ROI and save as an extra positive template for future scans!
        var dirs = getDirs();
        ensureDir(dirs.tplDir);
        ensureDir(dirs.tmpDir);
        var tplId = "sym_" + Date.now();
        var frameOut = path ? path.join(dirs.tmpDir, tplId + "_frame.png") : (tplId + "_frame.png");
        var tplOut = path ? path.join(dirs.tplDir, tplId + ".png") : (tplId + ".png");
        var tMedia = (nm.trigger_media_times && nm.trigger_media_times[0]) || nm.media_in || 0;

        global.AiClient.runCommand("grab-frame", [
            "--input", nm.media_path,
            "--time", String(tMedia),
            "--out", frameOut
        ]).then(function () {
            if (!fs || !fs.existsSync(frameOut)) { return; }
            var img = new Image();
            img.onload = function () {
                var roi = nm.roi_norm || [cropNorm.x, cropNorm.y, cropNorm.w, cropNorm.h];
                var sx = Math.max(0, Math.round(roi[0] * img.naturalWidth));
                var sy = Math.max(0, Math.round(roi[1] * img.naturalHeight));
                var sw = Math.max(12, Math.round(roi[2] * img.naturalWidth));
                var sh = Math.max(12, Math.round(roi[3] * img.naturalHeight));
                var off = document.createElement("canvas");
                off.width = sw;
                off.height = sh;
                off.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
                var b64 = off.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
                fs.writeFileSync(tplOut, Buffer.from(b64, "base64"));

                var st = global.AppState.get();
                var cur = (st.killTemplates || []).slice();
                cur.push({
                    id: tplId,
                    name: "Learned #" + (cur.length + 1),
                    path: tplOut,
                    roi_norm: roi,
                    source_width: img.naturalWidth,
                    source_height: img.naturalHeight,
                    enabled: true
                });
                global.AppState.update({ killTemplates: cur });
                renderTemplateGallery();
                setStatusFn("เพิ่มช็อต + เรียนรู้เป็นสัญลักษณ์เสริมแล้ว (สแกนรอบหน้าจะจับช็อตแสงแบบนี้ได้แม่นขึ้น!)");
            };
            img.src = "file:///" + frameOut.replace(/\\/g, "/");
        }).catch(function () {});
    }

    function renderNearMisses() {
        var wrap = $("killNearMissWrap");
        var list = $("killNearMissList");
        var cnt = $("killNearMissCount");
        if (!wrap || !list) { return; }
        var nms = (lastScanResult && lastScanResult.near_misses) || [];
        if (nms.length === 0) {
            wrap.classList.add("hidden");
            list.innerHTML = "";
            return;
        }
        wrap.classList.remove("hidden");
        if (cnt) { cnt.textContent = nms.length + " ช็อต"; }
        list.innerHTML = "";
        nms.forEach(function (nm, idx) {
            var tJump = (nm.trigger_seq_times && nm.trigger_seq_times[0]) || nm.seq_start;
            var row = document.createElement("div");
            row.className = "review-row";
            row.style.borderLeftColor = "#b8b8b8";
            row.innerHTML =
                '<span class="time-link">' + fmtTime(tJump) + '</span>' +
                '<span class="muted">คล้าย <strong>' + Math.round(nm.peak_score) + '%</strong></span>' +
                '<div class="q-job-acts" style="margin-left:auto;">' +
                    '<button type="button" class="btn-xs btn-glass btn-nm-add" title="ดึงเข้าไฮไลท์">+ เพิ่ม</button>' +
                    '<button type="button" class="btn-xs btn-primary btn-nm-learn" title="ดึงเข้าไฮไลท์ + เก็บเฟรมนี้เป็น Template เสริม">+ เรียนรู้</button>' +
                '</div>';
            row.querySelector(".btn-nm-add").addEventListener("click", function (ev) {
                ev.stopPropagation();
                promoteNearMiss(nm, idx, false);
            });
            row.querySelector(".btn-nm-learn").addEventListener("click", function (ev) {
                ev.stopPropagation();
                promoteNearMiss(nm, idx, true);
            });
            row.addEventListener("click", function () {
                global.CepBridge.callHost("seekPlayhead", [Number(tJump)]).catch(function () {});
            });
            list.appendChild(row);
        });
    }

    function renderScanResults() {
        var list = $("killReviewList");
        var items = (lastScanResult && lastScanResult.highlights) || [];
        var enabledItems = items.filter(function (i) { return i._enabled !== false; });

        $("btnKillPlaceMarkers").textContent = "ปักธงบน timeline (" + enabledItems.length + ")";
        $("btnKillBuildClips").textContent = "สร้างคลิปไฮไลท์ใน timeline (" + enabledItems.length + ")";
        $("btnKillPlaceMarkers").disabled = enabledItems.length === 0;
        $("btnKillBuildClips").disabled = enabledItems.length === 0;

        list.innerHTML = "";
        if (items.length === 0) {
            if (!lastScanResult) {
                list.innerHTML = '<div class="empty-state">ยังไม่มีข้อมูลไฮไลท์ — กด "สแกนหาไฮไลท์" เพื่อเริ่มตรวจจับ</div>';
                return;
            }
            var strictVal = Number(lastScanResult.strictness_pct || $("rngKillStrict").value || 70);
            var maxSeen = Number(lastScanResult.max_score_seen || 0);
            var maxTime = Number(lastScanResult.max_score_time || 0);
            var scanned = Number(lastScanResult.scanned_frames || 0);
            var suggested = Math.max(35, Math.min(strictVal - 5, Math.floor(maxSeen - 4)));
            var diag = document.createElement("div");
            diag.className = "scan-empty-diag";
            diag.innerHTML =
                '<strong>ไม่พบจุดที่ความแม่นยำถึง ' + strictVal + '% (พบ 0 คลิป)</strong>' +
                '<span class="muted">สแกนแล้ว ' + scanned + ' เฟรม · คะแนนใกล้เคียงสุด: <strong>' + maxSeen + '%</strong> ที่ ' + fmtTime(maxTime) + '</span>' +
                '<div class="btn-row">' +
                    (maxSeen > 0 ? '<button type="button" class="btn-xs btn-glass btn-diag-jump">🎯 วาร์ปไป ' + fmtTime(maxTime) + '</button>' : '') +
                    (maxSeen >= 38 && suggested < strictVal ? '<button type="button" class="btn-xs btn-primary btn-diag-retry">⚡ ลดเกณฑ์เป็น ' + suggested + '% &amp; สแกนใหม่</button>' : '') +
                    ($("chkKillRegionLock") && $("chkKillRegionLock").checked ? '<button type="button" class="btn-xs btn-glass btn-diag-unlock">🔓 ปิด Region Lock &amp; สแกนใหม่</button>' : '') +
                '</div>';

            var jumpBtn = diag.querySelector(".btn-diag-jump");
            if (jumpBtn) {
                jumpBtn.addEventListener("click", function () {
                    global.CepBridge.callHost("seekPlayhead", [maxTime]).catch(function () {});
                });
            }
            var retryBtn = diag.querySelector(".btn-diag-retry");
            if (retryBtn) {
                retryBtn.addEventListener("click", function () {
                    $("rngKillStrict").value = suggested;
                    updateStrictnessHint();
                    runSymbolScan();
                });
            }
            var unlockBtn = diag.querySelector(".btn-diag-unlock");
            if (unlockBtn) {
                unlockBtn.addEventListener("click", function () {
                    $("chkKillRegionLock").checked = false;
                    runSymbolScan();
                });
            }
            list.appendChild(diag);
            renderNearMisses();
            return;
        }

        items.forEach(function (hl, idx) {
            hl._enabled = hl._enabled !== false;
            var row = document.createElement("div");
            row.className = "review-row";
            row.style.borderLeftColor = hl.kill_count > 1 ? "#787878" : "#9c9c9c";
            row.innerHTML =
                '<input type="checkbox" ' + (hl._enabled ? "checked" : "") + ' />' +
                '<span class="time-link">' + fmtTime(hl.seq_start) + '-' + fmtTime(hl.seq_end) + '</span>' +
                '<span><strong>' + hl.kill_count + ' Kill' + (hl.kill_count > 1 ? 's' : '') + '</strong>' +
                (hl.audio_boosted ? ' 🔥' : '') + ' (' + hl.duration.toFixed(1) + 's)</span>' +
                '<span class="conf-pill">' + Math.round(hl.peak_score) + '%</span>' +
                '<button class="btn-xs btn-neg" title="บอก AI ว่าจุดนี้ไม่ใช่ไฮไลท์">✖</button>';

            row.querySelector("input").addEventListener("click", function (ev) {
                ev.stopPropagation();
                hl._enabled = ev.target.checked;
                renderScanResults();
            });
            row.querySelector(".btn-neg").addEventListener("click", function (ev) {
                ev.stopPropagation();
                markFalsePositive(hl, idx);
            });
            row.addEventListener("click", function () {
                var tJump = (hl.trigger_seq_times && hl.trigger_seq_times[0]) || hl.seq_start;
                global.CepBridge.callHost("seekPlayhead", [Number(tJump)]).then(function () {
                    setStatusFn("Playhead -> " + fmtTime(tJump));
                }).catch(function () {});
            });
            list.appendChild(row);
        });
        renderNearMisses();
        if (global.CreatorTools && global.CreatorTools.refreshSourceLists) {
            global.CreatorTools.refreshSourceLists();
        }
    }

    function bindSteppers() {
        document.querySelectorAll(".step-btn").forEach(function (btn) {
            btn.addEventListener("click", function () {
                var targetId = btn.getAttribute("data-target");
                var delta = Number(btn.getAttribute("data-delta"));
                var input = $(targetId);
                if (!input) { return; }
                var next = Math.max(0, Number((Number(input.value || 0) + delta).toFixed(2)));
                input.value = next;
            });
        });
    }

    function refreshPackSelect() {
        var sel = $("selKillPack");
        if (!sel) { return; }
        var packs = global.AppState.get().killServerPacks || {};
        sel.innerHTML = '<option value="">-- เลือกชุดเซิร์ฟเวอร์ (Packs) --</option>';
        Object.keys(packs).forEach(function (name) {
            sel.add(new Option(name + " (" + (packs[name].templates || []).length + " ไอคอน)", name));
        });
    }

    function init(deps) {
        setStatusFn = deps.setFooter || setStatusFn;
        setProgressFn = deps.setProgress || setProgressFn;
        getSeqContextFn = deps.getSeqContext || getSeqContextFn;

        bindCropperMouse();
        bindSteppers();
        renderCanvas();
        renderTemplateGallery();
        refreshPackSelect();

        var st = global.AppState.get();
        $("rngKillStrict").value = st.killStrictness || 70;
        if ($("selKillScanSpeed")) {
            $("selKillScanSpeed").value = st.killScanSpeed || "balanced";
            $("selKillScanSpeed").addEventListener("change", function () {
                global.AppState.update({ killScanSpeed: $("selKillScanSpeed").value });
            });
        }
        $("txtKillSfxPath").value = st.killAutoSfxPath || "";
        $("chkKillStreak").checked = st.killStreakEnabled !== false;
        $("txtKillStreakMogrt").value = st.killStreakMogrtPath || "";
        updateStrictnessHint();

        $("btnKillGrabFrame").addEventListener("click", capturePremiereFrame);
        $("btnKillSaveCrop").addEventListener("click", saveCurrentCropAsTemplate);
        $("btnKillTestFrame").addEventListener("click", testCurrentFrame);
        $("btnKillAddFile").addEventListener("click", function () {
            global.CepBridge.openDialog({
                title: "เลือกไฟล์ภาพสัญลักษณ์ (PNG/JPG)",
                fileTypes: ["png", "jpg", "jpeg", "webp"]
            }).then(function (filePath) {
                if (!filePath) { return; }
                var cur = global.AppState.get().killTemplates || [];
                var next = cur.concat([{
                    id: "file_" + Date.now(),
                    name: filePath.split(/[\\/]/).pop(),
                    path: filePath,
                    roi_norm: null,
                    enabled: true
                }]);
                global.AppState.update({ killTemplates: next });
                renderTemplateGallery();
            });
        });

        $("rngKillStrict").addEventListener("input", updateStrictnessHint);
        $("btnKillRec70").addEventListener("click", function () {
            $("rngKillStrict").value = 70;
            updateStrictnessHint();
        });

        $("btnKillSavePack").addEventListener("click", function () {
            var name = $("txtKillPackName").value.trim();
            if (!name) {
                setStatusFn("พิมพ์ชื่อเซิร์ฟเวอร์ก่อนบันทึก Pack ครับ", true);
                return;
            }
            var curState = global.AppState.get();
            var packs = Object.assign({}, curState.killServerPacks || {});
            packs[name] = {
                templates: curState.killTemplates || [],
                negatives: curState.killNegativeTemplates || [],
                strictness: Number($("rngKillStrict").value)
            };
            global.AppState.update({ killServerPacks: packs });
            $("txtKillPackName").value = "";
            refreshPackSelect();
            setStatusFn("บันทึก Server Pack '" + name + "' เรียบร้อย");
        });

        $("selKillPack").addEventListener("change", function () {
            var name = $("selKillPack").value;
            if (!name) { return; }
            var pack = (global.AppState.get().killServerPacks || {})[name];
            if (!pack) { return; }
            global.AppState.update({
                killTemplates: pack.templates || [],
                killNegativeTemplates: pack.negatives || [],
                killStrictness: pack.strictness || 70
            });
            $("rngKillStrict").value = pack.strictness || 70;
            updateStrictnessHint();
            renderTemplateGallery();
            setStatusFn("โหลด Server Pack '" + name + "' แล้ว");
        });

        $("btnBrowseKillSfx").addEventListener("click", function () {
            global.CepBridge.openDialog({
                title: "เลือกไฟล์เสียง Kill SFX",
                fileTypes: ["wav", "mp3", "ogg", "m4a"]
            }).then(function (p) {
                if (p) {
                    $("txtKillSfxPath").value = p;
                    global.AppState.update({ killAutoSfxPath: p });
                }
            });
        });

        $("btnBrowseStreakMogrt").addEventListener("click", function () {
            global.CepBridge.openDialog({
                title: "เลือกไฟล์ .MOGRT สำหรับตัวนับ Kill Streak",
                fileTypes: ["mogrt"]
            }).then(function (p) {
                if (p) {
                    $("txtKillStreakMogrt").value = p;
                    global.AppState.update({ killStreakMogrtPath: p });
                }
            });
        });
        $("chkKillStreak").addEventListener("change", function () {
            global.AppState.update({ killStreakEnabled: $("chkKillStreak").checked });
        });

        $("btnKillScan").addEventListener("click", runSymbolScan);

        $("btnKillPlaceMarkers").addEventListener("click", function () {
            var items = ((lastScanResult && lastScanResult.highlights) || []).filter(function (i) { return i._enabled !== false; });
            var markers = [];
            items.forEach(function (hl, idx) {
                var trigs = hl.trigger_seq_times && hl.trigger_seq_times.length ? hl.trigger_seq_times : [hl.seq_start];
                trigs.forEach(function (t, kIdx) {
                    markers.push({
                        time: t,
                        name: "[QX-Kill] #" + (idx + 1) + "." + (kIdx + 1) + " (" + Math.round(hl.peak_score) + "%)",
                        comments: "Template: " + (hl.template_name || "Kill") + (hl.audio_boosted ? " + AudioBoost" : ""),
                        colorIndex: 1
                    });
                });
            });
            global.CepBridge.callHost("placeMarkers", [markers, "[QX-Kill]"]).then(function (out) {
                setStatusFn("ปักธง Kill บน Timeline สำเร็จ " + out.created + " จุด");
            }).catch(function (err) {
                setStatusFn(err.message, true);
            });
        });

        $("btnKillBuildClips").addEventListener("click", function () {
            var items = ((lastScanResult && lastScanResult.highlights) || []).filter(function (i) { return i._enabled !== false; });
            if (items.length === 0) { return; }
            var prfpsetId = $("selKillPrfpset") ? $("selKillPrfpset").value : "";
            var fetchPromise = (prfpsetId && global.PrfpsetBrowser)
                ? global.PrfpsetBrowser.getDetailById(prfpsetId)
                : Promise.resolve(null);

            fetchPromise.then(function (presetDetail) {
                return global.CepBridge.callHost("buildKillHighlightTimeline", [
                    items,
                    {
                        mode: $("selKillOutputMode").value,
                        autoFx: $("selKillAutoFx").value,
                        autoPrfpset: presetDetail,
                        autoSfxPath: $("txtKillSfxPath").value.trim(),
                        sfxTrackIndex: Number($("selSfxTrack").value || 2),
                        sfxGainDb: Number($("rngSfxGain").value || 0),
                        sfxDucking: $("chkSfxDucking").checked,
                        enableStreak: $("chkKillStreak").checked,
                        streakMogrtPath: $("txtKillStreakMogrt").value.trim()
                    }
                ]);
            }).then(function (out) {
                setStatusFn("สร้างคลิปไฮไลท์สำเร็จ (" + out.builtCount + " ช็อต | FX: " + out.fxApplied + " | SFX: " + out.sfxApplied + " | Streak: " + (out.streakApplied || 0) + ") ใน " + out.sequenceName);
            }).catch(function (err) {
                setStatusFn(err.message, true);
            });
        });
    }

    function createCropperWidget(cfg) {
        var canvasEl = $(cfg.canvasId);
        var loupeEl = $(cfg.loupeId);
        var defaultBox = cfg.initialBox || { x: 0.45, y: 0.52, w: 0.10, h: 0.14 };
        var box = clampBox(defaultBox);
        var imgObj = null;
        var framePath = "";
        var matchBox = null;
        var drag = null;
        var accent = cfg.accentColor || "#b8b8b8";
        var fillTint = cfg.fillTint || "rgba(156, 156, 156, 0.14)";
        var onStatus = cfg.onStatus || setStatusFn;

        function render() {
            if (!canvasEl) { return; }
            var rect = canvasEl.getBoundingClientRect();
            var w = Math.max(260, Math.floor(rect.width || canvasEl.clientWidth || 380));
            var h = Math.max(146, Math.floor(w * 9 / 16));
            var dpr = global.devicePixelRatio || 1;
            canvasEl.width = w * dpr;
            canvasEl.height = h * dpr;
            var ctx = canvasEl.getContext("2d");
            ctx.scale(dpr, dpr);
            ctx.fillStyle = "#0e0e0e";
            ctx.fillRect(0, 0, w, h);

            if (imgObj && imgObj.complete && imgObj.naturalWidth > 0) {
                ctx.drawImage(imgObj, 0, 0, w, h);
            } else {
                ctx.fillStyle = "#727272";
                ctx.font = "11px sans-serif";
                ctx.textAlign = "center";
                ctx.fillText(cfg.emptyHint || "กดดึงภาพจาก Premiere เพื่อครอบไอคอน", w / 2, h / 2);
                ctx.textAlign = "left";
            }
            if (matchBox) {
                ctx.strokeStyle = "#898989";
                ctx.lineWidth = 2;
                ctx.strokeRect(matchBox[0] * w, matchBox[1] * h, matchBox[2] * w, matchBox[3] * h);
            }
            var bx = box.x * w, by = box.y * h, bw = box.w * w, bh = box.h * h;
            ctx.fillStyle = fillTint;
            ctx.fillRect(bx, by, bw, bh);
            ctx.strokeStyle = accent;
            ctx.lineWidth = 2;
            ctx.strokeRect(bx, by, bw, bh);
            ctx.fillStyle = "#f8f8f8";
            [[bx, by], [bx + bw, by], [bx, by + bh], [bx + bw, by + bh]].forEach(function (pt) {
                ctx.fillRect(pt[0] - 3.5, pt[1] - 3.5, 7, 7);
            });
        }

        function updateLoupe(nx, ny, visible) {
            if (!loupeEl) { return; }
            if (!visible || !imgObj || !imgObj.complete || imgObj.naturalWidth === 0) {
                loupeEl.classList.add("hidden");
                return;
            }
            loupeEl.classList.remove("hidden");
            var lctx = loupeEl.getContext("2d");
            var lw = loupeEl.width, lh = loupeEl.height;
            lctx.clearRect(0, 0, lw, lh);
            var iw = imgObj.naturalWidth, ih = imgObj.naturalHeight;
            var sw = Math.max(32, iw * 0.12), sh = Math.max(32, ih * 0.12);
            var sx = Math.max(0, Math.min(iw - sw, nx * iw - sw / 2));
            var sy = Math.max(0, Math.min(ih - sh, ny * ih - sh / 2));
            lctx.drawImage(imgObj, sx, sy, sw, sh, 0, 0, lw, lh);
            lctx.strokeStyle = accent;
            lctx.lineWidth = 1;
            lctx.beginPath();
            lctx.moveTo(lw / 2, 0); lctx.lineTo(lw / 2, lh);
            lctx.moveTo(0, lh / 2); lctx.lineTo(lw, lh / 2);
            lctx.stroke();
        }

        function bindMouse() {
            if (!canvasEl || canvasEl._cropBound) { return; }
            canvasEl._cropBound = true;
            function posOf(ev) {
                var r = canvasEl.getBoundingClientRect();
                return {
                    x: Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))),
                    y: Math.max(0, Math.min(1, (ev.clientY - r.top) / Math.max(1, r.height)))
                };
            }
            canvasEl.addEventListener("mousedown", function (ev) {
                var p = posOf(ev);
                var tol = 0.035;
                var corners = [
                    { key: "nw", cx: box.x, cy: box.y },
                    { key: "ne", cx: box.x + box.w, cy: box.y },
                    { key: "sw", cx: box.x, cy: box.y + box.h },
                    { key: "se", cx: box.x + box.w, cy: box.y + box.h }
                ];
                var hit = corners.find(function (c) { return Math.abs(p.x - c.cx) <= tol && Math.abs(p.y - c.cy) <= tol; });
                if (hit) { drag = { mode: hit.key, sx: p.x, sy: p.y, o: Object.assign({}, box) }; }
                else if (p.x >= box.x && p.x <= box.x + box.w && p.y >= box.y && p.y <= box.y + box.h) {
                    drag = { mode: "move", sx: p.x, sy: p.y, o: Object.assign({}, box) };
                } else {
                    drag = { mode: "new", sx: p.x, sy: p.y, o: { x: p.x, y: p.y, w: 0.03, h: 0.03 } };
                }
                updateLoupe(p.x, p.y, true);
            });
            global.addEventListener("mousemove", function (ev) {
                if (!drag) { return; }
                var p = posOf(ev), dx = p.x - drag.sx, dy = p.y - drag.sy, o = drag.o;
                if (drag.mode === "move") {
                    box = clampBox({ x: Math.min(1 - o.w, Math.max(0, o.x + dx)), y: Math.min(1 - o.h, Math.max(0, o.y + dy)), w: o.w, h: o.h });
                } else if (drag.mode === "new") {
                    box = clampBox({ x: Math.min(drag.sx, p.x), y: Math.min(drag.sy, p.y), w: Math.max(0.03, Math.abs(dx)), h: Math.max(0.03, Math.abs(dy)) });
                } else if (drag.mode === "se") {
                    box = clampBox({ x: o.x, y: o.y, w: Math.max(0.03, o.w + dx), h: Math.max(0.03, o.h + dy) });
                } else if (drag.mode === "nw") {
                    var nx = Math.min(o.x + o.w - 0.03, Math.max(0, o.x + dx));
                    var ny = Math.min(o.y + o.h - 0.03, Math.max(0, o.y + dy));
                    box = clampBox({ x: nx, y: ny, w: o.x + o.w - nx, h: o.y + o.h - ny });
                } else if (drag.mode === "ne") {
                    var ny2 = Math.min(o.y + o.h - 0.03, Math.max(0, o.y + dy));
                    box = clampBox({ x: o.x, y: ny2, w: Math.max(0.03, o.w + dx), h: o.y + o.h - ny2 });
                } else if (drag.mode === "sw") {
                    var nx2 = Math.min(o.x + o.w - 0.03, Math.max(0, o.x + dx));
                    box = clampBox({ x: nx2, y: o.y, w: o.x + o.w - nx2, h: Math.max(0.03, o.h + dy) });
                }
                render();
                updateLoupe(p.x, p.y, true);
            });
            global.addEventListener("mouseup", function () {
                if (drag) { drag = null; updateLoupe(0, 0, false); }
            });
        }

        function loadPng(pngPath) {
            framePath = pngPath;
            matchBox = null;
            var im = new Image();
            im.onload = function () { imgObj = im; render(); };
            im.src = "file:///" + String(pngPath).replace(/\\/g, "/") + "?t=" + Date.now();
        }

        bindMouse();
        render();

        return {
            render: render,
            setBox: function (nextBox) {
                box = clampBox(nextBox || defaultBox);
                render();
            },
            getBox: function () { return Object.assign({}, box); },
            getFramePath: function () { return framePath; },
            setMatchBox: function (mb) { matchBox = mb || null; render(); },
            captureFromPremiere: function (outFileName) {
                var dirs = getDirs();
                ensureDir(dirs.tmpDir);
                var outPng = path ? path.join(dirs.tmpDir, outFileName || "crop_frame.png") : (outFileName || "crop_frame.png");
                onStatus("กำลังดึงภาพเฟรมปัจจุบันจาก Premiere...");
                return global.CepBridge.callHost("capturePlayheadFrame", [outPng]).then(function (info) {
                    var realPng = (info && info.pngPath) ? info.pngPath : outPng;
                    if (info.capturedByPremiere && fs && fs.existsSync(realPng)) {
                        loadPng(realPng);
                        onStatus("จับภาพเฟรมที่ " + Number(info.playheadSeconds || 0).toFixed(2) + "s เรียบร้อย");
                        return realPng;
                    }
                    if (info.fallbackMediaPath) {
                        return global.AiClient.runCommand("grab-frame", [
                            "--input", info.fallbackMediaPath,
                            "--time", String(info.fallbackMediaTime || 0),
                            "--out", outPng
                        ]).then(function (res) {
                            loadPng(res.data.png_path);
                            onStatus("ดึงเฟรมจากคลิปต้นฉบับสำเร็จ");
                            return res.data.png_path;
                        });
                    }
                    onStatus("ไม่พบคลิปที่ตำแหน่ง Playhead — ลองเพิ่มจากไฟล์ภาพแทนได้", true);
                    return "";
                }).catch(function (err) {
                    onStatus(err.message, true);
                    return "";
                });
            },
            extractCrop: function (subDirName, idPrefix, namePrefix) {
                if (!imgObj || !imgObj.complete || imgObj.naturalWidth === 0) {
                    onStatus("กรุณากดดึงภาพจาก Premiere ก่อนครอบไอคอนครับ", true);
                    return null;
                }
                var iw = imgObj.naturalWidth, ih = imgObj.naturalHeight;
                var sx = Math.max(0, Math.round(box.x * iw));
                var sy = Math.max(0, Math.round(box.y * ih));
                var sw = Math.max(12, Math.round(box.w * iw));
                var sh = Math.max(12, Math.round(box.h * ih));
                var off = document.createElement("canvas");
                off.width = sw; off.height = sh;
                off.getContext("2d").drawImage(imgObj, sx, sy, sw, sh, 0, 0, sw, sh);
                var dataUrl = off.toDataURL("image/png");
                var dirs = getDirs();
                var destDir = (path && dirs.tmpDir) ? path.join(dirs.tmpDir, subDirName || "kill_templates") : "";
                ensureDir(destDir);
                var id = (idPrefix || "sym_") + Date.now();
                var filePath = path ? path.join(destDir, id + ".png") : (id + ".png");
                if (fs) {
                    fs.writeFileSync(filePath, Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64"));
                }
                return {
                    id: id,
                    name: namePrefix || "Symbol",
                    path: filePath,
                    previewDataUrl: dataUrl,
                    roi_norm: [
                        Number(box.x.toFixed(4)),
                        Number(box.y.toFixed(4)),
                        Number(box.w.toFixed(4)),
                        Number(box.h.toFixed(4))
                    ],
                    source_width: iw,
                    source_height: ih,
                    enabled: true
                };
            }
        };
    }

    global.KillScanner = {
        init: init,
        syncVideoTracks: syncVideoTracks,
        renderCanvas: renderCanvas,
        createCropperWidget: createCropperWidget,
        getEnabledHighlights: function () {
            return ((lastScanResult && lastScanResult.highlights) || []).filter(function (i) {
                return i._enabled !== false;
            });
        }
    };
}(window));
