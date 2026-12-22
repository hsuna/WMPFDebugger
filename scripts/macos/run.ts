// Prepare a patched copy of WeChat.app, launch it, and start WMPFDebugger.
// usage: yarn macos [--wechat-app <path>] [--runtime-dir <path>] [--refresh] [--setup-only]
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const projectRoot = path.resolve(__dirname, "../..");
const RUNTIME_SCHEMA = 1;
const PATCH_OFFSET = 0x22fe4;
const ORIGINAL_PATCH_BYTES = Buffer.from("e00200b4ff8301d1", "hex");
const PATCH_BYTES = Buffer.from("00008052c0035fd6", "hex");
const ARM64_CPUTYPE = 0x0100000c;

type WechatProcess = { pid: number; command: string };
type Marker = {
    schema: number;
    source: string;
    version: number;
    fingerprint: string;
};

const log = (message: string) => {
    console.log("[macos] " + message);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const run = (command: string, args: string[], stdio: "pipe" | "inherit" = "pipe"): string => {
    const result = spawnSync(command, args, {
        encoding: "utf8",
        stdio: stdio === "inherit" ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    if (result.error) {
        throw new Error("failed to run " + command + ": " + result.error.message);
    }
    if (result.status !== 0) {
        const stderr = (result.stderr ?? "").toString().trim();
        throw new Error(
            "command failed (" +
                (result.status ?? "signal " + result.signal) +
                "): " +
                command +
                " " +
                args.join(" ") +
                (stderr ? "\n" + stderr : ""),
        );
    }
    return (result.stdout ?? "").toString();
};

const printHelp = () => {
    console.log(
        "Usage: yarn macos [options]\n\n" +
            "Options:\n" +
            "  --wechat-app <path>   Source WeChat.app (default: /Applications/WeChat.app)\n" +
            "  --runtime-dir <path>  Directory for the patched copy and marker\n" +
            "                        (default: ~/.wmpfdebugger/macos)\n" +
            "  --refresh             Re-copy and re-patch the runtime copy\n" +
            "  --setup-only          Prepare runtime copy and caches, then exit\n" +
            "  --mock-rewarded-video  Auto-complete rewarded video ads in miniapps\n" +
            "  --log-cloud-functions  Log wx.cloud.callFunction calls in miniapps\n" +
            "  --keep-wechat         Fail if WeChat is running instead of restarting it\n" +
            "  -h, --help            Show this help message",
    );
};

const readWmpfVersion = async (appPath: string): Promise<number> => {
    const infoPlist = path.join(
        appPath,
        "Contents/MacOS/WeChatAppEx.app/Contents/Info.plist",
    );
    const content = (await fs.readFile(infoPlist)).toString();
    const value = content.match(
        /<key>\s*CFBundleVersion\s*<\/key>\s*<string>([^<]*)<\/string>/,
    )?.[1];
    const version = Number(value);
    if (!Number.isInteger(version) || version <= 0) {
        throw new Error("无法从 " + infoPlist + " 读取 WMPF 版本");
    }
    return version;
};

const fingerprintSource = async (appPath: string, version: number): Promise<string> => {
    const infoPlist = path.join(
        appPath,
        "Contents/MacOS/WeChatAppEx.app/Contents/Info.plist",
    );
    const appexExe = path.join(
        appPath,
        "Contents/MacOS/WeChatAppEx.app/Contents/MacOS/WeChatAppEx",
    );
    const lib = path.join(
        appPath,
        "Contents/MacOS/WeChatAppEx.app/Contents/Frameworks/libappextld.dylib",
    );
    const [info, appexStat, libStat] = await Promise.all([
        fs.readFile(infoPlist),
        fs.stat(appexExe),
        fs.stat(lib),
    ]);
    return createHash("sha256")
        .update(String(version))
        .update(info)
        .update(String(appexStat.size))
        .update(String(appexStat.mtimeMs))
        .update(String(libStat.size))
        .update(String(libStat.mtimeMs))
        .digest("hex");
};

const extractArm64Slice = (file: Buffer): Buffer => {
    if (file.length < 8) {
        throw new Error("libappextld.dylib 文件过小");
    }
    if (file.readUInt32LE(0) === 0xfeedfacf) {
        return Buffer.from(file);
    }
    if (file.readUInt32BE(0) !== 0xcafebabe) {
        throw new Error("libappextld.dylib 不是预期的 Mach-O 格式");
    }
    const count = file.readUInt32BE(4);
    for (let i = 0; i < count; i++) {
        const base = 8 + i * 20;
        const cputype = file.readUInt32BE(base);
        if (cputype !== ARM64_CPUTYPE) {
            continue;
        }
        const offset = file.readUInt32BE(base + 8);
        const size = file.readUInt32BE(base + 12);
        if (offset + size > file.length) {
            throw new Error("libappextld.dylib arm64 切片越界");
        }
        return Buffer.from(file.subarray(offset, offset + size));
    }
    throw new Error("libappextld.dylib 中没有 arm64 切片");
};

const isLibPatched = async (libPath: string): Promise<boolean> => {
    try {
        const file = await fs.readFile(libPath);
        const slice = extractArm64Slice(file);
        if (slice.length < PATCH_OFFSET + PATCH_BYTES.length) {
            return false;
        }
        return slice
            .subarray(PATCH_OFFSET, PATCH_OFFSET + PATCH_BYTES.length)
            .equals(PATCH_BYTES);
    } catch {
        return false;
    }
};

const patchLibappextld = async (libPath: string) => {
    const file = await fs.readFile(libPath);
    const slice = extractArm64Slice(file);
    if (slice.length < PATCH_OFFSET + PATCH_BYTES.length) {
        throw new Error("libappextld.dylib arm64 切片过小，无法 patch");
    }
    const current = slice.subarray(
        PATCH_OFFSET,
        PATCH_OFFSET + PATCH_BYTES.length,
    );
    if (current.equals(PATCH_BYTES)) {
        return;
    }
    if (!current.equals(ORIGINAL_PATCH_BYTES)) {
        throw new Error(
            "libappextld.dylib patch 位置字节不符合预期: " + current.toString("hex"),
        );
    }
    PATCH_BYTES.copy(slice, PATCH_OFFSET);
    await fs.writeFile(libPath, slice);
};

const getHelpersDir = (appPath: string) =>
    path.join(
        appPath,
        "Contents/MacOS/WeChatAppEx.app/Contents/Frameworks/" +
            "WeChatAppEx Framework.framework/Versions/C/Helpers",
    );

const prepareRuntime = async (options: {
    sourceApp: string;
    runtimeApp: string;
    runtimeDir: string;
    sourceReal: string;
    version: number;
    fingerprint: string;
}) => {
    await fs.mkdir(options.runtimeDir, { recursive: true });
    const tempApp = options.runtimeApp + ".tmp-" + process.pid;
    await fs.rm(tempApp, { recursive: true, force: true });
    log("复制微信副本到 " + options.runtimeApp + " ...");
    try {
        run("ditto", [
            "--norsrc",
            "--noextattr",
            "--noacl",
            options.sourceApp,
            tempApp,
        ]);

        const appexBundle = path.join(
            tempApp,
            "Contents/MacOS/WeChatAppEx.app",
        );
        const appexExe = path.join(appexBundle, "Contents/MacOS/WeChatAppEx");
        if (!existsSync(appexExe)) {
            throw new Error("微信副本中缺少 " + appexExe);
        }

        log("重签 WeChatAppEx ...");
        run("codesign", [
            "--force",
            "--sign",
            "-",
            "--preserve-metadata=identifier,entitlements",
            appexExe,
        ]);

        const lib = path.join(
            appexBundle,
            "Contents/Frameworks/libappextld.dylib",
        );
        log("Patch libappextld.dylib (arm64 +0x22fe4) ...");
        await patchLibappextld(lib);
        run("codesign", ["--force", "--sign", "-", lib]);

        const helpersDir = getHelpersDir(tempApp);
        const entries = await fs.readdir(helpersDir, { withFileTypes: true });
        const helperApps = entries
            .filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"))
            .map((entry) => entry.name)
            .sort();
        if (helperApps.length === 0) {
            throw new Error("未找到任何 WeChatAppEx Helper: " + helpersDir);
        }
        log("重签 " + helperApps.length + " 个 Helper ...");
        for (const helperApp of helperApps) {
            const helperName = helperApp.slice(0, -4);
            const helperExe = path.join(
                helpersDir,
                helperApp,
                "Contents/MacOS",
                helperName,
            );
            if (!existsSync(helperExe)) {
                log("跳过不存在的 Helper 可执行文件: " + helperExe);
                continue;
            }
            run("codesign", [
                "--force",
                "--sign",
                "-",
                "--preserve-metadata=identifier",
                helperExe,
            ]);
        }

        await fs.rm(options.runtimeApp, { recursive: true, force: true });
        await fs.rename(tempApp, options.runtimeApp);
        const marker: Marker = {
            schema: RUNTIME_SCHEMA,
            source: options.sourceReal,
            version: options.version,
            fingerprint: options.fingerprint,
        };
        await fs.writeFile(
            path.join(options.runtimeDir, "runtime.json"),
            JSON.stringify(marker, null, 2) + "\n",
        );
        log("运行时副本已就绪: " + options.runtimeApp);
    } catch (error) {
        await fs.rm(tempApp, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
};

const isRuntimeValid = async (options: {
    runtimeApp: string;
    runtimeDir: string;
    sourceReal: string;
    version: number;
    fingerprint: string;
}): Promise<boolean> => {
    if (!existsSync(options.runtimeApp)) {
        return false;
    }
    try {
        const marker = JSON.parse(
            await fs.readFile(
                path.join(options.runtimeDir, "runtime.json"),
                "utf8",
            ),
        ) as Partial<Marker>;
        if (
            marker.schema !== RUNTIME_SCHEMA ||
            marker.source !== options.sourceReal ||
            marker.version !== options.version ||
            marker.fingerprint !== options.fingerprint
        ) {
            return false;
        }
    } catch {
        return false;
    }
    const lib = path.join(
        options.runtimeApp,
        "Contents/MacOS/WeChatAppEx.app/Contents/Frameworks/libappextld.dylib",
    );
    if (!(await isLibPatched(lib))) {
        return false;
    }
    try {
        const helpers = await fs.readdir(getHelpersDir(options.runtimeApp));
        return helpers.length > 0;
    } catch {
        return false;
    }
};

const listProcesses = (): WechatProcess[] => {
    const output = run("ps", ["-axo", "pid=,comm="]);
    const result: WechatProcess[] = [];
    for (const line of output.split("\n")) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/);
        if (match) {
            result.push({ pid: Number(match[1]), command: match[2] });
        }
    }
    return result;
};

const collectWeChatApps = (processes: WechatProcess[]): Set<string> => {
    const apps = new Set<string>();
    for (const processInfo of processes) {
        const main = processInfo.command.match(/^(.*)\/Contents\/MacOS\/WeChat$/);
        if (main) {
            apps.add(main[1]);
        }
        const appex = processInfo.command.match(
            /^(.*)\/Contents\/MacOS\/WeChatAppEx\.app\/Contents\/MacOS\/WeChatAppEx$/,
        );
        if (appex) {
            apps.add(appex[1]);
        }
    }
    return apps;
};

const findRunningWeChat = (appPaths: string[]): WechatProcess[] => {
    const processes = listProcesses();
    const apps = collectWeChatApps(processes);
    for (const appPath of appPaths) {
        for (const processInfo of processes) {
            if (processInfo.command.startsWith(appPath + "/Contents/")) {
                apps.add(appPath);
            }
        }
    }
    return processes.filter((processInfo) => {
        for (const appPath of apps) {
            if (
                processInfo.command === appPath ||
                processInfo.command.startsWith(appPath + "/Contents/")
            ) {
                return true;
            }
        }
        return false;
    });
};

const waitUntil = async (
    check: () => boolean | Promise<boolean>,
    timeoutMs: number,
    intervalMs = 250,
): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) {
            return true;
        }
        await sleep(intervalMs);
    }
    return check();
};

const stopWeChatProcesses = async (
    appPaths: string[],
    keepWechat: boolean,
) => {
    const running = findRunningWeChat(appPaths);
    if (running.length === 0) {
        return;
    }
    if (keepWechat) {
        throw new Error(
            "检测到微信正在运行。请先退出微信，或去掉 --keep-wechat 让脚本自动重启。",
        );
    }
    log("正在关闭已运行的微信进程 (PID: " + running.map((p) => p.pid).join(", ") + ") ...");
    for (const processInfo of running) {
        try {
            process.kill(processInfo.pid, "SIGTERM");
        } catch {}
    }
    const pids = new Set(running.map((p) => p.pid));
    const allGone = await waitUntil(
        () => !listProcesses().some((p) => pids.has(p.pid)),
        8000,
    );
    if (!allGone) {
        const remaining = listProcesses().filter((p) => pids.has(p.pid));
        for (const processInfo of remaining) {
            try {
                process.kill(processInfo.pid, "SIGKILL");
            } catch {}
        }
        await waitUntil(
            () => !listProcesses().some((p) => pids.has(p.pid)),
            3000,
        );
    }
};

const stopExistingDebuggers = async () => {
    const needle = path.join(projectRoot, "src/index.ts");
    const output = run("ps", ["-axo", "pid=,args="]);
    const pids: number[] = [];
    for (const line of output.split("\n")) {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);
        if (
            match &&
            match[2].includes(needle) &&
            match[2].includes("--debug-frida")
        ) {
            pids.push(Number(match[1]));
        }
    }
    if (pids.length === 0) {
        return;
    }
    log(
        "正在关闭旧的 WMPFDebugger 进程 (PID: " + pids.join(", ") + ") ...",
    );
    const pidSet = new Set(pids);
    for (const pid of pids) {
        try {
            process.kill(pid, "SIGTERM");
        } catch {}
    }
    const allGone = await waitUntil(
        () => !listProcesses().some((p) => pidSet.has(p.pid)),
        5000,
    );
    if (!allGone) {
        for (const processInfo of listProcesses().filter((p) => pidSet.has(p.pid))) {
            try {
                process.kill(processInfo.pid, "SIGKILL");
            } catch {}
        }
        await waitUntil(
            () => !listProcesses().some((p) => pidSet.has(p.pid)),
            2000,
        );
    }
};

const disableConflictingCaches = async () => {
    const pluginsRoot = path.join(
        os.homedir(),
        "Library/Containers/com.tencent.xinWeChat/Data/Documents/app_data/xplugin/plugins",
    );
    if (!existsSync(pluginsRoot)) {
        return;
    }
    const backups: string[] = [];
    const pluginDirs = await fs.readdir(pluginsRoot, { withFileTypes: true });
    for (const plugin of pluginDirs) {
        if (!plugin.isDirectory()) {
            continue;
        }
        const pluginDir = path.join(pluginsRoot, plugin.name);
        let versionDirs;
        try {
            versionDirs = await fs.readdir(pluginDir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const version of versionDirs) {
            if (!version.isDirectory()) {
                continue;
            }
            const extracted = path.join(pluginDir, version.name, "extracted");
            const framework = path.join(
                extracted,
                "WeChatAppEx Framework.framework/Versions/C/WeChatAppEx Framework",
            );
            if (!existsSync(framework)) {
                continue;
            }
            const backup = extracted + ".bak-" + Date.now();
            await fs.rename(extracted, backup);
            backups.push(extracted + " -> " + backup);
        }
    }
    if (backups.length === 0) {
        log("未发现冲突的容器插件缓存");
        return;
    }
    for (const backup of backups) {
        log("已备份冲突的插件缓存: " + backup);
    }
};

const launchWeChat = async (
    runtimeApp: string,
    timeoutMs = 30000,
): Promise<void> => {
    log("启动已修补的微信副本 ...");
    run("open", ["-na", runtimeApp], "inherit");
    const runtimeReal = await fs.realpath(runtimeApp);
    const wmpfExe = path.join(
        runtimeReal,
        "Contents/MacOS/WeChatAppEx.app/Contents/MacOS/WeChatAppEx",
    );
    const helpersPrefix =
        runtimeReal +
        "/Contents/MacOS/WeChatAppEx.app/Contents/Frameworks/" +
        "WeChatAppEx Framework.framework/Versions/C/Helpers/";
    const ready = await waitUntil(() => {
        const commands = listProcesses().map((p) => p.command);
        return (
            commands.includes(wmpfExe) &&
            commands.some((command) => command.startsWith(helpersPrefix))
        );
    }, timeoutMs);
    if (!ready) {
        throw new Error(
            "等待微信 WMPF 进程超时。请确认微信已正常启动并完成登录后重试。",
        );
    }
    log("微信已启动");
};

const startDebugger = (runtimeApp: string, extraArgs: string[] = []) => {
    const tsxCli = require.resolve("tsx/cli");
    log("启动 WMPFDebugger ...");
    const child = spawn(
        process.execPath,
        [
            tsxCli,
            path.join(projectRoot, "src/index.ts"),
            "--debug-frida",
            ...extraArgs,
        ],
        {
            cwd: projectRoot,
            stdio: "inherit",
            env: { ...process.env, WMPF_WECHAT_APP: runtimeApp },
        },
    );
    const forward = (signal: NodeJS.Signals) => {
        if (!child.killed) {
            child.kill(signal);
        }
    };
    process.on("SIGINT", () => forward("SIGINT"));
    process.on("SIGTERM", () => forward("SIGTERM"));
    child.on("exit", (code, signal) => {
        process.exitCode = code ?? (signal ? 0 : 1);
    });
};

const main = async () => {
    const { values } = parseArgs({
        args: process.argv.slice(2),
        options: {
            "wechat-app": {
                type: "string",
                default: process.env.WMPF_WECHAT_SOURCE || "/Applications/WeChat.app",
            },
            "runtime-dir": {
                type: "string",
                default:
                    process.env.WMPF_MACOS_RUNTIME_DIR ||
                    path.join(os.homedir(), ".wmpfdebugger", "macos"),
            },
            refresh: { type: "boolean", default: false },
            "setup-only": { type: "boolean", default: false },
            "mock-rewarded-video": { type: "boolean", default: false },
            "log-cloud-functions": { type: "boolean", default: false },
            "keep-wechat": { type: "boolean", default: false },
            help: { type: "boolean", short: "h" },
        },
        allowPositionals: false,
    });

    if (values.help) {
        printHelp();
        return;
    }
    if (process.platform !== "darwin") {
        throw new Error("此启动脚本仅支持 macOS");
    }
    if (process.arch !== "arm64") {
        throw new Error("当前仅支持 macOS arm64");
    }

    const sourceApp = path.resolve(values["wechat-app"]!);
    const runtimeDir = path.resolve(values["runtime-dir"]!);
    const runtimeApp = path.join(runtimeDir, "WeChat.app");
    if (!existsSync(sourceApp)) {
        throw new Error(
            "未找到微信: " +
                sourceApp +
                "。可通过 --wechat-app 指定 WeChat.app 的路径。",
        );
    }
    const sourceReal = await fs.realpath(sourceApp);
    const version = await readWmpfVersion(sourceApp);
    const configPath = path.join(
        projectRoot,
        "frida/config/darwin/addresses." + version + ".json",
    );
    if (!existsSync(configPath)) {
        const configDir = path.join(projectRoot, "frida/config/darwin");
        const supported = (await fs.readdir(configDir))
            .filter((name) => /^addresses\.\d+\.json$/.test(name))
            .map((name) => name.slice("addresses.".length, -".json".length))
            .sort();
        throw new Error(
            "WMPF 版本 " +
                version +
                " 尚无偏移配置。当前支持: " +
                supported.join(", "),
        );
    }
    const fingerprint = await fingerprintSource(sourceApp, version);
    log("源微信: " + sourceApp + " (WMPF " + version + ")");

    const setupOnly = values["setup-only"];
    if (!setupOnly) {
        await stopExistingDebuggers();
        const runningApps = [sourceReal, "/Applications/WeChat.app", runtimeApp];
        if (existsSync(runtimeApp)) {
            runningApps.push(await fs.realpath(runtimeApp));
        }
        await stopWeChatProcesses(runningApps, values["keep-wechat"]);
    }

    const valid = await isRuntimeValid({
        runtimeApp,
        runtimeDir,
        sourceReal,
        version,
        fingerprint,
    });
    if (values.refresh || !valid) {
        await prepareRuntime({
            sourceApp,
            runtimeApp,
            runtimeDir,
            sourceReal,
            version,
            fingerprint,
        });
    } else {
        log("复用已修补的运行时副本: " + runtimeApp);
    }

    await disableConflictingCaches();

    if (setupOnly) {
        log("准备完成（--setup-only）");
        return;
    }

    await launchWeChat(runtimeApp);
    const extraArgs: string[] = [];
    if (values["mock-rewarded-video"]) extraArgs.push("--mock-rewarded-video");
    if (values["log-cloud-functions"]) extraArgs.push("--log-cloud-functions");
    startDebugger(runtimeApp, extraArgs);
};

main().catch((error) => {
    console.error(
        "[macos] " + (error instanceof Error ? error.message : String(error)),
    );
    process.exit(1);
});
