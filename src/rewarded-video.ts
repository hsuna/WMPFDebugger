import type { MiniApp } from "../plugin-api";
import type { Logger } from "./logger";
import { DebugServer } from "./miniapp";

// Installed in the appservice JS context. It replaces wx.createRewardedVideoAd
// with a local mock whose show() immediately emits onClose({ isEnded: true }).
const MOCK_SCRIPT = `(function () {
    if (typeof wx !== "object" || wx === null) return "no-wx";
    if (wx.__wmpfMockRewardedVideoAd) return "already";
    if (typeof wx.createRewardedVideoAd !== "function") return "no-api";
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
    Object.defineProperty(wx, "createRewardedVideoAd", {
        value: fakeCreate,
        configurable: true,
        writable: true,
        enumerable: true,
    });
    Object.defineProperty(wx, "__wmpfMockRewardedVideoAd", {
        value: true,
        configurable: true,
    });
    return "installed";
})()`;

const PROBE_SCRIPT =
    'typeof wx === "object" && wx !== null && typeof wx.createRewardedVideoAd === "function"';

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
    await connection.send("Runtime.enable");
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
