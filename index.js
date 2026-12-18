var isFreeStreamer = false;
let savedMirrorId = "";
let isSlideshowActive = false;
let isPaused = false;
let liveStreamUrl = null;
let browserHlsPlayer = null;
let streamPollTimer = null;
let streamStartupTimer = null;
let streamRetryAt = 0;
let connectionGeneration = 0;

const DEFAULT_LOADING_TEXT = "Hold On we are connecting this screen";
const STATUS_DESCRIPTIONS = {
    [DEFAULT_LOADING_TEXT]: "Playback starts when the stream is ready.",
    "No active media assigned": "Publish media to this screen to start playback.",
    "Preparing the live stream": "The stream will start automatically.",
    "Live stream unavailable": "Check this screen in the control panel.",
    "Getting your screen ready": "Playback will start automatically.",
    "Live streaming unsupported": "Open this screen in a browser that supports HLS.",
    "Reconnecting to the live stream": "Playback will retry automatically.",
    "Subscription inactive": "Activate the subscription to resume playback.",
    "Screen inactive": "Activate this screen in the control panel.",
    "Waiting for the streaming server": "The connection will retry automatically.",
    "Preparing pairing code…": "The QR code will appear here.",
    "Pair this TV": "Scan this QR code from Screen Setup.",
    "Waiting for the pairing server…": "The connection will retry automatically.",
    "FreeStreamer channel offline": "Playback will start when this channel goes live.",
    "Playback paused": "Resume playback to continue.",
    "Resuming playback…": "Waiting for the live feed.",
};

function showViewerStatus(status, showQr = false) {
    const message = document.getElementById("viewer_status_text");
    const detail = document.getElementById("viewer_status_description");
    const description = STATUS_DESCRIPTIONS[status] || "";
    if (message.textContent !== status) message.textContent = status;
    if (detail.textContent !== description) detail.textContent = description;
    document.getElementById("pairing_qr").hidden = !showQr;
    document.getElementById("viewer_status_screen").hidden = false;
}

const SERVER_URL = "https://screenpilot.bigburry.com/api/Mirror";
const DEMO_MIRROR_ID = "demo_screen_mock_id";
const MIRROR_ID_PATTERN = /^[a-f0-9]{24}$/i;
const SAVED_MIRROR_KEY = "mirror_saved_id";
const PAIRING_SESSION_KEY = "screenpilot_pairing_session";
var tokenMode = false;
var tokenClient = null;
var mqttScript = null;

function closeTokenDisplay() {
    document.getElementById("tokenDisplay").hidden = true;
    tokenMode = false;
    if (tokenClient) {
        tokenClient.end(true);
        tokenClient = null;
    }
}

function renderTokenDisplay(display) {
    if (!display || !display.template) return;
    if (!tokenMode) {
        stopLiveStream();
        tokenMode = true;
        isSlideshowActive = false;
        document.body.classList.remove("slideshow-active");
        document.getElementById("slideshowContainer").style.display = "none";
        requestScreenWakeLock();
    }
    var container = document.getElementById("tokenDisplay");
    var number = document.getElementById("tokenNumber");
    var caption = document.getElementById("tokenCaption");
    var style = display.template;
    var fonts = { sans: "system-ui, Arial, sans-serif", serif: "Georgia, serif", mono: "'Courier New', monospace" };
    var text = String(display.number);
    var size = Math.min(style.size, style.caption ? 72 : 90, 94 / Math.max(1, text.length * 0.64));
    var image = style.background_image_url;
    container.style.backgroundColor = style.background;
    container.style.backgroundImage = image && /^https:\/\//i.test(image) ? "url(" + JSON.stringify(image) + ")" : "none";
    container.style.backgroundSize = style.background_fit === "contain" ? "contain" : "cover";
    container.style.color = style.foreground;
    if (caption.textContent !== (style.caption || "")) caption.textContent = style.caption || "";
    caption.hidden = !style.caption;
    caption.style.fontFamily = number.style.fontFamily = fonts[style.font] || fonts.sans;
    number.style.fontWeight = style.weight;
    number.style.fontSize = size + "vmin";
    if (number.textContent !== text) number.textContent = text;
    container.hidden = false;
    document.getElementById("viewer_status_screen").hidden = true;
}

function connectTokenMqtt(url, mirrorId, generation, refresh) {
    if (!url || !/^wss?:\/\//i.test(url) || tokenClient) return;
    function connect() {
        if (generation !== connectionGeneration || !tokenMode || tokenClient || !window.mqtt) return;
        var options = window.MIRRORLINK_MQTT_OPTIONS || {};
        var topic = "mirror/" + mirrorId;
        try {
            var client = window.mqtt.connect(url, options);
            tokenClient = client;
            client.on("connect", function () {
                if (tokenClient !== client || generation !== connectionGeneration) return;
                client.subscribe(topic, { qos: 1 }, function (error) {
                    if (!error && generation === connectionGeneration) refresh();
                });
            });
            client.on("message", function (channel, payload) {
                if (generation !== connectionGeneration || channel !== topic) return;
                try {
                    if (JSON.parse(payload.toString()).event === "token_updated") refresh();
                } catch (error) {}
            });
            client.on("error", function () {});
        } catch (error) {
            tokenClient = null;
        }
    }
    if (window.mqtt) {
        connect();
    } else if (!mqttScript) {
        mqttScript = document.createElement("script");
        mqttScript.src = "mqtt.min.js";
        mqttScript.onload = connect;
        mqttScript.onerror = function () {
            if (mqttScript.parentNode) mqttScript.parentNode.removeChild(mqttScript);
            mqttScript = null;
        };
        document.head.appendChild(mqttScript);
    }
}

function getSlideshowVideo() {
    let vid = document.getElementById("slideshowVideo");
    if (!vid) {
        const container = document.getElementById("slideshowContainer");
        if (container) {
            vid = document.createElement("video");
            vid.id = "slideshowVideo";
            vid.muted = true;
            vid.autoplay = true;
            vid.controls = false;
            vid.loop = false;
            vid.playsInline = true;
            vid.setAttribute("playsinline", "");
            vid.setAttribute("webkit-playsinline", "");
            vid.preload = "auto";
            vid.style.display = "none";
            container.appendChild(vid);
        }
    }
    return vid;
}

// Critical for Smart TVs: Force release of hardware video decoder & GPU bitmap memory
function releaseMediaResources() {
    pauseKeepAwakeMedia();
    const vidEl = getSlideshowVideo();
    if (vidEl) {
        try {
            vidEl.pause();
            vidEl.onended = null;
            vidEl.onerror = null;
            vidEl.removeAttribute("src");
            // Do NOT call vidEl.load() with an empty src - causes native WebKit segfault on Smart TVs
        } catch (e) { }
        vidEl.style.display = "none";
    }

}

// ==========================================
// Kiosk Display Keep-Awake / Anti-Screensaver Engine
// ==========================================
let screenWakeLock = null;
let keepAwakeVideoEl = null;

function requestScreenWakeLock() {
    if (isFreeStreamer) return;
    // 1. Standard W3C Screen Wake Lock API (Chrome, Safari iOS 16.4+, Android TV, modern webOS)
    if ('wakeLock' in navigator && typeof navigator.wakeLock.request === 'function') {
        try {
            navigator.wakeLock.request('screen').then(lock => {
                screenWakeLock = lock;
                console.log("[KeepAwake] Standard Screen Wake Lock acquired.");
                screenWakeLock.addEventListener('release', () => {
                    screenWakeLock = null;
                    if (document.visibilityState === 'visible' && isSlideshowActive) {
                        requestScreenWakeLock();
                    }
                });
            }).catch(err => {
                console.warn("[KeepAwake] Wake Lock request:", err);
            });
        } catch (e) { }
    }

    // 2. Samsung Tizen TV Native Power API
    try {
        if (window.tizen && window.tizen.power && typeof window.tizen.power.request === 'function') {
            window.tizen.power.request('SCREEN', 'SCREEN_NORMAL');
            console.log("[KeepAwake] Samsung Tizen SCREEN_NORMAL power lock requested.");
        }
    } catch (e) { }

    // 3. LG webOS TV Native Power API
    try {
        if (window.webOS && typeof window.webOS.service === 'object' && typeof window.webOS.service.request === 'function') {
            window.webOS.service.request('luna://com.webos.service.tv.power', {
                method: 'turnOffScreenSaver',
                parameters: {},
                onSuccess: function () { },
                onFailure: function () { }
            });
        }
    } catch (e) { }
}

function getKeepAwakeVideo() {
    if (!keepAwakeVideoEl) {
        keepAwakeVideoEl = document.getElementById("keepAwakeVideo");
        if (!keepAwakeVideoEl) {
            keepAwakeVideoEl = document.createElement("video");
            keepAwakeVideoEl.id = "keepAwakeVideo";
            keepAwakeVideoEl.muted = true;
            keepAwakeVideoEl.playsInline = true;
            keepAwakeVideoEl.setAttribute("playsinline", "");
            keepAwakeVideoEl.setAttribute("webkit-playsinline", "");
            keepAwakeVideoEl.loop = true;
            keepAwakeVideoEl.setAttribute("loop", "");
            keepAwakeVideoEl.preload = "auto";
            keepAwakeVideoEl.src = "keepawake.mp4";
            keepAwakeVideoEl.style.cssText = "position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.01;pointer-events:none;z-index:-1;";
            document.body.appendChild(keepAwakeVideoEl);
        }
    }
    return keepAwakeVideoEl;
}

function startKeepAwakeMedia() {
    try {
        const v = getKeepAwakeVideo();
        if (v && v.paused) {
            v.play().catch(() => { });
        }
    } catch (e) { }
}

function pauseKeepAwakeMedia() {
    try {
        if (keepAwakeVideoEl && !keepAwakeVideoEl.paused) {
            keepAwakeVideoEl.pause();
        }
    } catch (e) { }
}

function enableKeepAwake() {
    if (isFreeStreamer) return;
    requestScreenWakeLock();
    if (tokenMode) return;
    // Only start background keep-awake video if not already showing an active video slide
    const vidEl = getSlideshowVideo();
    const isPlayingSlideVideo = vidEl && vidEl.style.display !== "none" && !vidEl.paused;
    if (!isPlayingSlideVideo) {
        startKeepAwakeMedia();
    }
}

function showStandbyScreen(status = "No active media assigned") {
    closeTokenDisplay();
    stopLiveStream();
    isSlideshowActive = false;
    document.body.classList.remove("slideshow-active");
    document.getElementById("slideshowContainer").style.display = "none";
    showViewerStatus(status);
}

function viewerRequest(payload) {
    return fetch(SERVER_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
    });
}

function stopLiveStream() {
    clearTimeout(streamStartupTimer);
    streamStartupTimer = null;
    if (!liveStreamUrl) return;
    liveStreamUrl = null;
    const video = getSlideshowVideo();
    video.onplaying = null;
    video.onloadeddata = null;
    video.onloadedmetadata = null;
    video.onwaiting = null;
    video.onerror = null;
    if (browserHlsPlayer) {
        browserHlsPlayer.destroy();
        browserHlsPlayer = null;
    }
    releaseMediaResources();
}

function applyLiveStream(stream, playbackState) {
    if (!stream || !stream.url) {
        if (stream && stream.state === "empty") showStandbyScreen();
        else if (stream && stream.state === "preparing") showStandbyScreen("Preparing the live stream");
        else if (stream && stream.state === "error") showStandbyScreen("Live stream unavailable");
        else showStandbyScreen("Getting your screen ready");
        return;
    }
    if (Date.now() < streamRetryAt) return;

    const video = getSlideshowVideo();
    if (!video) return;
    const nativeHls = video.canPlayType("application/vnd.apple.mpegurl") || video.canPlayType("application/x-mpegURL");
    const useBrowserHls = window.Hls && window.Hls.isSupported();
    if (!nativeHls && !useBrowserHls) {
        showStandbyScreen("Live streaming unsupported");
        return;
    }
    if (liveStreamUrl === stream.url) {
        if (isPaused !== (playbackState === "paused")) setPlaybackState(playbackState);
        return true;
    }

    stopLiveStream();
    releaseMediaResources();
    liveStreamUrl = stream.url;
    isSlideshowActive = true;
    document.body.classList.add("slideshow-active", "hide-cursor");
    showViewerStatus(DEFAULT_LOADING_TEXT);
    document.getElementById("slideshowContainer").style.display = "flex";
    video.style.display = "block";
    requestScreenWakeLock();

    function reconnect() {
        if (liveStreamUrl !== stream.url) return;
        streamRetryAt = Date.now() + 5000;
        showStandbyScreen("Reconnecting to the live stream");
    }

    function watchBuffering() {
        if (!isPaused && streamStartupTimer === null) streamStartupTimer = setTimeout(reconnect, 20000);
    }

    video.onplaying = () => {
        clearTimeout(streamStartupTimer);
        streamStartupTimer = null;
        if (!isPaused) document.getElementById("viewer_status_screen").hidden = true;
    };
    video.onwaiting = watchBuffering;
    video.onerror = reconnect;
    let startingPlayback = false;
    function startPlayback() {
        if (liveStreamUrl !== stream.url || isPaused || startingPlayback || !video.paused) return;
        startingPlayback = true;
        const play = video.play();
        if (play) {
            play.then(() => { startingPlayback = false; }, error => {
                startingPlayback = false;
                if (error.name !== "AbortError" && !isPaused) reconnect();
            });
        } else {
            startingPlayback = false;
        }
    }
    video.onloadedmetadata = startPlayback;
    isPaused = playbackState === "paused";
    video.autoplay = !isPaused;
    if (!useBrowserHls) {
        video.src = stream.url;
        startPlayback();
    } else {
        browserHlsPlayer = new window.Hls();
        browserHlsPlayer.on(window.Hls.Events.MANIFEST_PARSED, startPlayback);
        browserHlsPlayer.on(window.Hls.Events.ERROR, (_event, data) => {
            if (data.fatal) reconnect();
        });
        browserHlsPlayer.on(window.Hls.Events.MEDIA_ATTACHED, () => {
            if (liveStreamUrl === stream.url) browserHlsPlayer.loadSource(stream.url);
        });
        browserHlsPlayer.attachMedia(video);
    }
    setPlaybackState(playbackState || "playing");
    if (!isPaused) watchBuffering();
    return true;
}

function startViewerConnection(mirrorId) {
    const generation = ++connectionGeneration;
    clearTimeout(streamPollTimer);
    stopLiveStream();
    closeTokenDisplay();
    streamRetryAt = 0;
    savedMirrorId = mirrorId;
    showViewerStatus(DEFAULT_LOADING_TEXT);

    var refreshing = false;
    var refreshQueued = false;
    function refreshOnTokenEvent() {
        if (refreshing) {
            refreshQueued = true;
        } else {
            clearTimeout(streamPollTimer);
            refresh(false);
        }
    }

    const refresh = async (initial) => {
        refreshing = true;
        let refreshDelay = 5000;
        try {
            const response = await viewerRequest({ service: initial ? "login" : "GetLiveStream", mirror_id: mirrorId });
            if (generation !== connectionGeneration) return;
            if (response.ok) {
                const data = await response.json();
                if (generation !== connectionGeneration) return;
                saveMirrorId(mirrorId);
                if (data.screen_type === "token") {
                    renderTokenDisplay(data.token_display);
                    connectTokenMqtt(window.MIRRORLINK_MQTT_URL || data.mqtt_url, mirrorId, generation, refreshOnTokenEvent);
                } else {
                    if (tokenMode) closeTokenDisplay();
                    applyLiveStream(data.stream, data.playback_state);
                }
                if (data.stream && data.stream.state === "preparing" && !data.stream.url) refreshDelay = 1500;
            } else if (response.status === 402) {
                showStandbyScreen("Subscription inactive");
            } else if (response.status === 423) {
                showStandbyScreen("Screen inactive");
            } else if (response.status === 410) {
                showStandbyScreen("Live stream unavailable");
                return;
            } else if (response.status === 404) {
                closeTokenDisplay();
                stopLiveStream();
                savedMirrorId = "";
                try { localStorage.removeItem(SAVED_MIRROR_KEY); } catch (error) {}
                const url = new URL(window.location.href);
                url.searchParams.delete("mirror_id");
                window.history.replaceState(null, "", url.href);
                showPairingCode();
                return;
            } else if (!liveStreamUrl && !tokenMode) {
                showStandbyScreen("Waiting for the streaming server");
            }
        } catch (error) {
            if (generation === connectionGeneration && !liveStreamUrl && !tokenMode) {
                showStandbyScreen("Waiting for the streaming server");
            }
        }
        refreshing = false;
        if (generation === connectionGeneration) {
            if (refreshQueued) {
                refreshQueued = false;
                refresh(false);
                return;
            }
            const jitter = Math.random() * refreshDelay * 0.2;
            streamPollTimer = setTimeout(() => refresh(false), refreshDelay + jitter);
        }
    };
    refresh(true);
}

function saveMirrorId(mirrorId) {
    try {
        localStorage.setItem(SAVED_MIRROR_KEY, mirrorId);
    } catch (err) { }
}

async function showPairingCode() {
    const qr = document.getElementById("pairing_qr");
    showViewerStatus("Preparing pairing code…");

    try {
        let previous = {};
        try {
            previous = JSON.parse(sessionStorage.getItem(PAIRING_SESSION_KEY)) || {};
        } catch (err) { }
        const response = await viewerRequest({
            service: "StartPairing",
            previous_code: previous.code,
            previous_key: previous.viewer_key
        });
        if (!response.ok) throw new Error("Could not create a pairing code.");

        const { code, viewer_key } = await response.json();
        try {
            sessionStorage.setItem(PAIRING_SESSION_KEY, JSON.stringify({ code, viewer_key }));
        } catch (err) { }
        // The pairing payload is ASCII. Pass bytes for older TV browsers without TextEncoder.
        const payload = "screenpilot-pair:" + code;
        const bytes = new Uint8Array(payload.length);
        for (let index = 0; index < payload.length; index++) {
            bytes[index] = payload.charCodeAt(index);
        }
        const segments = [{ data: bytes, mode: "byte" }];
        const margin = 4;
        const qrCode = window.ScreenPilotQRCode;
        const moduleCount = qrCode.create(segments).modules.size;
        await qrCode.toCanvas(qr, segments, { width: 260, margin });
        // Align the visible modules while keeping the QR quiet zone intact.
        const offset = (100 * margin) / (moduleCount + 2 * margin);
        qr.style.setProperty("--pairing-qr-offset", `${offset}%`);
        showViewerStatus("Pair this TV", true);

        while (true) {
            const check = await viewerRequest({ service: "PairingStatus", code, viewer_key }).catch(() => null);
            if (check && check.status >= 400 && check.status < 500) break;
            if (check && check.ok) {
                const { mirror_id } = await check.json();
                if (MIRROR_ID_PATTERN.test(mirror_id)) {
                    saveMirrorId(mirror_id);
                    startViewerConnection(mirror_id);
                    return;
                }
            }
            await new Promise(resolve => setTimeout(resolve, 1500));
        }
        setTimeout(showPairingCode, 0);
    } catch (err) {
        showViewerStatus("Waiting for the pairing server…");
        setTimeout(showPairingCode, 5000);
    }
}

function startFreeStreamer(category) {
    isFreeStreamer = true;
    document.body.classList.add("freestreamer");
    if (window.self !== window.top) document.body.classList.add("freestreamer-embed");
    document.title = "FreeStreamer | ScreenPilot";

    function poll() {
        viewerRequest({ service: "GetFreeStreamer", category: category }).then(function (response) {
            if (response.status === 404) {
                showStandbyScreen("FreeStreamer channel offline");
                return;
            }
            if (!response.ok) throw new Error("FreeStreamer request failed");
            return response.json().then(function (data) {
                if (data.stream && data.stream.url) {
                    applyLiveStream(data.stream, "playing");
                } else {
                    showStandbyScreen("Preparing the live stream");
                }
            });
        }).catch(function () {
            if (!liveStreamUrl) showStandbyScreen("Waiting for the streaming server");
        }).then(function () {
            streamPollTimer = setTimeout(poll, liveStreamUrl ? 15000 : 5000);
        });
    }
    poll();
}

function initAutoConnect() {
    const url = new URL(window.location.href);
    if (url.searchParams.has("freestreamer")) {
        startFreeStreamer(url.searchParams.get("freestreamer"));
        return;
    }
    const linkedId = url.searchParams.get("mirror_id");
    if (linkedId === DEMO_MIRROR_ID || MIRROR_ID_PATTERN.test(linkedId)) {
        startViewerConnection(linkedId);
        return;
    }
    let storedId;
    try {
        storedId = localStorage.getItem(SAVED_MIRROR_KEY);
    } catch (err) { }
    if (MIRROR_ID_PATTERN.test(storedId)) {
        startViewerConnection(storedId);
    } else {
        showPairingCode();
    }
}

document.addEventListener("DOMContentLoaded", initAutoConnect, { once: true });

function isIOSDevice() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isIPhoneDevice() {
    return /iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1 && window.innerWidth < 600);
}

function isStandaloneMode() {
    return (window.navigator.standalone === true) ||
        window.matchMedia('(display-mode: standalone)').matches;
}

function checkFullscreenKioskPrompt() {
    if (isFreeStreamer) return;
    // Notch / fullscreen floating prompt disabled to keep presentation display completely clean
    const prompt = document.getElementById("kiosk-fullscreen-prompt");
    if (prompt) prompt.remove();
}

function enterFullscreen() {
    if (isFreeStreamer) return;
    const docEl = document.documentElement;
    const isFs = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement);
    if (isFs || isStandaloneMode()) {
        const prompt = document.getElementById("kiosk-fullscreen-prompt");
        if (prompt) prompt.remove();
        return;
    }

    try {
        window.scrollTo(0, 1);
    } catch (e) { }

    const req = docEl.requestFullscreen ||
        docEl.webkitRequestFullscreen ||
        docEl.webkitRequestFullScreen ||
        docEl.mozRequestFullScreen ||
        docEl.msRequestFullscreen;

    if (req) {
        try {
            const p = req.call(docEl);
            if (p && typeof p.then === 'function') {
                p.then(() => {
                    const prompt = document.getElementById("kiosk-fullscreen-prompt");
                    if (prompt) prompt.remove();
                    document.body.classList.add("hide-cursor");
                }).catch(() => { });
            } else {
                // Synchronous WebKit/Safari
                const prompt = document.getElementById("kiosk-fullscreen-prompt");
                if (prompt) prompt.remove();
                document.body.classList.add("hide-cursor");
            }
        } catch (e) {
            console.warn("Fullscreen request error:", e);
        }
    } else if (isIPhoneDevice()) {
        // iPhone Safari doesn't support DOM requestFullscreen; try native video fullscreen if playing
        const vidEl = getSlideshowVideo();
        if (vidEl && vidEl.style.display !== "none" && typeof vidEl.webkitEnterFullscreen === "function") {
            try {
                vidEl.webkitEnterFullscreen();
            } catch (e) { }
        }
        const prompt = document.getElementById("kiosk-fullscreen-prompt");
        if (prompt) prompt.remove();
    }
}

function setPlaybackState(targetState) {
    const shouldPause = targetState === "paused" || targetState === "pause";
    const wasPaused = isPaused;
    isPaused = shouldPause;
    const video = getSlideshowVideo();
    if (!liveStreamUrl || !video) return;
    video.autoplay = !shouldPause;

    if (shouldPause) {
        clearTimeout(streamStartupTimer);
        streamStartupTimer = null;
        video.pause();
        showViewerStatus("Playback paused");
    } else if (wasPaused) {
        showViewerStatus("Resuming playback…");
        const play = video.play();
        if (play) play.catch(() => {});
    }
}

// User Gesture listeners for kiosk full-screen and keep-awake activation
["click", "touchend"].forEach(evt => {
    document.addEventListener(evt, () => {
        enterFullscreen();
        enableKeepAwake();
    }, { passive: true });
});

["visibilitychange", "fullscreenchange", "webkitfullscreenchange", "mozfullscreenchange", "MSFullscreenChange"].forEach(evt => {
    document.addEventListener(evt, () => {
        const isFs = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement);
        const prompt = document.getElementById("kiosk-fullscreen-prompt");
        if (isFs) {
            if (prompt) prompt.remove();
            document.body.classList.add("hide-cursor");
        } else if (isSlideshowActive) {
            checkFullscreenKioskPrompt();
        }
        if (document.visibilityState === "visible" && isSlideshowActive) {
            enableKeepAwake();
        }
    });
});

document.addEventListener("keydown", (e) => {
    if (isFreeStreamer) return;
    enableKeepAwake();
    if (isSlideshowActive) {
        enterFullscreen();
        if (e.key === "p" || e.key === "P" || e.key === " ") {
            e.preventDefault();
            const targetState = isPaused ? "playing" : "paused";
            setPlaybackState(targetState);
            const req = { service: "PlaybackControl", action: targetState, mirror_id: savedMirrorId };
            fetch(SERVER_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(req)
            }).catch(() => { });
        }
    }
});

// Auto-hide mouse cursor after 2 seconds of inactivity
let mouseInactivityTimer = null;
document.addEventListener("mousemove", () => {
    if (!isSlideshowActive) return;
    document.body.classList.remove("hide-cursor");
    if (mouseInactivityTimer) clearTimeout(mouseInactivityTimer);
    mouseInactivityTimer = setTimeout(() => {
        if (isSlideshowActive) {
            document.body.classList.add("hide-cursor");
        }
    }, 2000);
});

// Periodic keep-awake watchdog: ensures screen saver / display sleep remains suppressed indefinitely
setInterval(() => {
    if (isSlideshowActive && !isPaused) {
        enableKeepAwake();
    }
}, 30000);

// Enterprise Signage Best Practice: 24-Hour clean memory cycle (prevents browser RAM leak accumulation on 24/7 TV panels)
const VIEWER_BOOT_TIMESTAMP = Date.now();
setInterval(() => {
    if (Date.now() - VIEWER_BOOT_TIMESTAMP > 24 * 60 * 60 * 1000) {
        console.log("[Signage Watchdog] 24-hour continuous playback threshold reached. Soft-refreshing to purge RAM.");
        window.location.reload();
    }
}, 30 * 60 * 1000);
