/* Premiere Pro Performance Optimizer: Hardware Advisor, Deep Cache Cleaner, VFR Check & GPU Proxy */
(function (global) {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };

    var deps = {
        setFooter: function () {},
        setProgress: function () {},
        getSourceMedia: function () { return null; },
        onRepairSequence: function () {}
    };

    var lastInspect = null;

    function escapeHtml(s) {
        return String(s || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
    }

    function fmtSizeMb(mb) {
        var v = Number(mb || 0);
        if (v >= 1024) {
            return (v / 1024).toFixed(2) + " GB";
        }
        return v.toFixed(1) + " MB";
    }

    function renderInspect(data) {
        if (!data) { return; }
        lastInspect = data;
        var cpu = data.cpu || {};
        var ram = data.ram || {};
        var gpu = data.gpu || {};
        var disk = data.disk || {};
        var rec = data.recommendations || {};
        var caches = data.caches || {};

        if ($("perfTierBadge")) {
            $("perfTierBadge").textContent = rec.tier || "PC Detected";
        }
        if ($("perfSpecGrid")) {
            var vramStr = gpu.vram_total_mb ? ((gpu.vram_total_mb / 1024).toFixed(1) + " GB VRAM") : "Shared / N/A";
            $("perfSpecGrid").innerHTML =
                '<div class="perf-stat"><span class="muted">CPU</span><strong>' + escapeHtml((cpu.name || "CPU").slice(0, 32)) + ' (' + (cpu.threads || 0) + 'T)</strong></div>' +
                '<div class="perf-stat"><span class="muted">RAM</span><strong>' + (ram.total_gb || 0) + ' GB (ว่าง ' + (ram.free_gb || 0) + ' GB)</strong></div>' +
                '<div class="perf-stat"><span class="muted">GPU</span><strong>' + escapeHtml((gpu.name || "GPU").slice(0, 28)) + ' · ' + vramStr + '</strong></div>' +
                '<div class="perf-stat"><span class="muted">Drive ' + escapeHtml(disk.drive || "C:") + '</span><strong>ว่าง ' + (disk.free_gb || 0) + ' / ' + (disk.total_gb || 0) + ' GB</strong></div>';
        }

        if ($("perfRecBox")) {
            var tipsHtml = (rec.tips || []).map(function (t) {
                return '<li>' + escapeHtml(t) + '</li>';
            }).join("");
            $("perfRecBox").innerHTML =
                '<div class="perf-rec-row"><span>RAM Reserved for Other Apps:</span><strong>' + (rec.ram_reserved_gb || 6) + ' GB (ให้ Premiere ' + (rec.premiere_ram_gb || 16) + ' GB)</strong></div>' +
                '<div class="perf-rec-row"><span>Renderer:</span><strong>' + escapeHtml(rec.renderer || "CUDA") + '</strong></div>' +
                '<div class="perf-rec-row"><span>Playback Resolution แนะนำ:</span><strong>' + escapeHtml(rec.playback_resolution || "1/2") + '</strong></div>' +
                '<div class="perf-rec-row"><span>Media Cache Limit แนะนำ:</span><strong>' + (rec.media_cache_limit_gb || 15) + ' GB</strong></div>' +
                (tipsHtml ? ('<ul class="perf-tips">' + tipsHtml + '</ul>') : '');
        }

        if ($("lblPerfPrefsPath")) {
            $("lblPerfPrefsPath").textContent = data.prefs_path
                ? ("พบไฟล์ Prefs: " + data.prefs_path)
                : "ไม่พบไฟล์ Adobe Premiere Pro Prefs อัตโนมัติ (สามารถตั้งค่าตามตารางด้านบนได้เลย)";
        }
        if ($("btnPerfApplyPrefs")) {
            $("btnPerfApplyPrefs").disabled = !data.prefs_path;
        }

        renderCacheStats(caches);
    }

    function renderCacheStats(caches) {
        if (!caches) { return; }
        var mc = caches.media_cache || {};
        var pk = caches.peak_files || {};
        var qx = caches.qorex_cache || {};
        if ($("lblCacheMediaSize")) {
            $("lblCacheMediaSize").textContent = fmtSizeMb(mc.size_mb) + " (" + (mc.file_count || 0) + " ไฟล์)";
        }
        if ($("lblCachePeakSize")) {
            $("lblCachePeakSize").textContent = fmtSizeMb(pk.size_mb) + " (" + (pk.file_count || 0) + " ไฟล์)";
        }
        if ($("lblCacheQorexSize")) {
            $("lblCacheQorexSize").textContent = fmtSizeMb(qx.size_mb) + " (" + (qx.file_count || 0) + " ไฟล์)";
        }
        if ($("perfCacheTotalBadge")) {
            $("perfCacheTotalBadge").textContent = "รวม " + fmtSizeMb(caches.total_mb);
        }
    }

    function runInspect(silent) {
        if (!global.AiClient.checkStatus().ready) { return Promise.resolve(); }
        return global.AiClient.runCommand("perf-inspect", []).then(function (res) {
            renderInspect(res.data);
            if (!silent) {
                deps.setFooter("วิเคราะห์สเปคคอมและแคช Premiere Pro เรียบร้อย");
            }
            return res.data;
        }).catch(function (err) {
            if (!silent) { deps.setFooter(err.message, true); }
        });
    }

    function runApplyPrefs() {
        if (!lastInspect || !lastInspect.prefs_path) {
            deps.setFooter("ไม่พบไฟล์ Adobe Premiere Pro Prefs สำหรับปรับอัตโนมัติ", true);
            return;
        }
        var rec = lastInspect.recommendations || {};
        var args = [
            "--prefs-path", lastInspect.prefs_path,
            "--ram-reserved", String(rec.ram_reserved_gb || 6)
        ];
        if (!rec.hw_decoding) { args.push("--no-hw-decode"); }

        global.AiClient.runCommand("perf-tune-prefs", args).then(function (res) {
            var d = res.data || {};
            var keys = (d.updated_keys || []).join(", ");
            var msg = keys
                ? ("ปรับ Premiere Prefs แล้ว (" + keys + ") + สำรองไฟล์เดิมเรียบร้อย — รีสตาร์ท Premiere 1 รอบเพื่อให้มีผล")
                : ("สำรองไฟล์ Prefs เรียบร้อยแล้ว (เวอร์ชันนี้ใช้ค่า Default ของ Adobe อยู่แล้ว)");
            deps.setFooter(msg);
            if (global.GlassUI && global.GlassUI.showToast) {
                global.GlassUI.showToast({ type: "success", title: "Backup & Tune Prefs สำเร็จ", message: msg });
            }
        }).catch(function (err) {
            deps.setFooter(err.message, true);
        });
    }

    function runMediaHealthCheck() {
        var src = deps.getSourceMedia();
        if (!src || !src.path) {
            deps.setFooter("กรุณาเลือกคลิปใน Timeline หรือกด 'เลือกไฟล์...' ก่อนตรวจสุขภาพคลิปครับ", true);
            return;
        }
        var box = $("perfMediaHealthBox");
        if (box) { box.textContent = "กำลังตรวจสอบ Codec / VFR ของ " + src.path.split(/[\\/]/).pop() + "..."; }

        global.AiClient.runCommand("perf-media-health", ["--input", src.path]).then(function (res) {
            var h = res.data || {};
            if (box) {
                var badge = h.recommend_proxy
                    ? '<span style="color:#fde68a;">⚠ แนะนำสร้าง Proxy 720p</span>'
                    : '<span style="color:#6ee7b7;">✔ ฟุตเทจลื่นพร้อมตัดต่อ</span>';
                var issueHtml = (h.issues || []).length
                    ? ('<ul class="perf-tips">' + h.issues.map(function (x) { return '<li>' + escapeHtml(x) + '</li>'; }).join("") + '</ul>')
                    : '';
                box.innerHTML =
                    '<div><strong>' + escapeHtml(h.file_name || "") + '</strong> · ' + badge + '</div>' +
                    '<div class="muted">' + escapeHtml((h.codec || "").toUpperCase()) + ' · ' + h.width + '×' + h.height + ' @ ' + h.avg_fps + 'fps · ' + h.bitrate_mbps + ' Mbps</div>' +
                    issueHtml;
            }
            deps.setFooter("ตรวจสุขภาพคลิปเสร็จสิ้น: " + (h.recommend_proxy ? "แนะนำสร้าง Proxy" : "ปกติ"));
        }).catch(function (err) {
            if (box) { box.textContent = "ตรวจไม่สำเร็จ: " + err.message; }
            deps.setFooter(err.message, true);
        });
    }

    function runCleanCaches() {
        var cleanMedia = $("chkCleanMediaCache") && $("chkCleanMediaCache").checked;
        var cleanPeak = $("chkCleanPeakFiles") && $("chkCleanPeakFiles").checked;
        var cleanQorex = $("chkCleanQorexCache") && $("chkCleanQorexCache").checked;
        var cleanVram = $("chkCleanVram") && $("chkCleanVram").checked;

        if (!cleanMedia && !cleanPeak && !cleanQorex && !cleanVram) {
            deps.setFooter("กรุณาติ๊กเลือกอย่างน้อย 1 รายการก่อนล้างแคชครับ", true);
            return;
        }

        var btn = $("btnPerfCleanCaches");
        if (btn) { btn.disabled = true; }

        var args = [];
        if (cleanMedia) { args.push("--media-cache"); }
        if (cleanPeak) { args.push("--peak-files"); }
        if (cleanQorex) { args.push("--qorex-cache"); }

        var diskJob = (args.length > 0)
            ? global.AiClient.runCommand("perf-clean-cache", args)
            : Promise.resolve({ data: { deleted_files: 0, skipped_locked: 0, freed_mb: 0 } });

        diskJob.then(function (res) {
            var d = res.data || {};
            if (d.caches_after) {
                renderCacheStats(d.caches_after);
            }
            var vramStep = cleanVram
                ? global.AiClient.unloadVram(false).catch(function () { return null; })
                : Promise.resolve(null);
            return vramStep.then(function () {
                var msg = "ล้างแคชสำเร็จ " + (d.deleted_files || 0) + " ไฟล์ (คืนพื้นที่ " + fmtSizeMb(d.freed_mb) + ")" +
                    (d.skipped_locked ? (" · ข้ามไฟล์ที่ Premiere ใช้งานอยู่ " + d.skipped_locked + " ไฟล์") : "") +
                    (cleanVram ? " + คืน VRAM แล้ว" : "");
                deps.setFooter(msg);
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({ type: "success", title: "🧹 ล้างแคชเรียบร้อย!", message: msg });
                }
            });
        }).catch(function (err) {
            deps.setFooter(err.message, true);
        }).then(function () {
            if (btn) { btn.disabled = false; }
        });
    }

    function runGenerateProxy() {
        var src = deps.getSourceMedia();
        if (!src || !src.path) {
            deps.setFooter("กรุณาเลือกคลิปใน Timeline หรือกด 'เลือกไฟล์...' ก่อนสร้าง Proxy ครับ", true);
            return;
        }
        var height = $("selProxyHeight") ? $("selProxyHeight").value : "720";
        var btn = $("btnPerfMakeProxy");
        if (btn) { btn.disabled = true; }
        deps.setProgress(true, 6, "กำลังเริ่มสร้าง Fast Proxy " + height + "p (GPU NVENC)...");

        global.AiClient.runCommand("perf-make-proxy", [
            "--input", src.path,
            "--height", String(height)
        ], function (pct, _st, msg) {
            deps.setProgress(true, pct, msg);
        }).then(function (res) {
            var pData = res.data || {};
            return global.CepBridge.callHost("attachProxyToMedia", [
                pData.source_path,
                pData.proxy_path
            ]).then(function (att) {
                deps.setProgress(false);
                var msg = "สร้าง & เชื่อม Proxy " + pData.height + "p (" + pData.encoder + ", " + pData.size_mb + " MB) ให้ '" + att.itemName + "' สำเร็จ!";
                deps.setFooter(msg);
                if (global.GlassUI && global.GlassUI.showToast) {
                    global.GlassUI.showToast({ type: "success", title: "⚡ Fast Proxy พร้อมใช้งาน!", message: msg });
                }
            }).catch(function () {
                deps.setProgress(false);
                var msg = "สร้างไฟล์ Proxy สำเร็จ (" + pData.size_mb + " MB): " + pData.proxy_path + " (คลิกขวา Proxy > Attach ใน Premiere ได้เลย)";
                deps.setFooter(msg);
            });
        }).catch(function (err) {
            deps.setProgress(false);
            deps.setFooter(err.message, true);
        }).then(function () {
            if (btn) { btn.disabled = false; }
        });
    }

    function init(initDeps) {
        deps = Object.assign(deps, initDeps || {});

        if ($("btnPerfScanSystem")) {
            $("btnPerfScanSystem").addEventListener("click", function () { runInspect(false); });
        }
        if ($("btnPerfApplyPrefs")) {
            $("btnPerfApplyPrefs").addEventListener("click", runApplyPrefs);
        }
        if ($("btnPerfRepairClock")) {
            $("btnPerfRepairClock").addEventListener("click", function () {
                if (deps.onRepairSequence) { deps.onRepairSequence(); }
            });
        }
        if ($("btnPerfUnloadVram")) {
            $("btnPerfUnloadVram").addEventListener("click", function () {
                global.AiClient.unloadVram(false).then(function () {
                    deps.setFooter("คืน GPU VRAM ของ AI Worker เรียบร้อยแล้ว");
                }).catch(function (err) { deps.setFooter(err.message, true); });
            });
        }
        if ($("btnPerfCheckMedia")) {
            $("btnPerfCheckMedia").addEventListener("click", runMediaHealthCheck);
        }
        if ($("btnPerfRefreshCache")) {
            $("btnPerfRefreshCache").addEventListener("click", function () { runInspect(false); });
        }
        if ($("btnPerfCleanCaches")) {
            $("btnPerfCleanCaches").addEventListener("click", runCleanCaches);
        }
        if ($("btnPerfMakeProxy")) {
            $("btnPerfMakeProxy").addEventListener("click", runGenerateProxy);
        }
    }

    global.PerfManager = {
        init: init,
        refresh: function () { return runInspect(true); }
    };
}(window));
