/* Persistent user preferences, presets, and FiveM glossary state */
(function (global) {
    "use strict";

    var STORAGE_KEY = "qorex_plugin_state_v1";
    var LEGACY_STORAGE_KEY = "fivem_edit_assistant_state_v1";

    var defaultState = {
        sfxFolder: "",
        sfxFavorites: [],
        sfxGainDb: 0,
        sfxDucking: true,
        sfxDuckDb: -10,
        sfxTargetTrack: 2,
        whisperModel: "Systran/faster-whisper-large-v3-turbo",
        whisperLanguage: "th",
        maxWordsPerCue: 4,
        isolateVocals: false,
        speakerColoring: true,
        vadThreshold: 0.45,
        prePadMs: 150,
        postPadMs: 300,
        minSilenceMs: 450,
        actionGuard: true,
        cutActionMode: "markers",
        cutTravelSpeed: "6",
        combatMode: "all",
        killfeedRoi: "0.70,0.04,0.28,0.18",
        highlightMinScore: 52,
        highlightCooldown: 8,
        hlScanSpeed: "balanced",
        beatMode: "all",
        beatSubdivision: "1/1",
        beatOffsetMs: 0,
        customMogrtPath: "",
        seqPreset: "korev_2k60",
        seqApplyMode: "apply_current",
        seqScaleMode: "auto_fit",
        seqAutoFix: true,
        compactPanel: false,
        seqCustomWidth: 2560,
        seqCustomHeight: 1440,
        seqCustomFps: 60,
        seqCustomAudio: 48000,
        customGlossary: [],
        customCensorWords: [],
        killTemplates: [],
        killNegativeTemplates: [],
        killServerPacks: {},
        killStrictness: 70,
        killScanSpeed: "balanced",
        killAutoSfxPath: "",
        killStreakEnabled: true,
        killStreakMogrtPath: "",
        hlVerifyWhisper: true,
        subVadGate: true,
        prfpsetFavorites: [],
        prfpsetAnchorMode: "auto",
        prfpsetFallback: true,
        musicFolder: "",
        musicFormat: "wav",
        musicTargetTrack: 1,
        musicStartMode: "playhead",
        musicGainDb: -10,
        musicFadeIn: 0,
        musicFadeOut: 2.0,
        musicAutoDuck: true,
        ffTemplates: [],
        ffNegativeTemplates: [],
        ffStrictness: 70,
        ffScanSpeed: "balanced",
        ffRoiPreset: "ff_banner",
        ffAutoFx: "ff_onetap_velocity",
        ffSlowPct: 40,
        ffZoomPeak: 126,
        ffShakePx: 20,
        ffTravelSpeed: "6",
        ffCombatMode: "all",
        ffMinScore: 50,
        ffReframeMode: "ai_center",
        ffSeqMode: "2k60",
        subScope: "all_timeline_clips",
        subGlossaryProfile: "general",
        subMaxChars: 24,
        subLanguage: "th",
        subPosOffsetY: "0",
        subTextScale: 100,
        subVideoTrack: 1,
        subPopAnim: true,
        subMogrtPreset: "auto",
        activeGame: "fivem",
        activeSubTabs: { fivem: "kill", freefire: "ff-headshot", subtitles: "sub-scan", music: "music-fetch", performance: "perf-tune", "other-games": "other-roadmap" }
    };

    function loadState() {
        try {
            var raw = global.localStorage.getItem(STORAGE_KEY);
            if (!raw) {
                raw = global.localStorage.getItem(LEGACY_STORAGE_KEY);
                if (raw) {
                    global.localStorage.setItem(STORAGE_KEY, raw);
                }
            }
            if (!raw) {
                return Object.assign({}, defaultState);
            }
            return Object.assign({}, defaultState, JSON.parse(raw));
        } catch (e) {
            return Object.assign({}, defaultState);
        }
    }

    function saveState(next) {
        try {
            global.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        } catch (e) {}
    }

    var state = loadState();

    global.AppState = {
        get: function () {
            return state;
        },
        update: function (patch) {
            state = Object.assign({}, state, patch);
            saveState(state);
            return state;
        },
        reset: function () {
            state = Object.assign({}, defaultState);
            saveState(state);
            return state;
        }
    };
}(window));
