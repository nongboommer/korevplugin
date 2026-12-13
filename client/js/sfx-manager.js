/* Local SFX Folder Scanner, Auto-Categorizer, Audio Preview & Timeline Drop */
(function (global) {
    "use strict";

    var fs = null;
    var path = null;
    try {
        if (typeof require === "function") {
            fs = require("fs");
            path = require("path");
        }
    } catch (e) {}

    var AUDIO_EXTS = { ".wav": 1, ".mp3": 1, ".ogg": 1, ".m4a": 1, ".aac": 1, ".flac": 1 };
    var previewAudio = new Audio();
    var currentPreviewPath = "";

    function scanFolder(rootDir) {
        if (!fs || !path || !rootDir || !fs.existsSync(rootDir)) {
            return { categories: ["All", "Favorites"], items: [] };
        }
        var items = [];
        var catSet = { "All": true, "Favorites": true };

        function walk(dirPath, topCategory) {
            var entries = [];
            try {
                entries = fs.readdirSync(dirPath, { withFileTypes: true });
            } catch (e) {
                return;
            }
            entries.forEach(function (ent) {
                var full = path.join(dirPath, ent.name);
                if (ent.isDirectory()) {
                    var nextCat = topCategory || ent.name;
                    catSet[nextCat] = true;
                    walk(full, nextCat);
                } else if (ent.isFile()) {
                    var ext = path.extname(ent.name).toLowerCase();
                    if (AUDIO_EXTS[ext]) {
                        var cat = topCategory || "General";
                        catSet[cat] = true;
                        items.push({
                            name: path.basename(ent.name, ext),
                            filename: ent.name,
                            ext: ext,
                            category: cat,
                            path: full
                        });
                    }
                }
            });
        }

        walk(rootDir, "");
        items.sort(function (a, b) {
            return a.name.localeCompare(b.name);
        });
        return {
            categories: Object.keys(catSet),
            items: items
        };
    }

    function togglePreview(filePath, gainDb, onEnded) {
        if (currentPreviewPath === filePath && !previewAudio.paused) {
            previewAudio.pause();
            previewAudio.currentTime = 0;
            currentPreviewPath = "";
            return false;
        }
        var url = "file:///" + String(filePath).replace(/\\/g, "/");
        previewAudio.src = url;
        var linearVol = Math.pow(10, (Number(gainDb || 0)) / 20);
        previewAudio.volume = Math.max(0.05, Math.min(1.0, linearVol));
        previewAudio.onended = function () {
            currentPreviewPath = "";
            if (typeof onEnded === "function") { onEnded(); }
        };
        currentPreviewPath = filePath;
        previewAudio.play().catch(function () {});
        return true;
    }

    function stopPreview() {
        previewAudio.pause();
        currentPreviewPath = "";
    }

    global.SfxManager = {
        scanFolder: scanFolder,
        togglePreview: togglePreview,
        stopPreview: stopPreview
    };
}(window));
