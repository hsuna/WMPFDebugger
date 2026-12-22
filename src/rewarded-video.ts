import type { MiniApp } from "../plugin-api";
import type { Logger } from "./logger";
import { DebugServer } from "./miniapp";

// Installed over the wx API object. It replaces wx.createRewardedVideoAd
// with a local mock whose show() immediately emits onClose({ isEnded: true }).
const MOCK_INSTALL_SOURCE = `function __wmpfInstallRewardedVideoMock(wx) {
    if (!wx || typeof wx !== "object") return "no-wx";
    if (typeof wx.createRewardedVideoAd !== "function") return "no-api";
    if (wx.createRewardedVideoAd.__wmpfMockRewardedVideoAd === true) {
        return "already";
    }
    var fakeCreate = function () {
        var closeListeners = new Set();
        var errorListeners = new Set();
        var loadListeners = new Set();
        var ad = {
            load: function () {
                Array.from(loadListeners).forEach(function (cb) {
                    try { cb({}); } catch (e) {}
                });
                return Promise.resolve();
            },
            show: function () {
                setTimeout(function () {
                    Array.from(closeListeners).forEach(function (cb) {
                        try { cb({ isEnded: true }); } catch (e) {}
                    });
                }, 0);
                return Promise.resolve();
            },
            destroy: function () {
                closeListeners.clear();
                errorListeners.clear();
                loadListeners.clear();
            },
            onClose: function (cb) {
                if (typeof cb === "function") closeListeners.add(cb);
            },
            offClose: function (cb) {
                if (typeof cb === "function") closeListeners.delete(cb);
                else closeListeners.clear();
            },
            onError: function (cb) {
                if (typeof cb === "function") errorListeners.add(cb);
            },
            offError: function (cb) {
                if (typeof cb === "function") errorListeners.delete(cb);
                else errorListeners.clear();
            },
            onLoad: function (cb) {
                if (typeof cb === "function") loadListeners.add(cb);
            },
            offLoad: function (cb) {
                if (typeof cb === "function") loadListeners.delete(cb);
                else loadListeners.clear();
            },
        };
        return ad;
    };
    fakeCreate.__wmpfMockRewardedVideoAd = true;
    var replaced = false;
    try {
        Object.defineProperty(wx, "createRewardedVideoAd", {
            value: fakeCreate,
            configurable: true,
            writable: true,
            enumerable: true,
        });
        if (wx.createRewardedVideoAd === fakeCreate) replaced = true;
    } catch (e) {}
    if (!replaced) {
        try {
            wx.createRewardedVideoAd = fakeCreate;
            replaced = wx.createRewardedVideoAd === fakeCreate;
        } catch (e2) {}
    }
    try {
        Object.defineProperty(wx, "__wmpfMockRewardedVideoAd", {
            value: true,
            configurable: true,
        });
    } catch (e) {
        try {
            wx.__wmpfMockRewardedVideoAd = true;
        } catch (e2) {}
    }
    return replaced ? "installed" : "define-failed";
}`;

// Run in an AppService context, where wx is a global variable.
const MOCK_SCRIPT = `(${MOCK_INSTALL_SOURCE})(typeof wx === "object" ? wx : undefined)`;

const PROBE_SCRIPT =
    'typeof wx === "object" && wx !== null && typeof wx.createRewardedVideoAd === "function"';

// Run in the page's main world. Xiaoyouxi keeps its wx API in same-origin
// iframes (mainContext / gameContext) instead of exposing a global wx in the
// page or in its worker, so walk the frame tree and patch each wx object.
const FRAME_MOCK_SCRIPT = `(function () {
    ${MOCK_INSTALL_SOURCE}
    var results = [];
    var seen = [];
    var patched = [];
    function patch(wx, name) {
        if (!wx || typeof wx !== "object") return;
        if (patched.indexOf(wx) !== -1) return;
        patched.push(wx);
        var result = __wmpfInstallRewardedVideoMock(wx);
        if (result === "installed" || result === "already") {
            results.push(name + ":" + result);
        }
    }
    function walk(win, name) {
        if (!win || seen.indexOf(win) !== -1) return;
        seen.push(win);
        try { patch(win.wx, name); } catch (e) {}
        try {
            if (win.GameGlobal && win.GameGlobal !== win) {
                patch(win.GameGlobal.wx, name);
            }
        } catch (e) {}
        try {
            var frames = win.frames;
            for (var i = 0; i < frames.length; i++) {
                walk(frames[i], name + "/" + i);
            }
        } catch (e) {}
    }
    walk(window, "root");
    return JSON.stringify(results);
})()`;

const parse_frame_results = (value: unknown): string[] => {
    if (typeof value !== "string") return [];
    try {
        const parsed = JSON.parse(value) as unknown;
        return Array.isArray(parsed)
            ? parsed.filter((item): item is string => typeof item === "string")
            : [];
    } catch {
        return [];
    }
};

const attach_miniapp = async (miniapp: MiniApp, logger: Logger) => {
    const connection = await miniapp.connect();
    const injected = new Set<number>();
    const label = miniapp.appId ?? miniapp.id;

    const inject = async (contextId: number) => {
        if (injected.has(contextId) || connection.closed) return;
        try {
            const probe = (await connection.send("Runtime.evaluate", {
                contextId,
                expression: PROBE_SCRIPT,
                returnByValue: true,
            })) as { result?: { value?: unknown } };
            if (probe?.result?.value !== true) return;

            const result = (await connection.send("Runtime.evaluate", {
                contextId,
                expression: MOCK_SCRIPT,
                awaitPromise: true,
                returnByValue: true,
            })) as {
                result?: { value?: unknown };
                exceptionDetails?: unknown;
            };
            if (result?.exceptionDetails) {
                logger.error("[mock-ad] inject failed:", result.exceptionDetails);
                return;
            }
            injected.add(contextId);
            if (result?.result?.value === "installed") {
                logger.info(
                    `[mock-ad] rewarded video auto-complete enabled for ${label} (context ${contextId})`,
                );
            }
        } catch (e) {
            if (!miniapp.closed) {
                logger.error("[mock-ad] inject error:", e);
            }
        }
    };

    const inject_frames = async (): Promise<void> => {
        if (connection.closed) return;
        try {
            const result = (await connection.send("Runtime.evaluate", {
                expression: FRAME_MOCK_SCRIPT,
                returnByValue: true,
            })) as { result?: { value?: unknown } };
            for (const entry of parse_frame_results(result?.result?.value)) {
                if (!entry.endsWith(":installed")) continue;
                const frame = entry.slice(0, -":installed".length);
                logger.info(
                    `[mock-ad] rewarded video auto-complete enabled for ${label} (frame ${frame})`,
                );
            }
        } catch {
            // Not every page exposes child frames; the next poll retries.
        }
    };

    connection.onEvent((event) => {
        if (event.method === "Runtime.executionContextCreated") {
            const context = (event.params as { context?: { id?: number } })
                .context;
            if (typeof context?.id === "number") {
                void inject(context.id);
            }
        }
    });
    miniapp.onClose(() => connection.close());

    let stopped = false;
    let pollTimer: NodeJS.Timeout | undefined;
    const poll = async () => {
        if (stopped) return;
        await inject_frames();
        if (stopped) return;
        pollTimer = setTimeout(() => void poll(), 500);
    };
    connection.onClose(() => {
        stopped = true;
        if (pollTimer) clearTimeout(pollTimer);
    });

    await connection.send("Runtime.enable");
    void poll();
};

type MockRewardedVideo = {
    close: () => void;
};

const start_mock_rewarded_video = (
    debugServer: DebugServer,
    logger: Logger,
): MockRewardedVideo => {
    const attached = new Set<string>();
    const attach = (miniapp: MiniApp) => {
        if (attached.has(miniapp.id)) return;
        attached.add(miniapp.id);
        void attach_miniapp(miniapp, logger).catch((e) => {
            if (!miniapp.closed) {
                logger.error("[mock-ad] attach failed:", e);
            }
        });
    };
    debugServer.miniapps.forEach(attach);
    const subscription = debugServer.onMiniApp(attach);
    return { close: () => subscription.dispose() };
};

export { start_mock_rewarded_video, MockRewardedVideo };
