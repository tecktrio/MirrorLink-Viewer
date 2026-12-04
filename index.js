let savedMirrorName = "";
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

function showViewerLoading(title, subtitle) {
    const el = document.getElementById("viewer_loading_screen");
    if (!el) return;
    el.classList.remove("hidden");
    el.style.display = "flex";
    const tEl = document.getElementById("viewer_loading_title");
    if (tEl) {
        tEl.textContent = title || DEFAULT_LOADING_TEXT;
    }
    const sEl = document.getElementById("viewer_loading_sub");
    if (sEl) {
        if (subtitle) {
            sEl.textContent = subtitle;
            sEl.style.display = "block";
        } else {
            sEl.textContent = "";
            sEl.style.display = "none";
        }
    }
}

function hideViewerLoading() {
    const el = document.getElementById("viewer_loading_screen");
    if (!el) return;
    el.classList.add("hidden");
    setTimeout(() => {
        if (el && el.classList.contains("hidden")) {
            el.style.display = "none";
        }
    }, 450);
}

const SERVER_URL = "https://screenpilot.bigburry.com/api/Mirror";
const DEMO_MIRROR_ID = "demo_screen_mock_id";
const MIRROR_ID_PATTERN = /^[a-f0-9]{24}$/i;
const SAVED_MIRROR_KEY = "mirror_saved_id";
const PAIRING_SESSION_KEY = "screenpilot_pairing_session";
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
    requestScreenWakeLock();
    // Only start background keep-awake video if not already showing an active video slide
    const vidEl = getSlideshowVideo();
    const isPlayingSlideVideo = vidEl && vidEl.style.display !== "none" && !vidEl.paused;
    if (!isPlayingSlideVideo) {
        startKeepAwakeMedia();
    }
}

function showStandbyScreen(title = "No media scheduled", detail = "Playback starts when scheduled media is ready.") {
    hideViewerLoading();
    stopLiveStream();
    isSlideshowActive = false;
    document.body.classList.remove("slideshow-active");

    const loadingText = document.getElementById("loadingText");
    const startBanner = document.getElementById("startBanner");
    const loginContainer = document.getElementById("login_container");
    const slideshowContainer = document.getElementById("slideshowContainer");

    if (slideshowContainer) slideshowContainer.style.display = "none";
    if (loginContainer) loginContainer.style.display = "flex";
    if (loadingText) loadingText.style.display = "none";
    if (startBanner) {
        startBanner.innerHTML = `
            <div class="ready-badge" style="border-color: rgba(59, 130, 246, 0.4); background: rgba(59, 130, 246, 0.1); color: #60a5fa;">
                <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:#38bdf8;box-shadow:0 0 8px #38bdf8;"></span>
                <span>Connected to <strong>Mirror</strong></span>
            </div>
            <div class="viewer-standby-copy">
                <p class="viewer-reason-title"></p>
                <p class="viewer-reason-detail"></p>
            </div>
        `;
        startBanner.querySelector("strong").textContent = savedMirrorName || "Mirror";
        startBanner.querySelector(".viewer-reason-title").textContent = title;
        startBanner.querySelector(".viewer-reason-detail").textContent = detail;
        startBanner.style.display = "block";
    }
}

function showSubscriptionInactiveScreen() {
    showStandbyScreen();
    const startBanner = document.getElementById("startBanner");
    if (!startBanner) return;
    startBanner.innerHTML = `
        <div class="viewer-reason-card">
            <span class="viewer-reason-kicker">MIRRORLINK ACCOUNT</span>
            <h2>Subscription inactive</h2>
            <p>This display stopped receiving content because the account subscription is inactive or was not found.</p>
            <ol><li>Sign in to the control panel using the account that owns this mirror.</li><li>Open Pricing and activate the ScreenPilot subscription.</li><li>Return here and reconnect the display.</li></ol>
            <a href="https://screenpilot.bigburry.com/login?next=%2Fpricing" target="_blank" rel="noopener noreferrer">Open control panel <span aria-hidden="true">↗</span></a>
        </div>`;
    startBanner.style.display = "block";
}

function showMirrorInactiveScreen() {
    showStandbyScreen();
    const startBanner = document.getElementById("startBanner");
    if (!startBanner) return;
    startBanner.innerHTML = `
        <div class="viewer-reason-card">
            <span class="viewer-reason-kicker">DISPLAY STATUS</span>
            <h2>Mirror inactive</h2>
            <p>This mirror has been marked inactive, so it cannot receive or play content.</p>
            <ol><li>Sign in to the ScreenPilot control panel.</li><li>Ask the account administrator to reactivate this mirror.</li><li>Reconnect the display after it has been reactivated.</li></ol>
            <a href="https://screenpilot.bigburry.com/login?next=%2Fmanage_mirrors" target="_blank" rel="noopener noreferrer">Open control panel <span aria-hidden="true">↗</span></a>
        </div>`;
    startBanner.style.display = "block";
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
    const indicator = document.getElementById("mirror-pause-indicator");
    if (indicator) indicator.remove();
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
        else if (stream && stream.state === "preparing") showStandbyScreen("Preparing the live stream", "Playback starts automatically when the feed is ready.");
        else if (stream && stream.state === "error") showStandbyScreen("Live stream unavailable", "The server will retry the current timeline.");
        else showStandbyScreen("Waiting for the streaming worker", "The display will connect when the server publishes a feed.");
        return;
    }
    if (Date.now() < streamRetryAt) return;

    const video = getSlideshowVideo();
    if (!video) return;
    const nativeHls = video.canPlayType("application/vnd.apple.mpegurl") || video.canPlayType("application/x-mpegURL");
    if (!nativeHls && !(window.Hls && window.Hls.isSupported())) {
        showStandbyScreen("Live streaming unsupported", "Open this screen in a browser that supports HLS.");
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
    document.getElementById("login_container").style.display = "none";
    document.getElementById("slideshowContainer").style.display = "flex";
    video.style.display = "block";
    requestScreenWakeLock();

    function reconnect() {
        if (liveStreamUrl !== stream.url) return;
        streamRetryAt = Date.now() + 5000;
        showStandbyScreen("Reconnecting to the live stream", "The display will retry automatically.");
    }

    function watchBuffering() {
        if (!isPaused && streamStartupTimer === null) streamStartupTimer = setTimeout(reconnect, 20000);
    }

    video.onplaying = () => {
        clearTimeout(streamStartupTimer);
        streamStartupTimer = null;
        hideViewerLoading();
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
    if (nativeHls) {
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
    if (isPaused) hideViewerLoading();
    else watchBuffering();
    return true;
}

function startViewerConnection(mirrorId) {
    const generation = ++connectionGeneration;
    clearTimeout(streamPollTimer);
    stopLiveStream();
    streamRetryAt = 0;
    savedMirrorId = mirrorId;
    savedMirrorName = "";
    document.getElementById("pairing_panel").hidden = true;
    showViewerLoading(DEFAULT_LOADING_TEXT);

    const refresh = async (initial) => {
        let refreshDelay = 5000;
        try {
            const response = await viewerRequest({ service: initial ? "login" : "GetLiveStream", mirror_id: mirrorId });
            if (generation !== connectionGeneration) return;
            if (response.ok) {
                const data = await response.json();
                if (generation !== connectionGeneration) return;
                savedMirrorName = data.mirror_name || savedMirrorName;
                saveMirrorId(mirrorId);
                applyLiveStream(data.stream, data.playback_state);
                if (data.stream && data.stream.state === "preparing" && !data.stream.url) refreshDelay = 1500;
            } else if (response.status === 402) {
                showSubscriptionInactiveScreen();
            } else if (response.status === 423) {
                showMirrorInactiveScreen();
            } else if (response.status === 410) {
                showStandbyScreen("Live stream unavailable", "This screen does not have an HLS feed.");
                return;
            } else if (response.status === 404) {
                stopLiveStream();
                savedMirrorId = "";
                try { localStorage.removeItem(SAVED_MIRROR_KEY); } catch (error) {}
                const url = new URL(window.location.href);
                url.searchParams.delete("mirror_id");
                window.history.replaceState(null, "", url.href);
                showPairingCode();
                return;
            } else if (!liveStreamUrl) {
                showStandbyScreen("Waiting for the streaming server", "The display will retry automatically.");
            }
        } catch (error) {
            if (generation === connectionGeneration && !liveStreamUrl) {
                showStandbyScreen("Waiting for the streaming server", "The display will retry automatically.");
            }
        }
        if (generation === connectionGeneration) streamPollTimer = setTimeout(() => refresh(false), refreshDelay);
    };
    refresh(true);
}

function saveMirrorId(mirrorId) {
    try {
        localStorage.setItem(SAVED_MIRROR_KEY, mirrorId);
    } catch (err) { }
}

async function showPairingCode() {
    hideViewerLoading();
    document.getElementById("login_container").style.display = "flex";
    document.getElementById("loadingText").style.display = "block";
    document.getElementById("startBanner").style.display = "none";
    document.getElementById("error").textContent = "";
    const panel = document.getElementById("pairing_panel");
    const qr = document.getElementById("pairing_qr");
    const status = document.getElementById("pairing_status");
    panel.hidden = false;
    qr.hidden = true;
    status.textContent = "Preparing a pairing code…";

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
        await window.ScreenPilotQRCode.toCanvas(qr, [{ data: bytes, mode: "byte" }], { width: 260 });
        qr.hidden = false;
        status.textContent = "In ScreenPilot, open Screen Setup, select a screen, and choose Pair TV.";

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
        qr.hidden = true;
        status.textContent = "Could not reach ScreenPilot. Retrying…";
        setTimeout(showPairingCode, 5000);
    }
}

function initAutoConnect() {
    const url = new URL(window.location.href);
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
    // Notch / fullscreen floating prompt disabled to keep presentation display completely clean
    const prompt = document.getElementById("kiosk-fullscreen-prompt");
    if (prompt) prompt.remove();
}

function enterFullscreen() {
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

    let indicator = document.getElementById("mirror-pause-indicator");
    if (shouldPause) {
        clearTimeout(streamStartupTimer);
        streamStartupTimer = null;
        video.pause();
        if (!indicator) {
            indicator = document.createElement("div");
            indicator.id = "mirror-pause-indicator";
            indicator.innerHTML = '<div class="viewer-pause-card"><strong>Playback paused</strong></div>';
            document.body.appendChild(indicator);
        }
    } else {
        if (indicator) indicator.remove();
        if (wasPaused) {
            const play = video.play();
            if (play) play.catch(() => {});
        }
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
