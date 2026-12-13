/* QoreX Plugin - Adobe Premiere Pro ExtendScript (ES3 Strict) */
#include "json2.jsx"

$._QOREX = (function () {
    var TICKS_PER_SEC = 254016000000;

    function ok(data) {
        return JSON.stringify({ ok: true, data: data });
    }

    function fail(msg) {
        return JSON.stringify({ ok: false, error: String(msg) });
    }

    function secondsToTicksString(seconds) {
        var s = parseFloat(seconds);
        if (isNaN(s) || s < 0) {
            s = 0;
        }
        return String(Math.round(s * TICKS_PER_SEC));
    }

    function dbToPremiereLevel(db) {
        // Premiere Pro Volume Level: 0 dB = 10^(-15/20) ~= 0.17782794, +15 dB = 1.0
        var val = Math.pow(10, (parseFloat(db) - 15.0) / 20.0);
        if (val < 0) { val = 0; }
        if (val > 1) { val = 1; }
        return val;
    }

    function getActiveSeqOrFail() {
        if (!app || !app.project) {
            return { seq: null, err: "No active Premiere Pro project open." };
        }
        var seq = app.project.activeSequence;
        if (!seq) {
            return { seq: null, err: "No active Sequence selected in Timeline." };
        }
        return { seq: seq, err: null };
    }

    function getSequenceFps(seq) {
        try {
            var fpsSec = seq.getSettings().videoFrameRate.seconds;
            if (fpsSec && fpsSec > 0) {
                return 1.0 / fpsSec;
            }
        } catch (e) {}
        return 60.0;
    }

    function findOrCreateBin(binName) {
        var root = app.project.rootItem;
        for (var i = 0; i < root.children.numItems; i++) {
            var child = root.children[i];
            if (child.type === ProjectItemType.BIN && child.name === binName) {
                return child;
            }
        }
        return root.createBin(binName);
    }

    function findItemInBinByPath(bin, filePath) {
        var normTarget = String(filePath).replace(/\//g, "\\").toLowerCase();
        for (var i = 0; i < bin.children.numItems; i++) {
            var item = bin.children[i];
            try {
                if (item.getMediaPath) {
                    var p = String(item.getMediaPath()).replace(/\//g, "\\").toLowerCase();
                    if (p === normTarget) {
                        return item;
                    }
                }
            } catch (e) {}
        }
        return null;
    }

    function importOrFindProjectItem(filePath, binName) {
        var bin = findOrCreateBin(binName || "QoreX_Assets");
        var existing = findItemInBinByPath(bin, filePath);
        if (existing) {
            return existing;
        }
        var beforeCount = bin.children.numItems;
        app.project.importFiles([filePath], true, bin, false);
        if (bin.children.numItems > beforeCount) {
            return bin.children[bin.children.numItems - 1];
        }
        return findItemInBinByPath(bin, filePath);
    }

    function getTargetVideoClips(seq, fallbackUnderPlayhead) {
        var selected = [];
        var playheadSec = 0;
        try {
            playheadSec = seq.getPlayerPosition().seconds;
        } catch (e) {}

        var underPlayhead = [];
        for (var t = 0; t < seq.videoTracks.numTracks; t++) {
            var track = seq.videoTracks[t];
            for (var c = 0; c < track.clips.numItems; c++) {
                var clip = track.clips[c];
                if (clip.isSelected && clip.isSelected()) {
                    selected.push({ clip: clip, trackIndex: t, track: track });
                } else if (fallbackUnderPlayhead && clip.start.seconds <= playheadSec && clip.end.seconds >= playheadSec) {
                    underPlayhead.push({ clip: clip, trackIndex: t, track: track });
                }
            }
        }
        if (selected.length > 0) {
            return selected;
        }
        return underPlayhead;
    }

    function findComponent(clip, matchNameOrDisplay) {
        if (!clip || !clip.components) {
            return null;
        }
        var target = String(matchNameOrDisplay).toLowerCase();
        for (var i = 0; i < clip.components.numItems; i++) {
            var comp = clip.components[i];
            var dn = String(comp.displayName || "").toLowerCase();
            var mn = String(comp.matchName || "").toLowerCase();
            if (dn === target || mn === target || dn.indexOf(target) >= 0 || mn.indexOf(target) >= 0) {
                return comp;
            }
        }
        return null;
    }

    function findProperty(comp, propName) {
        if (!comp || !comp.properties) {
            return null;
        }
        var target = String(propName).toLowerCase();
        for (var i = 0; i < comp.properties.numItems; i++) {
            var prop = comp.properties[i];
            var dn = String(prop.displayName || "").toLowerCase();
            if (dn === target || dn.indexOf(target) >= 0) {
                return prop;
            }
        }
        return null;
    }

    function setKeySafe(prop, timeSec, value, useEase) {
        if (!prop) {
            return;
        }
        try {
            if (prop.isTimeVarying && !prop.isTimeVarying()) {
                prop.setTimeVarying(true);
            }
            prop.addKey(timeSec);
            prop.setValueAtKey(timeSec, value, true);
            if (useEase && prop.setInterpolationTypeAtKey) {
                // 5 = kfInterpMode_EaseIn_EaseOut (Bezier) when supported
                try {
                    prop.setInterpolationTypeAtKey(timeSec, 5);
                } catch (interpErr) {}
            }
        } catch (e) {}
    }

    function getClipMediaTimeAtPlayhead(seq, clip) {
        var playheadSec = seq.getPlayerPosition().seconds;
        var offsetInClip = playheadSec - clip.start.seconds;
        if (offsetInClip < 0) {
            offsetInClip = 0;
        }
        var clipDur = clip.end.seconds - clip.start.seconds;
        if (offsetInClip > clipDur) {
            offsetInClip = Math.max(0, clipDur - 0.1);
        }
        return {
            playheadSec: playheadSec,
            offsetInClip: offsetInClip,
            mediaTime: clip.inPoint.seconds + offsetInClip
        };
    }

    function getSequenceContext() {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var settings = seq.getSettings();
        var pos = seq.getPlayerPosition();
        var fps = getSequenceFps(seq);

        var videoTracks = [];
        var selectedClips = [];
        var firstClip = null;

        for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
            var vTrack = seq.videoTracks[vt];
            videoTracks.push({
                index: vt,
                name: vTrack.name || ("V" + (vt + 1)),
                locked: vTrack.isLocked ? vTrack.isLocked() : false,
                clipCount: vTrack.clips.numItems
            });
            for (var vc = 0; vc < vTrack.clips.numItems; vc++) {
                var vClip = vTrack.clips[vc];
                var mediaPath = "";
                try {
                    mediaPath = vClip.projectItem ? vClip.projectItem.getMediaPath() : "";
                } catch (e) {}
                var info = {
                    name: vClip.name,
                    mediaType: "video",
                    trackIndex: vt,
                    start: vClip.start.seconds,
                    end: vClip.end.seconds,
                    inPoint: vClip.inPoint.seconds,
                    outPoint: vClip.outPoint.seconds,
                    mediaPath: mediaPath,
                    selected: vClip.isSelected ? vClip.isSelected() : false
                };
                if (!firstClip && mediaPath) {
                    firstClip = info;
                }
                if (info.selected) {
                    selectedClips.push(info);
                }
            }
        }

        var audioTracks = [];
        for (var at = 0; at < seq.audioTracks.numTracks; at++) {
            var aTrack = seq.audioTracks[at];
            audioTracks.push({
                index: at,
                name: aTrack.name || ("A" + (at + 1)),
                locked: aTrack.isLocked ? aTrack.isLocked() : false,
                clipCount: aTrack.clips.numItems
            });
            for (var ac = 0; ac < aTrack.clips.numItems; ac++) {
                var aClip = aTrack.clips[ac];
                if (aClip.isSelected && aClip.isSelected()) {
                    var aMediaPath = "";
                    try {
                        aMediaPath = aClip.projectItem ? aClip.projectItem.getMediaPath() : "";
                    } catch (e2) {}
                    selectedClips.push({
                        name: aClip.name,
                        mediaType: "audio",
                        trackIndex: at,
                        start: aClip.start.seconds,
                        end: aClip.end.seconds,
                        inPoint: aClip.inPoint.seconds,
                        outPoint: aClip.outPoint.seconds,
                        mediaPath: aMediaPath,
                        selected: true
                    });
                }
            }
        }

        var seqAudioHz = 0;
        var audioClockInvalid = false;
        try {
            if (settings.audioSampleRate && typeof settings.audioSampleRate === "object" && settings.audioSampleRate.seconds > 0) {
                if (settings.audioSampleRate.seconds >= 0.01) {
                    audioClockInvalid = true;
                } else {
                    seqAudioHz = Math.round(1.0 / settings.audioSampleRate.seconds);
                }
            } else if (typeof settings.audioSampleRate === "number") {
                audioClockInvalid = true;
            }
        } catch (hzErr) {}

        return ok({
            sequenceName: seq.name,
            sequenceID: seq.sequenceID,
            width: settings.videoFrameWidth,
            height: settings.videoFrameHeight,
            fps: fps,
            audioSampleRateHz: seqAudioHz,
            audioClockInvalid: audioClockInvalid,
            endSeconds: seq.end ? (parseFloat(seq.end) / TICKS_PER_SEC) : 0,
            playheadSeconds: pos.seconds,
            playheadTicks: pos.ticks,
            videoTracks: videoTracks,
            audioTracks: audioTracks,
            selectedClips: selectedClips,
            primaryClip: selectedClips.length > 0 ? selectedClips[0] : firstClip
        });
    }

    function preflightCheck(optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var opts = {};
        try {
            opts = JSON.parse(optionsJson || "{}");
        } catch (e) {}

        var blockers = [];
        var warnings = [];
        var lockedVideo = [];
        var lockedAudio = [];
        var transitionCount = 0;

        for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
            var vTrack = seq.videoTracks[vt];
            if (vTrack.isLocked && vTrack.isLocked()) {
                lockedVideo.push("V" + (vt + 1));
            }
            if (vTrack.transitions) {
                transitionCount += vTrack.transitions.numItems;
            }
        }
        for (var at = 0; at < seq.audioTracks.numTracks; at++) {
            var aTrack = seq.audioTracks[at];
            if (aTrack.isLocked && aTrack.isLocked()) {
                lockedAudio.push("A" + (at + 1));
            }
        }

        if (lockedVideo.length > 0 || lockedAudio.length > 0) {
            warnings.push("Locked tracks detected (" + lockedVideo.concat(lockedAudio).join(", ") + "): Ripple cuts may affect timeline sync.");
        }
        if (transitionCount > 0 && opts.action === "cut") {
            warnings.push("Found " + transitionCount + " transition(s) on video tracks: Ripple cuts can shift transition timings.");
        }
        if (typeof opts.targetAudioTrack === "number") {
            var tIdx = opts.targetAudioTrack;
            if (tIdx < 0 || tIdx >= seq.audioTracks.numTracks) {
                blockers.push("Target audio track A" + (tIdx + 1) + " does not exist in this sequence.");
            } else if (seq.audioTracks[tIdx].isLocked && seq.audioTracks[tIdx].isLocked()) {
                blockers.push("Target audio track A" + (tIdx + 1) + " is locked. Please unlock it first.");
            }
        }

        return ok({
            canProceed: blockers.length === 0,
            blockers: blockers,
            warnings: warnings
        });
    }

    function seekPlayhead(seconds) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var ticksStr = secondsToTicksString(seconds);
        ctx.seq.setPlayerPosition(ticksStr);
        return ok({ seconds: parseFloat(seconds), ticks: ticksStr });
    }

    function placeMarkers(markersJson, clearPrefix) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var markersData = JSON.parse(markersJson || "[]");
        var markerColl = seq.markers;

        if (clearPrefix && markerColl.numMarkers > 0) {
            var toDelete = [];
            var m = markerColl.getFirstMarker();
            while (m) {
                if (m.name && m.name.indexOf(clearPrefix) === 0) {
                    toDelete.push(m);
                }
                m = markerColl.getNextMarker(m);
            }
            for (var d = 0; d < toDelete.length; d++) {
                markerColl.deleteMarker(toDelete[d]);
            }
        }

        var created = 0;
        for (var i = 0; i < markersData.length; i++) {
            var item = markersData[i];
            var t = parseFloat(item.time || item.peak_time || item.start || 0);
            var mk = markerColl.createMarker(t);
            mk.name = String(item.name || "QoreX Marker");
            mk.comments = String(item.comments || "");
            if (item.end && parseFloat(item.end) > t) {
                mk.end = parseFloat(item.end);
            }
            if (typeof item.colorIndex === "number" && mk.setColorByIndex) {
                mk.setColorByIndex(item.colorIndex);
            }
            created++;
        }

        return ok({ created: created });
    }

    function clearMarkersByPrefix(prefix) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var markerColl = seq.markers;
        var toDelete = [];
        var m = markerColl.getFirstMarker();
        while (m) {
            if (!prefix || (m.name && m.name.indexOf(prefix) === 0)) {
                toDelete.push(m);
            }
            m = markerColl.getNextMarker(m);
        }
        for (var d = 0; d < toDelete.length; d++) {
            markerColl.deleteMarker(toDelete[d]);
        }
        return ok({ removed: toDelete.length });
    }

    function applyAutoCutRipple(cutSegmentsJson, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var cuts = JSON.parse(cutSegmentsJson || "[]");
        var opts = JSON.parse(optionsJson || "{}");
        var clipSeqOffset = parseFloat(opts.clipSeqStart || 0);
        var clipMediaIn = parseFloat(opts.clipMediaIn || 0);
        var markersOnly = Boolean(opts.markersOnly);

        if (cuts.length === 0) {
            return ok({ cutCount: 0, mode: markersOnly ? "markers" : "ripple" });
        }

        if (markersOnly) {
            var previewMarkers = [];
            for (var m = 0; m < cuts.length; m++) {
                var cStart = clipSeqOffset + (parseFloat(cuts[m].start) - clipMediaIn);
                var cEnd = clipSeqOffset + (parseFloat(cuts[m].end) - clipMediaIn);
                if (cEnd > cStart) {
                    previewMarkers.push({
                        time: cStart,
                        end: cEnd,
                        name: "[QX-Cut] Silence #" + (m + 1),
                        comments: "Auto-Cut Preview (" + (cEnd - cStart).toFixed(2) + "s)",
                        colorIndex: 3
                    });
                }
            }
            return placeMarkers(JSON.stringify(previewMarkers), "[QX-Cut]");
        }

        app.enableQE();
        var qeSeq = qe.project.getActiveSequence();
        if (!qeSeq) {
            return fail("Unable to acquire QE ActiveSequence for razor operation.");
        }

        // Convert media-relative timestamps into Sequence time and sort descending (back-to-front)
        var seqCuts = [];
        for (var i = 0; i < cuts.length; i++) {
            var sTime = clipSeqOffset + (parseFloat(cuts[i].start) - clipMediaIn);
            var eTime = clipSeqOffset + (parseFloat(cuts[i].end) - clipMediaIn);
            if (eTime - sTime >= 0.08) {
                seqCuts.push({ start: sTime, end: eTime });
            }
        }
        seqCuts.sort(function (a, b) {
            return b.start - a.start;
        });

        var removedCount = 0;
        for (var k = 0; k < seqCuts.length; k++) {
            var seg = seqCuts[k];
            // Razor at end first, then start, using Premiere's native CTI timecode formatter
            seq.setPlayerPosition(secondsToTicksString(seg.end));
            var endTc = qeSeq.CTI.timecode;
            qeSeq.razor(endTc);

            seq.setPlayerPosition(secondsToTicksString(seg.start));
            var startTc = qeSeq.CTI.timecode;
            qeSeq.razor(startTc);

            var mid = (seg.start + seg.end) * 0.5;
            var targetRemove = null;

            // Find the split clip piece on unlocked video track 0 (or audio track 0 if video absent)
            for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
                var vTrack = seq.videoTracks[vt];
                if (vTrack.isLocked && vTrack.isLocked()) {
                    continue;
                }
                for (var vc = vTrack.clips.numItems - 1; vc >= 0; vc--) {
                    var vcItem = vTrack.clips[vc];
                    if (vcItem.start.seconds <= mid && vcItem.end.seconds >= mid) {
                        targetRemove = vcItem;
                        break;
                    }
                }
                if (targetRemove) {
                    break;
                }
            }

            if (targetRemove && targetRemove.remove) {
                targetRemove.remove(true, true);
                removedCount++;
            } else {
                // Audio-only clip fallback
                for (var at = 0; at < seq.audioTracks.numTracks; at++) {
                    var aTrack = seq.audioTracks[at];
                    if (aTrack.isLocked && aTrack.isLocked()) {
                        continue;
                    }
                    for (var ac = aTrack.clips.numItems - 1; ac >= 0; ac--) {
                        var acItem = aTrack.clips[ac];
                        if (acItem.start.seconds <= mid && acItem.end.seconds >= mid) {
                            acItem.remove(true, true);
                            removedCount++;
                            break;
                        }
                    }
                }
            }
        }

        return ok({ cutCount: removedCount, mode: "ripple" });
    }

    function applyFiveMFx(fxType, paramsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var params = JSON.parse(paramsJson || "{}");
        var targets = getTargetVideoClips(seq, true);
        if (targets.length === 0) {
            return fail("No video clip selected or under Playhead.");
        }

        var settings = seq.getSettings();
        var seqW = settings.videoFrameWidth || 1920;
        var seqH = settings.videoFrameHeight || 1080;
        var fps = getSequenceFps(seq);
        var frameDur = 1.0 / fps;
        var appliedCount = 0;

        for (var i = 0; i < targets.length; i++) {
            var clip = targets[i].clip;
            var tInfo = getClipMediaTimeAtPlayhead(seq, clip);
            var t0 = tInfo.mediaTime;

            var motion = findComponent(clip, "Motion");
            var opacity = findComponent(clip, "Opacity");
            var scaleProp = findProperty(motion, "Scale");
            var posProp = findProperty(motion, "Position");
            var rotProp = findProperty(motion, "Rotation");
            var opProp = findProperty(opacity, "Opacity");

            if (fxType === "zoom_punch") {
                var peak = parseFloat(params.scale_peak || 122);
                var atk = parseInt(params.attack_frames || 3, 10) * frameDur;
                var rel = parseInt(params.release_frames || 10, 10) * frameDur;
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(scaleProp, t0 + atk, peak, true);
                setKeySafe(scaleProp, t0 + atk + rel, 100, true);
                appliedCount++;
            } else if (fxType === "screen_shake") {
                var px = parseFloat(params.intensity_px || 18);
                var rotDeg = parseFloat(params.rotation_deg || 2.2);
                var durFrames = parseInt(params.duration_frames || 12, 10);
                var dx = px / seqW;
                var dy = px / seqH;
                setKeySafe(posProp, t0, [0.5, 0.5], false);
                setKeySafe(rotProp, t0, 0, false);
                for (var f = 1; f < durFrames; f++) {
                    var decay = 1.0 - (f / durFrames);
                    var signX = (f % 2 === 0) ? 1 : -1;
                    var signY = (f % 3 === 0) ? 1 : -1;
                    var kt = t0 + f * frameDur;
                    setKeySafe(posProp, kt, [0.5 + signX * dx * decay, 0.5 + signY * dy * 0.7 * decay], false);
                    setKeySafe(rotProp, kt, signX * rotDeg * decay, false);
                }
                setKeySafe(posProp, t0 + durFrames * frameDur, [0.5, 0.5], true);
                setKeySafe(rotProp, t0 + durFrames * frameDur, 0, true);
                appliedCount++;
            } else if (fxType === "impact_flash") {
                var dip = parseFloat(params.peak_opacity_drop || 15);
                var fDur = parseInt(params.duration_frames || 5, 10) * frameDur;
                setKeySafe(opProp, t0, 100, false);
                setKeySafe(opProp, t0 + frameDur, dip, false);
                setKeySafe(opProp, t0 + fDur, 100, true);
                appliedCount++;
            } else if (fxType === "crt_glitch") {
                var jPx = parseFloat(params.jitter_px || 14) / seqW;
                var sPop = parseFloat(params.scale_pop || 106);
                var gFrames = parseInt(params.duration_frames || 8, 10);
                setKeySafe(posProp, t0, [0.5, 0.5], false);
                setKeySafe(scaleProp, t0, 100, false);
                for (var gf = 1; gf < gFrames; gf++) {
                    var s = (gf % 2 === 0) ? 1 : -1;
                    setKeySafe(posProp, t0 + gf * frameDur, [0.5 + s * jPx, 0.5], false);
                    setKeySafe(scaleProp, t0 + gf * frameDur, (gf % 2 === 1) ? sPop : 100, false);
                }
                setKeySafe(posProp, t0 + gFrames * frameDur, [0.5, 0.5], false);
                setKeySafe(scaleProp, t0 + gFrames * frameDur, 100, false);
                appliedCount++;
            } else if (fxType === "motion_blur_whip") {
                var wFrames = parseInt(params.duration_frames || 8, 10);
                setKeySafe(posProp, t0, [0.5, 0.5], true);
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(posProp, t0 + (wFrames * 0.4) * frameDur, [0.56, 0.5], true);
                setKeySafe(scaleProp, t0 + (wFrames * 0.4) * frameDur, 114, true);
                setKeySafe(posProp, t0 + wFrames * frameDur, [0.5, 0.5], true);
                setKeySafe(scaleProp, t0 + wFrames * frameDur, 100, true);
                appliedCount++;
            } else if (fxType === "smart_impact_zoom") {
                var fxX = parseFloat(params.focus_x !== undefined ? params.focus_x : 0.5);
                var fxY = parseFloat(params.focus_y !== undefined ? params.focus_y : 0.5);
                var sPeak = parseFloat(params.scale_peak || 132);
                var sAtk = parseInt(params.attack_frames || 4, 10) * frameDur;
                var sRel = parseInt(params.release_frames || 12, 10) * frameDur;
                var targetPosX = 0.5 + (0.5 - fxX) * 0.45;
                var targetPosY = 0.5 + (0.5 - fxY) * 0.45;
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(posProp, t0, [0.5, 0.5], true);
                setKeySafe(scaleProp, t0 + sAtk, sPeak, true);
                setKeySafe(posProp, t0 + sAtk, [targetPosX, targetPosY], true);
                setKeySafe(scaleProp, t0 + sAtk + sRel, 100, true);
                setKeySafe(posProp, t0 + sAtk + sRel, [0.5, 0.5], true);
                appliedCount++;
            } else if (fxType === "combat_impact") {
                var cPeak = parseFloat(params.scale_peak || 128);
                var cPx = parseFloat(params.intensity_px || 24);
                var cFrames = parseInt(params.duration_frames || 10, 10);
                var cdx = cPx / seqW;
                var cdy = cPx / seqH;
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(scaleProp, t0 + 2 * frameDur, cPeak, true);
                setKeySafe(scaleProp, t0 + cFrames * frameDur, 100, true);
                setKeySafe(opProp, t0, 100, false);
                setKeySafe(opProp, t0 + frameDur, 22, false);
                setKeySafe(opProp, t0 + 4 * frameDur, 100, true);
                setKeySafe(posProp, t0, [0.5, 0.5], false);
                setKeySafe(rotProp, t0, 0, false);
                for (var cf = 1; cf < cFrames; cf++) {
                    var cDec = 1.0 - (cf / cFrames);
                    var csX = (cf % 2 === 0) ? 1 : -1;
                    setKeySafe(posProp, t0 + cf * frameDur, [0.5 + csX * cdx * cDec, 0.5 - csX * cdy * 0.6 * cDec], false);
                    setKeySafe(rotProp, t0 + cf * frameDur, csX * 2.4 * cDec, false);
                }
                setKeySafe(posProp, t0 + cFrames * frameDur, [0.5, 0.5], true);
                setKeySafe(rotProp, t0 + cFrames * frameDur, 0, true);
                appliedCount++;
            } else if (fxType === "ko_slowmo") {
                var koFrames = parseInt(params.ramp_frames || 18, 10) * frameDur;
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(scaleProp, t0 + koFrames, 114, true);
                setKeySafe(opProp, t0, 100, false);
                setKeySafe(opProp, t0 + 2 * frameDur, 52, true);
                setKeySafe(opProp, t0 + koFrames, 100, true);
                var koRemap = findComponent(clip, "Time Remapping");
                var koSpeed = findProperty(koRemap, "Speed");
                if (koSpeed) {
                    setKeySafe(koSpeed, t0, 100, true);
                    setKeySafe(koSpeed, t0 + 2 * frameDur, parseFloat(params.slow_speed_pct || 40), true);
                    setKeySafe(koSpeed, t0 + koFrames, 100, true);
                }
                appliedCount++;
            } else if (fxType === "story_tension") {
                var stFrames = parseInt(params.duration_frames || 36, 10) * frameDur;
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(scaleProp, t0 + stFrames, parseFloat(params.scale_end || 116), true);
                setKeySafe(posProp, t0, [0.5, 0.5], true);
                setKeySafe(posProp, t0 + stFrames * 0.5, [0.506, 0.496], true);
                setKeySafe(posProp, t0 + stFrames, [0.5, 0.5], true);
                appliedCount++;
            } else if (fxType === "speed_ramp") {
                var timeRemap = findComponent(clip, "Time Remapping");
                var speedProp = findProperty(timeRemap, "Speed");
                if (speedProp) {
                    var fastSpd = parseFloat(params.fast_speed_pct || 220);
                    var slowSpd = parseFloat(params.slow_speed_pct || 45);
                    var rFrames = parseInt(params.ramp_frames || 12, 10) * frameDur;
                    setKeySafe(speedProp, t0, 100, true);
                    setKeySafe(speedProp, t0 + rFrames * 0.35, fastSpd, true);
                    setKeySafe(speedProp, t0 + rFrames, slowSpd, true);
                    setKeySafe(speedProp, t0 + rFrames * 2.5, 100, true);
                    appliedCount++;
                } else {
                    return fail("Time Remapping component not active on clip; enable Time Remapping on the clip first.");
                }
            } else if (fxType === "ff_onetap_velocity") {
                var ffPeak = parseFloat(params.scale_peak || 124);
                var ffSlowSpd = parseFloat(params.slow_speed_pct || 40);
                var ffFastSpd = parseFloat(params.fast_speed_pct || 220);
                var ffDur = parseInt(params.duration_frames || 12, 10) * frameDur;
                var ffLead = Math.max(clip.inPoint ? clip.inPoint.seconds : 0, t0 - ffDur * 0.6);
                setKeySafe(scaleProp, ffLead, 100, true);
                setKeySafe(scaleProp, t0 + 2 * frameDur, ffPeak, true);
                setKeySafe(scaleProp, t0 + ffDur, 100, true);
                setKeySafe(opProp, t0, 100, false);
                setKeySafe(opProp, t0 + frameDur, 32, false);
                setKeySafe(opProp, t0 + 4 * frameDur, 100, true);
                var ffRemap = findComponent(clip, "Time Remapping");
                var ffSpdProp = findProperty(ffRemap, "Speed");
                if (ffSpdProp) {
                    setKeySafe(ffSpdProp, ffLead, ffFastSpd, true);
                    setKeySafe(ffSpdProp, t0, ffSlowSpd, true);
                    setKeySafe(ffSpdProp, t0 + ffDur * 1.4, 100, true);
                }
                appliedCount++;
            } else if (fxType === "ff_headshot_snap") {
                var hsPeak = parseFloat(params.scale_peak || 128);
                var hsPx = parseFloat(params.intensity_px || 20);
                var hsFrames = parseInt(params.duration_frames || 9, 10);
                var hdx = hsPx / seqW;
                var hdy = hsPx / seqH;
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(scaleProp, t0 + 2 * frameDur, hsPeak, true);
                setKeySafe(scaleProp, t0 + hsFrames * frameDur, 100, true);
                setKeySafe(opProp, t0, 100, false);
                setKeySafe(opProp, t0 + frameDur, 18, false);
                setKeySafe(opProp, t0 + 4 * frameDur, 100, true);
                setKeySafe(posProp, t0, [0.5, 0.5], false);
                setKeySafe(rotProp, t0, 0, false);
                for (var hf = 1; hf < hsFrames; hf++) {
                    var hDec = 1.0 - (hf / hsFrames);
                    var hsX = (hf % 2 === 0) ? 1 : -1;
                    setKeySafe(posProp, t0 + hf * frameDur, [0.5 + hsX * hdx * hDec, 0.5 - hsX * hdy * 0.5 * hDec], false);
                    setKeySafe(rotProp, t0 + hf * frameDur, hsX * 2.0 * hDec, false);
                }
                setKeySafe(posProp, t0 + hsFrames * frameDur, [0.5, 0.5], true);
                setKeySafe(rotProp, t0 + hsFrames * frameDur, 0, true);
                appliedCount++;
            } else if (fxType === "ff_icewall_whip") {
                var iwFrames = parseInt(params.duration_frames || 8, 10);
                var iwScale = parseFloat(params.scale_peak || 118);
                setKeySafe(posProp, t0, [0.5, 0.5], true);
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(posProp, t0 + (iwFrames * 0.38) * frameDur, [0.44, 0.5], true);
                setKeySafe(scaleProp, t0 + (iwFrames * 0.38) * frameDur, iwScale, true);
                setKeySafe(posProp, t0 + iwFrames * frameDur, [0.5, 0.5], true);
                setKeySafe(scaleProp, t0 + iwFrames * frameDur, 100, true);
                appliedCount++;
            } else if (fxType === "ff_squad_slowmo") {
                var swFrames = parseInt(params.ramp_frames || 22, 10) * frameDur;
                var swSlow = parseFloat(params.slow_speed_pct || 45);
                setKeySafe(scaleProp, t0, 100, true);
                setKeySafe(scaleProp, t0 + swFrames, parseFloat(params.scale_peak || 116), true);
                setKeySafe(opProp, t0, 100, false);
                setKeySafe(opProp, t0 + 2 * frameDur, 42, true);
                setKeySafe(opProp, t0 + swFrames, 100, true);
                var swRemap = findComponent(clip, "Time Remapping");
                var swSpd = findProperty(swRemap, "Speed");
                if (swSpd) {
                    setKeySafe(swSpd, t0, 100, true);
                    setKeySafe(swSpd, t0 + 2 * frameDur, swSlow, true);
                    setKeySafe(swSpd, t0 + swFrames, 100, true);
                }
                appliedCount++;
            }
        }

        return ok({ fxType: fxType, appliedClips: appliedCount });
    }

    function importMogrtAtPlayhead(mogrtPath, videoTrackIndex, audioTrackIndex, textOverridesJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var posTicks = seq.getPlayerPosition().ticks;
        var vIdx = parseInt(videoTrackIndex || 1, 10);
        var aIdx = parseInt(audioTrackIndex || 1, 10);

        var trackItem = seq.importMGT(mogrtPath, posTicks, vIdx, aIdx);
        if (!trackItem) {
            return fail("Failed to import MOGRT onto V" + (vIdx + 1));
        }

        if (textOverridesJson) {
            try {
                var overrides = JSON.parse(textOverridesJson);
                var mgtComp = trackItem.getMGTComponent();
                if (mgtComp && mgtComp.properties) {
                    for (var i = 0; i < mgtComp.properties.numItems; i++) {
                        var p = mgtComp.properties[i];
                        var pName = String(p.displayName || "");
                        if (overrides.text && (pName.toLowerCase().indexOf("text") >= 0 || pName.toLowerCase().indexOf("source") >= 0)) {
                            p.setValue(overrides.text, true);
                        }
                    }
                }
            } catch (e) {}
        }

        return ok({ imported: true, clipName: trackItem.name });
    }

    function importSrtCaptions(srtPath, createCaptionTrack) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var item = importOrFindProjectItem(srtPath, "QoreX_Captions");
        if (!item) {
            return fail("Could not import SRT file into Project: " + srtPath);
        }

        var trackCreated = false;
        if (createCaptionTrack && seq.createCaptionTrack) {
            try {
                seq.createCaptionTrack(item, 0);
                trackCreated = true;
            } catch (e) {
                trackCreated = false;
            }
        }
        return ok({
            imported: true,
            itemName: item.name,
            captionTrackCreated: trackCreated
        });
    }

    function scanInstalledTextMogrts() {
        var found = [];
        var seen = {};
        function walkDir(dirObj, depth, categoryHint) {
            if (!dirObj || !dirObj.exists || depth > 2) { return; }
            var entries = [];
            try { entries = dirObj.getFiles(); } catch (e) { return; }
            for (var i = 0; i < entries.length; i++) {
                var ent = entries[i];
                if (typeof Folder !== "undefined" && (ent instanceof Folder)) {
                    walkDir(ent, depth + 1, ent.name || categoryHint);
                } else if (ent && ent.name && /\.mogrt$/i.test(ent.name)) {
                    var fullP = ent.fsName || String(ent);
                    var key = fullP.toLowerCase();
                    if (!seen[key]) {
                        seen[key] = true;
                        var isCap = /caption|subtitle|title|lower\s*third|text/i.test(ent.name) || /caption|subtitle/i.test(categoryHint || "");
                        found.push({
                            name: ent.name.replace(/\.mogrt$/i, ""),
                            fileName: ent.name,
                            path: fullP,
                            category: categoryHint || "Template",
                            priority: (/bold\s*web\s*caption|modern\s*web\s*caption|simple\s*web\s*caption|basic\s*title/i.test(ent.name) ? 0 : (isCap ? 1 : 2))
                        });
                    }
                }
            }
        }
        try {
            if (typeof Folder !== "undefined" && Folder.userData) {
                walkDir(new Folder(Folder.userData.fsName + "/Adobe/Common/Motion Graphics Templates"), 0, "Adobe Essential");
            }
        } catch (uErr) {}
        found.sort(function (a, b) {
            if (a.priority !== b.priority) { return a.priority - b.priority; }
            return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
        });
        return found;
    }

    function listAvailableTextMogrts() {
        var list = scanInstalledTextMogrts();
        return ok({ templates: list, count: list.length });
    }

    function getAudioClipsForSubtitles(optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var opts = JSON.parse(optionsJson || "{}");
        var wantedTrack = opts.trackIndex !== undefined ? parseInt(opts.trackIndex, 10) : 0;
        var selectedOnly = [];
        var trackClips = [];

        for (var at = 0; at < seq.audioTracks.numTracks; at++) {
            if (wantedTrack >= 0 && at !== wantedTrack) { continue; }
            var aTrack = seq.audioTracks[at];
            if (aTrack.isLocked && aTrack.isLocked()) { continue; }
            for (var ac = 0; ac < aTrack.clips.numItems; ac++) {
                var aClip = aTrack.clips[ac];
                var mPath = "";
                try { mPath = aClip.projectItem && aClip.projectItem.getMediaPath ? aClip.projectItem.getMediaPath() : ""; } catch (e) {}
                if (!mPath) { continue; }
                var rec = {
                    name: aClip.name,
                    mediaPath: mPath,
                    trackIndex: at,
                    start: aClip.start.seconds,
                    end: aClip.end.seconds,
                    inPoint: aClip.inPoint.seconds,
                    outPoint: aClip.outPoint.seconds,
                    selected: aClip.isSelected ? aClip.isSelected() : false
                };
                trackClips.push(rec);
                if (rec.selected) {
                    selectedOnly.push(rec);
                }
            }
        }

        // Also check selected video clips if audio selection is empty (linked V/A workflows)
        if (selectedOnly.length === 0) {
            for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
                var vTrack = seq.videoTracks[vt];
                for (var vc = 0; vc < vTrack.clips.numItems; vc++) {
                    var vClip = vTrack.clips[vc];
                    if (vClip.isSelected && vClip.isSelected()) {
                        var vp = "";
                        try { vp = vClip.projectItem && vClip.projectItem.getMediaPath ? vClip.projectItem.getMediaPath() : ""; } catch (ev) {}
                        if (vp) {
                            selectedOnly.push({
                                name: vClip.name,
                                mediaPath: vp,
                                trackIndex: wantedTrack >= 0 ? wantedTrack : 0,
                                start: vClip.start.seconds,
                                end: vClip.end.seconds,
                                inPoint: vClip.inPoint.seconds,
                                outPoint: vClip.outPoint.seconds,
                                selected: true
                            });
                        }
                    }
                }
            }
        }

        var sortByStart = function (a, b) { return a.start - b.start; };
        selectedOnly.sort(sortByStart);
        trackClips.sort(sortByStart);

        return ok({
            sequenceName: seq.name,
            playheadSeconds: seq.getPlayerPosition().seconds,
            selectedClips: selectedOnly,
            clips: trackClips
        });
    }

    function createPopupCaptionMogrts(cuesJson, mogrtPath, videoTrackIndex, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var cues = JSON.parse(cuesJson || "[]");
        var vIdx = parseInt(videoTrackIndex !== undefined ? videoTrackIndex : 1, 10);
        if (vIdx < 0 || vIdx >= seq.videoTracks.numTracks) {
            vIdx = Math.max(0, seq.videoTracks.numTracks - 1);
        }
        var opts = JSON.parse(optionsJson || "{}");
        var chosenMogrt = String(mogrtPath || "").replace(/^\s+|\s+$/g, "");
        var autoPickedName = "";
        if (!chosenMogrt || chosenMogrt.toLowerCase() === "auto") {
            var installed = scanInstalledTextMogrts();
            if (installed.length > 0) {
                chosenMogrt = installed[0].path;
                autoPickedName = installed[0].name;
            }
        }
        if (!chosenMogrt) {
            return fail("No .MOGRT template path specified or discovered on system.");
        }

        var scalePct = opts.scalePct !== undefined ? parseFloat(opts.scalePct) : 100.0;
        var posOffsetY = opts.posOffsetY !== undefined ? parseFloat(opts.posOffsetY) : 0.0;
        var popAnim = Boolean(opts.popAnimation);
        var fps = getSequenceFps(seq);
        var frameDur = 1.0 / Math.max(1.0, fps);
        var placed = 0;

        for (var i = 0; i < cues.length; i++) {
            var cue = cues[i];
            if (!cue || typeof cue !== "object") { continue; }
            var cueText = String(cue.text == null ? "" : cue.text).replace(/\r?\n/g, " ").trim();
            if (!cueText) { continue; }
            cue.text = cueText;
            var cueStart = Math.max(0, parseFloat(cue.start || 0));
            if (isNaN(cueStart)) { cueStart = 0; }
            var cueEnd = parseFloat(cue.end || (cueStart + 0.8));
            var nextStart = (i + 1 < cues.length) ? parseFloat(cues[i + 1].start || 999999) : 999999;
            var safeEnd = Math.max(cueStart + 0.14, Math.min(cueEnd, nextStart - 0.01));
            var startTicks = secondsToTicksString(cueStart);
            var item = seq.importMGT(chosenMogrt, startTicks, vIdx, 0);
            if (item) {
                try {
                    var endTime = new Time();
                    endTime.seconds = safeEnd;
                    item.end = endTime;
                } catch (endErr) {}
                try {
                    var comp = item.getMGTComponent();
                    if (comp && comp.properties) {
                        for (var p = 0; p < comp.properties.numItems; p++) {
                            var prop = comp.properties[p];
                            var dn = String(prop.displayName || "").toLowerCase();
                            if (dn.indexOf("text") >= 0 || dn.indexOf("source") >= 0 || dn.indexOf("title") >= 0 || dn.indexOf("caption") >= 0) {
                                prop.setValue(String(cue.text || ""), true);
                                break;
                            }
                        }
                    }
                } catch (txtErr) {}
                if (scalePct !== 100.0 || posOffsetY !== 0.0 || popAnim) {
                    try {
                        var motion = findComponent(item, "Motion");
                        var scProp = findProperty(motion, "Scale");
                        var posProp = findProperty(motion, "Position");
                        if (posProp && posProp.setValue && posOffsetY !== 0.0) {
                            posProp.setValue([0.5, Math.max(0.12, Math.min(0.92, 0.5 + posOffsetY))], true);
                        }
                        if (scProp) {
                            if (popAnim) {
                                var tIn = item.inPoint ? item.inPoint.seconds : 0;
                                setKeySafe(scProp, tIn, Math.round(scalePct * 0.88), true);
                                setKeySafe(scProp, tIn + 2 * frameDur, Math.round(scalePct * 1.07), true);
                                setKeySafe(scProp, tIn + 5 * frameDur, scalePct, true);
                            } else if (scProp.setValue && scalePct !== 100.0) {
                                scProp.setValue(scalePct, true);
                            }
                        }
                    } catch (mErr) {}
                }
                placed++;
            }
        }
        return ok({
            placed: placed,
            track: "V" + (vIdx + 1),
            mogrtPath: chosenMogrt,
            templateName: autoPickedName
        });
    }

    function insertSfxAtPlayhead(filePath, audioTrackIndex, gainDb, enableDucking, duckDb, duckTrackIndex) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var aIdx = parseInt(audioTrackIndex || 1, 10);
        if (aIdx < 0 || aIdx >= seq.audioTracks.numTracks) {
            return fail("Target audio track index out of range: A" + (aIdx + 1));
        }

        var item = importOrFindProjectItem(filePath, "QoreX_SFX");
        if (!item) {
            return fail("Could not import SFX file: " + filePath);
        }

        var pos = seq.getPlayerPosition();
        var track = seq.audioTracks[aIdx];
        track.overwriteClip(item, pos.ticks);

        // Locate inserted SFX clip at playhead
        var insertedClip = null;
        for (var c = 0; c < track.clips.numItems; c++) {
            var cl = track.clips[c];
            if (Math.abs(cl.start.seconds - pos.seconds) < 0.05) {
                insertedClip = cl;
                break;
            }
        }

        var sfxDur = 1.0;
        if (insertedClip) {
            sfxDur = Math.max(0.2, insertedClip.end.seconds - insertedClip.start.seconds);
            var volComp = findComponent(insertedClip, "Volume");
            var levelProp = findProperty(volComp, "Level");
            if (levelProp && typeof gainDb === "number") {
                try {
                    levelProp.setValue(dbToPremiereLevel(gainDb), true);
                } catch (gErr) {}
            }
        }

        // Optional Auto-Ducking on dialogue/BGM track underneath the SFX
        var ducked = false;
        if (enableDucking) {
            var dIdx = parseInt(typeof duckTrackIndex === "number" ? duckTrackIndex : 0, 10);
            if (dIdx >= 0 && dIdx < seq.audioTracks.numTracks && dIdx !== aIdx) {
                var dTrack = seq.audioTracks[dIdx];
                for (var dc = 0; dc < dTrack.clips.numItems; dc++) {
                    var dClip = dTrack.clips[dc];
                    if (dClip.start.seconds <= pos.seconds + sfxDur && dClip.end.seconds >= pos.seconds) {
                        var dVol = findComponent(dClip, "Volume");
                        var dLevel = findProperty(dVol, "Level");
                        if (dLevel) {
                            var baseTime = dClip.inPoint.seconds + Math.max(0, pos.seconds - dClip.start.seconds);
                            var normalVal = dbToPremiereLevel(0);
                            var duckVal = dbToPremiereLevel(typeof duckDb === "number" ? duckDb : -10);
                            setKeySafe(dLevel, Math.max(dClip.inPoint.seconds, baseTime - 0.12), normalVal, true);
                            setKeySafe(dLevel, baseTime + 0.05, duckVal, true);
                            setKeySafe(dLevel, baseTime + sfxDur - 0.05, duckVal, true);
                            setKeySafe(dLevel, baseTime + sfxDur + 0.18, normalVal, true);
                            ducked = true;
                        }
                    }
                }
            }
        }

        return ok({ inserted: true, track: "A" + (aIdx + 1), duration: sfxDur, ducked: ducked });
    }

    function setSettingsTimeValue(settingsObj, fieldName, targetSeconds) {
        if (!settingsObj || !targetSeconds || targetSeconds <= 0) {
            return false;
        }
        var ticksStr = secondsToTicksString(targetSeconds);
        var cur = settingsObj[fieldName];
        if (cur && typeof cur === "object" && (cur.seconds !== undefined || cur.ticks !== undefined)) {
            try {
                cur.seconds = targetSeconds;
                if (cur.ticks !== undefined) {
                    cur.ticks = ticksStr;
                }
                return true;
            } catch (e1) {}
        }
        if (typeof Time !== "undefined") {
            try {
                var tObj = new Time();
                tObj.seconds = targetSeconds;
                if (tObj.ticks !== undefined) {
                    tObj.ticks = ticksStr;
                }
                settingsObj[fieldName] = tObj;
                return true;
            } catch (e2) {}
        }
        return false;
    }

    function inspectSequenceSettings(seq, targetW, targetH, targetFps, audioRate) {
        var report = { issues: [], clockBroken: false };
        var s = null;
        try {
            s = seq.getSettings();
        } catch (getErr) {
            report.issues.push("settingsUnreadable");
            report.clockBroken = true;
            return report;
        }
        try {
            var sr = s.audioSampleRate;
            if (!sr || typeof sr !== "object" || !(sr.seconds > 0) || sr.seconds >= 0.01) {
                report.issues.push("audioSampleRate");
                report.clockBroken = true;
            } else if (audioRate > 0 && Math.abs(Math.round(1.0 / sr.seconds) - audioRate) > 2) {
                report.issues.push("audioSampleRateMismatch");
            }
        } catch (srErr) {
            report.issues.push("audioSampleRate");
            report.clockBroken = true;
        }
        try {
            var fr = s.videoFrameRate;
            if (!fr || typeof fr !== "object" || !(fr.seconds > 0) || fr.seconds >= 1.0) {
                report.issues.push("videoFrameRate");
                report.clockBroken = true;
            } else if (targetFps > 0 && Math.abs((1.0 / fr.seconds) - targetFps) > 0.05) {
                report.issues.push("videoFrameRateMismatch");
            }
        } catch (frErr) {
            report.issues.push("videoFrameRate");
            report.clockBroken = true;
        }
        try {
            if (targetW > 0 && parseInt(s.videoFrameWidth, 10) !== targetW) {
                report.issues.push("videoFrameWidth");
            }
            if (targetH > 0 && parseInt(s.videoFrameHeight, 10) !== targetH) {
                report.issues.push("videoFrameHeight");
            }
        } catch (whErr) {}
        try {
            var par = s.videoPixelAspectRatio;
            if (par !== undefined && par !== null && par !== "" && isNaN(parseFloat(par)) === false && Math.abs(parseFloat(par) - 1.0) > 0.01) {
                report.issues.push("videoPixelAspectRatio");
            }
        } catch (parErr2) {}
        return report;
    }

    function applySafeSequenceSettings(seq, targetW, targetH, targetFps, audioRate, forceClockReset) {
        var sSettings = seq.getSettings();
        var prevHz = 0;
        var rateBroken = false;
        try {
            var sr = sSettings.audioSampleRate;
            if (sr && typeof sr === "object" && sr.seconds > 0 && sr.seconds < 0.01) {
                prevHz = Math.round(1.0 / sr.seconds);
            } else {
                rateBroken = true;
            }
        } catch (srErr) {
            rateBroken = true;
        }

        sSettings.videoFrameWidth = targetW;
        sSettings.videoFrameHeight = targetH;

        if (targetFps > 0) {
            var curFps = 0;
            try {
                if (sSettings.videoFrameRate && sSettings.videoFrameRate.seconds > 0) {
                    curFps = 1.0 / sSettings.videoFrameRate.seconds;
                }
            } catch (cfErr) {}
            if (forceClockReset || !curFps || Math.abs(curFps - targetFps) > 0.05) {
                setSettingsTimeValue(sSettings, "videoFrameRate", 1.0 / targetFps);
            }
        }

        try {
            var parVal = sSettings.videoPixelAspectRatio;
            if (parVal !== undefined && parVal !== "1.0" && parVal !== "1:1" && Math.abs(parseFloat(parVal) - 1.0) > 0.01) {
                sSettings.videoPixelAspectRatio = "1.0";
            }
        } catch (parErr) {}

        if (audioRate > 0 && (forceClockReset || rateBroken || Math.abs(prevHz - audioRate) > 2)) {
            setSettingsTimeValue(sSettings, "audioSampleRate", 1.0 / audioRate);
        }

        seq.setSettings(sSettings);
        return {
            repairedClock: rateBroken || forceClockReset,
            previousAudioHz: prevHz,
            appliedAudioHz: audioRate
        };
    }

    function configureSequence2K(optionsJson) {
        if (!app || !app.project) {
            return fail("No active Premiere Pro project open.");
        }
        var opts = JSON.parse(optionsJson || "{}");
        var mode = String(opts.mode || "apply_current");
        var targetW = parseInt(opts.width || 2560, 10);
        var targetH = parseInt(opts.height || 1440, 10);
        var targetFps = parseFloat(opts.fps || 60);
        var audioRate = parseInt(opts.audioSampleRate || 48000, 10);
        var customName = String(opts.sequenceName || "").replace(/^\s+|\s+$/g, "");
        var scaleMode = String(opts.scaleMode || "keep");
        var scaleOnly = Boolean(opts.scaleOnly);

        var presetId = String(opts.presetId || "");
        var presetLabel = String(opts.presetLabel || "KoreV Sequence").replace(/^\s+|\s+$/g, "");
        var targetSeq = app.project.activeSequence || null;
        var createdNew = false;

        if (!scaleOnly && mode === "create_new") {
            var newTitle = customName || (targetSeq ? (targetSeq.name + " [" + presetLabel + "]") : presetLabel);
            if (targetSeq) {
                var cloned = cloneAndClearSequence(targetSeq, newTitle);
                if (!cloned) {
                    return fail("Unable to clone active sequence to create new 2K sequence.");
                }
                targetSeq = cloned;
                createdNew = true;
            } else if (opts.fallbackMediaPath && app.project.createNewSequenceFromClips) {
                var rootBin = app.project.rootItem;
                var item = importOrFindProjectItem(opts.fallbackMediaPath, "QoreX_Sequences");
                if (!item) {
                    return fail("Could not import media to initialize 2K sequence.");
                }
                targetSeq = app.project.createNewSequenceFromClips(newTitle, [item], rootBin);
                if (targetSeq) {
                    app.project.activeSequence = targetSeq;
                    createdNew = true;
                }
            } else {
                return fail("Open an active sequence (or select a video file) before creating a 2K sequence.");
            }
        } else if (!targetSeq) {
            return fail("No active Sequence selected in Timeline.");
        }

        var settingsMeta = { repairedClock: false, previousAudioHz: audioRate, appliedAudioHz: audioRate };
        var beforeReport = { issues: [], clockBroken: false };
        var afterReport = { issues: [], clockBroken: false };
        if (!scaleOnly) {
            try {
                beforeReport = inspectSequenceSettings(targetSeq, targetW, targetH, targetFps, audioRate);
            } catch (scanErr) {}
            try {
                settingsMeta = applySafeSequenceSettings(targetSeq, targetW, targetH, targetFps, audioRate, beforeReport.issues.length > 0);
            } catch (setErr) {
                return fail("Failed to apply Sequence settings: " + setErr);
            }
            try {
                afterReport = inspectSequenceSettings(targetSeq, targetW, targetH, targetFps, audioRate);
            } catch (scanErr2) {}
            if (mode === "apply_current" && customName && !opts.keepCurrentName) {
                try {
                    targetSeq.name = customName;
                } catch (nmErr) {}
            }
        }

        var scaledClips = 0;
        var scaleApplied = null;
        if (scaleMode !== "keep") {
            var targetScaleVal = 100.0;
            if (scaleMode === "fit_1080_to_2k") {
                targetScaleVal = 133.33;
                if (targetW > 0 && targetH > 0) {
                    var fitPct = Math.max(targetW / 1920.0, targetH / 1080.0) * 100.0;
                    if (fitPct > 1) {
                        targetScaleVal = Math.round(fitPct * 100) / 100;
                    }
                }
            } else if (scaleMode === "custom" && opts.customScalePct) {
                targetScaleVal = parseFloat(opts.customScalePct);
            }
            scaleApplied = targetScaleVal;

            var selectedOnly = [];
            var allClips = [];
            for (var vt = 0; vt < targetSeq.videoTracks.numTracks; vt++) {
                var track = targetSeq.videoTracks[vt];
                if (track.isLocked && track.isLocked()) {
                    continue;
                }
                for (var vc = 0; vc < track.clips.numItems; vc++) {
                    var clip = track.clips[vc];
                    allClips.push(clip);
                    if (clip.isSelected && clip.isSelected()) {
                        selectedOnly.push(clip);
                    }
                }
            }
            var scaleTargets = selectedOnly.length > 0 ? selectedOnly : allClips;
            for (var si = 0; si < scaleTargets.length; si++) {
                var scClip = scaleTargets[si];
                var motion = findComponent(scClip, "Motion");
                var scaleProp = findProperty(motion, "Scale");
                var posProp = findProperty(motion, "Position");
                if (scaleProp && scaleProp.setValue) {
                    try {
                        scaleProp.setValue(targetScaleVal, true);
                        if (posProp && posProp.setValue) {
                            posProp.setValue([0.5, 0.5], true);
                        }
                        scaledClips++;
                    } catch (scErr) {}
                }
            }
        }

        return ok({
            sequenceName: targetSeq.name,
            createdNew: createdNew,
            width: targetW,
            height: targetH,
            fps: targetFps,
            audioSampleRate: audioRate,
            repairedClock: settingsMeta.repairedClock,
            presetId: presetId,
            presetLabel: presetLabel,
            issues: beforeReport.issues,
            remainingIssues: afterReport.issues,
            autoRepaired: beforeReport.clockBroken && !afterReport.clockBroken,
            scaledClips: scaledClips,
            scaleApplied: scaleApplied
        });
    }

    function repairAudioClockOnly(optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var opts = {};
        try {
            opts = JSON.parse(optionsJson || "{}");
        } catch (parseErr) {}
        var audioRate = parseInt(opts.audioSampleRate || 48000, 10);
        if (!(audioRate > 0)) {
            audioRate = 48000;
        }

        // Only the audio clock is touched. Width, height, fps and pixel aspect stay as they are.
        var settings = seq.getSettings();
        var broken = false;
        var prevHz = 0;
        // Keep the values from before the write, so the panel can undo this repair.
        var prevW = parseInt(settings.videoFrameWidth, 10) || 0;
        var prevH = parseInt(settings.videoFrameHeight, 10) || 0;
        var prevFps = 0;
        try {
            if (settings.videoFrameRate && settings.videoFrameRate.seconds > 0) {
                prevFps = 1.0 / settings.videoFrameRate.seconds;
            }
        } catch (prevFpsErr) {}
        try {
            var sr = settings.audioSampleRate;
            if (!sr || typeof sr !== "object" || !(sr.seconds > 0) || sr.seconds >= 0.01) {
                broken = true;
            } else {
                prevHz = Math.round(1.0 / sr.seconds);
            }
        } catch (srErr2) {
            broken = true;
        }

        if (broken) {
            setSettingsTimeValue(settings, "audioSampleRate", 1.0 / audioRate);
            seq.setSettings(settings);
        }

        try {
            var curTicks = seq.getPlayerPosition().ticks;
            seq.setPlayerPosition(curTicks);
        } catch (nudgeErr2) {}

        var appliedHz = 0;
        var stillBroken = true;
        var after = seq.getSettings();
        try {
            if (after.audioSampleRate && typeof after.audioSampleRate === "object" && after.audioSampleRate.seconds > 0 && after.audioSampleRate.seconds < 0.01) {
                appliedHz = Math.round(1.0 / after.audioSampleRate.seconds);
                stillBroken = false;
            }
        } catch (afterErr) {}

        return ok({
            sequenceName: seq.name,
            repaired: broken,
            audioClockStillBroken: stillBroken,
            previousWidth: prevW,
            previousHeight: prevH,
            previousFps: prevFps,
            previousAudioHz: prevHz,
            appliedAudioHz: appliedHz || audioRate,
            keptWidth: after.videoFrameWidth,
            keptHeight: after.videoFrameHeight,
            keptFps: getSequenceFps(seq),
            reason: broken ? "Audio Sample Rate ไม่ใช่ Time object หรือค่าเพี้ยน" : "Audio Clock ปกติ"
        });
    }

    // Put back the size, fps, and audio rate that a repair changed.
    function restoreSequenceSettings(optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var opts = {};
        try {
            opts = JSON.parse(optionsJson || "{}");
        } catch (parseErr) {}
        var wantName = String(opts.sequenceName || "");
        if (wantName && String(seq.name || "") !== wantName) {
            return fail("Sequence ที่เปิดอยู่ ('" + seq.name + "') ไม่ใช่ '" + wantName + "' — เปิด Sequence เดิมก่อนกดย้อนกลับ");
        }
        var w = parseInt(opts.width, 10) || 0;
        var h = parseInt(opts.height, 10) || 0;
        var fps = parseFloat(opts.fps) || 0;
        var hz = parseInt(opts.audioSampleRate, 10) || 0;
        if (!(w > 0) || !(h > 0)) {
            return fail("ไม่มีค่าขนาดเดิมให้ย้อนกลับ");
        }

        var s = seq.getSettings();
        s.videoFrameWidth = w;
        s.videoFrameHeight = h;
        if (fps > 0) {
            setSettingsTimeValue(s, "videoFrameRate", 1.0 / fps);
        }
        if (hz > 0) {
            setSettingsTimeValue(s, "audioSampleRate", 1.0 / hz);
        }
        seq.setSettings(s);

        try {
            var ticks = seq.getPlayerPosition().ticks;
            seq.setPlayerPosition(ticks);
        } catch (nudgeErr) {}

        var after = seq.getSettings();
        var appliedHz = 0;
        try {
            if (after.audioSampleRate && typeof after.audioSampleRate === "object" && after.audioSampleRate.seconds > 0 && after.audioSampleRate.seconds < 0.01) {
                appliedHz = Math.round(1.0 / after.audioSampleRate.seconds);
            }
        } catch (hzErr) {}

        return ok({
            sequenceName: seq.name,
            width: parseInt(after.videoFrameWidth, 10) || 0,
            height: parseInt(after.videoFrameHeight, 10) || 0,
            fps: getSequenceFps(seq),
            audioSampleRateHz: appliedHz
        });
    }

    function getDiagnostics() {
        var info = {
            appVersion: "",
            projectName: "",
            projectPath: "",
            hasProject: false,
            hasActiveSequence: false,
            activeSequenceContext: ""
        };
        try { info.appVersion = String(app.version || ""); } catch (e) {}
        try {
            if (app && app.project) {
                info.hasProject = true;
                info.projectName = String(app.project.name || "");
                info.projectPath = String(app.project.path || "");
            }
        } catch (e) {}
        try {
            var ctx = getActiveSeqOrFail();
            if (!ctx.err) {
                info.hasActiveSequence = true;
                info.activeSequenceContext = getSequenceContext();
            } else {
                info.activeSequenceError = String(ctx.err);
            }
        } catch (e) {
            info.activeSequenceError = String(e);
        }
        return ok(info);
    }

    function previewSequenceRepair(optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var settings = seq.getSettings();
        var fps = getSequenceFps(seq);
        var broken = false;
        var audioHz = 0;
        try {
            var sr = settings.audioSampleRate;
            if (!sr || typeof sr !== "object" || !(sr.seconds > 0) || sr.seconds >= 0.01) {
                broken = true;
            } else {
                audioHz = Math.round(1.0 / sr.seconds);
            }
        } catch (e) {
            broken = true;
        }
        var issues = [];
        if (broken) { issues.push("Audio Clock ผิดปกติ (อาจกด Play ไม่ขยับ)"); }
        return ok({
            sequenceName: seq.name,
            width: parseInt(settings.videoFrameWidth, 10) || 0,
            height: parseInt(settings.videoFrameHeight, 10) || 0,
            fps: fps,
            audioSampleRateHz: audioHz,
            audioClockInvalid: broken,
            issues: issues,
            wouldChange: broken
        });
    }

    function repairActiveSequence(optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var origSeq = ctx.seq;
        var opts = JSON.parse(optionsJson || "{}");
        var targetW = parseInt(opts.width || 2560, 10);
        var targetH = parseInt(opts.height || 1440, 10);
        var targetFps = parseFloat(opts.fps || 60);
        var audioRate = parseInt(opts.audioSampleRate || 48000, 10);
        var rebuildClean = opts.createCleanCopy !== false;

        // Keep the values from before the write, so the panel can undo this repair.
        var beforeSettings = origSeq.getSettings();
        var prevW = parseInt(beforeSettings.videoFrameWidth, 10) || 0;
        var prevH = parseInt(beforeSettings.videoFrameHeight, 10) || 0;
        var prevFps = 0;
        try {
            if (beforeSettings.videoFrameRate && beforeSettings.videoFrameRate.seconds > 0) {
                prevFps = 1.0 / beforeSettings.videoFrameRate.seconds;
            }
        } catch (prevFpsErr) {}

        // Collect all clips before touching settings so we can rebuild cleanly if needed
        var snapVideo = [];
        var snapAudio = [];
        var anchorItem = null;

        for (var vt = 0; vt < origSeq.videoTracks.numTracks; vt++) {
            var vTrack = origSeq.videoTracks[vt];
            for (var vc = 0; vc < vTrack.clips.numItems; vc++) {
                var vClip = vTrack.clips[vc];
                var vpItem = vClip.projectItem || null;
                if (!anchorItem && vpItem) {
                    anchorItem = vpItem;
                }
                var vMediaPath = "";
                try { vMediaPath = vpItem && vpItem.getMediaPath ? vpItem.getMediaPath() : ""; } catch (e1) {}
                snapVideo.push({
                    projectItem: vpItem,
                    mediaPath: vMediaPath,
                    trackIndex: vt,
                    startSec: vClip.start.seconds,
                    inSec: vClip.inPoint.seconds,
                    outSec: vClip.outPoint.seconds
                });
            }
        }
        for (var at = 0; at < origSeq.audioTracks.numTracks; at++) {
            var aTrack = origSeq.audioTracks[at];
            for (var ac = 0; ac < aTrack.clips.numItems; ac++) {
                var aClip = aTrack.clips[ac];
                var apItem = aClip.projectItem || null;
                if (!anchorItem && apItem) {
                    anchorItem = apItem;
                }
                var aMediaPath = "";
                try { aMediaPath = apItem && apItem.getMediaPath ? apItem.getMediaPath() : ""; } catch (e2) {}
                snapAudio.push({
                    projectItem: apItem,
                    mediaPath: aMediaPath,
                    trackIndex: at,
                    startSec: aClip.start.seconds,
                    inSec: aClip.inPoint.seconds,
                    outSec: aClip.outPoint.seconds
                });
            }
        }

        // 1. Repair active sequence's Time-based clock properties in-place
        var repairMeta = { repairedClock: true, previousAudioHz: 0, appliedAudioHz: audioRate };
        try {
            repairMeta = applySafeSequenceSettings(origSeq, targetW, targetH, targetFps, audioRate, true);
        } catch (repErr) {}

        // Nudge playhead to refresh Timeline/Mercury playback state
        try {
            var curTicks = origSeq.getPlayerPosition().ticks;
            origSeq.setPlayerPosition(curTicks);
        } catch (nudgeErr) {}

        // 2. Also create a fresh uncorrupted Sequence via createNewSequenceFromClips so frozen playback recovers 100%
        var cleanSeq = null;
        var restoredClips = 0;
        if (rebuildClean && anchorItem && app.project.createNewSequenceFromClips) {
            var customName = String(opts.sequenceName || "").replace(/^\s+|\s+$/g, "");
            var cleanTitle = customName || (String(origSeq.name || "FiveM").replace(/\s*\[Fixed(?:\s+\d+)?\]$/i, "") + " [Fixed]");
            try {
                cleanSeq = app.project.createNewSequenceFromClips(cleanTitle, [anchorItem], app.project.rootItem);
            } catch (crErr) {
                cleanSeq = null;
            }
            if (cleanSeq) {
                app.project.activeSequence = cleanSeq;
                for (var cvt = 0; cvt < cleanSeq.videoTracks.numTracks; cvt++) {
                    var cVTr = cleanSeq.videoTracks[cvt];
                    for (var cvc = cVTr.clips.numItems - 1; cvc >= 0; cvc--) {
                        try { cVTr.clips[cvc].remove(false, false); } catch (rvErr) {}
                    }
                }
                for (var cat = 0; cat < cleanSeq.audioTracks.numTracks; cat++) {
                    var cATr = cleanSeq.audioTracks[cat];
                    for (var cac = cATr.clips.numItems - 1; cac >= 0; cac--) {
                        try { cATr.clips[cac].remove(false, false); } catch (raErr) {}
                    }
                }

                try {
                    applySafeSequenceSettings(cleanSeq, targetW, targetH, targetFps, audioRate, false);
                } catch (csErr) {}

                for (var sv = 0; sv < snapVideo.length; sv++) {
                    var vInfo = snapVideo[sv];
                    if (!vInfo.projectItem || vInfo.trackIndex >= cleanSeq.videoTracks.numTracks) { continue; }
                    try {
                        if (vInfo.projectItem.setInPoint && vInfo.projectItem.setOutPoint) {
                            vInfo.projectItem.setInPoint(secondsToTicksString(vInfo.inSec), 4);
                            vInfo.projectItem.setOutPoint(secondsToTicksString(vInfo.outSec), 4);
                        }
                        cleanSeq.videoTracks[vInfo.trackIndex].insertClip(vInfo.projectItem, secondsToTicksString(vInfo.startSec));
                        if (vInfo.projectItem.clearInPoint && vInfo.projectItem.clearOutPoint) {
                            vInfo.projectItem.clearInPoint(4);
                            vInfo.projectItem.clearOutPoint(4);
                        }
                        restoredClips++;
                    } catch (insVErr) {}
                }

                for (var sa = 0; sa < snapAudio.length; sa++) {
                    var aInfo = snapAudio[sa];
                    if (!aInfo.projectItem || aInfo.trackIndex >= cleanSeq.audioTracks.numTracks) { continue; }
                    var targetATr = cleanSeq.audioTracks[aInfo.trackIndex];
                    var alreadyLinked = false;
                    for (var ec = 0; ec < targetATr.clips.numItems; ec++) {
                        var exClip = targetATr.clips[ec];
                        var exPath = "";
                        try { exPath = exClip.projectItem && exClip.projectItem.getMediaPath ? exClip.projectItem.getMediaPath() : ""; } catch (epErr) {}
                        if (Math.abs(exClip.start.seconds - aInfo.startSec) < 0.08 && exPath === aInfo.mediaPath) {
                            alreadyLinked = true;
                            break;
                        }
                    }
                    if (alreadyLinked) { continue; }
                    try {
                        if (aInfo.projectItem.setInPoint && aInfo.projectItem.setOutPoint) {
                            aInfo.projectItem.setInPoint(secondsToTicksString(aInfo.inSec), 4);
                            aInfo.projectItem.setOutPoint(secondsToTicksString(aInfo.outSec), 4);
                        }
                        targetATr.overwriteClip(aInfo.projectItem, secondsToTicksString(aInfo.startSec));
                        if (aInfo.projectItem.clearInPoint && aInfo.projectItem.clearOutPoint) {
                            aInfo.projectItem.clearInPoint(4);
                            aInfo.projectItem.clearOutPoint(4);
                        }
                        restoredClips++;
                    } catch (insAErr) {}
                }
            }
        }

        return ok({
            repairedInPlace: true,
            rebuiltCleanSequence: Boolean(cleanSeq),
            sequenceName: cleanSeq ? cleanSeq.name : origSeq.name,
            previousWidth: prevW,
            previousHeight: prevH,
            previousFps: prevFps,
            previousAudioHz: repairMeta.previousAudioHz,
            appliedAudioHz: audioRate,
            restoredClips: restoredClips
        });
    }

    function findProjectItemInRootOrSubbins(rootBin, mediaPath) {
        var normTarget = String(mediaPath).replace(/\//g, "\\").toLowerCase();
        for (var i = 0; i < rootBin.children.numItems; i++) {
            var child = rootBin.children[i];
            if (child.type === ProjectItemType.BIN) {
                var nested = findProjectItemInRootOrSubbins(child, mediaPath);
                if (nested) {
                    return nested;
                }
            } else if (child.getMediaPath) {
                try {
                    var p = String(child.getMediaPath()).replace(/\//g, "\\").toLowerCase();
                    if (p === normTarget) {
                        return child;
                    }
                } catch (e) {}
            }
        }
        return null;
    }

    function capturePlayheadFrame(outPngPath) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var pos = seq.getPlayerPosition();
        var playheadSec = pos.seconds;
        var capturedByPremiere = false;

        var actualPngPath = outPngPath;
        try {
            app.enableQE();
            var qeSeq = qe.project.getActiveSequence();
            if (qeSeq && qeSeq.exportFramePNG) {
                var tc = qeSeq.CTI.timecode;
                var baseNoExt = String(outPngPath || "").replace(/\.png$/i, "");
                var expectedPng = baseNoExt + ".png";
                var doublePng = outPngPath + ".png";
                // Remove any stale frame files BEFORE export so we never load an old frame
                if (typeof File !== "undefined") {
                    try { var fOld1 = new File(expectedPng); if (fOld1.exists) { fOld1.remove(); } } catch (r1) {}
                    try { var fOld2 = new File(doublePng); if (fOld2.exists) { fOld2.remove(); } } catch (r2) {}
                }
                qeSeq.exportFramePNG(tc, baseNoExt);
                if (typeof File !== "undefined") {
                    var fNew = new File(expectedPng);
                    if (fNew.exists) {
                        actualPngPath = expectedPng;
                        capturedByPremiere = true;
                    } else {
                        var fDbl = new File(doublePng);
                        if (fDbl.exists) {
                            actualPngPath = doublePng;
                            capturedByPremiere = true;
                        }
                    }
                } else {
                    actualPngPath = expectedPng;
                    capturedByPremiere = true;
                }
            }
        } catch (e) {}

        var fallbackMediaPath = "";
        var fallbackMediaTime = 0;
        for (var vt = seq.videoTracks.numTracks - 1; vt >= 0; vt--) {
            var track = seq.videoTracks[vt];
            for (var vc = 0; vc < track.clips.numItems; vc++) {
                var clip = track.clips[vc];
                if (clip.start.seconds <= playheadSec && clip.end.seconds >= playheadSec) {
                    try {
                        var mp = clip.projectItem ? clip.projectItem.getMediaPath() : "";
                        if (mp) {
                            fallbackMediaPath = mp;
                            fallbackMediaTime = clip.inPoint.seconds + (playheadSec - clip.start.seconds);
                            break;
                        }
                    } catch (e2) {}
                }
            }
            if (fallbackMediaPath) {
                break;
            }
        }

        return ok({
            capturedByPremiere: capturedByPremiere,
            pngPath: actualPngPath,
            playheadSeconds: playheadSec,
            fallbackMediaPath: fallbackMediaPath,
            fallbackMediaTime: fallbackMediaTime
        });
    }

    function getVideoClipsForTracks(trackIndicesJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var wanted = JSON.parse(trackIndicesJson || "[0]");
        var wantedMap = {};
        for (var w = 0; w < wanted.length; w++) {
            wantedMap[String(wanted[w])] = true;
        }

        var clips = [];
        for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
            if (!wantedMap[String(vt)]) {
                continue;
            }
            var track = seq.videoTracks[vt];
            for (var vc = 0; vc < track.clips.numItems; vc++) {
                var clip = track.clips[vc];
                var mediaPath = "";
                try {
                    mediaPath = clip.projectItem ? clip.projectItem.getMediaPath() : "";
                } catch (e) {}
                if (!mediaPath) {
                    continue;
                }
                clips.push({
                    name: clip.name,
                    trackIndex: vt,
                    start: clip.start.seconds,
                    end: clip.end.seconds,
                    inPoint: clip.inPoint.seconds,
                    outPoint: clip.outPoint.seconds,
                    mediaPath: mediaPath
                });
            }
        }

        return ok({ clips: clips });
    }

    function cloneAndClearSequence(origSeq, newTitle) {
        var existingIds = {};
        for (var s = 0; s < app.project.sequences.numSequences; s++) {
            existingIds[app.project.sequences[s].sequenceID] = true;
        }
        if (origSeq.clone) {
            origSeq.clone();
        }
        var clonedSeq = null;
        for (var s2 = 0; s2 < app.project.sequences.numSequences; s2++) {
            var cand = app.project.sequences[s2];
            if (!existingIds[cand.sequenceID]) {
                clonedSeq = cand;
                break;
            }
        }
        if (!clonedSeq) {
            return null;
        }
        clonedSeq.name = newTitle;
        app.project.activeSequence = clonedSeq;
        for (var vt = 0; vt < clonedSeq.videoTracks.numTracks; vt++) {
            var vTr = clonedSeq.videoTracks[vt];
            for (var vc = vTr.clips.numItems - 1; vc >= 0; vc--) {
                vTr.clips[vc].remove(false, false);
            }
        }
        for (var at = 0; at < clonedSeq.audioTracks.numTracks; at++) {
            var aTr = clonedSeq.audioTracks[at];
            for (var ac = aTr.clips.numItems - 1; ac >= 0; ac--) {
                aTr.clips[ac].remove(false, false);
            }
        }
        return clonedSeq;
    }

    function insertTrimmedVideoClip(targetSeq, mediaPath, binName, mediaIn, mediaOut, seqStartSec) {
        var projItem = findProjectItemInRootOrSubbins(app.project.rootItem, mediaPath);
        if (!projItem) {
            projItem = importOrFindProjectItem(mediaPath, binName || "QoreX_Highlights");
        }
        if (!projItem) {
            return null;
        }
        if (projItem.setInPoint && projItem.setOutPoint) {
            projItem.setInPoint(secondsToTicksString(mediaIn), 4);
            projItem.setOutPoint(secondsToTicksString(mediaOut), 4);
        }
        targetSeq.videoTracks[0].insertClip(projItem, secondsToTicksString(seqStartSec));
        if (projItem.clearInPoint && projItem.clearOutPoint) {
            try {
                projItem.clearInPoint(4);
                projItem.clearOutPoint(4);
            } catch (clrErr) {}
        }
        return projItem;
    }

    function buildKillHighlightTimeline(highlightsJson, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var origSeq = ctx.seq;
        var highlights = JSON.parse(highlightsJson || "[]");
        var opts = JSON.parse(optionsJson || "{}");
        if (highlights.length === 0) {
            return fail("No highlight clips selected to build.");
        }

        var mode = String(opts.mode || "new_sequence");
        var autoFx = String(opts.autoFx || "");
        var autoPrfpset = opts.autoPrfpset || null;
        var autoSfxPath = String(opts.autoSfxPath || "");
        var sfxTrackIdx = parseInt(typeof opts.sfxTrackIndex === "number" ? opts.sfxTrackIndex : 2, 10);
        var sfxGainDb = parseFloat(typeof opts.sfxGainDb === "number" ? opts.sfxGainDb : 0);
        var sfxDucking = Boolean(opts.sfxDucking);

        var triggerSeqTimes = [];
        var targetSeq = origSeq;
        var builtCount = 0;

        if (mode === "new_sequence") {
            var clonedSeq = cloneAndClearSequence(origSeq, origSeq.name + " [Kill Highlights]");
            if (!clonedSeq) {
                return fail("Unable to clone sequence for Kill Highlights montage.");
            }
            targetSeq = clonedSeq;

            var cursorSec = 0;
            for (var h = 0; h < highlights.length; h++) {
                var hl = highlights[h];
                var hIn = parseFloat(hl.media_in || 0);
                var hOut = parseFloat(hl.media_out || (hIn + 3.0));
                if (hOut <= hIn) {
                    continue;
                }
                if (!insertTrimmedVideoClip(targetSeq, hl.media_path, "QoreX_Highlights", hIn, hOut, cursorSec)) {
                    continue;
                }

                var tMedias = hl.trigger_media_times || [];
                for (var tm = 0; tm < tMedias.length; tm++) {
                    var offset = parseFloat(tMedias[tm]) - hIn;
                    if (offset >= 0 && offset <= (hOut - hIn)) {
                        triggerSeqTimes.push(cursorSec + offset);
                    }
                }
                cursorSec += (hOut - hIn);
                builtCount++;
            }
        } else {
            // Ripple delete non-highlight intervals on active sequence
            highlights.sort(function (a, b) {
                return parseFloat(a.seq_start) - parseFloat(b.seq_start);
            });
            var seqEndSec = origSeq.end ? (parseFloat(origSeq.end) / TICKS_PER_SEC) : 0;
            if (seqEndSec <= 0) {
                for (var vt2 = 0; vt2 < origSeq.videoTracks.numTracks; vt2++) {
                    var tr2 = origSeq.videoTracks[vt2];
                    for (var vc2 = 0; vc2 < tr2.clips.numItems; vc2++) {
                        if (tr2.clips[vc2].end.seconds > seqEndSec) {
                            seqEndSec = tr2.clips[vc2].end.seconds;
                        }
                    }
                }
            }

            var keepMerged = [];
            for (var i = 0; i < highlights.length; i++) {
                var s0 = parseFloat(highlights[i].seq_start || 0);
                var s1 = parseFloat(highlights[i].seq_end || 0);
                if (keepMerged.length > 0 && s0 <= keepMerged[keepMerged.length - 1].end) {
                    if (s1 > keepMerged[keepMerged.length - 1].end) {
                        keepMerged[keepMerged.length - 1].end = s1;
                    }
                } else {
                    keepMerged.push({ start: s0, end: s1 });
                }
            }

            var gapsToCut = [];
            var cur = 0;
            for (var k = 0; k < keepMerged.length; k++) {
                if (keepMerged[k].start - cur >= 0.15) {
                    gapsToCut.push({ start: cur, end: keepMerged[k].start });
                }
                cur = Math.max(cur, keepMerged[k].end);
            }
            if (seqEndSec - cur >= 0.15) {
                gapsToCut.push({ start: cur, end: seqEndSec });
            }

            // Compute shifted trigger times after ripple cuts
            for (var hi = 0; hi < highlights.length; hi++) {
                var trigs = highlights[hi].trigger_seq_times || [];
                for (var ti = 0; ti < trigs.length; ti++) {
                    var rawT = parseFloat(trigs[ti]);
                    var cutBefore = 0;
                    for (var g = 0; g < gapsToCut.length; g++) {
                        if (gapsToCut[g].end <= rawT) {
                            cutBefore += (gapsToCut[g].end - gapsToCut[g].start);
                        }
                    }
                    triggerSeqTimes.push(Math.max(0, rawT - cutBefore));
                }
            }

            applyAutoCutRipple(JSON.stringify(gapsToCut), JSON.stringify({ clipSeqStart: 0, clipMediaIn: 0, markersOnly: false }));
            builtCount = highlights.length;
        }

        // Apply optional Auto-FX, Kill SFX & Kill Streak Counter at each exact kill trigger frame
        var fxApplied = 0;
        var sfxApplied = 0;
        var streakApplied = 0;
        var enableStreak = Boolean(opts.enableStreak);
        var streakMogrtPath = String(opts.streakMogrtPath || "");
        var streakMarkers = [];

        for (var tx = 0; tx < triggerSeqTimes.length; tx++) {
            var trigT = triggerSeqTimes[tx];
            if (enableStreak) {
                var streakNum = tx + 1;
                var streakLabel = streakNum === 1 ? "1 KILL" : (streakNum >= 3 ? (streakNum + " KILLS WIPE!") : (streakNum + " KILLS!"));
                streakMarkers.push({
                    time: trigT,
                    name: "[QX-Streak] " + streakLabel,
                    comments: "Kill Combo #" + streakNum,
                    colorIndex: streakNum >= 3 ? 1 : 4
                });
                if (streakMogrtPath) {
                    targetSeq.setPlayerPosition(secondsToTicksString(trigT));
                    var mRes = JSON.parse(importMogrtAtPlayhead(streakMogrtPath, 1, 1, JSON.stringify({ text: streakLabel })));
                    if (mRes.ok) { streakApplied++; }
                } else {
                    streakApplied++;
                }
            }
            if (autoFx || autoPrfpset || autoSfxPath) {
                targetSeq.setPlayerPosition(secondsToTicksString(trigT));
                if (autoPrfpset) {
                    var pRes = JSON.parse(applyParsedPrfpset(JSON.stringify(autoPrfpset), JSON.stringify({ anchorMode: "playhead", sapphireFallback: true })));
                    if (pRes.ok) { fxApplied++; }
                } else if (autoFx) {
                    var fxRes = JSON.parse(applyFiveMFx(autoFx, "{}"));
                    if (fxRes.ok) { fxApplied++; }
                }
                if (autoSfxPath) {
                    var sfxRes = JSON.parse(insertSfxAtPlayhead(autoSfxPath, sfxTrackIdx, sfxGainDb, sfxDucking, -10, 0));
                    if (sfxRes.ok) { sfxApplied++; }
                }
            }
        }
        if (streakMarkers.length > 0) {
            placeMarkers(JSON.stringify(streakMarkers), "[QX-Streak]");
        }

        return ok({
            mode: mode,
            sequenceName: targetSeq.name,
            builtCount: builtCount,
            fxApplied: fxApplied,
            sfxApplied: sfxApplied,
            streakApplied: streakApplied
        });
    }

    function applyFastForwardTravel(gapSegmentsJson, speedMultiplier, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var gaps = JSON.parse(gapSegmentsJson || "[]");
        var opts = JSON.parse(optionsJson || "{}");
        var speed = Math.max(1.5, Math.min(16.0, parseFloat(speedMultiplier || 4.0)));
        var clipSeqOffset = parseFloat(opts.clipSeqStart || 0);
        var clipMediaIn = parseFloat(opts.clipMediaIn || 0);

        if (gaps.length === 0) {
            return ok({ spedUpCount: 0, speed: speed });
        }

        app.enableQE();
        var qeSeq = qe.project.getActiveSequence();
        if (!qeSeq) {
            return fail("Unable to acquire QE ActiveSequence for Fast-Forward split.");
        }

        var seqGaps = [];
        for (var i = 0; i < gaps.length; i++) {
            var sTime = clipSeqOffset + (parseFloat(gaps[i].start) - clipMediaIn);
            var eTime = clipSeqOffset + (parseFloat(gaps[i].end) - clipMediaIn);
            if (eTime - sTime >= 0.4) {
                seqGaps.push({ start: sTime, end: eTime });
            }
        }
        // Process descending so earlier timestamps never shift
        seqGaps.sort(function (a, b) { return b.start - a.start; });

        var spedUpCount = 0;
        for (var k = 0; k < seqGaps.length; k++) {
            var g = seqGaps[k];
            seq.setPlayerPosition(secondsToTicksString(g.end));
            qeSeq.razor(qeSeq.CTI.timecode);
            seq.setPlayerPosition(secondsToTicksString(g.start));
            qeSeq.razor(qeSeq.CTI.timecode);

            var mid = (g.start + g.end) * 0.5;
            var didSetSpeed = false;

            // Locate split QE video item and apply speed change
            try {
                var qeVTrack = qeSeq.getVideoTrackAt(0);
                if (qeVTrack) {
                    for (var q = qeVTrack.numItems - 1; q >= 0; q--) {
                        var qItem = qeVTrack.getItemAt(q);
                        if (qItem && qItem.start && qItem.end && qItem.start.secs <= mid && qItem.end.secs >= mid) {
                            if (qItem.setSpeed) {
                                qItem.setSpeed(speed, "", true, false, false);
                                didSetSpeed = true;
                            }
                            break;
                        }
                    }
                }
            } catch (qeErr) {}

            // Fallback: Time Remapping Speed property on standard track item
            if (!didSetSpeed) {
                for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
                    var vTr = seq.videoTracks[vt];
                    for (var vc = vTr.clips.numItems - 1; vc >= 0; vc--) {
                        var vClip = vTr.clips[vc];
                        if (vClip.start.seconds <= mid && vClip.end.seconds >= mid) {
                            var trComp = findComponent(vClip, "Time Remapping");
                            var spdProp = findProperty(trComp, "Speed");
                            if (spdProp && spdProp.setValue) {
                                spdProp.setValue(speed * 100.0, true);
                                didSetSpeed = true;
                            }
                            break;
                        }
                    }
                    if (didSetSpeed) { break; }
                }
            }

            // Place reference marker on sped-up travel bridge
            var mk = seq.markers.createMarker(g.start);
            mk.name = "[QX-Travel] " + speed + "x";
            mk.comments = "Fast-Forward travel bridge";
            if (mk.setColorByIndex) { mk.setColorByIndex(6); }

            if (didSetSpeed) {
                spedUpCount++;
            }
        }

        return ok({ spedUpCount: spedUpCount, totalGaps: seqGaps.length, speed: speed });
    }

    function _collectSelectedTimelineClips(seq) {
        var videoItems = [];
        var audioItems = [];
        for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
            var vTr = seq.videoTracks[vt];
            for (var vc = 0; vc < vTr.clips.numItems; vc++) {
                var vClip = vTr.clips[vc];
                try {
                    if (vClip.isSelected && vClip.isSelected()) {
                        var sV = vClip.start.seconds;
                        var eV = vClip.end.seconds;
                        if (eV > sV) {
                            videoItems.push({
                                clip: vClip,
                                mediaType: "video",
                                trackIndex: vt,
                                name: vClip.name || ("Clip " + (vc + 1)),
                                start: sV,
                                end: eV,
                                duration: eV - sV
                            });
                        }
                    }
                } catch (selErr) {}
            }
        }
        if (videoItems.length > 0) {
            videoItems.sort(function (a, b) { return a.start - b.start; });
            return videoItems;
        }
        for (var at = 0; at < seq.audioTracks.numTracks; at++) {
            var aTr = seq.audioTracks[at];
            for (var ac = 0; ac < aTr.clips.numItems; ac++) {
                var aClip = aTr.clips[ac];
                try {
                    if (aClip.isSelected && aClip.isSelected()) {
                        var sA = aClip.start.seconds;
                        var eA = aClip.end.seconds;
                        if (eA > sA) {
                            audioItems.push({
                                clip: aClip,
                                mediaType: "audio",
                                trackIndex: at,
                                name: aClip.name || ("Audio " + (ac + 1)),
                                start: sA,
                                end: eA,
                                duration: eA - sA
                            });
                        }
                    }
                } catch (aSelErr) {}
            }
        }
        audioItems.sort(function (a, b) { return a.start - b.start; });
        return audioItems;
    }

    function getSelectedClipsInfo() {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var items = _collectSelectedTimelineClips(seq);
        var totalDur = 0;
        var minStart = items.length > 0 ? items[0].start : 0;
        var maxEnd = 0;
        var list = [];
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            totalDur += it.duration;
            if (it.start < minStart) { minStart = it.start; }
            if (it.end > maxEnd) { maxEnd = it.end; }
            list.push({
                name: it.name,
                mediaType: it.mediaType,
                trackIndex: it.trackIndex,
                start: Math.round(it.start * 1000) / 1000,
                end: Math.round(it.end * 1000) / 1000,
                duration: Math.round(it.duration * 1000) / 1000
            });
        }
        return ok({
            sequenceName: seq.name,
            clipCount: items.length,
            totalDuration: Math.round(totalDur * 1000) / 1000,
            spanDuration: Math.round(Math.max(0, maxEnd - minStart) * 1000) / 1000,
            clips: list
        });
    }

    function applyFastCutFitDuration(targetSec, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var target = Math.max(1.0, Math.min(3600.0, parseFloat(targetSec || 29.0)));
        var opts = JSON.parse(optionsJson || "{}");
        var forceStretch = Boolean(opts.forceStretch);
        var rippleEdit = opts.rippleCloseGaps !== false;

        var items = _collectSelectedTimelineClips(seq);
        if (items.length === 0) {
            return fail("กรุณาคลิกเลือกคลิปใน Timeline ก่อนกด Fast Cut ครับ");
        }

        var totalDur = 0;
        for (var i = 0; i < items.length; i++) {
            totalDur += items[i].duration;
        }
        if (totalDur <= 0.05) {
            return fail("ความยาวคลิปที่เลือกสั้นเกินไป");
        }
        if (totalDur <= target && !forceStretch) {
            return ok({
                skipped: true,
                reason: "short_enough",
                clipCount: items.length,
                originalDuration: Math.round(totalDur * 100) / 100,
                targetDuration: target,
                speedMultiplier: 1.0,
                speedPct: 100
            });
        }

        var speedMult = totalDur / target;
        if (speedMult < 0.1) { speedMult = 0.1; }
        if (speedMult > 100.0) { speedMult = 100.0; }
        var speedPct = Math.round(speedMult * 1000) / 10;

        app.enableQE();
        var qeSeq = qe.project.getActiveSequence();
        if (!qeSeq) {
            return fail("ไม่สามารถเข้าถึง QE ActiveSequence สำหรับปรับความเร็วได้");
        }

        // Process right-to-left (descending start) so ripple shifts never disturb earlier clips
        items.sort(function (a, b) { return b.start - a.start; });

        var spedUpCount = 0;
        for (var k = 0; k < items.length; k++) {
            var it = items[k];
            var didSet = false;
            try {
                var qeTrack = (it.mediaType === "audio")
                    ? qeSeq.getAudioTrackAt(it.trackIndex)
                    : qeSeq.getVideoTrackAt(it.trackIndex);
                if (qeTrack) {
                    var bestItem = null;
                    var bestDiff = 0.12;
                    for (var q = qeTrack.numItems - 1; q >= 0; q--) {
                        var qItem = qeTrack.getItemAt(q);
                        if (qItem && qItem.start && qItem.end) {
                            var diff = Math.abs(qItem.start.secs - it.start) + Math.abs(qItem.end.secs - it.end);
                            if (diff < bestDiff) {
                                bestDiff = diff;
                                bestItem = qItem;
                            }
                        }
                    }
                    if (bestItem && bestItem.setSpeed) {
                        bestItem.setSpeed(speedMult, "", rippleEdit, false, false);
                        didSet = true;
                    }
                }
            } catch (qeSpdErr) {}

            if (!didSet && it.clip) {
                try {
                    var trComp = findComponent(it.clip, "Time Remapping");
                    var spdProp = findProperty(trComp, "Speed");
                    if (spdProp && spdProp.setValue) {
                        spdProp.setValue(speedMult * 100.0, true);
                        didSet = true;
                    }
                } catch (fbErr) {}
            }

            if (didSet) {
                spedUpCount++;
            }
        }

        if (spedUpCount === 0) {
            return fail("ไม่สามารถปรับความเร็วคลิปที่เลือกได้ (ตรวจสอบว่าไม่ได้ Lock Track)");
        }

        return ok({
            skipped: false,
            clipCount: items.length,
            spedUpCount: spedUpCount,
            originalDuration: Math.round(totalDur * 100) / 100,
            targetDuration: target,
            estimatedDuration: Math.round((totalDur / speedMult) * 100) / 100,
            speedMultiplier: Math.round(speedMult * 100) / 100,
            speedPct: speedPct,
            rippleEdit: rippleEdit
        });
    }

    function _snapshotClipSpeed(it) {
        var speedMult = 1.0;
        try {
            if (it && it.clip) {
                var trComp = findComponent(it.clip, "Time Remapping");
                var spdProp = findProperty(trComp, "Speed");
                if (spdProp && typeof spdProp.getValue === "function") {
                    var v = parseFloat(spdProp.getValue());
                    if (!isNaN(v) && v > 0) { speedMult = v / 100.0; }
                }
            }
        } catch (snapErr) {}
        return speedMult;
    }

    function applyFastCutPerClip(targetSec, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var target = Math.max(1.0, Math.min(3600.0, parseFloat(targetSec || 29.0)));
        var opts = JSON.parse(optionsJson || "{}");
        var threshold = parseFloat(opts.keepUnderSec !== undefined ? opts.keepUnderSec : 1.5);
        if (isNaN(threshold) || threshold < 0) { threshold = 1.5; }
        var speedRamp = Boolean(opts.speedRamp);
        var rippleEdit = opts.rippleCloseGaps !== false;

        var items = _collectSelectedTimelineClips(seq);
        if (items.length === 0) {
            return fail("กรุณาคลิกเลือกคลิปใน Timeline ก่อนกด Fast Cut ครับ");
        }

        var totalDur = 0;
        for (var i = 0; i < items.length; i++) {
            totalDur += items[i].duration;
        }
        if (totalDur <= 0.05) {
            return fail("ความยาวคลิปที่เลือกสั้นเกินไป");
        }
        // Snapshot each clip's speed before any change, so the apply can be undone.
        var undoClips = [];
        for (var u = 0; u < items.length; u++) {
            var sp = _snapshotClipSpeed(items[u]);
            // Remember the clip's index inside its track so undo can address it directly.
            var clipIndex = -1;
            try {
                var snapTrackList = (items[u].mediaType === "audio") ? seq.audioTracks : seq.videoTracks;
                var snapTrack = snapTrackList ? snapTrackList[items[u].trackIndex] : null;
                if (snapTrack && snapTrack.clips) {
                    for (var si = 0; si < snapTrack.clips.numItems; si++) {
                        if (snapTrack.clips[si] === items[u].clip) { clipIndex = si; break; }
                    }
                }
            } catch (idxErr) {}
            undoClips.push({
                name: items[u].name,
                mediaType: items[u].mediaType,
                trackIndex: items[u].trackIndex,
                clipIndex: clipIndex,
                start: items[u].start,
                end: items[u].end,
                speedMult: sp,
                speedPct: Math.round(sp * 1000) / 10
            });
        }

        if (totalDur <= target) {
            return ok({
                skipped: true,
                reason: "short_enough",
                clipCount: items.length,
                originalDuration: Math.round(totalDur * 100) / 100,
                targetDuration: target,
                perClip: [],
                undoClips: []
            });
        }

        // Split into keep (short) and compress (long) groups
        var keepItems = [];
        var compressItems = [];
        var keepTotal = 0;
        var compressTotal = 0;
        for (var k = 0; k < items.length; k++) {
            if (items[k].duration <= threshold) {
                keepItems.push(items[k]);
                keepTotal += items[k].duration;
            } else {
                compressItems.push(items[k]);
                compressTotal += items[k].duration;
            }
        }
        // If nothing to compress, fall back to uniform speed on all clips
        if (compressItems.length === 0) {
            compressItems = items.slice();
            compressTotal = totalDur;
            keepItems = [];
            keepTotal = 0;
        }

        var budgetForCompress = target - keepTotal;
        if (budgetForCompress < 0.1) { budgetForCompress = 0.1; }

        // Compute per-clip speed for compress group
        var perClip = [];
        for (var c = 0; c < compressItems.length; c++) {
            var ci = compressItems[c];
            var allocated = budgetForCompress * (ci.duration / compressTotal);
            if (allocated < 0.05) { allocated = 0.05; }
            var speedMult = ci.duration / allocated;
            if (speedMult < 0.1) { speedMult = 0.1; }
            if (speedMult > 100.0) { speedMult = 100.0; }
            perClip.push({ item: ci, speed: speedMult });
        }

        app.enableQE();
        var qeSeq = qe.project.getActiveSequence();
        if (!qeSeq) {
            return fail("ไม่สามารถเข้าถึง QE ActiveSequence สำหรับปรับความเร็วได้");
        }

        // Process right-to-left
        var sorted = perClip.slice().sort(function (a, b) { return b.item.start - a.item.start; });
        var applied = 0;
        var results = [];
        for (var p = 0; p < sorted.length; p++) {
            var entry = sorted[p];
            var it = entry.item;
            var speedMult = entry.speed;
            var didSet = false;
            try {
                var qeTrack = (it.mediaType === "audio")
                    ? qeSeq.getAudioTrackAt(it.trackIndex)
                    : qeSeq.getVideoTrackAt(it.trackIndex);
                if (qeTrack) {
                    var bestItem = null;
                    var bestDiff = 0.12;
                    for (var q = qeTrack.numItems - 1; q >= 0; q--) {
                        var qItem = qeTrack.getItemAt(q);
                        if (qItem && qItem.start && qItem.end) {
                            var diff = Math.abs(qItem.start.secs - it.start) + Math.abs(qItem.end.secs - it.end);
                            if (diff < bestDiff) {
                                bestDiff = diff;
                                bestItem = qItem;
                            }
                        }
                    }
                    if (bestItem && bestItem.setSpeed) {
                        bestItem.setSpeed(speedMult, "", rippleEdit, false, false);
                        didSet = true;
                    }
                }
            } catch (qeSpdErr) {}

            if (!didSet && it.clip) {
                try {
                    var trComp = findComponent(it.clip, "Time Remapping");
                    var spdProp = findProperty(trComp, "Speed");
                    if (spdProp && spdProp.setValue) {
                        spdProp.setValue(speedMult * 100.0, true);
                        didSet = true;
                    }
                } catch (fbErr) {}
            }

            // Optional Speed Ramp via Time Remapping keyframes
            if (didSet && speedRamp && it.clip) {
                try {
                    var trC = findComponent(it.clip, "Time Remapping");
                    var spP = findProperty(trC, "Speed");
                    if (spP && spP.addKey) {
                        var fps = getSequenceFps(seq);
                        var frameDur = 1.0 / fps;
                        var t0 = it.start;
                        var rampFrames = 6 * frameDur;
                        setKeySafe(spP, t0, 100, true);
                        setKeySafe(spP, t0 + rampFrames, speedMult * 100.0, true);
                        setKeySafe(spP, t0 + it.duration - rampFrames, speedMult * 100.0, true);
                        setKeySafe(spP, t0 + it.duration, 100, true);
                    }
                } catch (rampErr) {}
            }

            if (didSet) {
                applied++;
            }
            results.push({
                name: it.name,
                mediaType: it.mediaType,
                trackIndex: it.trackIndex,
                originalDur: Math.round(it.duration * 100) / 100,
                newDur: Math.round((it.duration / speedMult) * 100) / 100,
                speedPct: Math.round(speedMult * 1000) / 10,
                applied: didSet
            });
        }

        if (applied === 0) {
            return fail("ไม่สามารถปรับความเร็วคลิปที่เลือกได้ (ตรวจสอบว่าไม่ได้ Lock Track)");
        }

        // Keep clips stay at 1.0x (report them too)
        for (var k2 = 0; k2 < keepItems.length; k2++) {
            results.push({
                name: keepItems[k2].name,
                mediaType: keepItems[k2].mediaType,
                trackIndex: keepItems[k2].trackIndex,
                originalDur: Math.round(keepItems[k2].duration * 100) / 100,
                newDur: Math.round(keepItems[k2].duration * 100) / 100,
                speedPct: 100,
                applied: true,
                kept: true
            });
        }

        var estimatedTotal = keepTotal;
        for (var e = 0; e < perClip.length; e++) {
            estimatedTotal += perClip[e].item.duration / perClip[e].speed;
        }

        return ok({
            skipped: false,
            mode: "per_clip",
            clipCount: items.length,
            spedUpCount: applied,
            keptCount: keepItems.length,
            originalDuration: Math.round(totalDur * 100) / 100,
            targetDuration: target,
            estimatedDuration: Math.round(estimatedTotal * 100) / 100,
            perClip: results,
            undoClips: undoClips
        });
    }

    // Restore clip speeds captured before a Fast Cut (per-clip or uniform).
    function restoreFastCutSpeeds(optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var opts = {};
        try {
            opts = JSON.parse(optionsJson || "{}");
        } catch (parseErr) {}
        var clips = opts.clips || opts.undoClips || opts.previousSpeeds || [];
        if (!clips || clips.length === 0) {
            return fail("ไม่มีข้อมูลความเร็วเดิมให้ย้อนกลับ");
        }

        app.enableQE();
        var qeSeq = qe.project.getActiveSequence();
        if (!qeSeq) {
            return fail("ไม่สามารถเข้าถึง QE ActiveSequence สำหรับย้อนความเร็วได้");
        }

        var sorted = clips.slice().sort(function (a, b) { return (b.start || 0) - (a.start || 0); });
        var restored = 0;
        for (var p = 0; p < sorted.length; p++) {
            var entry = sorted[p];
            var speedMult = parseFloat(entry.speedMult !== undefined ? entry.speedMult : (entry.speed || 1));
            if (isNaN(speedMult) || speedMult <= 0) { speedMult = 1.0; }
            var mediaType = entry.mediaType || "video";
            var trackIndex = (typeof entry.trackIndex === "number") ? entry.trackIndex : 0;

            // Find the underlying sequence clip so we can reach Time Remapping.
            var trackList = (mediaType === "audio") ? seq.audioTracks : seq.videoTracks;
            var track = (trackList && trackList[trackIndex]) ? trackList[trackIndex] : null;
            var bestClip = null;
            // Prefer the exact clip index captured before apply.
            if (track && track.clips && typeof entry.clipIndex === "number" && entry.clipIndex >= 0 && entry.clipIndex < track.clips.numItems) {
                bestClip = track.clips[entry.clipIndex];
            }
            if (!bestClip && track && track.clips) {
                // Fall back to name match, then closest original start.
                var candidates = [];
                for (var ci = 0; ci < track.clips.numItems; ci++) {
                    var c = track.clips[ci];
                    if (!c) { continue; }
                    if (!entry.name || c.name === entry.name) {
                        candidates.push(c);
                    }
                }
                if (candidates.length === 0) {
                    for (var ci2 = 0; ci2 < track.clips.numItems; ci2++) {
                        if (track.clips[ci2]) { candidates.push(track.clips[ci2]); }
                    }
                }
                if (candidates.length > 0) {
                    bestClip = candidates[0];
                    var bestDiff = Infinity;
                    for (var ck = 0; ck < candidates.length; ck++) {
                        var cd = Math.abs((candidates[ck].start ? candidates[ck].start.seconds : 0) - (entry.start || 0));
                        if (cd < bestDiff) {
                            bestDiff = cd;
                            bestClip = candidates[ck];
                        }
                    }
                }
            }

            var qeTrack = (mediaType === "audio")
                ? qeSeq.getAudioTrackAt(trackIndex)
                : qeSeq.getVideoTrackAt(trackIndex);
            var bestItem = null;
            if (qeTrack) {
                // Prefer the qe item at the same index as the clip.
                if (typeof entry.clipIndex === "number" && entry.clipIndex >= 0 && entry.clipIndex < qeTrack.numItems) {
                    var qi0 = qeTrack.getItemAt(entry.clipIndex);
                    if (qi0) { bestItem = qi0; }
                }
                // Verify name; otherwise search by current start of bestClip.
                if (bestItem && entry.name && bestItem.name !== entry.name) {
                    bestItem = null;
                }
                if (!bestItem) {
                    var matchStart = bestClip && bestClip.start ? bestClip.start.seconds : (entry.start || 0);
                    // Prefer exact name match
                    for (var q = qeTrack.numItems - 1; q >= 0; q--) {
                        var qi = qeTrack.getItemAt(q);
                        if (qi && entry.name && qi.name === entry.name) {
                            bestItem = qi;
                            break;
                        }
                    }
                    if (!bestItem) {
                        var bestQDiff = Infinity;
                        for (var q2 = qeTrack.numItems - 1; q2 >= 0; q2--) {
                            var qj = qeTrack.getItemAt(q2);
                            if (qj && qj.start && qj.end) {
                                var diff = Math.abs(qj.start.secs - matchStart) + Math.abs(qj.end.secs - (bestClip && bestClip.end ? bestClip.end.seconds : (entry.end || 0)));
                                if (diff < bestQDiff) {
                                    bestQDiff = diff;
                                    bestItem = qj;
                                }
                            }
                        }
                    }
                }
            }

            var didSet = false;
            try {
                if (bestItem && bestItem.setSpeed) {
                    bestItem.setSpeed(speedMult, "", true, false, false);
                    didSet = true;
                }
            } catch (qeErr) {}

            // Remove speed-ramp keyframes and restore a flat speed on Time Remapping.
            if (bestClip) {
                try {
                    var trComp = findComponent(bestClip, "Time Remapping");
                    var spdProp = findProperty(trComp, "Speed");
                    if (spdProp) {
                        if (typeof spdProp.setTimeVarying === "function") {
                            spdProp.setTimeVarying(false);
                        }
                        if (typeof spdProp.removeAllKeys === "function") {
                            spdProp.removeAllKeys();
                        }
                        if (typeof spdProp.setValue === "function") {
                            spdProp.setValue(speedMult * 100.0, true);
                            didSet = true;
                        }
                    }
                } catch (trErr) {}
            }

            if (didSet) {
                restored++;
            }
        }

        if (restored === 0) {
            return fail("ไม่สามารถย้อนความเร็วคลิปที่เลือกได้ (ตรวจสอบว่าไม่ได้ Lock Track)");
        }

        return ok({
            restoredCount: restored,
            clipCount: clips.length
        });
    }

    function _normPath(p) {
        return String(p || "").replace(/\\/g, "/").toLowerCase();
    }

    function _findProjectItemsByMediaPath(bin, targetNorm, outList) {
        if (!bin || !bin.children) { return; }
        for (var i = 0; i < bin.children.numItems; i++) {
            var child = bin.children[i];
            if (!child) { continue; }
            if (child.type === ProjectItemType.BIN) {
                _findProjectItemsByMediaPath(child, targetNorm, outList);
            } else {
                try {
                    if (child.getMediaPath) {
                        var mp = _normPath(child.getMediaPath());
                        if (mp && mp === targetNorm) {
                            outList.push(child);
                        }
                    }
                } catch (e) {}
            }
        }
    }

    function attachProxyToMedia(mediaPath, proxyPath) {
        if (!app.project || !app.project.rootItem) {
            return fail("ไม่พบโปรเจกต์ที่เปิดอยู่ใน Premiere Pro");
        }
        var targetNorm = _normPath(mediaPath);
        if (!targetNorm || !proxyPath) {
            return fail("ต้องระบุทั้ง mediaPath และ proxyPath");
        }
        var matches = [];
        _findProjectItemsByMediaPath(app.project.rootItem, targetNorm, matches);
        if (matches.length === 0) {
            return fail("ไม่พบคลิปต้นฉบับใน Project Bin สำหรับเชื่อม Proxy");
        }
        var attached = 0;
        var itemName = matches[0].name || "";
        for (var k = 0; k < matches.length; k++) {
            try {
                if (matches[k].attachProxy) {
                    var res = matches[k].attachProxy(String(proxyPath), 0);
                    if (res !== false) {
                        attached++;
                    }
                }
            } catch (attErr) {}
        }
        if (attached === 0) {
            return fail("ไม่สามารถ attachProxy ให้คลิปนี้ได้ (ตรวจสอบว่าคลิปไม่ได้ล็อกหรือ Offline)");
        }
        return ok({
            attachedCount: attached,
            itemName: itemName,
            proxyPath: String(proxyPath)
        });
    }

    function applyCensorBeeps(censorEventsJson, beepWavPath, sfxTrackIndex, dialogueTrackIndex) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var events = JSON.parse(censorEventsJson || "[]");
        var sIdx = parseInt(typeof sfxTrackIndex === "number" ? sfxTrackIndex : 2, 10);
        var dIdx = parseInt(typeof dialogueTrackIndex === "number" ? dialogueTrackIndex : 0, 10);

        if (events.length === 0) {
            return ok({ beepCount: 0 });
        }
        if (sIdx < 0 || sIdx >= seq.audioTracks.numTracks) {
            return fail("Target beep audio track out of range: A" + (sIdx + 1));
        }

        var beepItem = importOrFindProjectItem(beepWavPath, "QoreX_SFX");
        if (!beepItem) {
            return fail("Could not import censor beep WAV: " + beepWavPath);
        }

        var sfxTrack = seq.audioTracks[sIdx];
        var dlgTrack = (dIdx >= 0 && dIdx < seq.audioTracks.numTracks) ? seq.audioTracks[dIdx] : null;
        var beepCount = 0;

        for (var i = 0; i < events.length; i++) {
            var ev = events[i];
            var tStart = Math.max(0, parseFloat(ev.start || 0));
            var tEnd = Math.max(tStart + 0.2, parseFloat(ev.end || (tStart + 0.4)));

            // Mute dialogue track underneath censor hit
            if (dlgTrack) {
                for (var dc = 0; dc < dlgTrack.clips.numItems; dc++) {
                    var dClip = dlgTrack.clips[dc];
                    if (dClip.start.seconds <= tEnd && dClip.end.seconds >= tStart) {
                        var volComp = findComponent(dClip, "Volume");
                        var lvlProp = findProperty(volComp, "Level");
                        if (lvlProp) {
                            var rel0 = dClip.inPoint.seconds + Math.max(0, tStart - dClip.start.seconds);
                            var rel1 = dClip.inPoint.seconds + Math.max(0.2, tEnd - dClip.start.seconds);
                            var normalVal = dbToPremiereLevel(0);
                            var muteVal = 0.0;
                            setKeySafe(lvlProp, Math.max(dClip.inPoint.seconds, rel0 - 0.03), normalVal, false);
                            setKeySafe(lvlProp, rel0, muteVal, false);
                            setKeySafe(lvlProp, rel1, muteVal, false);
                            setKeySafe(lvlProp, rel1 + 0.03, normalVal, false);
                        }
                    }
                }
            }

            // Place beep WAV onto SFX track and trim to exact word end
            sfxTrack.overwriteClip(beepItem, secondsToTicksString(tStart));
            for (var sc = sfxTrack.clips.numItems - 1; sc >= 0; sc--) {
                var sClip = sfxTrack.clips[sc];
                if (Math.abs(sClip.start.seconds - tStart) < 0.05) {
                    try {
                        var endT = new Time();
                        endT.seconds = tEnd;
                        sClip.end = endT;
                    } catch (trimErr) {}
                    break;
                }
            }
            beepCount++;
        }

        return ok({ beepCount: beepCount, track: "A" + (sIdx + 1) });
    }

    var MATCHNAME_ALIASES = {
        "AE.ADBE Geometry": ["Transform"],
        "AE.ADBE Geometry2": ["Transform"],
        "AE.ADBE Motion Blur": ["Directional Blur", "Directional Blur (Legacy)"],
        "AE.ADBE Gaussian Blur 2": ["Gaussian Blur", "Gaussian Blur (Legacy)"],
        "AE.ADBE Brightness & Contrast 2": ["Brightness & Contrast"],
        "AE.ADBE Lumetri": ["Lumetri Color"],
        "AE.ADBE Noise": ["Noise", "Noise (Legacy)"],
        "AE.ADBE Magnify": ["Magnify", "Magnify (Legacy)"],
        "AE.ADBE Alpha Glow": ["Alpha Glow"],
        "PR.ADBE Alpha Glow": ["Alpha Glow"],
        "AE.ADBE LightingEffect": ["Lighting Effects"],
        "PR.ADBE Color Balance": ["Color Balance (RGB)"]
    };

    function resolveQeVideoEffect(displayName, matchName) {
        var candidates = [];
        if (displayName) {
            candidates.push(displayName);
            var stripped = String(displayName).replace(/\s*\((Legacy|Obsolete)\)\s*/gi, "");
            if (stripped !== displayName) {
                candidates.push(stripped);
            }
        }
        var aliases = MATCHNAME_ALIASES[matchName];
        if (aliases) {
            for (var a = 0; a < aliases.length; a++) {
                candidates.push(aliases[a]);
            }
        }
        for (var i = 0; i < candidates.length; i++) {
            try {
                var eff = qe.project.getVideoEffectByName(candidates[i]);
                if (eff) {
                    return eff;
                }
            } catch (e) {}
        }
        return null;
    }

    function findQeVideoClip(qeSeq, trackIndex, clipStartSec) {
        try {
            var qeTr = qeSeq.getVideoTrackAt(trackIndex);
            if (!qeTr) {
                return null;
            }
            for (var i = 0; i < qeTr.numItems; i++) {
                var qItem = qeTr.getItemAt(i);
                if (qItem && qItem.start && Math.abs(qItem.start.secs - clipStartSec) < 0.06) {
                    return qItem;
                }
            }
        } catch (e) {}
        return null;
    }

    function applyThirdPartyFallbackAtTime(seq, clip, matchName, displayName, tAnchor) {
        var settings = seq.getSettings();
        var seqW = settings.videoFrameWidth || 1920;
        var seqH = settings.videoFrameHeight || 1080;
        var fps = getSequenceFps(seq);
        var frameDur = 1.0 / fps;
        var motion = findComponent(clip, "Motion");
        var opacity = findComponent(clip, "Opacity");
        var scaleProp = findProperty(motion, "Scale");
        var posProp = findProperty(motion, "Position");
        var rotProp = findProperty(motion, "Rotation");
        var opProp = findProperty(opacity, "Opacity");

        var mn = String(matchName || "").toLowerCase();
        var dn = String(displayName || "").toLowerCase();
        if (mn.indexOf("shake") >= 0 || dn.indexOf("shake") >= 0) {
            var dx = 22.0 / seqW;
            var dy = 20.0 / seqH;
            var durF = 14;
            setKeySafe(posProp, tAnchor, [0.5, 0.5], false);
            setKeySafe(rotProp, tAnchor, 0, false);
            for (var f = 1; f < durF; f++) {
                var dec = 1.0 - (f / durF);
                var sx = (f % 2 === 0) ? 1 : -1;
                var sy = (f % 3 === 0) ? 1 : -1;
                setKeySafe(posProp, tAnchor + f * frameDur, [0.5 + sx * dx * dec, 0.5 + sy * dy * dec], false);
                setKeySafe(rotProp, tAnchor + f * frameDur, sx * 2.4 * dec, false);
            }
            setKeySafe(posProp, tAnchor + durF * frameDur, [0.5, 0.5], true);
            setKeySafe(rotProp, tAnchor + durF * frameDur, 0, true);
            return "Native Transform Shake";
        }
        if (mn.indexOf("flicker") >= 0 || mn.indexOf("glow") >= 0 || dn.indexOf("flicker") >= 0 || dn.indexOf("glow") >= 0) {
            setKeySafe(opProp, tAnchor, 100, false);
            setKeySafe(opProp, tAnchor + frameDur, 28, false);
            setKeySafe(opProp, tAnchor + 3 * frameDur, 100, false);
            setKeySafe(opProp, tAnchor + 5 * frameDur, 55, false);
            setKeySafe(opProp, tAnchor + 8 * frameDur, 100, true);
            return "Native Opacity Flash";
        }
        if (mn.indexOf("blur") >= 0 || mn.indexOf("chromatic") >= 0 || dn.indexOf("blur") >= 0) {
            setKeySafe(scaleProp, tAnchor, 100, true);
            setKeySafe(scaleProp, tAnchor + 3 * frameDur, 118, true);
            setKeySafe(scaleProp, tAnchor + 10 * frameDur, 100, true);
            return "Native Zoom Pulse";
        }
        if (mn.indexOf("twixtor") >= 0 || dn.indexOf("twixtor") >= 0) {
            var tr = findComponent(clip, "Time Remapping");
            var sp = findProperty(tr, "Speed");
            if (sp) {
                setKeySafe(sp, tAnchor, 100, true);
                setKeySafe(sp, tAnchor + 4 * frameDur, 35, true);
                setKeySafe(sp, tAnchor + 18 * frameDur, 100, true);
                return "Native Time Remap";
            }
            setKeySafe(scaleProp, tAnchor, 100, true);
            setKeySafe(scaleProp, tAnchor + 6 * frameDur, 112, true);
            setKeySafe(scaleProp, tAnchor + 18 * frameDur, 100, true);
            return "Native Slow Zoom";
        }
        return "";
    }

    function applyParsedPrfpset(presetPayloadJson, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var preset = JSON.parse(presetPayloadJson || "{}");
        var opts = JSON.parse(optionsJson || "{}");
        var anchorMode = String(opts.anchorMode || "auto");
        var allowFallback = opts.sapphireFallback !== false;

        var targets = getTargetVideoClips(seq, true);
        if (targets.length === 0) {
            return fail("No video clip selected or under Playhead for preset.");
        }

        app.enableQE();
        var qeSeq = qe.project.getActiveSequence();
        var appliedClips = 0;
        var effectsAdded = 0;
        var keyframesInjected = 0;
        var fallbacksUsed = [];
        var missingEffects = [];

        var comps = preset.components || [];
        var playheadSec = 0;
        try {
            playheadSec = seq.getPlayerPosition().seconds;
        } catch (e) {}

        for (var t = 0; t < targets.length; t++) {
            var clip = targets[t].clip;
            var trackIndex = targets[t].trackIndex;
            var clipDur = Math.max(0.1, clip.end.seconds - clip.start.seconds);
            var tPlayhead = getClipMediaTimeAtPlayhead(seq, clip).mediaTime;
            var qeClip = qeSeq ? findQeVideoClip(qeSeq, trackIndex, clip.start.seconds) : null;

            for (var c = 0; c < comps.length; c++) {
                var compDef = comps[c];
                if (compDef.mediaKind === "audio") {
                    continue;
                }

                var tAnchor = clip.inPoint.seconds;
                var useOutAnchor = false;
                if (anchorMode === "playhead") {
                    tAnchor = tPlayhead;
                } else if (anchorMode === "clip_end") {
                    tAnchor = clip.outPoint.seconds;
                    useOutAnchor = true;
                } else if (anchorMode === "clip_start") {
                    tAnchor = clip.inPoint.seconds;
                } else {
                    // auto: OUT presets anchor to clip end; short impact/shake presets anchor at playhead if inside clip
                    if (compDef.anchorType === "out") {
                        tAnchor = clip.outPoint.seconds;
                        useOutAnchor = true;
                    } else if (playheadSec >= clip.start.seconds && playheadSec <= clip.end.seconds && clipDur > 3.0) {
                        tAnchor = tPlayhead;
                    } else {
                        tAnchor = clip.inPoint.seconds;
                    }
                }

                var targetComp = null;
                if (compDef.matchName === "AE.ADBE Motion") {
                    targetComp = findComponent(clip, "Motion");
                } else if (compDef.matchName === "AE.ADBE Opacity") {
                    targetComp = findComponent(clip, "Opacity");
                } else if (qeClip && qeClip.addVideoEffect) {
                    var qeEff = resolveQeVideoEffect(compDef.displayName, compDef.matchName);
                    if (qeEff) {
                        var beforeNum = clip.components.numItems;
                        qeClip.addVideoEffect(qeEff);
                        if (clip.components.numItems > beforeNum) {
                            targetComp = clip.components[clip.components.numItems - 1];
                            effectsAdded++;
                        } else {
                            targetComp = findComponent(clip, compDef.displayName);
                        }
                    } else if (allowFallback) {
                        var fbName = applyThirdPartyFallbackAtTime(seq, clip, compDef.matchName, compDef.displayName, tAnchor);
                        if (fbName) {
                            fallbacksUsed.push(compDef.displayName + " -> " + fbName);
                        } else {
                            missingEffects.push(compDef.displayName);
                        }
                        continue;
                    } else {
                        missingEffects.push(compDef.displayName);
                        continue;
                    }
                }

                if (!targetComp) {
                    continue;
                }

                var prms = compDef.params || [];
                for (var p = 0; p < prms.length; p++) {
                    var pDef = prms[p];
                    var prop = findProperty(targetComp, pDef.name);
                    if (!prop) {
                        continue;
                    }
                    var kfs = pDef.keyframes || [];
                    if (kfs.length > 0) {
                        for (var k = 0; k < kfs.length; k++) {
                            var kf = kfs[k];
                            var relT = useOutAnchor ? parseFloat(kf.time_from_out || 0) : parseFloat(kf.time_from_in || 0);
                            var absMediaT = Math.max(0, tAnchor + relT);
                            setKeySafe(prop, absMediaT, kf.value, kf.interp === 5);
                            keyframesInjected++;
                        }
                    } else if (pDef.default_value !== null && pDef.default_value !== undefined && prop.setValue) {
                        try {
                            prop.setValue(pDef.default_value, true);
                        } catch (svErr) {}
                    }
                }
            }
            appliedClips++;
        }

        return ok({
            presetName: preset.name || "Preset",
            appliedClips: appliedClips,
            effectsAdded: effectsAdded,
            keyframesInjected: keyframesInjected,
            fallbacksUsed: fallbacksUsed,
            missingEffects: missingEffects
        });
    }

    function applyPrfpsetAtTimes(presetPayloadJson, timesJson, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var times = JSON.parse(timesJson || "[]");
        var opts = JSON.parse(optionsJson || "{}");
        opts.anchorMode = "playhead";
        var optsStr = JSON.stringify(opts);

        var appliedTimes = 0;
        for (var i = 0; i < times.length; i++) {
            seq.setPlayerPosition(secondsToTicksString(times[i]));
            var res = JSON.parse(applyParsedPrfpset(presetPayloadJson, optsStr));
            if (res.ok) {
                appliedTimes++;
            }
        }
        return ok({ appliedTimes: appliedTimes });
    }

    function placeMusicOnTimeline(filePath, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var opts = JSON.parse(optionsJson || "{}");
        var aIdx = parseInt(opts.audioTrackIndex !== undefined ? opts.audioTrackIndex : 1, 10);
        if (aIdx < 0 || aIdx >= seq.audioTracks.numTracks) {
            return fail("Target audio track index out of range: A" + (aIdx + 1));
        }

        var item = importOrFindProjectItem(filePath, "QoreX_Music");
        if (!item) {
            return fail("Could not import music file: " + filePath);
        }

        var startMode = String(opts.startMode || "playhead");
        var insertSec = 0;
        if (startMode !== "timeline_start") {
            try {
                insertSec = Math.max(0, seq.getPlayerPosition().seconds);
            } catch (pErr) {
                insertSec = 0;
            }
        }

        var track = seq.audioTracks[aIdx];
        if ((opts.musicInSec !== undefined || opts.musicOutSec !== undefined) && item.setInPoint && item.setOutPoint) {
            var mIn = Math.max(0, parseFloat(opts.musicInSec || 0));
            var mOut = parseFloat(opts.musicOutSec || (mIn + 60));
            if (mOut > mIn) {
                try {
                    item.setInPoint(secondsToTicksString(mIn), 4);
                    item.setOutPoint(secondsToTicksString(mOut), 4);
                } catch (trimMErr) {}
            }
        }
        track.overwriteClip(item, secondsToTicksString(insertSec));
        if ((opts.musicInSec !== undefined || opts.musicOutSec !== undefined) && item.clearInPoint && item.clearOutPoint) {
            try {
                item.clearInPoint(4);
                item.clearOutPoint(4);
            } catch (clrMErr) {}
        }

        var insertedClip = null;
        for (var c = track.clips.numItems - 1; c >= 0; c--) {
            var cl = track.clips[c];
            if (Math.abs(cl.start.seconds - insertSec) < 0.08) {
                insertedClip = cl;
                break;
            }
        }

        var clipDur = 0;
        var duckRegions = 0;
        var gainDb = parseFloat(opts.gainDb !== undefined ? opts.gainDb : -14);
        var fadeInSec = Math.max(0, parseFloat(opts.fadeInSec !== undefined ? opts.fadeInSec : 1.0));
        var fadeOutSec = Math.max(0, parseFloat(opts.fadeOutSec !== undefined ? opts.fadeOutSec : 2.0));
        var duckUnderSpeech = opts.duckUnderSpeech !== false;
        var duckDropDb = Math.abs(parseFloat(opts.duckDropDb !== undefined ? opts.duckDropDb : 8));
        var speechIdx = parseInt(opts.speechTrackIndex !== undefined ? opts.speechTrackIndex : 0, 10);

        if (insertedClip) {
            clipDur = Math.max(0.2, insertedClip.end.seconds - insertedClip.start.seconds);
            var inSec = insertedClip.inPoint ? insertedClip.inPoint.seconds : 0;
            var volComp = findComponent(insertedClip, "Volume");
            var levelProp = findProperty(volComp, "Level");

            if (levelProp) {
                var baseLvl = dbToPremiereLevel(gainDb);
                var silentLvl = dbToPremiereLevel(-55);
                var duckLvl = dbToPremiereLevel(Math.max(-45, gainDb - duckDropDb));
                var hasFades = fadeInSec > 0.05 || fadeOutSec > 0.05;

                // Gather & merge overlapping speech clips before ducking so music stays smooth
                var intervals = [];
                if (duckUnderSpeech && speechIdx >= 0 && speechIdx < seq.audioTracks.numTracks && speechIdx !== aIdx) {
                    var spTrack = seq.audioTracks[speechIdx];
                    var rawInts = [];
                    var clipEndSeq = insertedClip.start.seconds + clipDur;
                    for (var sc = 0; sc < spTrack.clips.numItems; sc++) {
                        var spClip = spTrack.clips[sc];
                        if (spClip.end.seconds > insertedClip.start.seconds && spClip.start.seconds < clipEndSeq) {
                            rawInts.push({
                                s: Math.max(0, spClip.start.seconds - insertedClip.start.seconds),
                                e: Math.min(clipDur, spClip.end.seconds - insertedClip.start.seconds)
                            });
                        }
                    }
                    rawInts.sort(function (x, y) { return x.s - y.s; });
                    for (var ri = 0; ri < rawInts.length; ri++) {
                        var cur = rawInts[ri];
                        if (intervals.length > 0 && cur.s - intervals[intervals.length - 1].e <= 1.0) {
                            if (cur.e > intervals[intervals.length - 1].e) {
                                intervals[intervals.length - 1].e = cur.e;
                            }
                        } else {
                            intervals.push({ s: cur.s, e: cur.e });
                        }
                    }
                }

                if (!hasFades && intervals.length === 0) {
                    try {
                        if (levelProp.isTimeVarying && levelProp.isTimeVarying()) {
                            levelProp.setTimeVarying(false);
                        }
                        levelProp.setValue(baseLvl, true);
                    } catch (lvlErr) {}
                } else {
                    var safeFadeIn = Math.min(fadeInSec, clipDur * 0.35);
                    var safeFadeOut = Math.min(fadeOutSec, clipDur * 0.35);
                    var bodyStart = safeFadeIn;
                    var bodyEnd = clipDur - safeFadeOut;

                    if (safeFadeIn > 0.05) {
                        setKeySafe(levelProp, inSec, silentLvl, true);
                        setKeySafe(levelProp, inSec + safeFadeIn, baseLvl, true);
                    } else {
                        setKeySafe(levelProp, inSec, baseLvl, true);
                    }

                    for (var di = 0; di < intervals.length; di++) {
                        var seg = intervals[di];
                        var tPre = Math.max(bodyStart + 0.05, seg.s - 0.15);
                        var tDown = Math.max(tPre + 0.08, seg.s + 0.05);
                        var tHold = Math.min(bodyEnd - 0.15, seg.e - 0.05);
                        var tUp = Math.min(bodyEnd - 0.02, seg.e + 0.25);
                        if (tDown < tHold) {
                            setKeySafe(levelProp, inSec + tPre, baseLvl, true);
                            setKeySafe(levelProp, inSec + tDown, duckLvl, true);
                            setKeySafe(levelProp, inSec + tHold, duckLvl, true);
                            setKeySafe(levelProp, inSec + tUp, baseLvl, true);
                            duckRegions++;
                        }
                    }

                    if (safeFadeOut > 0.05) {
                        setKeySafe(levelProp, inSec + bodyEnd, baseLvl, true);
                        setKeySafe(levelProp, inSec + clipDur, silentLvl, true);
                    }
                }
            }
        }

        return ok({
            placed: true,
            track: "A" + (aIdx + 1),
            insertSec: insertSec,
            duration: clipDur,
            duckRegions: duckRegions
        });
    }

    function applyFxBatchAtTimes(fxEventsJson, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var events = JSON.parse(fxEventsJson || "[]");
        var opts = JSON.parse(optionsJson || "{}");
        var mogrtPath = String(opts.mogrtPath || "");
        var mogrtTrack = parseInt(opts.mogrtTrack !== undefined ? opts.mogrtTrack : 1, 10);
        var sfxPath = String(opts.sfxPath || "");
        var sfxTrack = parseInt(opts.sfxTrack !== undefined ? opts.sfxTrack : 2, 10);
        var autoPrfpset = opts.autoPrfpset || null;

        var fxApplied = 0;
        var mogrtPlaced = 0;
        var sfxPlaced = 0;
        var markers = [];

        for (var i = 0; i < events.length; i++) {
            var ev = events[i];
            var t = Math.max(0, parseFloat(ev.time || 0));
            seq.setPlayerPosition(secondsToTicksString(t));

            if (autoPrfpset) {
                var pRes = JSON.parse(applyParsedPrfpset(JSON.stringify(autoPrfpset), JSON.stringify({ anchorMode: "playhead", sapphireFallback: true })));
                if (pRes.ok) { fxApplied++; }
            } else {
                var fxType = String(ev.fx_type || opts.defaultFx || "zoom_punch");
                var fRes = JSON.parse(applyFiveMFx(fxType, "{}"));
                if (fRes.ok) { fxApplied++; }
            }

            if (mogrtPath && ev.callout_text) {
                var mRes = JSON.parse(importMogrtAtPlayhead(mogrtPath, mogrtTrack, 1.5, JSON.stringify({ text: ev.callout_text })));
                if (mRes.ok) { mogrtPlaced++; }
            }
            if (sfxPath) {
                var sRes = JSON.parse(insertSfxAtPlayhead(sfxPath, sfxTrack, -2, true, -10, 0));
                if (sRes.ok) { sfxPlaced++; }
            }

            markers.push({
                time: t,
                name: "[QX-Meme] " + (ev.callout_text || ev.label || "Hype"),
                comments: ev.full_text || "",
                colorIndex: 4
            });
        }
        if (markers.length > 0) {
            placeMarkers(JSON.stringify(markers), "[QX-Meme]");
        }

        return ok({
            fxApplied: fxApplied,
            mogrtPlaced: mogrtPlaced,
            sfxPlaced: sfxPlaced,
            markerCount: markers.length
        });
    }

    function buildBeatSyncMontage(planJson, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var plan = JSON.parse(planJson || "{}");
        var opts = JSON.parse(optionsJson || "{}");
        var clips = plan.clips || [];
        if (clips.length === 0) {
            return fail("No montage clips in Beat-Sync plan.");
        }

        var targetSeq = cloneAndClearSequence(ctx.seq, ctx.seq.name + " [Beat-Sync Montage]");
        if (!targetSeq) {
            return fail("Unable to clone sequence for Beat-Sync Montage.");
        }

        var builtCount = 0;
        var markers = [];
        for (var i = 0; i < clips.length; i++) {
            var c = clips[i];
            if (!insertTrimmedVideoClip(targetSeq, c.media_path, "QoreX_Montage", parseFloat(c.media_in || 0), parseFloat(c.media_out || 3), parseFloat(c.seq_start || 0))) {
                continue;
            }
            builtCount++;
            markers.push({
                time: parseFloat(c.impact_seq_time || c.seq_start || 0),
                name: "[QX-BeatSync] #" + (i + 1) + " " + (c.label || "Kill"),
                comments: "BPM " + (plan.bpm || 120),
                colorIndex: 1
            });
        }
        if (markers.length > 0) {
            placeMarkers(JSON.stringify(markers), "[QX-BeatSync]");
        }

        var musicPlaced = false;
        var musicPath = String(plan.music_path || opts.musicPath || "");
        if (musicPath) {
            var mIn = parseFloat(plan.music_in_sec || 0);
            var totalDur = Math.max(2.0, parseFloat(plan.total_duration_sec || 30.0));
            var mRes = JSON.parse(placeMusicOnTimeline(
                musicPath,
                JSON.stringify({
                    audioTrackIndex: opts.musicTrackIndex !== undefined ? opts.musicTrackIndex : 1,
                    startMode: "timeline_start",
                    musicInSec: mIn,
                    musicOutSec: mIn + totalDur,
                    gainDb: opts.gainDb !== undefined ? opts.gainDb : -6,
                    fadeInSec: 0.5,
                    fadeOutSec: 2.0,
                    duckUnderSpeech: Boolean(opts.duckUnderSpeech)
                })
            ));
            musicPlaced = Boolean(mRes.ok);
        }

        var fxApplied = 0;
        var autoFx = String(opts.autoFx || "zoom_punch");
        var autoPrfpset = opts.autoPrfpset || null;
        var triggers = plan.fx_trigger_times || [];
        for (var tx = 0; tx < triggers.length; tx++) {
            targetSeq.setPlayerPosition(secondsToTicksString(parseFloat(triggers[tx] || 0)));
            if (autoPrfpset) {
                var pOut = JSON.parse(applyParsedPrfpset(JSON.stringify(autoPrfpset), JSON.stringify({ anchorMode: "playhead", sapphireFallback: true })));
                if (pOut.ok) { fxApplied++; }
            } else if (autoFx) {
                var fOut = JSON.parse(applyFiveMFx(autoFx, "{}"));
                if (fOut.ok) { fxApplied++; }
            }
        }

        return ok({
            sequenceName: targetSeq.name,
            builtCount: builtCount,
            fxApplied: fxApplied,
            musicPlaced: musicPlaced,
            totalDuration: plan.total_duration_sec || 0
        });
    }

    function applyReframeKeyframes(keyframesJson, optionsJson) {
        var ctx = getActiveSeqOrFail();
        if (ctx.err) {
            return fail(ctx.err);
        }
        var seq = ctx.seq;
        var kfs = JSON.parse(keyframesJson || "[]");
        var opts = JSON.parse(optionsJson || "{}");
        var autoSeqVertical = Boolean(opts.autoConfigureVertical);
        var targetScale = parseFloat(opts.targetScalePct || 178);
        var panWeight = parseFloat(opts.panWeight !== undefined ? opts.panWeight : 0.48);

        if (autoSeqVertical) {
            try {
                applySafeSequenceSettings(
                    seq,
                    1080,
                    1920,
                    parseFloat(opts.fps || 60),
                    parseInt(opts.audioSampleRate || 48000, 10),
                    false
                );
            } catch (sqErr) {}
        }

        var targets = getTargetVideoClips(seq, true);
        if (targets.length === 0) {
            for (var vt = 0; vt < seq.videoTracks.numTracks; vt++) {
                var tr = seq.videoTracks[vt];
                if (tr.isLocked && tr.isLocked()) { continue; }
                for (var vc = 0; vc < tr.clips.numItems; vc++) {
                    targets.push({ clip: tr.clips[vc], trackIndex: vt, track: tr });
                }
                if (targets.length > 0) { break; }
            }
        }
        if (targets.length === 0) {
            return fail("No video clip found on timeline for 9:16 Reframe.");
        }

        var appliedClips = 0;
        var keyframesPlaced = 0;
        for (var i = 0; i < targets.length; i++) {
            var clip = targets[i].clip;
            var motion = findComponent(clip, "Motion");
            var scaleProp = findProperty(motion, "Scale");
            var posProp = findProperty(motion, "Position");
            if (scaleProp && scaleProp.setValue) {
                try { scaleProp.setValue(targetScale, true); } catch (scE) {}
            }
            if (posProp) {
                var clipIn = clip.inPoint ? clip.inPoint.seconds : 0;
                var clipOut = clip.outPoint ? clip.outPoint.seconds : (clipIn + (clip.end.seconds - clip.start.seconds));
                if (kfs.length > 0) {
                    var stepStride = kfs.length > 180 ? Math.ceil(kfs.length / 180) : 1;
                    for (var k = 0; k < kfs.length; k += stepStride) {
                        var kf = kfs[k];
                        var kt = parseFloat(kf.time || 0);
                        if (kt < clipIn - 0.1 || kt > clipOut + 0.1) { continue; }
                        var xNorm = parseFloat(kf.x_norm !== undefined ? kf.x_norm : 0.5);
                        var posX = Math.max(0.22, Math.min(0.78, 0.5 + (0.5 - xNorm) * panWeight));
                        setKeySafe(posProp, Math.max(clipIn, Math.min(clipOut, kt)), [posX, 0.5], true);
                        keyframesPlaced++;
                    }
                } else if (posProp.setValue) {
                    try { posProp.setValue([0.5, 0.5], true); } catch (pE) {}
                }
                appliedClips++;
            }
        }
        return ok({
            sequenceName: seq.name,
            appliedClips: appliedClips,
            keyframesPlaced: keyframesPlaced,
            targetScale: targetScale,
            vertical: autoSeqVertical
        });
    }

    return {
        getSequenceContext: getSequenceContext,
        preflightCheck: preflightCheck,
        seekPlayhead: seekPlayhead,
        placeMarkers: placeMarkers,
        clearMarkersByPrefix: clearMarkersByPrefix,
        applyAutoCutRipple: applyAutoCutRipple,
        applyFiveMFx: applyFiveMFx,
        importMogrtAtPlayhead: importMogrtAtPlayhead,
        importSrtCaptions: importSrtCaptions,
        listAvailableTextMogrts: listAvailableTextMogrts,
        getAudioClipsForSubtitles: getAudioClipsForSubtitles,
        createPopupCaptionMogrts: createPopupCaptionMogrts,
        insertSfxAtPlayhead: insertSfxAtPlayhead,
        configureSequence2K: configureSequence2K,
        repairActiveSequence: repairActiveSequence,
        repairAudioClockOnly: repairAudioClockOnly,
        restoreSequenceSettings: restoreSequenceSettings,
        getDiagnostics: getDiagnostics,
        previewSequenceRepair: previewSequenceRepair,
        applyReframeKeyframes: applyReframeKeyframes,
        capturePlayheadFrame: capturePlayheadFrame,
        getVideoClipsForTracks: getVideoClipsForTracks,
        buildKillHighlightTimeline: buildKillHighlightTimeline,
        applyFastForwardTravel: applyFastForwardTravel,
        getSelectedClipsInfo: getSelectedClipsInfo,
        applyFastCutFitDuration: applyFastCutFitDuration,
        applyFastCutPerClip: applyFastCutPerClip,
        restoreFastCutSpeeds: restoreFastCutSpeeds,
        attachProxyToMedia: attachProxyToMedia,
        applyCensorBeeps: applyCensorBeeps,
        applyParsedPrfpset: applyParsedPrfpset,
        applyPrfpsetAtTimes: applyPrfpsetAtTimes,
        placeMusicOnTimeline: placeMusicOnTimeline,
        applyFxBatchAtTimes: applyFxBatchAtTimes,
        buildBeatSyncMontage: buildBeatSyncMontage
    };
}());

$._FIVEM = $._QOREX;
