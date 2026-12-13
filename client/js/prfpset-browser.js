/* .prfpset Preset Browser (JayZ Studio & Custom Packs) + Kill/Beat Preset Integration */
(function (global) {
    "use strict";

    var $ = function (id) { return document.getElementById(id); };
    var path = global.CepBridge.nodePath;

    var catalog = { packs: [], presets: [], total_presets: 0 };
    var selectedPreset = null;
    var detailCache = {};
    var setStatusFn = function () {};
    var visibleLimit = 80;

    function getPresetsDir() {
        var root = global.CepBridge.getExtensionRoot();
        return path ? path.join(root, "presets") : "presets";
    }

    function refreshCatalog() {
        var pDir = getPresetsDir();
        if (!global.AiClient.checkStatus().ready) {
            return Promise.resolve();
        }
        $("prfpsetCountBadge").textContent = "กำลังสแกน...";
        return global.AiClient.runCommand("prfpset-catalog", [
            "--presets-dir", pDir
        ]).then(function (res) {
            catalog = res.data || { packs: [], presets: [], total_presets: 0 };
            populatePacksAndCategories();
            populateKillPrfpsetDropdown();
            renderList();
            $("prfpsetCountBadge").textContent = catalog.total_presets + " พรีเซ็ต";
        }).catch(function (err) {
            $("prfpsetCountBadge").textContent = "โหลดไม่ได้";
            setStatusFn("Preset scan error: " + err.message, true);
        });
    }

    function populatePacksAndCategories() {
        var packSel = $("selPrfpsetPack");
        var catSel = $("selPrfpsetCategory");
        if (!packSel || !catSel) { return; }

        var prevPack = packSel.value;
        packSel.innerHTML = '<option value="">ทุก Pack (' + (catalog.total_presets || 0) + ')</option>';
        (catalog.packs || []).forEach(function (pk) {
            packSel.add(new Option(pk.pack_name + " (" + pk.preset_count + ")", pk.pack_name));
        });
        if (prevPack) { packSel.value = prevPack; }

        refreshCategoryOptions();
    }

    function refreshCategoryOptions() {
        var packName = $("selPrfpsetPack").value;
        var catSel = $("selPrfpsetCategory");
        var prevCat = catSel.value;
        var counts = {};

        (catalog.presets || []).forEach(function (p) {
            if (packName && p.pack_name !== packName) { return; }
            counts[p.category] = (counts[p.category] || 0) + 1;
        });

        catSel.innerHTML = '<option value="">ทุกหมวดหมู่</option>';
        Object.keys(counts).forEach(function (c) {
            catSel.add(new Option(c + " (" + counts[c] + ")", c));
        });
        if (prevCat && counts[prevCat]) { catSel.value = prevCat; }
    }

    function populateKillPrfpsetDropdown() {
        var sel = $("selKillPrfpset");
        if (!sel) { return; }
        var prev = sel.value;
        var favs = global.AppState.get().prfpsetFavorites || [];
        sel.innerHTML = '<option value="">ไม่ใช้ .prfpset (ใช้ Auto-FX ด้านบน)</option>';

        // Prioritize Favorites, Impacts, Shakes & Transitions
        var prioritized = (catalog.presets || []).filter(function (p) {
            if (p.media_kind !== "video") { return false; }
            if (favs.indexOf(p.id) >= 0) { return true; }
            var cat = String(p.category || "").toUpperCase();
            return cat.indexOf("IMPACT") >= 0 || cat.indexOf("SHAKE") >= 0 || cat.indexOf("TRANSITION") >= 0;
        }).slice(0, 90);

        prioritized.forEach(function (p) {
            var star = favs.indexOf(p.id) >= 0 ? "★ " : "";
            sel.add(new Option(star + p.name + " [" + p.category + "]", p.id));
        });
        if (prev) { sel.value = prev; }
    }

    function getFilteredPresets() {
        var pack = $("selPrfpsetPack").value;
        var cat = $("selPrfpsetCategory").value;
        var q = $("txtPrfpsetSearch").value.trim().toLowerCase();
        var favOnly = $("chkPrfpsetFavOnly").checked;
        var favs = global.AppState.get().prfpsetFavorites || [];

        return (catalog.presets || []).filter(function (p) {
            if (pack && p.pack_name !== pack) { return false; }
            if (cat && p.category !== cat) { return false; }
            if (favOnly && favs.indexOf(p.id) < 0) { return false; }
            if (q) {
                var hay = (p.name + " " + p.full_path + " " + (p.effect_names || []).join(" ")).toLowerCase();
                if (hay.indexOf(q) < 0) { return false; }
            }
            return true;
        });
    }

    function fetchDetail(presetSummary) {
        if (!presetSummary) { return Promise.resolve(null); }
        if (detailCache[presetSummary.id]) {
            return Promise.resolve(detailCache[presetSummary.id]);
        }
        return global.AiClient.runCommand("prfpset-detail", [
            "--file", presetSummary.file,
            "--id", presetSummary.id
        ]).then(function (res) {
            detailCache[presetSummary.id] = res.data;
            return res.data;
        });
    }

    function applyPresetToTimeline(presetSummary) {
        selectedPreset = presetSummary;
        var anchorMode = $("selPrfpsetAnchor").value;
        var fallback = $("chkPrfpsetFallback").checked;

        setStatusFn("กำลังโหลด Keyframes ของพรีเซ็ต '" + presetSummary.name + "'...");
        return fetchDetail(presetSummary).then(function (detail) {
            if (!detail) { return; }
            return global.CepBridge.callHost("applyParsedPrfpset", [
                detail,
                { anchorMode: anchorMode, sapphireFallback: fallback }
            ]).then(function (out) {
                var extra = [];
                if (out.fallbacksUsed && out.fallbacksUsed.length > 0) {
                    extra.push("Fallback: " + out.fallbacksUsed.length);
                }
                if (out.missingEffects && out.missingEffects.length > 0) {
                    extra.push("ไม่มีปลั๊กอิน: " + out.missingEffects.join(", "));
                }
                setStatusFn(
                    "ใส่พรีเซ็ต '" + out.presetName + "' สำเร็จ (" + out.effectsAdded + " FX, " + out.keyframesInjected + " KFs" +
                    (extra.length ? " | " + extra.join(" / ") : "") + ")"
                );
            });
        }).catch(function (err) {
            setStatusFn(err.message, true);
        });
    }

    function renderList() {
        var list = $("prfpsetList");
        if (!list) { return; }
        var filtered = getFilteredPresets();
        var favs = global.AppState.get().prfpsetFavorites || [];
        list.innerHTML = "";

        if (filtered.length === 0) {
            list.innerHTML = '<div class="empty-state">ไม่พบพรีเซ็ตที่ค้นหา — ลองเปลี่ยนคำค้นหรือหมวดหมู่</div>';
            return;
        }

        var slice = filtered.slice(0, visibleLimit);
        slice.forEach(function (p) {
            var isFav = favs.indexOf(p.id) >= 0;
            var isSelected = selectedPreset && selectedPreset.id === p.id;
            var row = document.createElement("div");
            row.className = "review-row" + (isSelected ? " is-active-preset" : "");
            row.style.borderLeftColor = p.is_builtin_only ? "#34d399" : (p.uses_sapphire ? "#fbbf24" : "#818cf8");

            var badgeLabel = p.is_builtin_only ? "Built-in" : (p.uses_sapphire ? "Sapphire/FB" : p.third_party_plugins[0]);
            var badgeClass = p.is_builtin_only ? "conf-pill" : "conf-pill warn";

            row.innerHTML =
                '<button class="icon-btn btn-fav ' + (isFav ? "fav" : "") + '" title="ปักดาว Favorite">★</button>' +
                '<div class="review-main">' +
                    '<div class="review-title">' + p.name + '</div>' +
                    '<div class="review-sub">' + p.category + ' · ' + (p.effect_names || []).slice(0, 2).join(", ") + '</div>' +
                '</div>' +
                '<span class="' + badgeClass + '">' + badgeLabel + '</span>';

            row.querySelector(".btn-fav").addEventListener("click", function (ev) {
                ev.stopPropagation();
                var cur = global.AppState.get().prfpsetFavorites || [];
                var idx = cur.indexOf(p.id);
                var next = idx >= 0 ? cur.filter(function (id) { return id !== p.id; }) : cur.concat([p.id]);
                global.AppState.update({ prfpsetFavorites: next });
                populateKillPrfpsetDropdown();
                renderList();
            });

            row.addEventListener("click", function () {
                applyPresetToTimeline(p);
                renderList();
            });
            list.appendChild(row);
        });

        if (filtered.length > visibleLimit) {
            var moreBtn = document.createElement("button");
            moreBtn.className = "btn-xs btn-glass full-w";
            moreBtn.textContent = "แสดงเพิ่มเติม (เหลืออีก " + (filtered.length - visibleLimit) + " พรีเซ็ต)";
            moreBtn.addEventListener("click", function () {
                visibleLimit += 80;
                renderList();
            });
            list.appendChild(moreBtn);
        }
    }

    function getDetailById(presetId) {
        if (!presetId) { return Promise.resolve(null); }
        var found = (catalog.presets || []).find(function (p) { return p.id === presetId; });
        if (!found) { return Promise.resolve(null); }
        return fetchDetail(found);
    }

    function getSelectedPresetDetail() {
        if (!selectedPreset) { return Promise.resolve(null); }
        return fetchDetail(selectedPreset);
    }

    function init(deps) {
        setStatusFn = deps.setFooter || setStatusFn;
        var st = global.AppState.get();
        $("selPrfpsetAnchor").value = st.prfpsetAnchorMode || "auto";
        $("chkPrfpsetFallback").checked = st.prfpsetFallback !== false;

        $("btnPrfpsetRefresh").addEventListener("click", refreshCatalog);
        $("selPrfpsetPack").addEventListener("change", function () {
            visibleLimit = 80;
            refreshCategoryOptions();
            renderList();
        });
        $("selPrfpsetCategory").addEventListener("change", function () {
            visibleLimit = 80;
            renderList();
        });
        $("txtPrfpsetSearch").addEventListener("input", function () {
            visibleLimit = 80;
            renderList();
        });
        $("chkPrfpsetFavOnly").addEventListener("change", renderList);
        $("selPrfpsetAnchor").addEventListener("change", function () {
            global.AppState.update({ prfpsetAnchorMode: $("selPrfpsetAnchor").value });
        });
        $("chkPrfpsetFallback").addEventListener("change", function () {
            global.AppState.update({ prfpsetFallback: $("chkPrfpsetFallback").checked });
        });

        refreshCatalog();
    }

    global.PrfpsetBrowser = {
        init: init,
        refreshCatalog: refreshCatalog,
        getDetailById: getDetailById,
        getSelectedPresetDetail: getSelectedPresetDetail
    };
}(window));
