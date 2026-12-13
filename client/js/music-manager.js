/* Music Link Downloader (YouTube / TikTok / Spotify), Library, GPU Instrumental & Timeline Deck */
(function (global) {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };
    var path = global.CepBridge.nodePath;
    var fs = global.CepBridge.nodeFs;
    var activeBlobUrl = "";

    var deps = {
        setFooter: function () {},
        setProgress: function () {},
        switchSubTab: function () {},
        sendAudioToBeat: function () {},
        getSpeechTrack: function () { return "0"; },
        getSeqContext: function () { return null; },
        onRepairSequence: function () {}
    };

    var resolveResult = null;
    var checkedTargets = {};
    var selectedResolveIdx = 0;

    var libraryItems = [];
    var activeFilter = "All";
    var selectedLibItem = null;
    var lastPlacedByPath = {};

    function getMusicDir() {
        var st = global.AppState.get();
        if (st.musicFolder) {
            return st.musicFolder;
        }
        var root = global.CepBridge.getExtensionRoot();
        return path ? path.join(root, "music") : "music";
    }

    function fmtDur(sec) {
        var s = Math.max(0, Math.round(Number(sec || 0)));
        if (!s) { return "--:--"; }
        var m = Math.floor(s / 60);
        var rem = s % 60;
        return m + ":" + (rem < 10 ? "0" : "") + rem;
    }

    function toFileUrl(filePath) {
        if (!filePath) { return ""; }
        var norm = String(filePath).replace(/\\/g, "/");
        if (!norm.startsWith("/")) { norm = "/" + norm; }
        return "file://" + encodeURI(norm);
    }

    function escapeHtml(s) {
        return String(s || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function getSelectedEntryIndices() {
        if (!resolveResult || !resolveResult.entries) { return []; }
        var out = [];
        resolveResult.entries.forEach(function (entry, idx) {
            var key = entry.download_target || entry.source_url || String(idx);
            if (checkedTargets[key]) { out.push(idx); }
        });
        if (out.length === 0 && resolveResult.entries[selectedResolveIdx]) {
            out.push(selectedResolveIdx);
        }
        return out;
    }

    function updateDownloadBtnLabel() {
        var btn = $("btnMusicDownloadSelected");
        if (!btn) { return; }
        var idxs = getSelectedEntryIndices();
        if (!resolveResult || !resolveResult.entries || resolveResult.entries.length === 0) {
            btn.disabled = true;
            btn.textContent = "⬇ ดาวน์โหลดเพลงที่เลือกเข้าคลัง";
            return;
        }
        btn.disabled = false;
        btn.textContent = idxs.length > 1
            ? ("⬇ ดาวน์โหลดที่ติ๊กไว้ (" + idxs.length + " เพลง)")
            : "⬇ ดาวน์โหลดเพลงที่เลือกเข้าคลัง";
    }

    function renderResolveList() {
        var list = $("musicResolveList");
        var meta = $("musicResolveMeta");
        if (!list) { return; }
        list.innerHTML = "";
        var entries = (resolveResult && resolveResult.entries) ? resolveResult.entries : [];

        if (entries.length === 0) {
            if (meta) { meta.textContent = ""; }
            list.innerHTML = '<div class="empty-state">วางลิงก์ YouTube / TikTok / Spotify หรือพิมพ์ชื่อเพลงแล้วกดค้นหา</div>';
            updateDownloadBtnLabel();
            return;
        }

        if (meta) {
            var label = resolveResult.matched_label || resolveResult.playlist_title || ("พบ " + entries.length + " รายการ");
            meta.textContent = label;
        }

        entries.forEach(function (entry, idx) {
            var key = entry.download_target || entry.source_url || String(idx);
            var isSelected = idx === selectedResolveIdx;
            var isChecked = Boolean(checkedTargets[key]);
            var row = document.createElement("div");
            row.className = "review-row" + (isSelected ? " is-active-preset" : "");
            row.style.borderLeftColor = entry.source_platform === "spotify"
                ? "#e8e8e8"
                : (entry.source_platform === "tiktok" ? "#a1a1a1" : "#9c9c9c");

            var platBadge = entry.source_platform === "spotify"
                ? "Spotify Match"
                : (entry.source_platform === "tiktok" ? "TikTok" : "YouTube");

            row.innerHTML =
                '<input type="checkbox" class="music-chk" ' + (isChecked ? "checked" : "") + ' title="ติ๊กเลือกเพื่อโหลดหลายเพลง" />' +
                '<div class="review-main">' +
                    '<div class="review-title">' + escapeHtml(entry.title) + '</div>' +
                    '<div class="review-sub">' + escapeHtml(entry.artist || "—") + ' · ' + fmtDur(entry.duration) + '</div>' +
                '</div>' +
                '<span class="conf-pill">' + platBadge + '</span>';

            var chk = row.querySelector(".music-chk");
            chk.addEventListener("click", function (ev) {
                ev.stopPropagation();
                checkedTargets[key] = chk.checked;
                updateDownloadBtnLabel();
            });

            row.addEventListener("click", function () {
                selectedResolveIdx = idx;
                renderResolveList();
            });
            list.appendChild(row);
        });
        updateDownloadBtnLabel();
    }

    function runResolveQuery(overrideQuery) {
        var q = (overrideQuery !== undefined ? String(overrideQuery) : $("txtMusicQuery").value).trim();
        if (!q) {
            deps.setFooter("กรุณาวางลิงก์ YouTube / TikTok / Spotify หรือพิมพ์ชื่อเพลงก่อนครับ", true);
            return;
        }
        $("txtMusicQuery").value = q;
        deps.setProgress(true, 12, "กำลังดึงข้อมูลเพลงและตรวจสอบแพลตฟอร์ม...");
        global.AiClient.runCommand("music-resolve", ["--query", q, "--max-results", "8"], function (pct, _st, msg) {
            deps.setProgress(true, pct, msg);
        }).then(function (res) {
            deps.setProgress(false);
            resolveResult = res.data || { entries: [] };
            checkedTargets = {};
            selectedResolveIdx = 0;
            if (resolveResult.entries && resolveResult.entries.length === 1) {
                var e0 = resolveResult.entries[0];
                checkedTargets[e0.download_target || e0.source_url || "0"] = true;
            }
            renderResolveList();
            deps.setFooter("ดึงข้อมูลสำเร็จ: " + (resolveResult.entries ? resolveResult.entries.length : 0) + " รายการ");
        }).catch(function (err) {
            deps.setProgress(false);
            deps.setFooter(err.message, true);
        });
    }

    function downloadNextQueue(indices, pos, lastSavedItem) {
        if (pos >= indices.length) {
            deps.setProgress(false);
            refreshLibrary().then(function () {
                if (lastSavedItem) {
                    selectLibraryItem(lastSavedItem.id);
                    deps.switchSubTab("music", "music-library");
                    deps.setFooter("โหลดเพลงสำเร็จ " + indices.length + " เพลง — พร้อมฟังและวางลง Timeline!");
                }
            });
            return;
        }

        var idx = indices[pos];
        var entry = resolveResult.entries[idx];
        var outDir = getMusicDir();
        var fmt = $("selMusicFormat").value || "wav";
        var vibe = $("selMusicVibe").value || "";
        var trimStart = parseFloat($("numMusicTrimStart").value || "0");
        var trimEnd = parseFloat($("numMusicTrimEnd").value || "0");
        var makeInst = $("chkMusicDownloadInst").checked;

        var args = [
            "--target", entry.download_target || entry.source_url,
            "--out-dir", outDir,
            "--format", fmt,
            "--platform", entry.source_platform || resolveResult.platform || "youtube"
        ];
        if (entry.title) { args.push("--title", entry.title); }
        if (entry.artist) { args.push("--artist", entry.artist); }
        if (vibe) { args.push("--vibe", vibe); }
        if (trimStart > 0 && indices.length === 1) { args.push("--start-sec", String(trimStart)); }
        if (trimEnd > trimStart && indices.length === 1) { args.push("--end-sec", String(trimEnd)); }
        if (makeInst) { args.push("--instrumental"); }

        var prefix = indices.length > 1 ? ("[" + (pos + 1) + "/" + indices.length + "] ") : "";
        deps.setProgress(true, 10, prefix + "กำลังดาวน์โหลด: " + entry.title);

        global.AiClient.runCommand("music-download", args, function (pct, _st, msg) {
            deps.setProgress(true, pct, prefix + msg);
        }).then(function (res) {
            var item = res.data && res.data.item ? res.data.item : lastSavedItem;
            downloadNextQueue(indices, pos + 1, item);
        }).catch(function (err) {
            deps.setProgress(false);
            deps.setFooter("ดาวน์โหลด '" + entry.title + "' ไม่สำเร็จ: " + err.message, true);
        });
    }

    function refreshLibrary() {
        var dir = getMusicDir();
        if ($("lblMusicFolder")) { $("lblMusicFolder").textContent = dir; }
        if (!global.AiClient.checkStatus().ready) {
            return Promise.resolve();
        }
        return global.AiClient.runCommand("music-library", ["--dir", dir]).then(function (res) {
            var data = res.data || { items: [], count: 0 };
            libraryItems = data.items || [];
            if ($("musicCountBadge")) {
                $("musicCountBadge").textContent = libraryItems.length + " เพลง";
            }
            renderVibePills();
            renderLibrary();
        }).catch(function (err) {
            deps.setFooter("Music Library error: " + err.message, true);
        });
    }

    function renderVibePills() {
        var bar = $("musicVibePills");
        if (!bar) { return; }
        var vibes = ["All", "★ Favorites", "Inst Ready"];
        libraryItems.forEach(function (it) {
            if (it.vibe_tag && vibes.indexOf(it.vibe_tag) < 0) {
                vibes.push(it.vibe_tag);
            }
        });
        bar.innerHTML = "";
        vibes.forEach(function (tag) {
            var p = document.createElement("button");
            p.type = "button";
            p.className = "pill" + (activeFilter === tag ? " active" : "");
            p.textContent = tag;
            p.addEventListener("click", function () {
                activeFilter = tag;
                renderVibePills();
                renderLibrary();
            });
            bar.appendChild(p);
        });
    }

    function renderLibrary() {
        var list = $("musicLibraryList");
        if (!list) { return; }
        var q = ($("txtMusicLibSearch").value || "").trim().toLowerCase();
        list.innerHTML = "";

        var filtered = libraryItems.filter(function (it) {
            if (activeFilter === "★ Favorites" && !it.favorite) { return false; }
            if (activeFilter === "Inst Ready" && !it.instrumental_path) { return false; }
            if (activeFilter !== "All" && activeFilter !== "★ Favorites" && activeFilter !== "Inst Ready" && it.vibe_tag !== activeFilter) {
                return false;
            }
            if (q) {
                var hay = ((it.title || "") + " " + (it.artist || "") + " " + (it.vibe_tag || "")).toLowerCase();
                if (hay.indexOf(q) < 0) { return false; }
            }
            return true;
        });

        if (filtered.length === 0) {
            list.innerHTML = '<div class="empty-state">ยังไม่มีเพลงที่ตรงเงื่อนไข — ลองโหลดจากแท็บ "ดึงเพลง / ค้นหา" หรือเปลี่ยนโฟลเดอร์</div>';
            return;
        }

        filtered.forEach(function (it) {
            var isSelected = selectedLibItem && selectedLibItem.id === it.id;
            var row = document.createElement("div");
            row.className = "review-row" + (isSelected ? " is-active-preset" : "");
            row.style.borderLeftColor = it.instrumental_path ? "#e8e8e8" : "#9c9c9c";

            var metaParts = [it.artist || it.source_platform || "Music", fmtDur(it.duration), String(it.format || "wav").toUpperCase()];
            if (it.vibe_tag) { metaParts.push(it.vibe_tag); }

            row.innerHTML =
                '<button type="button" class="icon-btn btn-fav ' + (it.favorite ? "fav" : "") + '" title="ปักดาว Favorites">★</button>' +
                '<div class="review-main">' +
                    '<div class="review-title">' + escapeHtml(it.title) + '</div>' +
                    '<div class="review-sub">' + escapeHtml(metaParts.join(" · ")) + '</div>' +
                '</div>' +
                (it.instrumental_path ? '<span class="conf-pill">Inst Ready</span>' : '') +
                '<button type="button" class="icon-btn btn-neg" title="ลบออกจากคลัง">×</button>';

            row.querySelector(".btn-fav").addEventListener("click", function (ev) {
                ev.stopPropagation();
                global.AiClient.runCommand("music-library", [
                    "--dir", getMusicDir(),
                    "--toggle-fav", it.id
                ]).then(function (res) {
                    libraryItems = (res.data && res.data.items) || libraryItems;
                    renderVibePills();
                    renderLibrary();
                });
            });

            row.querySelector(".btn-neg").addEventListener("click", function (ev) {
                ev.stopPropagation();
                global.AiClient.runCommand("music-library", [
                    "--dir", getMusicDir(),
                    "--delete-id", it.id
                ]).then(function (res) {
                    libraryItems = (res.data && res.data.items) || [];
                    if (selectedLibItem && selectedLibItem.id === it.id) {
                        selectLibraryItem(null);
                    }
                    if ($("musicCountBadge")) {
                        $("musicCountBadge").textContent = libraryItems.length + " เพลง";
                    }
                    renderVibePills();
                    renderLibrary();
                });
            });

            row.addEventListener("click", function () {
                selectLibraryItem(it.id);
            });
            list.appendChild(row);
        });
    }

    function getActiveTrackFilePath() {
        if (!selectedLibItem) { return ""; }
        var ver = $("selMusicVersion").value;
        if (ver === "instrumental" && selectedLibItem.instrumental_path) {
            return selectedLibItem.instrumental_path;
        }
        return selectedLibItem.file_path || "";
    }

    function revokePreviewBlob() {
        if (activeBlobUrl && global.URL && global.URL.revokeObjectURL) {
            try { global.URL.revokeObjectURL(activeBlobUrl); } catch (e) {}
            activeBlobUrl = "";
        }
    }

    function loadPreviewAudioFromFile(audioEl, filePath) {
        if (!audioEl || !filePath) { return; }
        revokePreviewBlob();
        var blobAttempted = false;
        audioEl.onerror = function () {
            if (blobAttempted || !fs || !global.URL || !global.URL.createObjectURL) {
                return;
            }
            blobAttempted = true;
            try {
                fs.readFile(filePath, function (err, buf) {
                    if (err || !buf) {
                        deps.setFooter("ไม่สามารถโหลดไฟล์พรีวิวเสียงได้: " + filePath, true);
                        return;
                    }
                    var ext = String(filePath).toLowerCase().endsWith(".mp3") ? "audio/mpeg" : "audio/wav";
                    var u8 = new Uint8Array(buf);
                    var blob = new Blob([u8], { type: ext });
                    activeBlobUrl = global.URL.createObjectURL(blob);
                    audioEl.src = activeBlobUrl;
                });
            } catch (e) {}
        };
        audioEl.src = toFileUrl(filePath);
    }

    function updateDeckControls() {
        var verSel = $("selMusicVersion");
        var lbl = $("lblSelectedMusicTitle");
        var audio = $("musicPreviewAudio");
        var btnInst = $("btnMusicMakeInst");
        var btnPlace = $("btnMusicPlaceTimeline");
        var btnBeat = $("btnMusicSendToBeat");

        if (!selectedLibItem) {
            revokePreviewBlob();
            if (lbl) { lbl.textContent = "เลือกเพลงจากคลังด้านบนเพื่อพรีวิวและส่งเข้า Premiere"; }
            if (audio) { audio.removeAttribute("src"); audio.load(); }
            if (btnInst) { btnInst.disabled = true; }
            if (btnPlace) { btnPlace.disabled = true; }
            if (btnBeat) { btnBeat.disabled = true; }
            return;
        }

        if (lbl) {
            lbl.textContent = selectedLibItem.title + " (" + fmtDur(selectedLibItem.duration) + ")";
        }
        var instOpt = verSel.querySelector('option[value="instrumental"]');
        if (instOpt) {
            instOpt.disabled = !selectedLibItem.instrumental_path;
            instOpt.text = selectedLibItem.instrumental_path
                ? "Instrumental (ไม่มีเสียงร้อง)"
                : "Instrumental (กดแยกเสียงด้านล่างก่อน)";
        }
        if (verSel.value === "instrumental" && !selectedLibItem.instrumental_path) {
            verSel.value = "original";
        }

        var activePath = getActiveTrackFilePath();
        if (audio && activePath) {
            loadPreviewAudioFromFile(audio, activePath);
        }
        if (btnInst) {
            btnInst.disabled = false;
            btnInst.textContent = selectedLibItem.instrumental_path
                ? "🎛 แยก Instrumental ใหม่"
                : "🎛 แยกเฉพาะดนตรี (Demucs GPU)";
        }
        if (btnPlace) { btnPlace.disabled = false; }
        if (btnBeat) { btnBeat.disabled = false; }
    }

    function selectLibraryItem(itemId) {
        selectedLibItem = itemId ? (libraryItems.find(function (x) { return x.id === itemId; }) || null) : null;
        if (selectedLibItem && selectedLibItem.instrumental_path) {
            $("selMusicVersion").value = "instrumental";
        }
        updateDeckControls();
        renderLibrary();
        if (global.CreatorTools && global.CreatorTools.refreshSourceLists) {
            global.CreatorTools.refreshSourceLists();
        }
    }

    function init(initDeps) {
        deps = Object.assign(deps, initDeps || {});
        var st = global.AppState.get();

        $("selMusicFormat").value = st.musicFormat || "wav";
        $("selMusicTargetTrack").value = String(st.musicTargetTrack !== undefined ? st.musicTargetTrack : 1);
        $("selMusicStartMode").value = st.musicStartMode || "playhead";
        $("rngMusicGainDb").value = String(st.musicGainDb !== undefined ? st.musicGainDb : -10);
        $("lblMusicGainDb").textContent = $("rngMusicGainDb").value;
        $("numMusicFadeIn").value = String(st.musicFadeIn !== undefined ? st.musicFadeIn : 0);
        $("numMusicFadeOut").value = String(st.musicFadeOut !== undefined ? st.musicFadeOut : 2.0);
        $("chkMusicAutoDuck").checked = st.musicAutoDuck !== false;

        $("btnMusicResolve").addEventListener("click", function () { runResolveQuery(); });
        $("txtMusicQuery").addEventListener("keydown", function (ev) {
            if (ev.key === "Enter") { runResolveQuery(); }
        });

        $("musicQuickVibes").addEventListener("click", function (ev) {
            var btn = ev.target && ev.target.closest("[data-music-q]");
            if (!btn) { return; }
            runResolveQuery(btn.getAttribute("data-music-q"));
        });

        $("btnMusicCheckAll").addEventListener("click", function () {
            if (!resolveResult || !resolveResult.entries) { return; }
            var allChecked = resolveResult.entries.every(function (e, i) {
                return Boolean(checkedTargets[e.download_target || e.source_url || String(i)]);
            });
            resolveResult.entries.forEach(function (e, i) {
                checkedTargets[e.download_target || e.source_url || String(i)] = !allChecked;
            });
            renderResolveList();
        });

        $("btnMusicDownloadSelected").addEventListener("click", function () {
            var idxs = getSelectedEntryIndices();
            if (idxs.length === 0) { return; }
            downloadNextQueue(idxs, 0, null);
        });

        $("selMusicFormat").addEventListener("change", function () {
            global.AppState.update({ musicFormat: $("selMusicFormat").value });
        });
        $("selMusicTargetTrack").addEventListener("change", function () {
            global.AppState.update({ musicTargetTrack: Number($("selMusicTargetTrack").value) });
        });
        $("selMusicStartMode").addEventListener("change", function () {
            global.AppState.update({ musicStartMode: $("selMusicStartMode").value });
        });
        $("rngMusicGainDb").addEventListener("input", function () {
            $("lblMusicGainDb").textContent = $("rngMusicGainDb").value;
            global.AppState.update({ musicGainDb: Number($("rngMusicGainDb").value) });
        });
        $("numMusicFadeIn").addEventListener("change", function () {
            global.AppState.update({ musicFadeIn: Number($("numMusicFadeIn").value) });
        });
        $("numMusicFadeOut").addEventListener("change", function () {
            global.AppState.update({ musicFadeOut: Number($("numMusicFadeOut").value) });
        });
        $("chkMusicAutoDuck").addEventListener("change", function () {
            global.AppState.update({ musicAutoDuck: $("chkMusicAutoDuck").checked });
        });

        $("txtMusicLibSearch").addEventListener("input", renderLibrary);
        $("btnMusicRefreshLib").addEventListener("click", refreshLibrary);
        $("btnMusicPickFolder").addEventListener("click", function () {
            global.CepBridge.openDialog({ title: "เลือกโฟลเดอร์เก็บเพลง", chooseDirectory: true }).then(function (dir) {
                if (dir) {
                    global.AppState.update({ musicFolder: dir });
                    refreshLibrary();
                }
            });
        });

        $("selMusicVersion").addEventListener("change", updateDeckControls);

        $("btnMusicMakeInst").addEventListener("click", function () {
            if (!selectedLibItem || !selectedLibItem.file_path) { return; }
            deps.setProgress(true, 10, "กำลังใช้ Demucs (GPU) แยกดนตรี 48kHz Stereo...");
            global.AiClient.runCommand("music-instrumental", [
                "--input", selectedLibItem.file_path,
                "--out-dir", getMusicDir(),
                "--item-id", selectedLibItem.id
            ], function (pct, _st, msg) {
                deps.setProgress(true, pct, msg);
            }).then(function (res) {
                deps.setProgress(false);
                if (res.data && res.data.library) {
                    libraryItems = res.data.library.items || libraryItems;
                }
                var updated = libraryItems.find(function (x) { return x.id === selectedLibItem.id; });
                if (updated) {
                    selectedLibItem = updated;
                    $("selMusicVersion").value = "instrumental";
                }
                renderVibePills();
                updateDeckControls();
                renderLibrary();
                deps.setFooter("แยกเฉพาะดนตรี (Instrumental) สำเร็จแล้ว!");
            }).catch(function (err) {
                deps.setProgress(false);
                deps.setFooter(err.message, true);
            });
        });

        $("btnMusicPlaceTimeline").addEventListener("click", function () {
            var activePath = getActiveTrackFilePath();
            if (!activePath) { return; }
            var numOr = function (raw, fb) {
                if (raw === undefined || raw === null || String(raw).trim() === "") { return fb; }
                var n = Number(raw);
                return isNaN(n) ? fb : n;
            };
            var opts = {
                audioTrackIndex: numOr($("selMusicTargetTrack").value, 1),
                speechTrackIndex: numOr(deps.getSpeechTrack(), 0),
                startMode: $("selMusicStartMode").value || "playhead",
                gainDb: numOr($("rngMusicGainDb").value, -10),
                fadeInSec: Math.max(0, numOr($("numMusicFadeIn").value, 0)),
                fadeOutSec: Math.max(0, numOr($("numMusicFadeOut").value, 2.0)),
                duckUnderSpeech: $("chkMusicAutoDuck").checked,
                duckDropDb: 8
            };
            global.CepBridge.callHost("placeMusicOnTimeline", [activePath, opts]).then(function (out) {
                lastPlacedByPath[activePath] = Number(out.insertSec || 0);
                var summary = "วางเพลงบน " + out.track + " ที่ " + Number(out.insertSec || 0).toFixed(1) + "s (" + opts.gainDb + " dB, Fade-In " + opts.fadeInSec + "s, Auto-Duck " + out.duckRegions + " ช่วง)";
                deps.setFooter(summary);
                var seqCtx = deps.getSeqContext ? deps.getSeqContext() : null;
                if (global.GlassUI && global.GlassUI.showToast) {
                    if (seqCtx && seqCtx.audioClockInvalid) {
                        global.GlassUI.showToast({
                            type: "warn",
                            title: "วางเพลงแล้ว — แต่ Sequence มี Audio Clock ผิดปกติ",
                            message: "หากกด Play แล้วค้าง ให้กดปุ่มซ่อม Sequence ด้านล่าง",
                            actionLabel: "🔧 ซ่อม Sequence",
                            onAction: function () {
                                deps.switchSubTab("fivem", "seq");
                                deps.onRepairSequence();
                            },
                            durationMs: 9000
                        });
                    } else {
                        global.GlassUI.showToast({
                            type: "success",
                            title: "วางเพลงลง " + out.track + " สำเร็จ",
                            message: opts.fadeInSec > 0.05
                                ? (summary + " (เฟรมแรกเริ่มจาก -55 dB แล้วค่อยขึ้นใน " + opts.fadeInSec + "s)")
                                : summary
                        });
                    }
                }
            }).catch(function (err) {
                deps.setFooter(err.message, true);
            });
        });

        $("btnMusicSendToBeat").addEventListener("click", function () {
            var activePath = getActiveTrackFilePath();
            if (!activePath || !selectedLibItem) { return; }
            var placedAt = lastPlacedByPath[activePath] !== undefined ? lastPlacedByPath[activePath] : 0;
            deps.sendAudioToBeat(activePath, selectedLibItem.title, placedAt);
        });

        updateDeckControls();
        refreshLibrary();
    }

    global.MusicManager = {
        init: init,
        refreshLibrary: refreshLibrary,
        getSelectedTrack: function () {
            if (!selectedLibItem) { return null; }
            return { item: selectedLibItem, filePath: getActiveTrackFilePath() };
        }
    };
}(window));
