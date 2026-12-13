/* Node.js verification for ES3 ExtendScript host, manifest, presets, and HTML/JS DOM wiring */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");

function assertStrictEs3(filePath, source) {
    // Strip comments and string literals before scanning for forbidden ES6+ keywords
    const stripped = source
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/\/\/.*$/gm, " ")
        .replace(/"(?:\\.|[^"\\])*"/g, '""')
        .replace(/'(?:\\.|[^'\\])*'/g, "''");

    const forbidden = [
        { name: "const", rx: /\bconst\b/ },
        { name: "let", rx: /\blet\b/ },
        { name: "arrow function", rx: /=>/ },
        { name: "template literal", rx: /`/ },
        { name: "class keyword", rx: /\bclass\b/ }
    ];
    for (const rule of forbidden) {
        assert.strictEqual(
            rule.rx.test(stripped),
            false,
            `${path.basename(filePath)} contains forbidden ES6+ syntax (${rule.name})`
        );
    }
}

function buildMockPremiereEnv() {
    const createdMarkers = [];
    const removedClips = [];
    const addedKeys = [];
    let currentPosSec = 10.0;

    function makeProp(name) {
        let tv = false;
        let val = 100;
        return {
            displayName: name,
            isTimeVarying: () => tv,
            setTimeVarying: (v) => { tv = v; },
            addKey: (t) => { addedKeys.push({ prop: name, t }); },
            setValueAtKey: (t, v) => { addedKeys.push({ prop: name, t, v }); val = v; },
            setInterpolationTypeAtKey: () => {},
            setValue: (v) => { val = v; },
            getValue: () => val
        };
    }

    function makeClip(name, start, end, inPt, mediaPath, selected) {
        const comps = [
            { displayName: "Motion", matchName: "Motion", properties: { numItems: 3, 0: makeProp("Position"), 1: makeProp("Scale"), 2: makeProp("Rotation") } },
            { displayName: "Opacity", matchName: "Opacity", properties: { numItems: 1, 0: makeProp("Opacity") } },
            { displayName: "Time Remapping", matchName: "Time Remapping", properties: { numItems: 1, 0: makeProp("Speed") } },
            { displayName: "Volume", matchName: "Volume", properties: { numItems: 1, 0: makeProp("Level") } }
        ];
        const resultObj = {
            name,
            start: { seconds: start, ticks: String(Math.round(start * 254016000000)) },
            end: { seconds: end, ticks: String(Math.round(end * 254016000000)) },
            inPoint: { seconds: inPt },
            outPoint: { seconds: inPt + (end - start) },
            isSelected: () => Boolean(selected),
            projectItem: { getMediaPath: () => mediaPath },
            remove: (ripple, align) => { removedClips.push({ name, start, end, ripple, align }); },
            getMGTComponent: () => ({ properties: { numItems: 1, 0: makeProp("Source Text") } }),
            components: Object.defineProperty(comps, "numItems", {
                get: () => comps.length,
                enumerable: true
            })
        };
        resultObj.components._push = (c) => comps.push(c);
        return resultObj;
    }

    const v1Clips = [
        makeClip("fivem_vod.mp4", 0, 120, 0, "C:\\clips\\fivem_vod.mp4", true)
    ];
    const a1Clips = [
        makeClip("fivem_vod_audio", 0, 120, 0, "C:\\clips\\fivem_vod.mp4", false)
    ];
    const sfxTrackClips = [];

    let lastSetSettingsPayload = null;
    let currentSettings = {
        videoFrameWidth: 1920,
        videoFrameHeight: 1080,
        videoFrameRate: { seconds: 1 / 60, ticks: "4233600000" },
        videoPixelAspectRatio: "1.0",
        audioSampleRate: { seconds: 1 / 48000, ticks: "5292000" }
    };

    const mockSeq = {
        name: "FiveM_Montage_Test",
        sequenceID: "seq-123",
        end: String(120 * 254016000000),
        getSettings: () => currentSettings,
        setSettings: (next) => {
            lastSetSettingsPayload = next;
            currentSettings = next;
        },
        getPlayerPosition: () => ({
            seconds: currentPosSec,
            ticks: String(Math.round(currentPosSec * 254016000000))
        }),
        setPlayerPosition: (ticksStr) => {
            currentPosSec = Number(ticksStr) / 254016000000;
        },
        markers: {
            numMarkers: 0,
            createMarker: (t) => {
                const m = { time: t, name: "", comments: "", end: t, colorIndex: 0, setColorByIndex: (i) => { m.colorIndex = i; } };
                createdMarkers.push(m);
                mockSeq.markers.numMarkers = createdMarkers.length;
                return m;
            },
            getFirstMarker: () => createdMarkers[0] || null,
            getNextMarker: (cur) => {
                const idx = createdMarkers.indexOf(cur);
                return idx >= 0 ? (createdMarkers[idx + 1] || null) : null;
            },
            deleteMarker: (m) => {
                const idx = createdMarkers.indexOf(m);
                if (idx >= 0) { createdMarkers.splice(idx, 1); }
                mockSeq.markers.numMarkers = createdMarkers.length;
            }
        },
        videoTracks: {
            numTracks: 2,
            0: { name: "V1", isLocked: () => false, transitions: { numItems: 0 }, clips: Object.assign(v1Clips, { numItems: v1Clips.length }) },
            1: { name: "V2", isLocked: () => false, transitions: { numItems: 0 }, clips: { numItems: 0 } }
        },
        audioTracks: {
            numTracks: 3,
            0: { name: "A1", isLocked: () => false, clips: Object.assign(a1Clips, { numItems: a1Clips.length }), overwriteClip: () => {} },
            1: (function () {
                const a2Clips = [];
                return {
                    name: "A2",
                    isLocked: () => false,
                    clips: Object.defineProperty(a2Clips, "numItems", { get: () => a2Clips.length, enumerable: true }),
                    overwriteClip: (item, ticks) => {
                        const t0 = Number(ticks || 0) / 254016000000;
                        a2Clips.push(makeClip(item.name, t0, t0 + 45.0, 0, item.getMediaPath(), false));
                    }
                };
            }()),
            2: {
                name: "A3",
                isLocked: () => false,
                clips: Object.assign(sfxTrackClips, { numItems: 0 }),
                overwriteClip: (item) => {
                    const inserted = makeClip(item.name, currentPosSec, currentPosSec + 1.2, 0, "C:\\sfx\\boom.wav", false);
                    sfxTrackClips.push(inserted);
                    mockSeq.audioTracks[2].clips.numItems = sfxTrackClips.length;
                }
            }
        },
        importMGT: (mogrtPath, ticks) => makeClip("PopupCaption", Number(ticks) / 254016000000, Number(ticks) / 254016000000 + 1, 0, mogrtPath, false),
        createCaptionTrack: () => {}
    };

    const binChildren = [];
    const rootBin = {
        children: Object.assign(binChildren, { numItems: 0 }),
        createBin: (name) => {
            const sub = { type: "BIN", name, children: Object.assign([], { numItems: 0 }) };
            binChildren.push(sub);
            rootBin.children.numItems = binChildren.length;
            return sub;
        }
    };

    const insertedClips = [];
    const seqList = [mockSeq];
    mockSeq.videoTracks[0].insertClip = (item, ticks) => {
        insertedClips.push({ name: item.name, ticks });
    };
    mockSeq.clone = () => {
        const clonedVClips = [];
        const clonedA2Clips = [];
        const cloned = Object.assign({}, mockSeq, {
            sequenceID: "seq-cloned-" + (seqList.length + 1),
            name: mockSeq.name + " Copy",
            videoTracks: {
                numTracks: 1,
                0: {
                    name: "V1",
                    isLocked: () => false,
                    transitions: { numItems: 0 },
                    clips: Object.defineProperty(clonedVClips, "numItems", {
                        get: () => clonedVClips.length,
                        enumerable: true
                    }),
                    insertClip: (item, ticks) => {
                        const startS = Number(ticks) / 254016000000;
                        const c = makeClip(item.name, startS, startS + 4.0, 0, item.getMediaPath(), true);
                        clonedVClips.push(c);
                        insertedClips.push({ name: item.name, ticks });
                    }
                }
            },
            audioTracks: {
                numTracks: 3,
                0: { name: "A1", isLocked: () => false, clips: Object.assign([], { numItems: 0 }), overwriteClip: () => {} },
                1: {
                    name: "A2",
                    isLocked: () => false,
                    clips: Object.defineProperty(clonedA2Clips, "numItems", { get: () => clonedA2Clips.length, enumerable: true }),
                    overwriteClip: (item, ticks) => {
                        const t0 = Number(ticks || 0) / 254016000000;
                        clonedA2Clips.push(makeClip(item.name, t0, t0 + 30.0, 0, item.getMediaPath(), false));
                    }
                },
                2: { name: "A3", isLocked: () => false, clips: Object.assign([], { numItems: 0 }), overwriteClip: () => {} }
            }
        });
        seqList.push(cloned);
        seqList.numSequences = seqList.length;
        return true;
    };

    const Folder = function (p) { this.fsName = String(p || ""); this.exists = true; this.name = path.basename(this.fsName); };
    Folder.userData = { fsName: "C:\\Users\\mock\\AppData\\Roaming" };
    Folder.prototype.getFiles = function () {
        if (this.fsName.indexOf("Motion Graphics Templates") >= 0) {
            return [
                { name: "Bold Web Caption.mogrt", fsName: "C:\\Users\\mock\\AppData\\Roaming\\Adobe\\Common\\Motion Graphics Templates\\Bold Web Caption.mogrt" },
                { name: "Basic Title.mogrt", fsName: "C:\\Users\\mock\\AppData\\Roaming\\Adobe\\Common\\Motion Graphics Templates\\Basic Title.mogrt" }
            ];
        }
        return [];
    };

    const context = {
        $: {},
        Folder: Folder,
        ProjectItemType: { BIN: "BIN", CLIP: "CLIP", FILE: "FILE" },
        Time: function () { this.seconds = 0; this.ticks = "0"; },
        app: {
            enableQE: () => {},
            project: {
                activeSequence: mockSeq,
                sequences: Object.assign(seqList, { numSequences: seqList.length }),
                rootItem: rootBin,
                createNewSequenceFromClips: (name) => {
                    const savedCalls = [];
                    let newSeqSettings = {
                        videoFrameWidth: 1920,
                        videoFrameHeight: 1080,
                        videoFrameRate: { seconds: 1 / 60, ticks: "4233600000" },
                        videoPixelAspectRatio: "1.0",
                        audioSampleRate: { seconds: 1 / 48000, ticks: "5292000" }
                    };
                    const rebuiltVClips = [];
                    const rebuiltA1Clips = [];
                    const rebuiltA2Clips = [];
                    const rebuiltA3Clips = [];
                    const makeTrk = (n, arr, isVid) => ({
                        name: n,
                        isLocked: () => false,
                        transitions: { numItems: 0 },
                        clips: Object.defineProperty(arr, "numItems", { get: () => arr.length, enumerable: true }),
                        insertClip: isVid ? (item, ticks) => {
                            const s0 = Number(ticks || 0) / 254016000000;
                            arr.push(makeClip(item.name, s0, s0 + 5.0, 0, item.getMediaPath(), false));
                        } : undefined,
                        overwriteClip: !isVid ? (item, ticks) => {
                            const s0 = Number(ticks || 0) / 254016000000;
                            arr.push(makeClip(item.name, s0, s0 + 30.0, 0, item.getMediaPath(), false));
                        } : undefined
                    });
                    const freshSeq = Object.assign({}, mockSeq, {
                        name: name || "Fixed_Seq",
                        sequenceID: "seq-fresh-" + (seqList.length + 1),
                        getSettings: () => newSeqSettings,
                        setSettings: (nx) => { savedCalls.push(nx); newSeqSettings = nx; },
                        videoTracks: { numTracks: 1, 0: makeTrk("V1", rebuiltVClips, true) },
                        audioTracks: {
                            numTracks: 3,
                            0: makeTrk("A1", rebuiltA1Clips, false),
                            1: makeTrk("A2", rebuiltA2Clips, false),
                            2: makeTrk("A3", rebuiltA3Clips, false)
                        }
                    });
                    seqList.push(freshSeq);
                    seqList.numSequences = seqList.length;
                    return freshSeq;
                },
                importFiles: (files, _sup, targetBin) => {
                    const item = {
                        name: path.basename(files[0]),
                        getMediaPath: () => files[0],
                        setInPoint: () => {},
                        setOutPoint: () => {},
                        clearInPoint: () => {},
                        clearOutPoint: () => {}
                    };
                    targetBin.children.push(item);
                    targetBin.children.numItems = targetBin.children.length;
                }
            }
        },
        qe: {
            project: {
                getActiveSequence: () => ({
                    CTI: { timecode: "00:00:10:00" },
                    razor: () => {},
                    exportFramePNG: () => true,
                    getVideoTrackAt: () => ({
                        numItems: 1,
                        getItemAt: () => ({
                            start: { secs: 0 },
                            end: { secs: 120 },
                            setSpeed: () => {},
                            addVideoEffect: (eff) => {
                                const activeClips = context.app.project.activeSequence.videoTracks[0].clips;
                                if (eff && eff.name === "Transform" && activeClips[0]) {
                                    activeClips[0].components._push({
                                        displayName: "Transform",
                                        matchName: "AE.ADBE Geometry",
                                        properties: {
                                            numItems: 3,
                                            0: makeProp("Position"),
                                            1: makeProp("Scale Height"),
                                            2: makeProp("Rotation")
                                        }
                                    });
                                }
                            }
                        })
                    })
                }),
                getVideoEffectByName: (name) => (name === "Transform" ? { name: "Transform" } : null)
            }
        }
    };

    return { context, createdMarkers, removedClips, addedKeys, insertedClips, mockSeq };
}

function runHostTests() {
    const json2Src = fs.readFileSync(path.join(ROOT, "host", "json2.jsx"), "utf8");
    const hostSrc = fs.readFileSync(path.join(ROOT, "host", "fivem_host.jsx"), "utf8");

    assertStrictEs3("json2.jsx", json2Src);
    assertStrictEs3("fivem_host.jsx", hostSrc);

    const hostNoInclude = hostSrc.replace(/^\s*#include\s+"json2\.jsx"\s*$/m, "");
    const env = buildMockPremiereEnv();
    vm.createContext(env.context);
    vm.runInContext(json2Src, env.context);
    vm.runInContext(hostNoInclude, env.context);

    const api = env.context.$._QOREX;
    assert(api, "$._QOREX namespace should be defined");
    assert.strictEqual(env.context.$._FIVEM, api, "Legacy alias $._FIVEM should point to $._QOREX");

    // 1. Sequence context
    const ctxRes = JSON.parse(api.getSequenceContext());
    assert.strictEqual(ctxRes.ok, true);
    assert.strictEqual(ctxRes.data.sequenceName, "FiveM_Montage_Test");
    assert.strictEqual(ctxRes.data.fps, 60);

    // 2. Preflight check
    const preOk = JSON.parse(api.preflightCheck(JSON.stringify({ action: "cut", targetAudioTrack: 0 })));
    assert.strictEqual(preOk.ok, true);
    assert.strictEqual(preOk.data.canProceed, true);

    // 3. Seek playhead (tick accuracy)
    const seekRes = JSON.parse(api.seekPlayhead(15.25));
    assert.strictEqual(seekRes.ok, true);
    assert.strictEqual(seekRes.data.ticks, String(Math.round(15.25 * 254016000000)));

    // 4. Markers placement + prefix clearing
    const m1 = JSON.parse(api.placeMarkers(JSON.stringify([{ time: 5, name: "[QX-HL] Kill", colorIndex: 1 }]), "[QX-HL]"));
    assert.strictEqual(m1.data.created, 1);
    const m2 = JSON.parse(api.placeMarkers(JSON.stringify([{ time: 8, name: "[QX-HL] Funny", colorIndex: 4 }]), "[QX-HL]"));
    assert.strictEqual(m2.data.created, 1);
    assert.strictEqual(env.createdMarkers.length, 1);

    // 5. Auto-Cut (markersOnly & ripple)
    const cutMarkers = JSON.parse(api.applyAutoCutRipple(JSON.stringify([{ start: 2, end: 4 }]), JSON.stringify({ markersOnly: true })));
    assert.strictEqual(cutMarkers.ok, true);
    const cutRipple = JSON.parse(api.applyAutoCutRipple(JSON.stringify([{ start: 2, end: 4 }, { start: 10, end: 12 }]), JSON.stringify({ markersOnly: false })));
    assert.strictEqual(cutRipple.ok, true);
    assert.strictEqual(cutRipple.data.cutCount, 2);

    // 6. All 10 FiveM FX & Combo types
    for (const fx of [
        "zoom_punch", "screen_shake", "impact_flash", "crt_glitch", "motion_blur_whip", "speed_ramp",
        "smart_impact_zoom", "combat_impact", "ko_slowmo", "story_tension"
    ]) {
        const fxRes = JSON.parse(api.applyFiveMFx(fx, JSON.stringify({ scale_peak: 130, intensity_px: 20, duration_frames: 10, focus_x: 0.7, focus_y: 0.5 })));
        assert.strictEqual(fxRes.ok, true, `FX ${fx} failed: ${fxRes.error}`);
        assert.strictEqual(fxRes.data.appliedClips, 1);
    }
    assert(env.addedKeys.length > 20, "FX presets should generate Motion/Opacity/Speed keyframes");

    // 7. SRT Captions + Pop-up MOGRT
    const srtRes = JSON.parse(api.importSrtCaptions("C:\\subs\\fivem.srt", true));
    assert.strictEqual(srtRes.ok, true);
    assert.strictEqual(srtRes.data.captionTrackCreated, true);
    const mogrtRes = JSON.parse(api.createPopupCaptionMogrts(JSON.stringify([{ start: 1, end: 2.5, text: "ชุบหน่อย!" }]), "C:\\mogrts\\pop.mogrt", 1));
    assert.strictEqual(mogrtRes.data.placed, 1);

    // 8. SFX Insert + Auto-Ducking
    const sfxRes = JSON.parse(api.insertSfxAtPlayhead("C:\\sfx\\boom.wav", 2, -3, true, -12, 0));
    assert.strictEqual(sfxRes.ok, true);
    assert.strictEqual(sfxRes.data.ducked, true);

    // 9. Sequence 2K 60fps Setup (Active Modify + Clip Scale Fit)
    const seq2kRes = JSON.parse(api.configureSequence2K(JSON.stringify({
        mode: "apply_current",
        width: 2560,
        height: 1440,
        fps: 60,
        audioSampleRate: 48000,
        scaleMode: "fit_1080_to_2k"
    })));
    assert.strictEqual(seq2kRes.ok, true, seq2kRes.error);
    assert.strictEqual(seq2kRes.data.width, 2560);
    assert.strictEqual(seq2kRes.data.height, 1440);
    assert.strictEqual(seq2kRes.data.fps, 60);
    assert(seq2kRes.data.scaledClips >= 1, "Should scale timeline clips to fit 2K");
    assert.strictEqual(seq2kRes.data.scaleApplied, 133.33);
    const seqSetAfter = env.mockSeq.getSettings();
    assert.strictEqual(typeof seqSetAfter.audioSampleRate, "object", "audioSampleRate must remain a Time object");
    assert(Math.abs(seqSetAfter.audioSampleRate.seconds - (1 / 48000)) < 1e-8, "audioSampleRate.seconds must be 1/48000");
    assert.strictEqual(seqSetAfter.audioSampleRate.ticks, "5292000", "audioSampleRate.ticks must match 48000Hz");
    assert.strictEqual(seqSetAfter.videoPixelAspectRatio, "1.0", "videoPixelAspectRatio must be string 1.0");

    // 10. Kill / Symbol Scanner Host APIs
    const capRes = JSON.parse(api.capturePlayheadFrame("C:\\tmp\\frame.png"));
    assert.strictEqual(capRes.ok, true);
    assert.strictEqual(capRes.data.fallbackMediaPath, "C:\\clips\\fivem_vod.mp4");

    const trackClipsRes = JSON.parse(api.getVideoClipsForTracks(JSON.stringify([0, 1])));
    assert.strictEqual(trackClipsRes.ok, true);
    assert.strictEqual(trackClipsRes.data.clips.length, 1);

    const buildNewRes = JSON.parse(api.buildKillHighlightTimeline(
        JSON.stringify([{
            seq_start: 10,
            seq_end: 14,
            media_in: 10,
            media_out: 14,
            media_path: "C:\\clips\\fivem_vod.mp4",
            trigger_seq_times: [13.0],
            trigger_media_times: [13.0]
        }]),
        JSON.stringify({ mode: "new_sequence", autoFx: "zoom_punch", autoSfxPath: "C:\\sfx\\kill.wav", sfxTrackIndex: 2, enableStreak: true })
    ));
    assert.strictEqual(buildNewRes.ok, true);
    assert.strictEqual(buildNewRes.data.builtCount, 1);
    assert.strictEqual(buildNewRes.data.sfxApplied, 1);
    assert.strictEqual(buildNewRes.data.streakApplied, 1);
    assert(env.insertedClips.length >= 1, "Highlight clip should be inserted into cloned sequence");

    // 11. Fast-Forward Travel & Auto-Censor Beeps
    const ffRes = JSON.parse(api.applyFastForwardTravel(JSON.stringify([{ start: 2, end: 8 }]), 6, "{}"));
    assert.strictEqual(ffRes.ok, true);
    assert.strictEqual(ffRes.data.spedUpCount, 1);

    const cenRes = JSON.parse(api.applyCensorBeeps(JSON.stringify([{ start: 1.2, end: 1.8 }]), "C:\\sfx\\beep.wav", 2, 0));
    assert.strictEqual(cenRes.ok, true);
    assert.strictEqual(cenRes.data.beepCount, 1);

    // 11b. Fast Cut Per-clip Speed Mode (smoke)
    env.context.app.project.activeSequence = env.mockSeq;
    const fcPerClipRes = JSON.parse(api.applyFastCutPerClip(10, JSON.stringify({ keepUnderSec: 1.5, speedRamp: false })));
    assert.strictEqual(fcPerClipRes.ok, true, fcPerClipRes.error);
    assert.strictEqual(fcPerClipRes.data.mode, "per_clip");
    assert(fcPerClipRes.data.spedUpCount >= 1, "Per-clip Fast Cut should speed up at least one clip");
    assert(Array.isArray(fcPerClipRes.data.perClip), "Per-clip result should include perClip array");
    assert(Array.isArray(fcPerClipRes.data.undoClips), "Per-clip result should include undoClips array");

    // 11c. Fast Cut undo (restoreFastCutSpeeds) smoke
    const undoRes = JSON.parse(api.restoreFastCutSpeeds(JSON.stringify({ clips: fcPerClipRes.data.undoClips })));
    assert.strictEqual(undoRes.ok, true, undoRes.error);
    assert(undoRes.data.restoredCount >= 1, "Undo should restore at least one clip");

    // 12. Parsed .prfpset Injection + Sapphire Native Fallback
    const psetPayload = {
        name: "Test Shake + Transform",
        components: [
            {
                matchName: "AE.ADBE Geometry",
                displayName: "Transform",
                mediaKind: "video",
                anchorType: "in",
                params: [
                    { name: "Position", is_point: true, default_value: [0.5, 0.5], keyframes: [{ time_from_in: 0, value: [0.5, 0.5], interp: 5 }, { time_from_in: 0.2, value: [0.6, 0.5], interp: 5 }] },
                    { name: "Rotation", is_point: false, default_value: 0, keyframes: [{ time_from_in: 0, value: 0, interp: 5 }, { time_from_in: 0.2, value: 15, interp: 5 }] }
                ]
            },
            {
                matchName: "AE.S_Shake",
                displayName: "S_Shake",
                mediaKind: "video",
                anchorType: "in",
                params: []
            }
        ]
    };
    const psetRes = JSON.parse(api.applyParsedPrfpset(JSON.stringify(psetPayload), JSON.stringify({ anchorMode: "playhead", sapphireFallback: true })));
    assert.strictEqual(psetRes.ok, true, psetRes.error);
    assert.strictEqual(psetRes.data.effectsAdded, 1);
    assert(psetRes.data.keyframesInjected >= 4, "Should inject keyframes from .prfpset");
    assert.strictEqual(psetRes.data.fallbacksUsed.length, 1, "Missing Sapphire should trigger native fallback");

    const timesRes = JSON.parse(api.applyPrfpsetAtTimes(JSON.stringify(psetPayload), JSON.stringify([0.5, 2.0]), "{}"));
    assert.strictEqual(timesRes.ok, true, timesRes.error);
    assert.strictEqual(timesRes.data.appliedTimes, 2);

    // 13. Music Placement on BGM Track + Fade + Speech Auto-Ducking
    env.context.app.project.activeSequence = env.mockSeq;
    env.mockSeq.setPlayerPosition(String(5 * 254016000000));
    const musicRes = JSON.parse(api.placeMusicOnTimeline(
        "C:\\music\\phonk_montage.wav",
        JSON.stringify({ audioTrackIndex: 1, speechTrackIndex: 0, startMode: "playhead", gainDb: -14, fadeInSec: 1.0, fadeOutSec: 2.0, duckUnderSpeech: true })
    ));
    assert.strictEqual(musicRes.ok, true, musicRes.error);
    assert.strictEqual(musicRes.data.placed, true);
    assert.strictEqual(musicRes.data.track, "A2");
    assert.strictEqual(musicRes.data.duckRegions, 1, "Music overlapping A1 speech clip must trigger Auto-Ducking keyframes");

    // 14. Beat-Synced Auto-Montage Builder
    const montageRes = JSON.parse(api.buildBeatSyncMontage(
        JSON.stringify({
            bpm: 120,
            music_path: "C:\\music\\drop_track.wav",
            music_in_sec: 4.0,
            total_duration_sec: 8.0,
            fx_trigger_times: [2.5, 6.0],
            clips: [
                { media_path: "C:\\clips\\fivem_vod.mp4", media_in: 10, media_out: 13.5, seq_start: 0, impact_seq_time: 2.5, label: "Kill #1" },
                { media_path: "C:\\clips\\fivem_vod.mp4", media_in: 30, media_out: 34.0, seq_start: 3.5, impact_seq_time: 6.0, label: "Kill #2" }
            ]
        }),
        JSON.stringify({ autoFx: "zoom_punch", musicTrackIndex: 1 })
    ));
    assert.strictEqual(montageRes.ok, true, montageRes.error);
    assert.strictEqual(montageRes.data.builtCount, 2);
    assert.strictEqual(montageRes.data.fxApplied, 2);
    assert.strictEqual(montageRes.data.musicPlaced, true);

    // 15. Create New 2K 60fps Empty Sequence
    env.context.app.project.activeSequence = env.mockSeq;
    const newSeqRes = JSON.parse(api.configureSequence2K(JSON.stringify({
        mode: "create_new",
        sequenceName: "FiveM_2K_Test",
        width: 2560,
        height: 1440,
        fps: 60,
        audioSampleRate: 48000,
        scaleMode: "keep"
    })));
    assert.strictEqual(newSeqRes.ok, true, newSeqRes.error);
    assert.strictEqual(newSeqRes.data.createdNew, true);
    assert.strictEqual(newSeqRes.data.sequenceName, "FiveM_2K_Test");
    assert.strictEqual(newSeqRes.data.width, 2560);
    assert.strictEqual(newSeqRes.data.height, 1440);
    assert.strictEqual(newSeqRes.data.fps, 60);

    // 16. Batch Meme Callout FX + MOGRT + Markers
    env.context.app.project.activeSequence = env.mockSeq;
    const batchRes = JSON.parse(api.applyFxBatchAtTimes(
        JSON.stringify([
            { time: 1.5, fx_type: "zoom_punch", callout_text: "แตก!" },
            { time: 4.0, fx_type: "crt_glitch", callout_text: "ชุบหน่อย!" }
        ]),
        JSON.stringify({ mogrtPath: "C:\\mogrts\\pop.mogrt", mogrtTrack: 1 })
    ));
    assert.strictEqual(batchRes.ok, true, batchRes.error);
    assert.strictEqual(batchRes.data.fxApplied, 2);
    assert.strictEqual(batchRes.data.mogrtPlaced, 2);
    assert.strictEqual(batchRes.data.markerCount, 2);

    // 17. Detect & Repair Corrupted Sequence Audio Clock (integer audioSampleRate bug)
    env.context.app.project.activeSequence = env.mockSeq;
    const brokenSettings = env.mockSeq.getSettings();
    brokenSettings.audioSampleRate = 48000;
    const brokenCtx = JSON.parse(api.getSequenceContext());
    assert.strictEqual(brokenCtx.ok, true);
    assert.strictEqual(brokenCtx.data.audioClockInvalid, true, "Must flag raw number audioSampleRate as corrupted clock");

    const repairRes = JSON.parse(api.repairActiveSequence(JSON.stringify({
        width: 2560,
        height: 1440,
        fps: 60,
        audioSampleRate: 48000,
        createCleanCopy: true
    })));
    assert.strictEqual(repairRes.ok, true, repairRes.error);
    assert.strictEqual(repairRes.data.repairedInPlace, true);
    assert.strictEqual(repairRes.data.rebuiltCleanSequence, true);
    assert(repairRes.data.restoredClips >= 1, "Repair must restore clips onto clean sequence");
    assert.strictEqual(typeof env.mockSeq.getSettings().audioSampleRate, "object", "In-place repair must restore Time object");
    assert(Math.abs(env.mockSeq.getSettings().audioSampleRate.seconds - (1 / 48000)) < 1e-8);

    const fixedCtx = JSON.parse(api.getSequenceContext());
    assert.strictEqual(fixedCtx.ok, true);
    assert.strictEqual(fixedCtx.data.audioClockInvalid, false, "Rebuilt active sequence must have valid audio clock");
    assert.strictEqual(fixedCtx.data.audioSampleRateHz, 48000);

    // 17b. KoreV preset apply auto-repairs a corrupted clock (no manual repair step)
    env.context.app.project.activeSequence = env.mockSeq;
    const presetBroken = env.mockSeq.getSettings();
    presetBroken.audioSampleRate = 44100;
    presetBroken.videoFrameRate = 30;
    const presetRes = JSON.parse(api.configureSequence2K(JSON.stringify({
        mode: "apply_current",
        presetId: "korev_2k60",
        presetLabel: "KoreV 2K 60fps",
        width: 2560,
        height: 1440,
        fps: 60,
        audioSampleRate: 48000,
        scaleMode: "keep"
    })));
    assert.strictEqual(presetRes.ok, true, presetRes.error);
    assert.strictEqual(presetRes.data.presetLabel, "KoreV 2K 60fps");
    assert(presetRes.data.issues.length >= 2, `Preset must report corrupted settings, got ${presetRes.data.issues.join(",")}`);
    assert.strictEqual(presetRes.data.autoRepaired, true, "Preset apply must auto-repair a corrupted clock");
    assert.deepStrictEqual(presetRes.data.remainingIssues, [], "Preset apply must leave no remaining issues");
    assert.strictEqual(typeof env.mockSeq.getSettings().audioSampleRate, "object", "Auto-repair must restore Time object clock");
    assert(Math.abs(env.mockSeq.getSettings().audioSampleRate.seconds - (1 / 48000)) < 1e-8);
    assert.strictEqual(typeof env.mockSeq.getSettings().videoFrameRate, "object");
    const presetCtx = JSON.parse(api.getSequenceContext());
    assert.strictEqual(presetCtx.data.audioClockInvalid, false);
    assert.strictEqual(presetCtx.data.audioSampleRateHz, 48000);

    // 17c. Auto clock repair keeps the existing resolution and fps
    env.context.app.project.activeSequence = env.mockSeq;
    const keepSettings = env.mockSeq.getSettings();
    keepSettings.videoFrameWidth = 1920;
    keepSettings.videoFrameHeight = 1080;
    keepSettings.videoFrameRate = { seconds: 1 / 30, ticks: "8467200000" };
    keepSettings.audioSampleRate = 48000;
    const clockRes = JSON.parse(api.repairAudioClockOnly(JSON.stringify({ audioSampleRate: 48000 })));
    assert.strictEqual(clockRes.ok, true, clockRes.error);
    assert.strictEqual(clockRes.data.repaired, true, "Broken audio clock must be repaired");
    assert.strictEqual(clockRes.data.audioClockStillBroken, false);
    assert.strictEqual(clockRes.data.appliedAudioHz, 48000);
    assert.strictEqual(clockRes.data.keptWidth, 1920, "Clock repair must not change width");
    assert.strictEqual(clockRes.data.keptHeight, 1080, "Clock repair must not change height");
    assert.strictEqual(Math.round(clockRes.data.keptFps), 30, "Clock repair must not change fps");
    assert.strictEqual(env.mockSeq.getSettings().videoFrameWidth, 1920);
    assert.strictEqual(env.mockSeq.getSettings().videoFrameHeight, 1080);
    assert(Math.abs(env.mockSeq.getSettings().videoFrameRate.seconds - (1 / 30)) < 1e-8, "FPS clock value must stay unchanged");
    assert(Math.abs(env.mockSeq.getSettings().audioSampleRate.seconds - (1 / 48000)) < 1e-8);
    const afterClockCtx = JSON.parse(api.getSequenceContext());
    assert.strictEqual(afterClockCtx.data.audioClockInvalid, false);
    assert.strictEqual(afterClockCtx.data.width, 1920);
    assert.strictEqual(afterClockCtx.data.height, 1080);
    assert.strictEqual(Math.round(afterClockCtx.data.fps), 30);

    // 17c-undo. A repair reports the values from before, and restoreSequenceSettings puts them back
    env.context.app.project.activeSequence = env.mockSeq;
    const undoBase = env.mockSeq.getSettings();
    undoBase.videoFrameWidth = 1920;
    undoBase.videoFrameHeight = 1080;
    undoBase.videoFrameRate = { seconds: 1 / 30, ticks: "8467200000" };
    undoBase.audioSampleRate = 44100;
    const undoRepair = JSON.parse(api.repairAudioClockOnly(JSON.stringify({ audioSampleRate: 48000 })));
    assert.strictEqual(undoRepair.ok, true, undoRepair.error);
    assert.strictEqual(undoRepair.data.previousWidth, 1920, "A repair must report its previous width");
    assert.strictEqual(undoRepair.data.previousHeight, 1080, "A repair must report its previous height");
    assert.strictEqual(Math.round(undoRepair.data.previousFps), 30, "A repair must report its previous fps");
    assert.strictEqual(undoRepair.data.previousAudioHz, 0, "A broken clock has no readable previous rate");
    const wrongName = JSON.parse(api.restoreSequenceSettings(JSON.stringify({
        sequenceName: "Other",
        width: 1920,
        height: 1080,
        fps: 30,
        audioSampleRate: 48000
    })));
    assert.strictEqual(wrongName.ok, false, "Undo must refuse a different sequence");
    const restored = JSON.parse(api.restoreSequenceSettings(JSON.stringify({
        sequenceName: env.mockSeq.name,
        width: 1280,
        height: 720,
        fps: 24,
        audioSampleRate: 44100
    })));
    assert.strictEqual(restored.ok, true, restored.error);
    assert.strictEqual(restored.data.width, 1280, "Undo must restore the width");
    assert.strictEqual(restored.data.height, 720, "Undo must restore the height");
    assert.strictEqual(Math.round(restored.data.fps), 24, "Undo must restore the fps");
    assert.strictEqual(restored.data.audioSampleRateHz, 44100, "Undo must restore the audio rate");
    assert.strictEqual(env.mockSeq.getSettings().videoFrameWidth, 1280);
    assert.strictEqual(env.mockSeq.getSettings().videoFrameHeight, 720);
    assert(Math.abs(env.mockSeq.getSettings().videoFrameRate.seconds - (1 / 24)) < 1e-8, "Undo must restore the fps clock");
    assert(Math.abs(env.mockSeq.getSettings().audioSampleRate.seconds - (1 / 44100)) < 1e-8, "Undo must restore the audio clock");
    const noSize = JSON.parse(api.restoreSequenceSettings(JSON.stringify({ width: 0, height: 0 })));
    assert.strictEqual(noSize.ok, false, "Undo without a saved size must fail");

    // 17d. Manual repair with "in place" must not create a clean copy or rename the sequence
    env.context.app.project.activeSequence = env.mockSeq;
    const seqCountBefore = env.context.app.project.sequences.numSequences;
    const nameBefore = env.mockSeq.name;
    const inPlaceSettings = env.mockSeq.getSettings();
    inPlaceSettings.audioSampleRate = 44100;
    const inPlaceRes = JSON.parse(api.repairActiveSequence(JSON.stringify({
        width: 1920,
        height: 1080,
        fps: 30,
        audioSampleRate: 48000,
        createCleanCopy: false
    })));
    assert.strictEqual(inPlaceRes.ok, true, inPlaceRes.error);
    assert.strictEqual(inPlaceRes.data.repairedInPlace, true);
    assert.strictEqual(inPlaceRes.data.rebuiltCleanSequence, false, "In-place repair must not build a clean copy");
    assert.strictEqual(inPlaceRes.data.sequenceName, nameBefore, "In-place repair must keep the sequence name");
    assert.strictEqual(env.context.app.project.sequences.numSequences, seqCountBefore, "In-place repair must not add a sequence");
    assert.strictEqual(typeof env.mockSeq.getSettings().audioSampleRate, "object");
    assert(Math.abs(env.mockSeq.getSettings().audioSampleRate.seconds - (1 / 48000)) < 1e-8);
    assert.strictEqual(env.mockSeq.getSettings().videoFrameWidth, 1920);
    assert.strictEqual(env.mockSeq.getSettings().videoFrameHeight, 1080);

    // 18. Free Fire Velocity FX + 9:16 AI Auto-Reframe Keyframes
    env.context.app.project.activeSequence = env.mockSeq;
    for (const ffFx of ["ff_onetap_velocity", "ff_headshot_snap", "ff_icewall_whip", "ff_squad_slowmo"]) {
        const ffRes = JSON.parse(api.applyFiveMFx(ffFx, JSON.stringify({ scale_peak: 126, slow_speed_pct: 40, intensity_px: 20 })));
        assert.strictEqual(ffRes.ok, true, `Free Fire FX ${ffFx} failed: ${ffRes.error}`);
        assert.strictEqual(ffRes.data.appliedClips, 1);
    }
    const refRes = JSON.parse(api.applyReframeKeyframes(
        JSON.stringify([{ time: 0.5, x_norm: 0.25, y_norm: 0.5 }, { time: 1.5, x_norm: 0.72, y_norm: 0.5 }]),
        JSON.stringify({ autoConfigureVertical: true, targetScalePct: 178, panWeight: 0.5, fps: 60, audioSampleRate: 48000 })
    ));
    assert.strictEqual(refRes.ok, true, refRes.error);
    assert.strictEqual(refRes.data.appliedClips, 1);
    assert.strictEqual(refRes.data.keyframesPlaced, 2);
    assert.strictEqual(env.mockSeq.getSettings().videoFrameWidth, 1080);
    assert.strictEqual(env.mockSeq.getSettings().videoFrameHeight, 1920);

    // 19. Subtitles MOGRT discovery, timeline audio clips, and popup caption placement with options
    const mogrtListRes = JSON.parse(api.listAvailableTextMogrts());
    assert.strictEqual(mogrtListRes.ok, true, mogrtListRes.error);
    assert(mogrtListRes.data.count >= 2, `Expected at least 2 installed caption MOGRTs, got ${mogrtListRes.data.count}`);

    const subClipsRes = JSON.parse(api.getAudioClipsForSubtitles(JSON.stringify({ trackIndex: 0 })));
    assert.strictEqual(subClipsRes.ok, true, subClipsRes.error);
    assert(subClipsRes.data.clips.length >= 1, "Expected at least 1 audio clip for Subtitles scan");

    const popupOptRes = JSON.parse(api.createPopupCaptionMogrts(
        JSON.stringify([
            { start: 1.0, end: 2.5, text: "หัวแตก!" },
            { start: 2.2, end: 3.5, text: "ชุบหน่อย" }
        ]),
        "auto",
        1,
        JSON.stringify({ posOffsetY: -0.15, scalePct: 112, popAnimation: true })
    ));
    assert.strictEqual(popupOptRes.ok, true, popupOptRes.error);
    assert.strictEqual(popupOptRes.data.placed, 2);
}

function runProjectConsistencyTests() {
    // Validate JSON presets
    for (const file of ["presets/fivem_glossary.json", "presets/freefire_glossary.json", "presets/fx_presets.json", "presets/censor_words.json"]) {
        const data = JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
        assert(data && typeof data === "object", `${file} must parse as JSON object`);
    }

    // Validate manifest references exist and QoreX branding
    const manifest = fs.readFileSync(path.join(ROOT, "CSXS", "manifest.xml"), "utf8");
    assert(manifest.includes("com.qorex.plugin"), "Manifest must use com.qorex.plugin bundle ID");
    assert(manifest.includes("<Menu>KoreV Tools</Menu>"), "Manifest menu must be KoreV Tools");
    assert(manifest.includes("./client/index.html"), "Manifest must reference ./client/index.html");
    assert(manifest.includes("./host/fivem_host.jsx"), "Manifest must reference ./host/fivem_host.jsx");
    assert(manifest.includes("--enable-nodejs"), "Manifest must enable Node.js");

    // Verify all $("id") references across all client JS controllers exist in index.html
    const html = fs.readFileSync(path.join(ROOT, "client", "index.html"), "utf8");
    assert(html.includes('<strong class="brand-name">KoreV Tools</strong>'), "Panel brand name must be KoreV Tools");
    assert(html.includes("<title>KoreV Tools</title>"), "Panel title must be KoreV Tools");
    const mainJs = fs.readFileSync(path.join(ROOT, "client", "js", "main.js"), "utf8");
    const killJs = fs.readFileSync(path.join(ROOT, "client", "js", "kill-scanner.js"), "utf8");
    const psetJs = fs.readFileSync(path.join(ROOT, "client", "js", "prfpset-browser.js"), "utf8");
    const musicJs = fs.readFileSync(path.join(ROOT, "client", "js", "music-manager.js"), "utf8");
    const creatorJs = fs.readFileSync(path.join(ROOT, "client", "js", "creator-tools.js"), "utf8");
    const ffJs = fs.readFileSync(path.join(ROOT, "client", "js", "freefire-tools.js"), "utf8");
    const subJs = fs.readFileSync(path.join(ROOT, "client", "js", "subtitles-manager.js"), "utf8");
    const idMatches = [
        ...[...mainJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]),
        ...[...killJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]),
        ...[...psetJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]),
        ...[...musicJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]),
        ...[...creatorJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]),
        ...[...ffJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]),
        ...[...subJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1])
    ];
    const uniqueIds = [...new Set(idMatches)];
    for (const id of uniqueIds) {
        assert(html.includes(`id="${id}"`), `Missing DOM element id="${id}" in client/index.html`);
    }
    assert(html.includes('<script src="js/subtitles-manager.js"></script>'), "Missing subtitles-manager.js script tag in client/index.html");
    assert(html.includes('<script src="js/job-queue.js"></script>'), "Missing job-queue.js script tag in client/index.html");
    assert(html.includes('<script src="js/perf-manager.js"></script>'), "Missing perf-manager.js script tag in client/index.html");

    // KoreV preset matching helper in client/js/main.js
    const lsStore = {};
    const fakeLocalStorage = {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(lsStore, k) ? lsStore[k] : null),
        setItem: (k, v) => { lsStore[k] = String(v); },
        removeItem: (k) => { delete lsStore[k]; }
    };
    const makePanelSandbox = () => {
        const els = {};
        const sb = {
            console,
            document: {
                addEventListener: () => {},
                getElementById: (id) => {
                    if (!els[id]) {
                        els[id] = {
                            id,
                            textContent: "",
                            innerHTML: "",
                            title: "",
                            className: "",
                            value: "",
                            checked: false,
                            disabled: false,
                            style: {},
                            children: [],
                            add: function (opt) { this.children.push(opt); },
                            setAttribute: () => {},
                            getAttribute: () => null,
                            addEventListener: () => {},
                            classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false }
                        };
                    }
                    return els[id];
                },
                querySelectorAll: () => []
            },
            localStorage: fakeLocalStorage,
            els
        };
        sb.window = sb;
        return sb;
    };
    const mainSandbox = makePanelSandbox();
    const fakeEls = mainSandbox.els;
    vm.runInNewContext(mainJs, mainSandbox);
    const catalog = mainSandbox.SeqPresetCatalog;
    assert(catalog && typeof catalog.findMatching === "function", "main.js must expose SeqPresetCatalog.findMatching");
    const seqMatch = catalog.findMatching({ width: 2560, height: 1440, fps: 60, sequenceName: "Test" });
    assert(seqMatch, "2560x1440 @ 60fps must match a KoreV preset");
    assert.strictEqual(seqMatch.label, "KoreV 2K 60fps", `Expected KoreV 2K 60fps, got ${seqMatch.label}`);
    assert.strictEqual(
        catalog.findMatching({ width: 2560, height: 1440, fps: 50, sequenceName: "Test" }),
        null,
        "A different fps must not match"
    );
    assert.strictEqual(
        catalog.findMatching({ width: 1920, height: 1440, fps: 60, sequenceName: "Test" }),
        null,
        "A different size must not match"
    );
    assert.strictEqual(catalog.findMatching(null), null, "A missing context must not match");
    assert.strictEqual(catalog.rawFps({ fps: 59.94 }), "59.94", "Raw fps must keep the decimal");
    assert.strictEqual(catalog.rawFps({ fps: 29.97002997002997 }), "29.97", "Raw fps must keep three decimals");
    assert.strictEqual(catalog.rawFps({ fps: 60 }), "60", "A whole fps must not print .000");
    assert.strictEqual(catalog.fpsMatches(60, 59.94), true, "59.94 must match a 60 fps preset");
    assert.strictEqual(catalog.fpsMatches(30, 29.97), true, "29.97 must match a 30 fps preset");
    assert.strictEqual(catalog.fpsMatches(60, 50), false, "50 fps must not match a 60 fps preset");
    const ntscMatch = catalog.findMatching({ width: 2560, height: 1440, fps: 59.94, sequenceName: "Test" });
    assert(ntscMatch && ntscMatch.label === "KoreV 2K 60fps", "59.94 at 2560x1440 must match KoreV 2K 60fps");
    const ntsc30Match = catalog.findMatching({ width: 1920, height: 1080, fps: 29.97, sequenceName: "Test" });
    assert(ntsc30Match && ntsc30Match.label === "KoreV Full HD 30fps", "29.97 at 1920x1080 must match KoreV Full HD 30fps");
    // Sequence info line in the Seq tab must show the raw host fps next to the rounded one
    assert(typeof catalog.seqLine === "function", "main.js must expose SeqPresetCatalog.seqLine");
    const seqLineNtsc = catalog.seqLine({ width: 2560, height: 1440, fps: 59.94, audioSampleRateHz: 48000, sequenceName: "FiveM" });
    assert(seqLineNtsc.indexOf("2560×1440 @ 60fps (ดิบ 59.94) · 48000 Hz") >= 0, `Seq info line must show the raw fps, got ${seqLineNtsc}`);
    assert(seqLineNtsc.indexOf("<strong>FiveM</strong>") >= 0, "Seq info line must show the sequence name");
    const seqLineWhole = catalog.seqLine({ width: 1920, height: 1080, fps: 60, audioSampleRateHz: 48000, sequenceName: "A" });
    assert(seqLineWhole.indexOf("1920×1080 @ 60fps (ดิบ 60) · 48000 Hz") >= 0, `A whole fps must read (ดิบ 60), got ${seqLineWhole}`);
    const seqLineBroken = catalog.seqLine({ width: 1920, height: 1080, fps: 29.97, audioSampleRateHz: 0, audioClockInvalid: true, sequenceName: "B" });
    assert(seqLineBroken.indexOf("(ดิบ 29.97)") >= 0, `A broken clock line must keep the raw fps, got ${seqLineBroken}`);
    assert(seqLineBroken.indexOf("ผิดปกติ") >= 0, "A broken clock line must warn about the audio clock");
    assert(
        /\$\("seqSetupCurrentInfo"\)\.innerHTML\s*=\s*seqInfoLine\(ctx\)/.test(mainJs),
        "refreshContext must render the Seq info line through seqInfoLine()"
    );
    // "Use matching preset" button: the panel must pick the preset id of the open sequence
    assert(typeof catalog.matchedPresetId === "function", "main.js must expose SeqPresetCatalog.matchedPresetId");
    assert.strictEqual(
        catalog.matchedPresetId({ width: 2560, height: 1440, fps: 59.94, sequenceName: "FiveM" }),
        "korev_2k60",
        "59.94 at 2560x1440 must pick korev_2k60"
    );
    assert.strictEqual(catalog.matchedPresetId({ width: 3840, height: 2160, fps: 30 }), "korev_4k30", "4K30 must pick korev_4k30");
    assert.strictEqual(catalog.matchedPresetId({ width: 1080, height: 1920, fps: 60 }), "korev_vertical60", "Vertical must pick korev_vertical60");
    assert.strictEqual(catalog.matchedPresetId({ width: 1920, height: 1080, fps: 29.97 }), "korev_1080p30", "29.97 must pick korev_1080p30");
    assert.strictEqual(catalog.matchedPresetId({ width: 1920, height: 1920, fps: 60 }), "", "A size with no preset must pick nothing");
    assert.strictEqual(catalog.matchedPresetId({ width: 1920, height: 1080, fps: 50 }), "", "An fps with no preset must pick nothing");
    assert.strictEqual(catalog.matchedPresetId(null), "", "A missing context must pick nothing");
    assert.strictEqual(catalog.findMatching({ width: 2560, height: 1440, fps: 60 }).id, "korev_2k60", "findMatching must return the preset id");

    // After the match button fetches a context, the badge and the info line must repaint from it
    assert(typeof catalog.renderPanel === "function", "main.js must expose SeqPresetCatalog.renderPanel");
    catalog.renderPanel({ width: 2560, height: 1440, fps: 59.94, audioSampleRateHz: 48000, sequenceName: "FiveM" });
    assert.strictEqual(fakeEls.seqName.textContent, "FiveM", "Panel must repaint the sequence name");
    assert.strictEqual(fakeEls.seqMeta.textContent, "2560x1440 @ 60fps", `Panel must repaint the size line, got ${fakeEls.seqMeta.textContent}`);
    assert(
        fakeEls.seqSetupCurrentInfo.innerHTML.indexOf("2560×1440 @ 60fps (ดิบ 59.94) · 48000 Hz") >= 0,
        `Panel must repaint the info line, got ${fakeEls.seqSetupCurrentInfo.innerHTML}`
    );
    assert.strictEqual(fakeEls.seqPresetBadge.textContent, "ตรงกับ KoreV 2K 60fps · 48 kHz ปกติ", `Badge must repaint, got ${fakeEls.seqPresetBadge.textContent}`);
    catalog.renderPanel({ width: 1920, height: 1920, fps: 60, audioSampleRateHz: 48000, sequenceName: "Odd" });
    assert.strictEqual(fakeEls.seqPresetBadge.textContent, "ไม่ตรงพรีเซ็ต KoreV · 1920×1920 @ 60fps · 48 kHz ปกติ", `Badge must say it does not match, got ${fakeEls.seqPresetBadge.textContent}`);
    assert(fakeEls.seqSetupCurrentInfo.innerHTML.indexOf("1920×1920 @ 60fps (ดิบ 60)") >= 0, "Info line must follow the new context");
    catalog.renderPanel({});
    assert.strictEqual(fakeEls.seqPresetBadge.textContent, "ยังไม่พบ Sequence", "An empty context must clear the badge");
    assert(
        /global\.CepBridge\.callHost\("getSequenceContext", \[\]\)\.then\(function \(ctx\) \{\s*seqContext = ctx;\s*renderSeqContextPanel\(ctx \|\| \{\}\);\s*selectMatchedSeqPreset\(ctx \|\| \{\}\);/.test(mainJs),
        "The match button must repaint the panel from the context it just fetched"
    );
    assert(html.includes('id="btnSeqUseMatchedPreset"'), "Missing \"use matching preset\" button in the Seq tab");
    assert(
        /\$\("btnSeqUseMatchedPreset"\)\.addEventListener\("click", useMatchedSeqPreset\)/.test(mainJs),
        "The button must run useMatchedSeqPreset on click"
    );
    // Auto clock repair must report what changed, and keep a short history
    const repairLog = catalog.repairLog;
    assert(repairLog && typeof repairLog.record === "function", "main.js must expose SeqPresetCatalog.repairLog.record");
    assert.strictEqual(
        repairLog.clockChange({ previousAudioHz: 44100, appliedAudioHz: 48000 }),
        "44100 → 48000 Hz",
        "A rate change must read 44100 → 48000 Hz"
    );
    assert.strictEqual(
        repairLog.clockChange({ previousAudioHz: 48000, appliedAudioHz: 48000 }),
        "48000 Hz (แก้ค่าให้เป็น Time object)",
        "An unchanged rate must say only the Time object was fixed"
    );
    assert.strictEqual(repairLog.clockChange({ previousAudioHz: 0, appliedAudioHz: 48000 }), "ตั้งค่า 48000 Hz", "An unknown old rate must say the new rate");
    assert.strictEqual(
        repairLog.report({ previousAudioHz: 44100, appliedAudioHz: 48000, keptWidth: 2560, keptHeight: 1440, keptFps: 59.94 }),
        "Audio Clock 44100 → 48000 Hz · คง 2560×1440 @ 60fps เดิม",
        "The report must say the change and the kept size and fps"
    );
    assert.strictEqual(
        repairLog.report({ appliedAudioHz: 48000 }),
        "Audio Clock ตั้งค่า 48000 Hz · host ไม่ได้ส่งขนาด/FPS เดิมกลับมา",
        "A report without kept size must say so instead of showing 0x0"
    );
    repairLog.clear();
    assert.strictEqual(repairLog.entries().length, 0, "Clear must empty the history");
    repairLog.requestClear();
    assert.strictEqual(repairLog.entries().length, 0, "Clearing an empty history must stay empty");
    repairLog.record({ sequenceName: "FiveM", previousAudioHz: 44100, appliedAudioHz: 48000, keptWidth: 2560, keptHeight: 1440, keptFps: 60 }, "อัตโนมัติ");
    repairLog.record({ sequenceName: "B", previousAudioHz: 0, appliedAudioHz: 48000, keptWidth: 1920, keptHeight: 1080, keptFps: 30 }, "กดซ่อมเอง");
    assert.strictEqual(repairLog.entries().length, 2, "Two repairs must give two history rows");
    assert.strictEqual(repairLog.entries()[0].sequenceName, "B", "The history must show the newest repair first");
    assert.strictEqual(repairLog.entries()[1].report, "Audio Clock 44100 → 48000 Hz · คง 2560×1440 @ 60fps เดิม");
    assert(/^\d\d:\d\d:\d\d$/.test(repairLog.entries()[0].time), `History time must be HH:MM:SS, got ${repairLog.entries()[0].time}`);
    const today = repairLog.day();
    assert(/^\d{4}-\d{2}-\d{2}$/.test(repairLog.entries()[0].day), `History row must keep its day, got ${repairLog.entries()[0].day}`);
    assert.strictEqual(repairLog.entries()[0].day, today, "A new repair must be dated today");
    assert.strictEqual(repairLog.timeLabel({ day: today, time: "10:11:12" }), "10:11:12", "A repair from today must show only the time");
    assert.strictEqual(repairLog.timeLabel({ day: "2026-01-02", time: "10:11:12" }), "2026-01-02 10:11:12", "An older repair must show its day and time");
    assert.strictEqual(repairLog.timeLabel({ time: "10:11:12" }), "10:11:12", "An old row without a day must still show the time");
    assert.strictEqual(repairLog.timeLabel({ day: "2026-01-02" }), "2026-01-02", "A row with only a day must show the day");
    assert(typeof repairLog.snapshot === "function", "main.js must expose SeqPresetCatalog.repairLog.snapshot");
    const snap = repairLog.snapshot({ previousWidth: 1920, previousHeight: 1080, previousFps: 30, previousAudioHz: 44100 });
    assert.strictEqual(snap.width, 1920, "snapshot must keep the previous width");
    assert.strictEqual(snap.height, 1080, "snapshot must keep the previous height");
    assert.strictEqual(snap.fps, 30, "snapshot must keep the previous fps");
    assert.strictEqual(snap.audioSampleRate, 44100, "snapshot must keep the previous audio rate");
    assert.strictEqual(repairLog.snapshot({ previousWidth: 0, previousHeight: 1080 }), null, "snapshot without a size must be null");
    assert.strictEqual(repairLog.snapshot({ previousWidth: 1920, previousHeight: 1080, previousFps: 30, previousAudioHz: 44100, rebuiltCleanSequence: true }), null, "snapshot for a rebuilt clean sequence must be null");
    assert.strictEqual(repairLog.canUndo({ before: snap, rebuiltClean: true }), false, "A rebuilt clean row must not be undoable");
    const undoEntry = { sequenceName: "Seq", before: snap };
    assert.strictEqual(repairLog.canUndo(undoEntry), true, "A row with a snapshot must be undoable");
    assert.strictEqual(repairLog.canUndo({ before: snap, undone: true }), false, "An undone row must not be undoable");
    const undoPayload = repairLog.undoPayload(undoEntry);
    assert.strictEqual(undoPayload.sequenceName, "Seq", "undoPayload must keep the sequence name");
    assert.strictEqual(undoPayload.width, 1920, "undoPayload must carry the width");
    assert.strictEqual(undoPayload.height, 1080, "undoPayload must carry the height");
    assert.strictEqual(undoPayload.fps, 30, "undoPayload must carry the fps");
    assert.strictEqual(undoPayload.audioSampleRate, 44100, "undoPayload must carry the audio rate");
    assert.strictEqual(repairLog.undoPayload({ sequenceName: "Seq" }), null, "undoPayload without a snapshot must be null");
    repairLog.clear();
    repairLog.record({ sequenceName: "Seq", previousAudioHz: 44100, appliedAudioHz: 48000, previousWidth: 1920, previousHeight: 1080, previousFps: 30, keptWidth: 1920, keptHeight: 1080, keptFps: 30, rebuiltCleanSequence: true }, "สร้างสำเนาสะอาด");
    assert.strictEqual(repairLog.entries()[0].before, null, "A rebuilt clean repair must not keep an undo snapshot");
    assert.strictEqual(repairLog.entries()[0].rebuiltClean, true, "A rebuilt clean repair must be marked as such");
    assert.strictEqual(repairLog.canUndo(repairLog.entries()[0]), false, "A rebuilt clean repair must not be undoable");
    repairLog.clear();
    repairLog.record({ sequenceName: "Seq", previousAudioHz: 44100, appliedAudioHz: 48000, previousWidth: 1920, previousHeight: 1080, previousFps: 30, keptWidth: 1920, keptHeight: 1080, keptFps: 30 }, "อัตโนมัติ");
    assert(repairLog.entries()[0].before, "A recorded repair must keep its before snapshot");
    assert(repairLog.canUndo(repairLog.entries()[0]), "A recorded repair must be undoable");
    repairLog.markUndone(0);
    assert.strictEqual(repairLog.entries()[0].undone, true, "markUndone must mark the row");
    assert.strictEqual(repairLog.canUndo(repairLog.entries()[0]), false, "A marked row must no longer be undoable");
    repairLog.clear();
    repairLog.record({ sequenceName: "Seq", previousAudioHz: 44100, appliedAudioHz: 48000, previousWidth: 1920, previousHeight: 1080, previousFps: 30, keptWidth: 1920, keptHeight: 1080, keptFps: 30 }, "อัตโนมัติ");
    repairLog.render();
    assert(fakeEls.seqRepairLogList.innerHTML.indexOf('data-sequndo="0"') >= 0, "An undoable row must render an undo button");
    repairLog.markUndone(0);
    repairLog.render();
    assert(fakeEls.seqRepairLogList.innerHTML.indexOf("ย้อนกลับแล้ว") >= 0, "An undone row must show the undone label");
    for (let i = 0; i < 12; i++) {
        repairLog.record({ sequenceName: "N" + i, appliedAudioHz: 48000, keptWidth: 1920, keptHeight: 1080, keptFps: 60 }, "อัตโนมัติ");
    }
    assert.strictEqual(repairLog.entries().length, 8, "The history must keep only the last 8 repairs");
    assert(repairLog.entries()[0].sequenceName === "N11", "The history must drop the oldest rows");
    repairLog.clear();
    repairLog.record({ sequenceName: "วันนี้", appliedAudioHz: 48000, keptWidth: 1920, keptHeight: 1080, keptFps: 60 }, "อัตโนมัติ");
    repairLog.record({ sequenceName: "วันเก่า", appliedAudioHz: 48000, keptWidth: 1920, keptHeight: 1080, keptFps: 60 }, "อัตโนมัติ");
    repairLog.entries()[1].day = "2020-01-02";
    repairLog.render();
    const logHtml = fakeEls.seqRepairLogList.innerHTML;
    assert(logHtml.indexOf("2020-01-02 ") >= 0, `The history list must show the day of an older repair, got ${logHtml}`);
    assert(logHtml.indexOf(today) < 0, `The history list must hide today's day, got ${logHtml}`);
    assert.strictEqual(logHtml.split("<li>").length - 1, 2, "The history list must paint both rows");
    repairLog.clear();
    assert(fakeEls.seqRepairLogList.innerHTML.indexOf("ยังไม่มีการซ่อม") >= 0, "An empty history must say so");
    // The history must survive closing the panel: save, then load in a fresh panel
    repairLog.clear();
    repairLog.record({ sequenceName: "Saved", previousAudioHz: 44100, appliedAudioHz: 48000, keptWidth: 2560, keptHeight: 1440, keptFps: 60 }, "อัตโนมัติ");
    assert(lsStore[repairLog.storageKey], "A repair must be saved to localStorage");
    assert.strictEqual(JSON.parse(lsStore[repairLog.storageKey]).length, 1, "Saved history must hold the new row");
    assert.strictEqual(JSON.parse(lsStore[repairLog.storageKey])[0].sequenceName, "Saved", "Saved row must keep the sequence name");
    const reloadSandbox = makePanelSandbox();
    vm.runInNewContext(mainJs, reloadSandbox);
    const reloadedLog = reloadSandbox.SeqPresetCatalog.repairLog.entries();
    assert.strictEqual(reloadedLog.length, 1, "A reopened panel must load the saved history");
    assert.strictEqual(reloadedLog[0].report, "Audio Clock 44100 → 48000 Hz · คง 2560×1440 @ 60fps เดิม", `Saved row must keep the report, got ${reloadedLog[0].report}`);
    assert.strictEqual(reloadedLog[0].source, "อัตโนมัติ", "Saved row must keep the source");
    assert.strictEqual(reloadedLog[0].day, today, "A reopened panel must keep the saved day");
    assert.strictEqual(JSON.parse(lsStore[repairLog.storageKey])[0].day, today, "The saved row must store its day");
    lsStore[reloadSandbox.SeqPresetCatalog.repairLog.storageKey] = JSON.stringify([
        { time: "01:02:03", source: "อัตโนมัติ", sequenceName: "Bad", report: 42 },
        { time: 9, source: null, sequenceName: 7, report: "Audio Clock 48000 Hz" }
    ]);
    const mixedSandbox = makePanelSandbox();
    vm.runInNewContext(mainJs, mixedSandbox);
    const mixedRows = mixedSandbox.SeqPresetCatalog.repairLog.entries();
    assert.strictEqual(mixedRows.length, 1, "A saved row without a report string must be dropped");
    assert.strictEqual(mixedRows[0].report, "Audio Clock 48000 Hz", "A kept row must keep its report");
    assert.strictEqual(mixedRows[0].time, "", "A non-text saved time must become empty text");
    lsStore[reloadSandbox.SeqPresetCatalog.repairLog.storageKey] = "{broken json";
    const brokenSandbox = makePanelSandbox();
    vm.runInNewContext(mainJs, brokenSandbox);
    assert.strictEqual(brokenSandbox.SeqPresetCatalog.repairLog.entries().length, 0, "Broken saved JSON must not crash the panel");
    const manyRows = [];
    for (let i = 0; i < 12; i++) {
        manyRows.push({ time: "00:00:0" + (i % 10), source: "อัตโนมัติ", sequenceName: "Old" + i, report: "Audio Clock 48000 Hz" });
    }
    lsStore[reloadSandbox.SeqPresetCatalog.repairLog.storageKey] = JSON.stringify(manyRows);
    const cappedSandbox = makePanelSandbox();
    vm.runInNewContext(mainJs, cappedSandbox);
    assert.strictEqual(cappedSandbox.SeqPresetCatalog.repairLog.entries().length, 8, "Loaded history must keep only the last 8 rows");
    assert.strictEqual(cappedSandbox.SeqPresetCatalog.repairLog.entries()[0].sequenceName, "Old0", "Loaded history must keep the newest row first");
    repairLog.clear();
    assert.strictEqual(lsStore[repairLog.storageKey], "[]", "Clear must save an empty history");
    assert(html.includes('id="seqRepairLogList"'), "Missing repair history list in the Seq tab");
    assert(html.includes('id="btnClearSeqRepairLog"'), "Missing repair history clear button in the Seq tab");
    assert(
        /if \(out\.repaired\) \{ recordSeqRepair\(out, "อัตโนมัติ"\); \}/.test(mainJs),
        "The auto fix must add a history row only when it changed the clock"
    );
    assert(
        /btnClearSeqRepairLog"\)\.addEventListener\("click", requestClearSeqRepairLog\)/.test(mainJs),
        "The clear button must ask before it wipes the saved history"
    );
    assert(
        /if \(out\.repaired\) \{ recordSeqRepair\(out, "กดซ่อมเอง"\); \}/.test(mainJs),
        "The manual in-place fix must add a history row"
    );
    assert.strictEqual(catalog.clockLabel({ audioSampleRateHz: 48000 }), "48 kHz ปกติ");
    assert.strictEqual(catalog.clockLabel({ audioSampleRateHz: 44100 }), "44 kHz ปกติ");
    assert(
        catalog.clockLabel({ audioSampleRateHz: 0, audioClockInvalid: true }).indexOf("ผิดปกติ") >= 0,
        "A broken clock must say it is broken"
    );

    // Panel repair flow: the in-place choice must only touch the audio clock
    assert(mainJs.includes('callHost("repairAudioClockOnly"'), "In-place repair must call repairAudioClockOnly");
    assert(mainJs.includes('callHost("restoreSequenceSettings"'), "Undo must call restoreSequenceSettings");
    assert(/data-sequndo/.test(mainJs), "The history list must render undo buttons");
    assert(
        !/callHost\("repairActiveSequence"[\s\S]{0,400}?createCleanCopy:\s*false/.test(mainJs),
        "repairActiveSequence must never be called with createCleanCopy false"
    );

    // Verify 2-level Game Workspace -> Sub-Tab hierarchy (FiveM, Free Fire, Subtitles, Music, and Future Games)
    assert(html.includes('class="game-btn active" data-game="fivem"'), "Missing FiveM parent game category button");
    assert(html.includes('data-game="freefire"'), "Missing Free Fire parent game category button");
    assert(html.includes('data-game="subtitles"'), "Missing Subtitles parent category button");
    assert(html.includes('data-game="music"'), "Missing Music parent category button");
    assert(html.includes('data-game="other-games"'), "Missing future games category slot");
    assert(html.includes('<div class="subtab-group active" data-game="fivem">'), "Missing FiveM subtab-group container");
    assert(html.includes('<div class="subtab-group" data-game="freefire">'), "Missing Free Fire subtab-group container");
    assert(html.includes('<div class="subtab-group" data-game="subtitles">'), "Missing Subtitles subtab-group container");
    assert(html.includes('<div class="subtab-group" data-game="music">'), "Missing Music subtab-group container");
    assert(html.includes('<div class="subtab-group" data-game="other-games">'), "Missing Other Games subtab-group container");
    for (const sub of ["kill", "montage", "seq"]) {
        assert(html.includes(`data-game="fivem" data-tab="${sub}"`), `Sub-tab ${sub} must belong to FiveM category`);
        assert(html.includes(`id="tab-${sub}"`), `Missing pane id="tab-${sub}"`);
        assert(
            new RegExp(`id="tab-${sub}"[^>]*data-game="fivem"`).test(html),
            `Tab pane tab-${sub} must declare data-game="fivem"`
        );
    }
    for (const sub of ["ff-headshot", "ff-velocity", "ff-cut", "ff-seq"]) {
        assert(html.includes(`data-game="freefire" data-tab="${sub}"`), `Sub-tab ${sub} must belong to Free Fire category`);
        assert(html.includes(`id="tab-${sub}"`), `Missing pane id="tab-${sub}"`);
        assert(
            new RegExp(`id="tab-${sub}"[^>]*data-game="freefire"`).test(html),
            `Tab pane tab-${sub} must declare data-game="freefire"`
        );
    }
    for (const sub of ["sub-scan", "sub-place"]) {
        assert(html.includes(`data-game="subtitles" data-tab="${sub}"`), `Sub-tab ${sub} must belong to Subtitles category`);
        assert(html.includes(`id="tab-${sub}"`), `Missing pane id="tab-${sub}"`);
        assert(
            new RegExp(`id="tab-${sub}"[^>]*data-game="subtitles"`).test(html),
            `Tab pane tab-${sub} must declare data-game="subtitles"`
        );
    }
    assert(!html.includes('id="tab-shorts"'), "Shorts tab should be removed per user request");
    for (const sub of ["music-fetch", "music-library"]) {
        assert(html.includes(`data-game="music" data-tab="${sub}"`), `Sub-tab ${sub} must belong to Music category`);
        assert(html.includes(`id="tab-${sub}"`), `Missing pane id="tab-${sub}"`);
    }
    for (const sub of ["perf-tune", "perf-cache"]) {
        assert(html.includes(`data-game="performance" data-tab="${sub}"`), `Sub-tab ${sub} must belong to Performance category`);
        assert(html.includes(`id="tab-${sub}"`), `Missing pane id="tab-${sub}"`);
    }
    for (const sub of ["other-roadmap", "other-shared"]) {
        assert(html.includes(`data-game="other-games" data-tab="${sub}"`), `Sub-tab ${sub} must belong to other-games`);
        assert(html.includes(`id="tab-${sub}"`), `Missing pane id="tab-${sub}"`);
    }
    const openSections = (html.match(/<section\b/g) || []).length;
    const closeSections = (html.match(/<\/section>/g) || []).length;
    assert.strictEqual(openSections, closeSections, "Unbalanced <section> tags in client/index.html");

    // Guard against flex vertical row squashing / outer empty-state centering bugs
    const css = fs.readFileSync(path.join(ROOT, "client", "css", "studio.css"), "utf8");
    assert(!html.includes('review-list empty-state'), "Outer review-list must not carry empty-state class");
    assert(!html.includes('sfx-grid empty-state'), "Outer sfx-grid must not carry empty-state class");
    assert(/\.review-row\s*\{[\s\S]*?flex:\s*0\s+0\s+auto/.test(css), ".review-row must declare flex: 0 0 auto to prevent vertical squashing");
    assert(/\.glass-select-option\s*\{[\s\S]*?flex:\s*0\s+0\s+auto/.test(css), ".glass-select-option must declare flex: 0 0 auto to prevent vertical squashing");
    assert(html.includes('id="toastStack"'), "Missing toastStack notification container in index.html");
    const glassJs = fs.readFileSync(path.join(ROOT, "client", "js", "glass-ui.js"), "utf8");
    assert(glassJs.includes("showToast:"), "GlassUI must expose showToast()");

    // Verify CepBridge handles Windows file:/// URIs and spaces cleanly
    const bridgeCode = fs.readFileSync(path.join(ROOT, "client", "js", "cep-bridge.js"), "utf8");
    const mockWin = {
        location: { href: "file:///C:/Users/example/CEP%20extensions/QoreXPlugin/client/index.html" },
        __adobe_cep__: { getSystemPath: () => `file:///${ROOT.replace(/\\/g, "/").replace(/ /g, "%20")}` }
    };
    vm.runInNewContext(bridgeCode, { window: mockWin, require, __dirname: path.join(ROOT, "client", "js") });
    const resolvedRoot = mockWin.CepBridge.getExtensionRoot();
    assert(fs.existsSync(path.join(resolvedRoot, "ai-engine", "engine.py")), `Resolved root invalid: ${resolvedRoot}`);

    console.log(`[OK] Verified ES3 ExtendScript API, manifest, presets, CepBridge path, and ${uniqueIds.length} HTML/JS bindings.`);
}

runHostTests();
runProjectConsistencyTests();
