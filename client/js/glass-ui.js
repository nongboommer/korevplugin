/* Liquid Glass Animations: Tactile Ripples, Elastic Checkboxes & Animated Glass Dropdowns */
(function (global) {
    "use strict";

    var openMenuState = null;

    function closeOpenMenu() {
        if (!openMenuState) { return; }
        var state = openMenuState;
        openMenuState = null;
        state.wrap.classList.remove("is-open");
        state.menu.classList.remove("is-visible");
        var ownerCard = state.wrap.closest(".card, .quick-bar");
        if (ownerCard) { ownerCard.classList.remove("has-open-select"); }
        setTimeout(function () {
            if (!state.wrap.classList.contains("is-open") && state.menu.parentNode) {
                state.menu.classList.add("hidden");
            }
        }, 180);
    }

    function spawnRipple(target, ev) {
        if (!target || target.disabled) { return; }
        var rect = target.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) { return; }
        var size = Math.max(rect.width, rect.height) * 1.6;
        var cx = ev.clientX ? (ev.clientX - rect.left) : (rect.width * 0.5);
        var cy = ev.clientY ? (ev.clientY - rect.top) : (rect.height * 0.5);

        var ripple = document.createElement("span");
        ripple.className = "glass-ripple";
        ripple.style.width = size + "px";
        ripple.style.height = size + "px";
        ripple.style.left = (cx - size * 0.5) + "px";
        ripple.style.top = (cy - size * 0.5) + "px";
        target.appendChild(ripple);
        setTimeout(function () {
            if (ripple.parentNode) {
                ripple.parentNode.removeChild(ripple);
            }
        }, 560);
    }

    function initClickRipples() {
        document.addEventListener("pointerdown", function (ev) {
            var target = ev.target && ev.target.closest(
                "button, .fx-btn, .sfx-card, .pill, .track-pill, .review-row, .glass-select-trigger"
            );
            if (target) {
                spawnRipple(target, ev);
            }
        });
    }

    function upgradeSelect(sel) {
        if (!sel || sel._glassUpgraded) { return; }
        sel._glassUpgraded = true;

        var wrap = document.createElement("div");
        wrap.className = "glass-select";
        sel.parentNode.insertBefore(wrap, sel);
        wrap.appendChild(sel);
        sel.classList.add("native-select-hidden");

        var trigger = document.createElement("button");
        trigger.type = "button";
        trigger.className = "glass-select-trigger";
        trigger.innerHTML =
            '<span class="glass-select-label"></span>' +
            '<svg class="glass-select-chevron" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
        wrap.appendChild(trigger);

        var menu = document.createElement("div");
        menu.className = "glass-select-menu hidden";
        wrap.appendChild(menu);

        var labelSpan = trigger.querySelector(".glass-select-label");

        function syncLabel() {
            var opt = sel.options[sel.selectedIndex];
            labelSpan.textContent = opt ? opt.text : "—";
        }

        function rebuildOptions() {
            menu.innerHTML = "";
            Array.prototype.forEach.call(sel.options, function (opt, idx) {
                var item = document.createElement("button");
                item.type = "button";
                item.className = "glass-select-option" + (idx === sel.selectedIndex ? " is-selected" : "");
                item.style.animationDelay = Math.min(idx * 24, 160) + "ms";
                item.innerHTML =
                    '<span class="opt-text">' + opt.text + '</span>' +
                    '<span class="opt-check">' + (idx === sel.selectedIndex ? "✓" : "") + '</span>';

                item.addEventListener("click", function (ev) {
                    ev.stopPropagation();
                    sel.selectedIndex = idx;
                    syncLabel();
                    rebuildOptions();
                    trigger.classList.remove("pulse-select");
                    void trigger.offsetWidth;
                    trigger.classList.add("pulse-select");
                    closeOpenMenu();
                    sel.dispatchEvent(new Event("change", { bubbles: true }));
                });
                menu.appendChild(item);
            });
            syncLabel();
        }

        trigger.addEventListener("click", function (ev) {
            ev.stopPropagation();
            var alreadyOpen = wrap.classList.contains("is-open");
            closeOpenMenu();
            if (alreadyOpen) { return; }

            rebuildOptions();
            var rect = trigger.getBoundingClientRect();
            var spaceBelow = global.innerHeight - rect.bottom;
            wrap.classList.toggle("drop-up", spaceBelow < 185 && rect.top > 185);

            menu.classList.remove("hidden");
            wrap.classList.add("is-open");
            var ownerCard = wrap.closest(".card, .quick-bar");
            if (ownerCard) { ownerCard.classList.add("has-open-select"); }
            // Force layout before adding visible class for smooth CSS transition
            void menu.offsetWidth;
            menu.classList.add("is-visible");
            openMenuState = { wrap: wrap, menu: menu };
        });

        // Hook .value and .selectedIndex so programmatic updates keep custom trigger synced
        var protoDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
        if (protoDesc && protoDesc.get && protoDesc.set) {
            Object.defineProperty(sel, "value", {
                configurable: true,
                get: function () { return protoDesc.get.call(sel); },
                set: function (v) {
                    protoDesc.set.call(sel, v);
                    syncLabel();
                    if (wrap.classList.contains("is-open")) {
                        rebuildOptions();
                    }
                }
            });
        }

        var idxDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex");
        if (idxDesc && idxDesc.get && idxDesc.set) {
            Object.defineProperty(sel, "selectedIndex", {
                configurable: true,
                get: function () { return idxDesc.get.call(sel); },
                set: function (i) {
                    idxDesc.set.call(sel, i);
                    syncLabel();
                }
            });
        }

        if (typeof MutationObserver === "function") {
            var mo = new MutationObserver(function () {
                syncLabel();
                if (wrap.classList.contains("is-open")) {
                    rebuildOptions();
                }
            });
            mo.observe(sel, { childList: true, subtree: true, attributes: true });
        }

        sel.addEventListener("change", syncLabel);
        syncLabel();
    }

    function initGlassDropdowns() {
        document.querySelectorAll("select").forEach(upgradeSelect);
        document.addEventListener("click", function (ev) {
            if (openMenuState && !openMenuState.wrap.contains(ev.target)) {
                closeOpenMenu();
            }
        });
        document.addEventListener("keydown", function (ev) {
            if (ev.key === "Escape") {
                closeOpenMenu();
            }
        });
    }

    function showToast(opts) {
        var stack = document.getElementById("toastStack");
        if (!stack) { return null; }
        var cfg = typeof opts === "string" ? { title: opts } : (opts || {});
        var type = cfg.type || "info";
        var iconMap = { info: "💡", success: "✅", warn: "⚠️", error: "❌" };

        while (stack.children.length >= 3) {
            stack.removeChild(stack.firstChild);
        }

        var actions = [];
        if (cfg.actions && cfg.actions.length) {
            actions = cfg.actions;
        } else if (cfg.actionLabel) {
            actions = [{ label: cfg.actionLabel, onClick: cfg.onAction }];
        }

        var toast = document.createElement("div");
        toast.className = "glass-toast " + type;
        toast.innerHTML =
            '<span class="toast-icon">' + (cfg.icon || iconMap[type] || "💡") + '</span>' +
            '<div class="toast-body">' +
                '<div class="toast-title"></div>' +
                (cfg.message ? '<div class="toast-msg"></div>' : '') +
                (actions.length ? '<div class="toast-actions"></div>' : '') +
            '</div>' +
            '<button type="button" class="toast-close" title="ปิดแจ้งเตือน">×</button>';

        toast.querySelector(".toast-title").textContent = cfg.title || "แจ้งเตือน";
        if (cfg.message) {
            toast.querySelector(".toast-msg").textContent = cfg.message;
        }

        var closed = false;
        function dismiss() {
            if (closed) { return; }
            closed = true;
            toast.classList.add("is-leaving");
            setTimeout(function () {
                if (toast.parentNode) { toast.parentNode.removeChild(toast); }
            }, 220);
        }

        if (actions.length) {
            var actionWrap = toast.querySelector(".toast-actions");
            actions.forEach(function (item) {
                var actBtn = document.createElement("button");
                actBtn.type = "button";
                actBtn.className = "btn-xs toast-action-btn " + (item.variant || "btn-glass");
                actBtn.textContent = item.label || "ตกลง";
                actBtn.addEventListener("click", function () {
                    if (typeof item.onClick === "function") { item.onClick(); }
                    dismiss();
                });
                actionWrap.appendChild(actBtn);
            });
        }
        toast.querySelector(".toast-close").addEventListener("click", dismiss);
        stack.appendChild(toast);

        var ttl = cfg.durationMs !== undefined ? cfg.durationMs : (type === "warn" || type === "error" ? 8500 : 5200);
        var timer = ttl > 0 ? setTimeout(dismiss, ttl) : null;
        toast.addEventListener("mouseenter", function () {
            if (timer) { clearTimeout(timer); timer = null; }
        });
        toast.addEventListener("mouseleave", function () {
            if (!closed && ttl > 0) { timer = setTimeout(dismiss, 3200); }
        });
        return toast;
    }

    document.addEventListener("DOMContentLoaded", function () {
        initClickRipples();
        initGlassDropdowns();
    });

    global.GlassUI = {
        upgradeSelect: upgradeSelect,
        closeOpenMenu: closeOpenMenu,
        showToast: showToast
    };
}(window));
