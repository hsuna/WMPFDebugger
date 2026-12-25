import type { MiniApp } from "../plugin-api";
import type { Logger } from "./logger";
import { DebugServer } from "./miniapp";

const CLOUD_PREFIX = "[wmpf-cloud] ";

// Installed in the AppService context. wx.cloud.callFunction goes through the
// native cloud channel and does not emit CDP Network events, so wrap it to
// report the call and its outcome through console (visible in DevTools and
// forwarded to the debugger log).
const CLOUD_SCRIPT = `(function () {
    if (typeof wx !== "object" || wx === null) return "no-wx";
    if (!wx.cloud || typeof wx.cloud !== "object") return "no-cloud";
    var cloud = wx.cloud;
    if (typeof cloud.callFunction !== "function") return "no-api";
    if (cloud.callFunction.__wmpfCloudLogged === true) return "already";
    var original = cloud.callFunction;
    function preview(value, limit) {
        try {
            var seen = [];
            var text = JSON.stringify(value, function (key, item) {
                if (typeof item === "function") {
                    return "[Function " + (item.name || "anonymous") + "]";
                }
                if (typeof item === "bigint") return String(item) + "n";
                if (typeof item === "undefined") return "[undefined]";
                if (typeof item === "object" && item !== null) {
                    if (seen.indexOf(item) !== -1) return "[Circular]";
                    seen.push(item);
                }
                return item;
            });
            if (typeof text !== "string") text = String(value);
            if (text.length > limit) {
                return text.slice(0, limit) + "...(" + text.length + " chars)";
            }
            return text;
        } catch (e) {
            try {
                return String(value);
            } catch (e2) {
                return "[unserializable]";
            }
        }
    }
    function describe(error) {
        if (!error) return String(error);
        if (typeof error === "object") {
            var info = {};
            if (error.errCode !== undefined) info.errCode = error.errCode;
            if (error.errMsg !== undefined) info.errMsg = error.errMsg;
            if (error.message !== undefined) info.message = error.message;
            if (error.code !== undefined) info.code = error.code;
            if (Object.keys(info).length > 0) return info;
        }
        return String(error);
    }
    function report(kind, payload) {
        var line = "[wmpf-cloud] " + kind + " " + preview(payload, 4000);
        try {
            var queue = wx.__wmpfCloudQueue;
            if (!Array.isArray(queue)) {
                queue = [];
                Object.defineProperty(wx, "__wmpfCloudQueue", {
                    value: queue,
                    configurable: true,
                });
            }
            if (queue.length < 500) queue.push(line);
        } catch (e) {}
        try {
            console.log(line);
        } catch (e) {}
    }
    var wrapped = function (options) {
        var started = Date.now();
        var name = options && options.name;
        report("call", { name: name, data: options && options.data });
        var reported = false;
        function finish(kind, payload) {
            if (reported) return;
            reported = true;
            report(kind, payload);
        }
        function hasCallback(method) {
            return !!options && typeof options === "object" && typeof options[method] === "function";
        }
        var forwarded = options;
        var usesCallbacks = hasCallback("success") || hasCallback("fail");
        if (usesCallbacks) {
            try {
                forwarded = Object.assign({}, options);
                if (hasCallback("success")) {
                    forwarded.success = function (value) {
                        finish("ok", {
                            name: name,
                            ms: Date.now() - started,
                            result: value,
                        });
                        return options.success.apply(this, arguments);
                    };
                }
                if (hasCallback("fail")) {
                    forwarded.fail = function (error) {
                        finish("fail", {
                            name: name,
                            ms: Date.now() - started,
                            error: describe(error),
                        });
                        return options.fail.apply(this, arguments);
                    };
                }
            } catch (e) {
                forwarded = options;
                usesCallbacks = false;
            }
        }
        var result;
        try {
            result =
                forwarded === options
                    ? original.apply(this, arguments)
                    : original.call(this, forwarded);
        } catch (error) {
            finish("fail", {
                name: name,
                ms: Date.now() - started,
                error: describe(error),
            });
            throw error;
        }
        if (result && typeof result.then === "function") {
            return result.then(function (value) {
                finish("ok", {
                    name: name,
                    ms: Date.now() - started,
                    result: value,
                });
                return value;
            }, function (error) {
                finish("fail", {
                    name: name,
                    ms: Date.now() - started,
                    error: describe(error),
                });
                throw error;
            });
        }
        // A callback-style call returns undefined synchronously; the result is
        // delivered to options.success/fail instead of a Promise.
        if (!usesCallbacks) {
            finish("ok", {
                name: name,
                ms: Date.now() - started,
                result: result,
            });
        }
        return result;
    };
    wrapped.__wmpfCloudLogged = true;
    var replaced = false;
    try {
        Object.defineProperty(cloud, "callFunction", {
            value: wrapped,
            configurable: true,
            writable: true,
            enumerable: true,
        });
        replaced = cloud.callFunction === wrapped;
    } catch (e) {}
    if (!replaced) {
        try {
            cloud.callFunction = wrapped;
            replaced = cloud.callFunction === wrapped;
        } catch (e2) {}
    }
    return replaced ? "installed" : "define-failed";
})()`;

const DRAIN_SCRIPT = `(function () {
    try {
        if (typeof wx !== "object" || wx === null) return "[]";
        var queue = wx.__wmpfCloudQueue;
        if (!Array.isArray(queue) || queue.length === 0) return "[]";
        return JSON.stringify(queue.splice(0, 100));
    } catch (e) {
        return "[]";
    }
})()`;

const attach_miniapp = async (miniapp: MiniApp, logger: Logger) => {
    const connection = await miniapp.connect();
    const injected = new Set<number>();
    const retryTimers = new Map<number, NodeJS.Timeout>();
    const label = miniapp.appId ?? miniapp.id;
    let stopped = false;
    let pageContextId: number | undefined;
    const defaultContexts: number[] = [];

    const inject = async (contextId: number, attempt = 0): Promise<void> => {
        if (stopped || connection.closed || injected.has(contextId)) return;
        try {
            const result = (await connection.send("Runtime.evaluate", {
                contextId,
                expression: CLOUD_SCRIPT,
                awaitPromise: true,
                returnByValue: true,
            })) as {
                result?: { value?: unknown };
                exceptionDetails?: unknown;
            };
            const value = result?.result?.value;
            if (value === "installed") {
                injected.add(contextId);
                logger.info(
                    `[cloud] cloud function calls will be logged for ${label} (context ${contextId})`,
                );
                return;
            }
            if (value === "already") {
                injected.add(contextId);
                return;
            }
            // wx.cloud may not be created yet while the context is starting.
            if (attempt < 20 && (value === "no-cloud" || value === "no-api" || !!result?.exceptionDetails)) {
                const timer = setTimeout(() => {
                    retryTimers.delete(contextId);
                    void inject(contextId, attempt + 1);
                }, 500);
                retryTimers.set(contextId, timer);
            }
        } catch {
            // contexts can disappear while the page reloads
        }
    };

    connection.onEvent((event) => {
        if (event.method === "Runtime.executionContextsCleared") {
            injected.clear();
            defaultContexts.length = 0;
            pageContextId = undefined;
            return;
        }
        if (event.method === "Runtime.executionContextCreated") {
            const context = (event.params as {
                context?: {
                    id?: number;
                    origin?: string;
                    auxData?: {
                        isDefault?: boolean;
                        type?: string;
                        frameId?: string;
                    };
                };
            })?.context;
            if (typeof context?.id !== "number") return;
            if (
                context.auxData?.isDefault &&
                typeof context.origin === "string" &&
                context.origin.startsWith("https://servicewechat.com")
            ) {
                if (!defaultContexts.includes(context.id)) {
                    defaultContexts.push(context.id);
                }
                if (context.auxData.frameId === miniapp.target.targetId) {
                    pageContextId = context.id;
                }
            }
            void inject(context.id);
        }
    });
    miniapp.onClose(() => connection.close());

    let pollTimer: NodeJS.Timeout | undefined;
    const drain = async () => {
        if (stopped || connection.closed) return;
        for (const contextId of injected) {
            if (stopped || connection.closed) return;
            try {
                const result = (await connection.send("Runtime.evaluate", {
                    contextId,
                    expression: DRAIN_SCRIPT,
                    returnByValue: true,
                })) as { result?: { value?: unknown } };
                const value = result?.result?.value;
                if (typeof value !== "string" || value === "[]") continue;
                const lines = JSON.parse(value) as unknown;
                if (!Array.isArray(lines)) continue;
                const valid = lines.filter(
                    (line): line is string =>
                        typeof line === "string" &&
                        line.startsWith(CLOUD_PREFIX),
                );
                if (valid.length === 0) continue;
                for (const line of valid) {
                    logger.info(line);
                }
                // AppService console events are not forwarded to CDP clients,
                // so replay them in the page context for DevTools Console.
                const consoleContextId =
                    pageContextId ??
                    defaultContexts.find((id) => !injected.has(id)) ??
                    defaultContexts[0];
                if (consoleContextId !== undefined) {
                    const expression = valid
                        .map((line) => `console.log(${JSON.stringify(line)})`)
                        .join(";\n");
                    try {
                        await connection.send("Runtime.evaluate", {
                            contextId: consoleContextId,
                            expression,
                            returnByValue: true,
                        });
                    } catch {
                        // the page context can disappear while reloading
                    }
                }
            } catch {
                // the context can disappear while reloading
            }
        }
    };
    const poll = async () => {
        if (stopped) return;
        await drain();
        if (stopped) return;
        pollTimer = setTimeout(() => void poll(), 300);
    };
    connection.onClose(() => {
        stopped = true;
        if (pollTimer) clearTimeout(pollTimer);
        for (const timer of retryTimers.values()) clearTimeout(timer);
        retryTimers.clear();
    });
    await connection.send("Runtime.enable");
    void poll();
};

type CloudFunctionLogging = {
    close: () => void;
};

const start_cloud_function_logging = (
    debugServer: DebugServer,
    logger: Logger,
): CloudFunctionLogging => {
    const attached = new Set<string>();
    const attach = (miniapp: MiniApp) => {
        if (attached.has(miniapp.id)) return;
        attached.add(miniapp.id);
        void attach_miniapp(miniapp, logger).catch((e) => {
            if (!miniapp.closed) {
                logger.error("[cloud] attach failed:", e);
            }
        });
    };
    debugServer.miniapps.forEach(attach);
    const subscription = debugServer.onMiniApp(attach);
    return { close: () => subscription.dispose() };
};

export { start_cloud_function_logging, CloudFunctionLogging };
