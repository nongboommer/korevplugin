/* Interactive HiDPI Liquid Glass Waveform Renderer with VAD, Highlights & Beat Grid */
(function (global) {
    "use strict";

    function renderWaveform(canvas, options) {
        if (!canvas) { return; }
        var opts = options || {};
        var peaks = opts.peaks || [];
        var duration = Math.max(0.01, Number(opts.duration || 1));
        var dpr = global.devicePixelRatio || 1;
        var rect = canvas.getBoundingClientRect();
        var w = Math.max(220, Math.floor(rect.width || canvas.clientWidth || 360));
        var h = Math.max(60, Math.floor(rect.height || canvas.clientHeight || 74));

        canvas.width = w * dpr;
        canvas.height = h * dpr;
        var ctx = canvas.getContext("2d");
        ctx.scale(dpr, dpr);

        // Translucent dark glass interior
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = "rgba(9, 12, 20, 0.55)";
        ctx.fillRect(0, 0, w, h);

        // Subtle center baseline
        ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, h * 0.5);
        ctx.lineTo(w, h * 0.5);
        ctx.stroke();

        // Segment overlays (keep / cut / action_guard)
        if (opts.keepSegments) {
            opts.keepSegments.forEach(function (seg) {
                var x0 = (seg.start / duration) * w;
                var x1 = (seg.end / duration) * w;
                ctx.fillStyle = seg.reason === "action_guard"
                    ? "rgba(56, 189, 248, 0.22)"
                    : "rgba(52, 211, 153, 0.16)";
                ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
            });
        }
        if (opts.cutSegments) {
            opts.cutSegments.forEach(function (seg) {
                var x0 = (seg.start / duration) * w;
                var x1 = (seg.end / duration) * w;
                ctx.fillStyle = "rgba(248, 113, 113, 0.22)";
                ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
            });
        }

        // Waveform bars with liquid cyan-violet gradient
        if (peaks.length > 0) {
            var midY = h * 0.5;
            var barW = Math.max(1.2, w / peaks.length);
            var grad = ctx.createLinearGradient(0, 0, w, 0);
            grad.addColorStop(0, "rgba(56, 189, 248, 0.85)");
            grad.addColorStop(0.5, "rgba(129, 140, 248, 0.90)");
            grad.addColorStop(1, "rgba(56, 189, 248, 0.85)");
            ctx.fillStyle = grad;
            for (var i = 0; i < peaks.length; i++) {
                var val = Math.max(0.04, Math.min(1, peaks[i]));
                var barH = val * (h * 0.76);
                var x = (i / peaks.length) * w;
                ctx.fillRect(x, midY - barH * 0.5, Math.max(1, barW - 0.6), barH);
            }
        } else {
            ctx.fillStyle = "rgba(148, 163, 184, 0.72)";
            ctx.font = "500 11px 'IBM Plex Sans Thai', 'Segoe UI', sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText("กด Analyze เพื่อแสดงคลื่นเสียง Waveform", w * 0.5, h * 0.5, w - 20);
            ctx.textAlign = "left";
            ctx.textBaseline = "alphabetic";
        }

        // Beat lines
        if (opts.beats) {
            opts.beats.forEach(function (b) {
                var bx = (b.time / duration) * w;
                ctx.strokeStyle = b.is_drop ? "rgba(248, 113, 113, 0.9)"
                    : (b.kind === "Snare" ? "rgba(192, 132, 252, 0.85)" : "rgba(56, 189, 248, 0.75)");
                ctx.lineWidth = b.is_drop ? 2 : 1;
                ctx.beginPath();
                ctx.moveTo(bx, 0);
                ctx.lineTo(bx, h);
                ctx.stroke();
            });
        }

        // Highlight markers
        if (opts.highlights) {
            opts.highlights.forEach(function (hl) {
                var hx = (hl.peak_time / duration) * w;
                ctx.fillStyle = hl.category === "kill_combat" ? "#f87171"
                    : (hl.category === "quote_rp" ? "#34d399" : "#fbbf24");
                ctx.fillRect(hx - 1.5, 0, 3, 10);
            });
        }

        // Click-to-seek binding (attach once)
        if (!canvas._seekBound && typeof opts.onSeek === "function") {
            canvas._seekBound = true;
            canvas.addEventListener("click", function (ev) {
                var bRect = canvas.getBoundingClientRect();
                var ratio = Math.max(0, Math.min(1, (ev.clientX - bRect.left) / Math.max(1, bRect.width)));
                var dur = Number(canvas._lastDuration || 0);
                if (dur > 0 && typeof canvas._onSeekHandler === "function") {
                    canvas._onSeekHandler(ratio * dur);
                }
            });
        }
        canvas._lastDuration = duration;
        canvas._onSeekHandler = opts.onSeek;
    }

    global.WaveformView = {
        render: renderWaveform
    };
}(window));
