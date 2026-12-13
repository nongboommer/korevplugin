/* Node.js Persistent AI Worker, FIFO Heavy Job Queue & child_process bridge */
(function (global) {
    "use strict";

    var cp = null;
    var fs = null;
    var path = null;
    try {
        if (typeof require === "function") {
            cp = require("child_process");
            fs = require("fs");
            path = require("path");
        }
    } catch (e) {}

    var LIGHTWEIGHT_CMDS = {
        "prfpset-catalog": 1,
        "prfpset-detail": 1,
        "music-library": 1,
        "creator-meta": 1,
        "grab-frame": 1,
        "impact-point": 1,
        "test-symbol": 1,
        "censor-scan": 1,
        "probe": 1,
        "clear-cache": 1,
        "worker-status": 1,
        "unload-vram": 1,
        "perf-inspect": 1,
        "perf-clean-cache": 1,
        "perf-tune-prefs": 1,
        "perf-media-health": 1
    };

    var CMD_LABELS = {
        "perf-make-proxy": "สร้าง Fast Proxy (720p GPU)",
        "vad-cut": "Auto-Cut Silence (VAD)",
        "highlight": "Auto Highlight Scan",
        "transcribe": "Auto Thai Subtitle",
        "transcribe-timeline": "Timeline Thai Subtitle",
        "beat": "Pro Beat Sync",
        "scan-symbols": "Kill / Headshot Scan",
        "reframe-track": "Smart 9:16 Reframe",
        "music-resolve": "ค้นหา/ดึงข้อมูลเพลง",
        "music-download": "ดาวน์โหลดเพลง",
        "music-instrumental": "แยก Instrumental (Demucs)",
        "montage-plan": "วางแผน Beat Montage"
    };

    var DEFAULT_IDLE_UNLOAD_SEC = 480; // 8 minutes
    var MAX_HISTORY = 25;

    var workerProc = null;
    var workerReady = false;
    var workerStartingPromise = null;
    var workerBuffer = "";
    var workerStderr = "";
    var workerBusy = false;
    var activeRequest = null; // { id, subcommand, label, isLight, resolve, reject, onProgress, pct, msg, startedAt }
    var heavyQueue = [];      // pending heavy jobs waiting for worker
    var jobHistory = [];      // completed / failed / cancelled heavy jobs
    var reqCounter = 0;

    var lastWorkerStatus = {
        state: "stopped", // "stopped" | "starting" | "warm" | "busy" | "error"
        loaded_models: [],
        has_vram_models: false,
        has_silero_vad: false,
        vram_allocated_mb: 0,
        vram_reserved_mb: 0,
        idle_unload_sec: DEFAULT_IDLE_UNLOAD_SEC
    };
    var statusListeners = [];
    var queueListeners = [];

    function notifyWorkerState(patch, eventName) {
        lastWorkerStatus = Object.assign({}, lastWorkerStatus, patch || {});
        statusListeners.forEach(function (fn) {
            try { fn(Object.assign({}, lastWorkerStatus), eventName || "update"); } catch (e) {}
        });
    }

    function onWorkerStateChange(cb) {
        if (typeof cb === "function") {
            statusListeners.push(cb);
            try { cb(Object.assign({}, lastWorkerStatus), "init"); } catch (e) {}
        }
    }

    function toJobSummary(job, statusOverride) {
        if (!job) { return null; }
        return {
            id: job.id,
            subcommand: job.subcommand,
            label: job.label || CMD_LABELS[job.subcommand] || job.subcommand,
            detail: job.detail || "",
            status: statusOverride || job.status || "pending",
            pct: Number(job.pct || 0),
            msg: job.msg || "",
            error: job.error || "",
            createdAt: job.createdAt || 0,
            startedAt: job.startedAt || 0,
            finishedAt: job.finishedAt || 0
        };
    }

    function getQueueSnapshot() {
        return {
            active: (activeRequest && !activeRequest.isLight) ? toJobSummary(activeRequest, "running") : null,
            pending: heavyQueue.map(function (j) { return toJobSummary(j, "pending"); }),
            history: jobHistory.slice()
        };
    }

    function notifyQueueChange() {
        var snap = getQueueSnapshot();
        queueListeners.forEach(function (fn) {
            try { fn(snap); } catch (e) {}
        });
    }

    function onQueueChange(cb) {
        if (typeof cb === "function") {
            queueListeners.push(cb);
            try { cb(getQueueSnapshot()); } catch (e) {}
        }
    }

    function pushHistory(job, finalStatus, errText) {
        if (!job || job.isLight) { return; }
        job.finishedAt = Date.now();
        job.status = finalStatus;
        if (errText) { job.error = errText; }
        if (finalStatus === "done") { job.pct = 100; }
        jobHistory.unshift(toJobSummary(job, finalStatus));
        if (jobHistory.length > MAX_HISTORY) {
            jobHistory.length = MAX_HISTORY;
        }
    }

    function resolvePaths() {
        var root = global.CepBridge.getExtensionRoot();
        if (!path) {
            return { root: root, python: "", engine: "", customGlossary: "" };
        }
        var venvPy = path.join(root, "ai-engine", ".venv", "Scripts", "python.exe");
        var enginePy = path.join(root, "ai-engine", "engine.py");
        var customGlossary = path.join(root, "presets", "custom_glossary.json");
        var pythonExe = (fs && fs.existsSync(venvPy)) ? venvPy : "python";
        return {
            root: root,
            python: pythonExe,
            hasVenv: Boolean(fs && fs.existsSync(venvPy)),
            engine: enginePy,
            customGlossary: customGlossary
        };
    }

    function checkStatus() {
        var p = resolvePaths();
        if (!cp || !fs) {
            return { ready: false, hasVenv: false, message: "Browser Preview Mode (Node.js disabled)" };
        }
        var hasEngine = fs.existsSync(p.engine);
        var hasFfmpeg = fs.existsSync(path.join(p.root, "bin", "ffmpeg.exe"));
        return {
            ready: hasEngine && p.hasVenv,
            hasVenv: p.hasVenv,
            hasFfmpeg: hasFfmpeg,
            pythonPath: p.python,
            message: p.hasVenv
                ? (hasFfmpeg ? "GPU AI Engine Ready" : "AI Ready (FFmpeg PATH)")
                : "ต้องรัน setup-deps.ps1 เพื่อติดตั้ง Python CUDA & FFmpeg"
        };
    }

    function writeCustomGlossaryFile(entries) {
        var p = resolvePaths();
        if (!fs || !p.customGlossary) { return null; }
        var payload = {
            replacements: (entries || []).filter(function (e) {
                return e.wrong && e.correct;
            }).map(function (e) {
                return { wrong: [e.wrong], correct: e.correct };
            })
        };
        fs.writeFileSync(p.customGlossary, JSON.stringify(payload, null, 2), "utf8");
        return p.customGlossary;
    }

    function killWorkerProcess(reason, finalStatus) {
        var proc = workerProc;
        workerProc = null;
        workerReady = false;
        workerStartingPromise = null;
        workerBuffer = "";
        workerBusy = false;

        if (activeRequest) {
            var req = activeRequest;
            activeRequest = null;
            pushHistory(req, finalStatus || "cancelled", reason || "AI job cancelled");
            try { req.reject(new Error(reason || "AI job cancelled")); } catch (e) {}
        }
        if (proc) {
            try { proc.kill("SIGTERM"); } catch (e) {}
        }
        notifyWorkerState({
            state: "stopped",
            loaded_models: [],
            has_vram_models: false,
            has_silero_vad: false,
            vram_allocated_mb: 0,
            vram_reserved_mb: 0
        }, "stopped");
        notifyQueueChange();
    }

    function pumpHeavyQueue() {
        if (workerBusy || heavyQueue.length === 0) {
            return;
        }
        var nextJob = heavyQueue.shift();
        dispatchJobOnWorker(nextJob);
    }

    function ensureWorker() {
        if (workerProc && workerReady) {
            return Promise.resolve(workerProc);
        }
        if (workerStartingPromise) {
            return workerStartingPromise;
        }
        var p = resolvePaths();
        if (!cp || !fs || !p.hasVenv || !fs.existsSync(p.engine)) {
            return Promise.reject(new Error("AI Worker unavailable (.venv or engine.py missing)"));
        }

        workerStartingPromise = new Promise(function (resolve, reject) {
            notifyWorkerState({ state: "starting" }, "starting");
            var env = Object.assign({}, process.env, {
                PYTHONIOENCODING: "utf-8",
                PYTHONUTF8: "1"
            });
            var proc = cp.spawn(
                p.python,
                ["-u", p.engine, "serve", "--idle-unload-sec", String(DEFAULT_IDLE_UNLOAD_SEC)],
                { cwd: p.root, env: env, windowsHide: true }
            );
            workerProc = proc;
            workerReady = false;
            workerBuffer = "";
            workerStderr = "";
            var settledStart = false;

            var startTimeout = setTimeout(function () {
                if (!settledStart) {
                    settledStart = true;
                    killWorkerProcess("AI Worker startup timed out", "error");
                    reject(new Error("AI Worker startup timed out"));
                }
            }, 25000);

            proc.stdout.on("data", function (chunk) {
                workerBuffer += chunk.toString("utf8");
                var lines = workerBuffer.split(/\r?\n/);
                workerBuffer = lines.pop() || "";
                lines.forEach(function (line) {
                    var trimmed = line.trim();
                    if (!trimmed) { return; }
                    var msg;
                    try {
                        msg = JSON.parse(trimmed);
                    } catch (e) {
                        return;
                    }

                    if (msg.type === "worker_ready") {
                        clearTimeout(startTimeout);
                        workerReady = true;
                        workerStartingPromise = null;
                        notifyWorkerState(Object.assign({ state: "warm" }, msg.status || {}), "ready");
                        if (!settledStart) {
                            settledStart = true;
                            resolve(proc);
                        }
                        return;
                    }

                    if (msg.type === "worker_event") {
                        notifyWorkerState(
                            Object.assign({ state: workerBusy ? "busy" : "warm" }, msg.status || {}),
                            msg.event || "status_update"
                        );
                        return;
                    }

                    if (activeRequest && (!msg.id || msg.id === activeRequest.id)) {
                        if (msg.type === "progress") {
                            activeRequest.pct = msg.pct || 0;
                            activeRequest.msg = msg.msg || "";
                            if (typeof activeRequest.onProgress === "function") {
                                activeRequest.onProgress(msg.pct || 0, msg.stage || "", msg.msg || "");
                            }
                            if (!activeRequest.isLight) {
                                notifyQueueChange();
                            }
                        } else if (msg.type === "result") {
                            var doneReq = activeRequest;
                            activeRequest = null;
                            workerBusy = false;
                            pushHistory(doneReq, "done");
                            notifyWorkerState({ state: "warm" }, "idle");
                            notifyQueueChange();
                            doneReq.resolve(msg);
                            setTimeout(pumpHeavyQueue, 20);
                        } else if (msg.type === "error") {
                            var errReq = activeRequest;
                            activeRequest = null;
                            workerBusy = false;
                            pushHistory(errReq, "error", msg.message || "AI Engine error");
                            notifyWorkerState({ state: "warm" }, "idle");
                            notifyQueueChange();
                            errReq.reject(new Error(msg.message || "AI Engine error"));
                            setTimeout(pumpHeavyQueue, 20);
                        }
                    }
                });
            });

            proc.stderr.on("data", function (chunk) {
                workerStderr += chunk.toString("utf8");
                if (workerStderr.length > 4000) {
                    workerStderr = workerStderr.slice(-4000);
                }
            });

            proc.on("error", function (err) {
                clearTimeout(startTimeout);
                if (workerProc === proc) {
                    killWorkerProcess(err.message, "error");
                }
                if (!settledStart) {
                    settledStart = true;
                    reject(err);
                }
            });

            proc.on("close", function (code) {
                clearTimeout(startTimeout);
                if (workerProc === proc) {
                    var errText = (workerStderr || "").trim() || ("AI Worker exited with code " + code);
                    killWorkerProcess(errText, "error");
                    if (!settledStart) {
                        settledStart = true;
                        reject(new Error(errText));
                    } else if (heavyQueue.length > 0) {
                        setTimeout(pumpHeavyQueue, 300);
                    }
                }
            });
        });

        return workerStartingPromise;
    }

    function runOneShot(subcommand, cliArgs, onProgress) {
        return new Promise(function (resolve, reject) {
            var p = resolvePaths();
            var fullArgs = ["-u", p.engine, subcommand].concat(cliArgs || []);
            var env = Object.assign({}, process.env, {
                PYTHONIOENCODING: "utf-8",
                PYTHONUTF8: "1"
            });

            var proc = cp.spawn(p.python, fullArgs, { cwd: p.root, env: env, windowsHide: true });
            var buffer = "";
            var stderrText = "";
            var finalData = null;
            var errMsg = null;

            proc.stdout.on("data", function (chunk) {
                buffer += chunk.toString("utf8");
                var lines = buffer.split(/\r?\n/);
                buffer = lines.pop() || "";
                lines.forEach(function (line) {
                    var trimmed = line.trim();
                    if (!trimmed) { return; }
                    try {
                        var msg = JSON.parse(trimmed);
                        if (msg.type === "progress" && typeof onProgress === "function") {
                            onProgress(msg.pct || 0, msg.stage || "", msg.msg || "");
                        } else if (msg.type === "result") {
                            finalData = msg;
                        } else if (msg.type === "error") {
                            errMsg = msg.message || "AI Engine error";
                        }
                    } catch (parseErr) {}
                });
            });

            proc.stderr.on("data", function (chunk) {
                stderrText += chunk.toString("utf8");
            });

            proc.on("error", function (err) {
                reject(err);
            });

            proc.on("close", function (code) {
                if (errMsg) {
                    reject(new Error(errMsg));
                    return;
                }
                if (code !== 0) {
                    reject(new Error(stderrText.trim() || ("AI process exited with code " + code)));
                    return;
                }
                if (finalData) {
                    resolve(finalData);
                    return;
                }
                reject(new Error("AI Engine completed without returning JSON result."));
            });
        });
    }

    function dispatchJobOnWorker(job) {
        workerBusy = true;
        job.status = "running";
        job.startedAt = Date.now();
        activeRequest = job;
        if (!job.isLight) {
            notifyWorkerState({ state: "busy" }, "busy");
            notifyQueueChange();
        }

        ensureWorker().then(function (proc) {
            if (activeRequest !== job) {
                return;
            }
            var payload = JSON.stringify({
                id: job.id,
                command: job.subcommand,
                args: (job.cliArgs || []).map(function (a) { return String(a); })
            }) + "\n";
            try {
                proc.stdin.write(payload, "utf8");
            } catch (writeErr) {
                activeRequest = null;
                workerBusy = false;
                killWorkerProcess(writeErr.message, "error");
                runOneShot(job.subcommand, job.cliArgs, job.onProgress).then(function (res) {
                    pushHistory(job, "done");
                    notifyQueueChange();
                    job.resolve(res);
                    setTimeout(pumpHeavyQueue, 50);
                }, function (err) {
                    pushHistory(job, "error", err.message);
                    notifyQueueChange();
                    job.reject(err);
                    setTimeout(pumpHeavyQueue, 50);
                });
            }
        }).catch(function (err) {
            if (activeRequest === job) {
                activeRequest = null;
                workerBusy = false;
            }
            if (job.isLight && err && /startup|unavailable/i.test(String(err.message || ""))) {
                runOneShot(job.subcommand, job.cliArgs, job.onProgress).then(job.resolve, job.reject);
                return;
            }
            pushHistory(job, "error", err.message);
            notifyQueueChange();
            job.reject(err);
            setTimeout(pumpHeavyQueue, 200);
        });
    }

    function cancel() {
        if (activeRequest && !activeRequest.isLight) {
            killWorkerProcess("ยกเลิกงาน AI แล้ว", "cancelled");
            setTimeout(function () {
                if (heavyQueue.length > 0) {
                    pumpHeavyQueue();
                } else {
                    warmStart();
                }
            }, 350);
            return true;
        }
        return false;
    }

    function cancelJob(jobId) {
        if (activeRequest && activeRequest.id === jobId) {
            return cancel();
        }
        for (var i = 0; i < heavyQueue.length; i++) {
            if (heavyQueue[i].id === jobId) {
                var removed = heavyQueue.splice(i, 1)[0];
                pushHistory(removed, "cancelled", "นำออกจากคิวแล้ว");
                try { removed.reject(new Error("นำออกจากคิวแล้ว")); } catch (e) {}
                notifyQueueChange();
                return true;
            }
        }
        return false;
    }

    function cancelAll() {
        while (heavyQueue.length > 0) {
            var j = heavyQueue.shift();
            pushHistory(j, "cancelled", "ยกเลิกคิวทั้งหมด");
            try { j.reject(new Error("ยกเลิกคิวทั้งหมด")); } catch (e) {}
        }
        if (activeRequest && !activeRequest.isLight) {
            killWorkerProcess("ยกเลิกคิวทั้งหมด", "cancelled");
            setTimeout(function () { warmStart(); }, 400);
        } else {
            notifyQueueChange();
        }
        return true;
    }

    function movePendingJob(jobId, delta) {
        var idx = -1;
        for (var i = 0; i < heavyQueue.length; i++) {
            if (heavyQueue[i].id === jobId) { idx = i; break; }
        }
        if (idx < 0) { return false; }
        var target = idx + delta;
        if (target < 0 || target >= heavyQueue.length) { return false; }
        var tmp = heavyQueue[idx];
        heavyQueue[idx] = heavyQueue[target];
        heavyQueue[target] = tmp;
        notifyQueueChange();
        return true;
    }

    function clearHistory() {
        jobHistory = [];
        notifyQueueChange();
    }

    function warmStart() {
        var st = checkStatus();
        if (!st.ready) { return Promise.resolve(false); }
        return ensureWorker().then(function () { return true; }).catch(function () { return false; });
    }

    function unloadVram(includeCpu) {
        if (!workerProc || !workerReady) {
            notifyWorkerState({
                loaded_models: [],
                has_vram_models: false,
                has_silero_vad: false,
                vram_allocated_mb: 0,
                vram_reserved_mb: 0
            }, "unloaded");
            return Promise.resolve({ data: Object.assign({ unloaded: [] }, lastWorkerStatus) });
        }
        if (workerBusy) {
            return Promise.reject(new Error("กำลังประมวลผลงาน AI อยู่ — รอเสร็จหรือกด Cancel ก่อนคืน VRAM ครับ"));
        }
        var args = includeCpu ? ["--all"] : [];
        return runCommand("unload-vram", args);
    }

    function getWorkerStatus() {
        return Object.assign({}, lastWorkerStatus);
    }

    function inferDetailFromArgs(cliArgs) {
        var args = cliArgs || [];
        for (var i = 0; i < args.length - 1; i++) {
            if (args[i] === "--input" || args[i] === "--target") {
                var v = String(args[i + 1] || "");
                var base = v.split(/[\\/]/).pop();
                return base.length > 42 ? (base.slice(0, 39) + "...") : base;
            }
        }
        return "";
    }

    function runCommand(subcommand, cliArgs, onProgress, meta) {
        if (!cp) {
            return Promise.reject(new Error("Node.js child_process unavailable outside Adobe CEP."));
        }
        var p = resolvePaths();
        if (!fs.existsSync(p.engine)) {
            return Promise.reject(new Error("Missing ai-engine/engine.py at " + p.engine));
        }
        if (!p.hasVenv) {
            if (subcommand === "clear-cache") {
                var cacheDir = path.join(p.root, ".cache");
                var removed = 0;
                if (fs.existsSync(cacheDir)) {
                    fs.readdirSync(cacheDir).forEach(function (f) {
                        if (f.endsWith(".json")) {
                            fs.unlinkSync(path.join(cacheDir, f));
                            removed++;
                        }
                    });
                }
                return Promise.resolve({ data: { cleared_files: removed } });
            }
            return Promise.reject(new Error("ยังไม่ได้ติดตั้ง AI Engine (.venv) — กรุณารัน setup-deps.ps1 ในโฟลเดอร์ปลั๊กอินก่อนครับ"));
        }

        var isLight = Boolean(LIGHTWEIGHT_CMDS[subcommand]);

        // Lightweight commands run in parallel via one-shot whenever worker is busy
        if (isLight && (workerBusy || !workerReady)) {
            if (subcommand === "worker-status") {
                return Promise.resolve({ data: getWorkerStatus() });
            }
            return runOneShot(subcommand, cliArgs, onProgress);
        }

        return new Promise(function (resolve, reject) {
            var reqId = "req_" + (++reqCounter);
            var job = {
                id: reqId,
                subcommand: subcommand,
                label: (meta && meta.label) || CMD_LABELS[subcommand] || subcommand,
                detail: (meta && meta.detail) || inferDetailFromArgs(cliArgs),
                cliArgs: cliArgs || [],
                isLight: isLight,
                onProgress: onProgress,
                resolve: resolve,
                reject: reject,
                status: "pending",
                pct: 0,
                msg: "รอคิว...",
                createdAt: Date.now(),
                startedAt: 0,
                finishedAt: 0
            };

            if (!isLight && workerBusy) {
                heavyQueue.push(job);
                notifyQueueChange();
                if (typeof onProgress === "function") {
                    onProgress(2, "queued", "ต่อคิวลำดับที่ " + heavyQueue.length + " (" + job.label + ")");
                }
                return;
            }

            dispatchJobOnWorker(job);
        });
    }

    if (typeof global.addEventListener === "function") {
        global.addEventListener("beforeunload", function () {
            if (workerProc) {
                try {
                    workerProc.stdin.write(JSON.stringify({ id: "bye", command: "shutdown", args: [] }) + "\n");
                } catch (e) {}
                try { workerProc.kill("SIGTERM"); } catch (e) {}
                workerProc = null;
            }
        });
    }

    global.AiClient = {
        checkStatus: checkStatus,
        runCommand: runCommand,
        cancel: cancel,
        cancelJob: cancelJob,
        cancelAll: cancelAll,
        movePendingJob: movePendingJob,
        clearHistory: clearHistory,
        getQueueSnapshot: getQueueSnapshot,
        onQueueChange: onQueueChange,
        warmStart: warmStart,
        unloadVram: unloadVram,
        getWorkerStatus: getWorkerStatus,
        onWorkerStateChange: onWorkerStateChange,
        writeCustomGlossaryFile: writeCustomGlossaryFile,
        resolvePaths: resolvePaths
    };
}(window));
