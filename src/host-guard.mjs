import { execFileSync as defaultExecFileSync } from "node:child_process";
import fs from "node:fs";

const NON_DESKTOP_OVERRIDES = new Set([
  "cli",
  "ide",
  "acp",
  "headless",
  "none",
  "off",
]);

const NON_DESKTOP_DATA_DIR_RE = /antigravity-(cli|ide|acp)(?:\/|$)/i;
const DESKTOP_DATA_DIR_RE = /antigravity\/plugin_data(?:\/|$)/i;
const PARENT_CLI_AGY_RE = /(?:^|[\s/])agy(?:\s|$)/;
const PARENT_CLI_FLAG_RE = /antigravity-cli|--cli_dir_name/i;

/**
 * 将路径分隔符统一归一化为 POSIX 正斜杠，便于跨平台正则匹配。
 * @param {unknown} value
 * @returns {string}
 */
function normalizePath(value) {
  return typeof value === "string" ? value.replace(/\\/g, "/") : "";
}

/**
 * 检测当前插件运行宿主环境，防止在非桌面端（CLI / IDE / ACP）误触桌面端表情包逻辑。
 *
 * 严格按以下优先级判定：
 * 1. `env.CAT_EMOJI_HOST` 显式覆写
 * 2. `env.PLUGIN_DATA` 与 `dataDir` 路径特征
 * 3. `env.ANTIGRAVITY_CLI` 环境变量
 * 4. 非 Windows 平台父进程命令行（`/bin/ps`）
 * 5. `env.__CFBundleIdentifier === "com.google.antigravity"`
 * 6. 保守兜底（默认视作桌面端，避免误杀 Windows Desktop）
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} [options.dataDir]
 * @param {string} [options.platform]
 * @param {number} [options.ppid]
 * @param {typeof defaultExecFileSync} [options.execFileSync]
 * @returns {{ isDesktop: boolean, hostKind: "desktop"|"cli"|"ide"|"acp"|"unknown", reason: string }}
 */
export function detectHostEnvironment({
  env = process.env,
  dataDir = "",
  platform = process.platform,
  ppid = process.ppid,
  execFileSync,
} = {}) {
  const safeEnv = env ?? {};

  // 1. 显式环境变量覆写
  const rawOverride =
    typeof safeEnv.CAT_EMOJI_HOST === "string"
      ? safeEnv.CAT_EMOJI_HOST.trim().toLowerCase()
      : "";
  if (rawOverride === "desktop") {
    return {
      isDesktop: true,
      hostKind: "desktop",
      reason: "env_override_desktop",
    };
  }
  if (NON_DESKTOP_OVERRIDES.has(rawOverride)) {
    const hostKind =
      rawOverride === "ide" || rawOverride === "acp" ? rawOverride : "cli";
    return {
      isDesktop: false,
      hostKind,
      reason: `env_override_${rawOverride}`,
    };
  }

  // 2. 合并检查 PLUGIN_DATA 与 dataDir（先判非桌面，避免被桌面路径掩盖）
  const candidatePaths = [
    normalizePath(safeEnv.PLUGIN_DATA),
    normalizePath(dataDir),
  ].filter(Boolean);

  for (const p of candidatePaths) {
    const match = NON_DESKTOP_DATA_DIR_RE.exec(p);
    if (match) {
      return {
        isDesktop: false,
        hostKind: match[1].toLowerCase(),
        reason: "plugin_data_non_desktop",
      };
    }
  }
  for (const p of candidatePaths) {
    if (DESKTOP_DATA_DIR_RE.test(p)) {
      return {
        isDesktop: true,
        hostKind: "desktop",
        reason: "plugin_data_desktop",
      };
    }
  }

  // 3. ANTIGRAVITY_CLI 标志
  const cliEnv =
    safeEnv.ANTIGRAVITY_CLI == null
      ? ""
      : String(safeEnv.ANTIGRAVITY_CLI).trim().toLowerCase();
  if (cliEnv !== "" && cliEnv !== "0" && cliEnv !== "false") {
    return {
      isDesktop: false,
      hostKind: "cli",
      reason: "env_antigravity_cli",
    };
  }

  // 4. 非 Windows 平台探测父进程命令行
  if (platform !== "win32") {
    let ppidCmd = "";
    if (platform === "linux" && !execFileSync) {
      try {
        ppidCmd = fs.readFileSync(`/proc/${ppid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
      } catch {
        // 无法读取 /proc 时继续尝试 ps
      }
    }
    if (!ppidCmd) {
      const runExecFileSync = execFileSync ?? defaultExecFileSync;
      for (const psBin of ["/bin/ps", "ps"]) {
        try {
          const output = runExecFileSync(
            psBin,
            ["-o", "command=", "-p", String(ppid)],
            { encoding: "utf8", timeout: 1500 },
          );
          ppidCmd = typeof output === "string" ? output : String(output ?? "");
          break;
        } catch (err) {
          if (err?.code === "ENOENT" && psBin === "/bin/ps") continue;
          break;
        }
      }
    }

    if (
      ppidCmd &&
      (PARENT_CLI_AGY_RE.test(ppidCmd) || PARENT_CLI_FLAG_RE.test(ppidCmd))
    ) {
      return {
        isDesktop: false,
        hostKind: "cli",
        reason: "parent_process_cli",
      };
    }
    if (
      ppidCmd &&
      (ppidCmd.includes("Antigravity.app/") ||
        ppidCmd.includes("--subclient_type hub"))
    ) {
      return {
        isDesktop: true,
        hostKind: "desktop",
        reason: "parent_process_desktop",
      };
    }
  }

  // 5. macOS Bundle Identifier
  if (safeEnv.__CFBundleIdentifier === "com.google.antigravity") {
    return {
      isDesktop: true,
      hostKind: "desktop",
      reason: "cf_bundle_antigravity",
    };
  }

  // 6. 保守兜底（防止误杀 Windows Desktop）
  return {
    isDesktop: true,
    hostKind: "unknown",
    reason: "default_desktop_fallback",
  };
}
