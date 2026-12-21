import { spawnSync } from "node:child_process";
import { promises } from "node:fs";
import path from "node:path";
import * as frida from "frida";
import { IPlatform, WmpfProcessInfo } from "./types";

const findWeChatAppPathFromProcess = (pid: number): string | undefined => {
    try {
        const result = spawnSync("ps", ["-p", String(pid), "-o", "comm="], {
            encoding: "utf8",
        });
        if (result.status !== 0) {
            return undefined;
        }
        const command = (result.stdout ?? "").trim();
        const marker = "/Contents/MacOS/WeChatAppEx.app/Contents/MacOS/WeChatAppEx";
        const index = command.lastIndexOf(marker);
        if (index === -1) {
            return undefined;
        }
        return command.slice(0, index);
    } catch {
        return undefined;
    }
};

const getWmpfVersion = async (wmpfPid: number): Promise<number> => {
    const appPath =
        process.env.WMPF_WECHAT_APP?.trim() ||
        findWeChatAppPathFromProcess(wmpfPid) ||
        "/Applications/WeChat.app";
    const infoPlistPath = path.join(
        path.resolve(appPath),
        "Contents/MacOS/WeChatAppEx.app/Contents/Info.plist",
    );
    const infoPlist = (await promises.readFile(infoPlistPath)).toString();
    const wmpfVersion = infoPlist.match(
        /<key>\s*CFBundleVersion\s*<\/key>\s*<string>([^<]*)<\/string>/,
    )?.[1];
    const version = Number(wmpfVersion);
    if (!Number.isInteger(version) || version <= 0) {
        throw new Error(
            "[frida] unable to read WMPF version from " + infoPlistPath,
        );
    }
    return version;
};

export class DarwinPlatform implements IPlatform {
    async findWmpfProcess(): Promise<WmpfProcessInfo> {
        const localDevice = await frida.getLocalDevice();
        const processes = await localDevice.enumerateProcesses({
            scope: frida.Scope.Metadata,
        });

        const helperProcess = processes.find(
            (p) => p.name === "WeChatAppEx Helper" && p.parameters.ppid,
        );

        if (!helperProcess) {
            throw new Error("[frida] WeChatAppEx Helper process not found");
        }

        const wmpfPid = Number(helperProcess.parameters.ppid);
        const wmpfVersion = await getWmpfVersion(wmpfPid);

        return { pid: wmpfPid, version: wmpfVersion };
    }
}
