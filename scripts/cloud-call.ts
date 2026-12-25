import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import WebSocket from "ws";

const DEFAULT_PORT = 62000;
const DEFAULT_TIMEOUT = 30000;

type CdpContext = {
    id: number;
    origin?: string;
    name?: string;
};

type CdpRequest = {
    id?: number;
    method?: string;
    params?: any;
    result?: any;
    error?: { message?: string };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const print_help = () => {
    console.log(`Usage: wechat-call <name> [data] [options]

Invoke wx.cloud.callFunction in the connected miniapp's AppService context.

Arguments:
  name                 Cloud function name
  data                 JSON data (default: {}); use @file or - for a file/stdin

Options:
  --port <port>        CDP proxy port (default: ${DEFAULT_PORT})
  --appid <id>         Target miniapp appid or connection id (default: last connected)
  --timeout <ms>       Timeout (default: ${DEFAULT_TIMEOUT})
  --full               Print the whole { errMsg, result } response
  -h, --help           Show this help message`);
};

const read_data = (input: string | undefined) => {
    if (input === undefined || input === "") return {};
    let raw = input;
    if (raw === "-") {
        raw = readFileSync(0, "utf8");
    } else if (raw.startsWith("@")) {
        raw = readFileSync(raw.slice(1), "utf8");
    }
    try {
        return JSON.parse(raw);
    } catch (e) {
        throw new Error(
            "invalid data JSON: " + (e instanceof Error ? e.message : String(e)),
        );
    }
};

const main = async () => {
    const { values, positionals } = parseArgs({
        args: process.argv.slice(2),
        options: {
            port: { type: "string", default: String(DEFAULT_PORT) },
            appid: { type: "string" },
            timeout: { type: "string", default: String(DEFAULT_TIMEOUT) },
            full: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
        },
        allowPositionals: true,
    });

    if (values.help) {
        print_help();
        return;
    }
    const name = positionals[0];
    if (!name || positionals.length > 2) {
        print_help();
        process.exitCode = 1;
        return;
    }

    const data = read_data(positionals[1]);
    const port = Number(values.port);
    const timeout = Number(values.timeout);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("invalid --port: " + values.port);
    }
    if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new Error("invalid --timeout: " + values.timeout);
    }

    const path = values.appid ? "/" + encodeURIComponent(values.appid) : "";
    const url = "ws://127.0.0.1:" + port + path;
    const deadline = Date.now() + timeout;
    const ws = new WebSocket(url);

    let id = 0;
    const pending = new Map<
        number,
        { resolve: (value: any) => void; reject: (error: Error) => void }
    >();
    const contexts: CdpContext[] = [];

    const send = (method: string, params?: object) =>
        new Promise<any>((resolve, reject) => {
            const request_id = ++id;
            pending.set(request_id, { resolve, reject });
            ws.send(
                JSON.stringify({ id: request_id, method, params }),
                (error) => {
                    if (error) {
                        pending.delete(request_id);
                        reject(error);
                    }
                },
            );
        });

    ws.on("message", (raw) => {
        let message: CdpRequest;
        try {
            message = JSON.parse(raw.toString());
        } catch {
            return;
        }
        if (typeof message.id === "number") {
            const item = pending.get(message.id);
            if (!item) return;
            pending.delete(message.id);
            if (message.error) {
                item.reject(new Error(message.error.message || "CDP error"));
            } else {
                item.resolve(message.result);
            }
            return;
        }
        if (message.method === "Runtime.executionContextCreated") {
            const context = message.params?.context;
            if (typeof context?.id === "number") {
                contexts.push({
                    id: context.id,
                    origin: context.origin,
                    name: context.name,
                });
            }
        }
    });
    ws.on("close", () => {
        for (const item of pending.values()) {
            item.reject(new Error("connection closed"));
        }
        pending.clear();
    });

    const timer = setTimeout(() => {
        console.error("[wechat-call] timed out after " + timeout + "ms");
        try {
            ws.terminate();
        } catch {}
        process.exit(1);
    }, timeout);

    try {
        await new Promise<void>((resolve, reject) => {
            ws.once("open", () => resolve());
            ws.once("error", (error) => reject(error));
        });
        await send("Runtime.enable", {});

        const evaluate = async (
            context_id: number,
            expression: string,
            await_promise: boolean,
        ) => {
            const response = await send("Runtime.evaluate", {
                contextId: context_id,
                expression,
                returnByValue: true,
                awaitPromise: await_promise,
            });
            if (response?.exceptionDetails) {
                const details = response.exceptionDetails;
                const description =
                    details.exception?.description ||
                    details.text ||
                    "Runtime.evaluate failed";
                throw new Error(String(description));
            }
            return response?.result?.value;
        };

        const probe = `(function () {
            try {
                if (typeof wx !== "object" || !wx || !wx.cloud) return "no";
                if (typeof wx.cloud.callFunction !== "function") return "no";
                if (wx.cloud.callFunction.__wmpfCloudLogged === true) return "logged";
                return "cloud";
            } catch (e) {
                return "no";
            }
        })()`;

        let context_id: number | undefined;
        while (Date.now() < deadline) {
            let first_cloud: number | undefined;
            for (const context of contexts.slice()) {
                let state: unknown;
                try {
                    state = await evaluate(context.id, probe, false);
                } catch {
                    continue;
                }
                if (state === "logged") {
                    context_id = context.id;
                    break;
                }
                if (state === "cloud" && first_cloud === undefined) {
                    first_cloud = context.id;
                }
            }
            if (context_id === undefined) context_id = first_cloud;
            if (context_id !== undefined) break;
            await sleep(300);
        }
        if (context_id === undefined) {
            throw new Error(
                "未找到 AppService 上下文：请确认调试器正在运行，并且小程序已经打开",
            );
        }

        const expression = `new Promise(function (resolve) {
            function fail(error) {
                var info = {
                    message: String(
                        (error && (error.errMsg || error.message)) || error
                    ),
                };
                if (error && typeof error === "object") {
                    if (error.errMsg !== undefined) info.errMsg = String(error.errMsg);
                    if (error.errCode !== undefined) info.errCode = error.errCode;
                    if (error.message !== undefined) info.message = String(error.message);
                    if (error.code !== undefined) info.code = error.code;
                }
                resolve({ __wmpfCloudCallError: info });
            }
            try {
                var result = wx.cloud.callFunction({
                    name: ${JSON.stringify(name)},
                    data: ${JSON.stringify(data)},
                });
                if (result && typeof result.then === "function") {
                    result.then(function (value) {
                        resolve({ ok: true, value: value });
                    }, fail);
                } else if (result !== undefined) {
                    resolve({ ok: true, value: result });
                } else {
                    fail(new Error("wx.cloud.callFunction did not return a Promise"));
                }
            } catch (error) {
                fail(error);
            }
        })`;

        const outcome = (await evaluate(context_id, expression, true)) as
            | { ok?: boolean; value?: any; __wmpfCloudCallError?: any }
            | undefined;
        if (!outcome) {
            throw new Error("cloud function call returned no outcome");
        }
        if (outcome.__wmpfCloudCallError) {
            const error = outcome.__wmpfCloudCallError;
            console.error(
                "[wechat-call] " +
                    (error.errMsg || error.message || JSON.stringify(error)),
            );
            process.exitCode = 1;
            return;
        }

        const response = outcome.value;
        const output =
            !values.full &&
            response &&
            typeof response === "object" &&
            !Array.isArray(response) &&
            "result" in response
                ? response.result
                : response;
        if (typeof output === "string") {
            console.log(output);
        } else {
            console.log(JSON.stringify(output, null, 2));
        }
    } finally {
        clearTimeout(timer);
        try {
            ws.close();
        } catch {}
    }
};

main().catch((error) => {
    console.error(
        "[wechat-call] " + (error instanceof Error ? error.message : String(error)),
    );
    process.exit(1);
});
