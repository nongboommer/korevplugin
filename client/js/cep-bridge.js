/* Clean CEP Runtime Bridge wrapping window.__adobe_cep__ with browser preview fallback */
(function (global) {
    "use strict";

    var nodePath = null;
    var nodeFs = null;
    try {
        if (typeof require === "function") {
            nodePath = require("path");
            nodeFs = require("fs");
        }
    } catch (e) {}

    function isCep() {
        return Boolean(global.__adobe_cep__);
    }

    function normalizeFsPath(rawPath) {
        if (!rawPath) { return ""; }
        var p = String(rawPath);
        try {
            if (/^file:/i.test(p)) {
                p = decodeURIComponent(p);
            }
        } catch (e) {}
        p = p.replace(/^file:\/\/\/([A-Za-z]:)/i, "$1").replace(/^file:\/\//i, "");
        return nodePath ? nodePath.normalize(p) : p;
    }

    function getExtensionRoot() {
        if (isCep()) {
            try {
                var sysPath = global.__adobe_cep__.getSystemPath("extension");
                if (sysPath) {
                    var clean = normalizeFsPath(sysPath);
                    if (!nodeFs || nodeFs.existsSync(clean)) {
                        return clean;
                    }
                }
            } catch (e) {}
        }
        if (nodePath && global.location && global.location.href) {
            var hrefPath = normalizeFsPath(global.location.href);
            // index.html sits inside <root>/client/index.html
            return nodePath.resolve(nodePath.dirname(hrefPath), "..");
        }
        if (nodePath && typeof __dirname !== "undefined") {
            return nodePath.resolve(__dirname, "..");
        }
        return ".";
    }

    function evalScript(script) {
        return new Promise(function (resolve, reject) {
            if (!isCep()) {
                reject(new Error("CEP runtime not available (Browser Preview Mode)."));
                return;
            }
            try {
                global.__adobe_cep__.evalScript(script, function (res) {
                    if (res === "EvalScript error.") {
                        reject(new Error("Premiere Pro ExtendScript execution error."));
                        return;
                    }
                    resolve(res);
                });
            } catch (err) {
                reject(err);
            }
        });
    }

    function escapeJsxString(val) {
        return JSON.stringify(String(val === undefined || val === null ? "" : val));
    }

    function callHost(methodName, args) {
        var argList = (args || []).map(function (arg) {
            if (typeof arg === "object") {
                return escapeJsxString(JSON.stringify(arg));
            }
            if (typeof arg === "number" || typeof arg === "boolean") {
                return String(arg);
            }
            return escapeJsxString(arg);
        }).join(", ");

        var script = "$._QOREX." + methodName + "(" + argList + ")";
        if (!isCep()) {
            return Promise.resolve(mockHostCall(methodName, args || []));
        }

        return evalScript(script).then(function (raw) {
            if (!raw) {
                throw new Error("Empty response from Premiere Pro host (" + methodName + ")");
            }
            var parsed = JSON.parse(raw);
            if (!parsed.ok) {
                throw new Error(parsed.error || "Unknown Premiere Pro host error");
            }
            return parsed.data;
        });
    }

    function mockHostCall(methodName, args) {
        if (methodName === "getSequenceContext") {
            return {
                sequenceName: "QoreX_Preview_Sequence (Browser Demo)",
                sequenceID: "demo-seq-1",
                width: 2560,
                height: 1440,
                fps: 60,
                endSeconds: 180,
                playheadSeconds: 12.5,
                playheadTicks: "3175200000000",
                videoTracks: [
                    { index: 0, name: "V1 (Gameplay)", locked: false, clipCount: 1 },
                    { index: 1, name: "V2 (Captions/FX)", locked: false, clipCount: 0 }
                ],
                audioTracks: [
                    { index: 0, name: "A1 (Mic)", locked: false, clipCount: 1 },
                    { index: 1, name: "A2 (Discord)", locked: false, clipCount: 1 },
                    { index: 2, name: "A3 (Game/SFX)", locked: false, clipCount: 0 }
                ],
                selectedClips: [],
                primaryClip: {
                    name: "fivem_demo_clip.mp4",
                    mediaType: "video",
                    trackIndex: 0,
                    start: 0,
                    end: 180,
                    inPoint: 0,
                    outPoint: 180,
                    mediaPath: "",
                    selected: false
                }
            };
        }
        if (methodName === "preflightCheck") {
            return { canProceed: true, blockers: [], warnings: ["Preview mode: connect inside Premiere Pro 2026 to modify Timeline."] };
        }
        return { simulated: true, method: methodName, args: args };
    }

    function openDialog(options) {
        var opts = options || {};
        if (global.cep && global.cep.fs) {
            var fn = global.cep.fs.showOpenDialogEx || global.cep.fs.showOpenDialog;
            if (fn) {
                var res = fn(
                    Boolean(opts.allowMultiple),
                    Boolean(opts.chooseDirectory),
                    opts.title || "Select File",
                    opts.initialPath || "",
                    opts.fileTypes || []
                );
                if (res && res.err === 0 && res.data && res.data.length > 0) {
                    var picked = String(res.data[0]).replace(/^file:\/\/\//i, "");
                    return Promise.resolve(picked);
                }
                return Promise.resolve(null);
            }
        }
        return Promise.resolve(null);
    }

    global.CepBridge = {
        isCep: isCep,
        getExtensionRoot: getExtensionRoot,
        callHost: callHost,
        openDialog: openDialog,
        nodePath: nodePath,
        nodeFs: nodeFs
    };
}(window));
