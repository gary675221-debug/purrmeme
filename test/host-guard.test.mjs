import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectHostEnvironment } from "../src/host-guard.mjs";

const neverCallExec = () => {
  throw new Error("execFileSync should not have been called");
};

describe("detectHostEnvironment", () => {
  describe("1. CAT_EMOJI_HOST 显式覆写", () => {
    it("desktop 覆写（含大小写与空白）优先于非桌面路径", () => {
      const result = detectHostEnvironment({
        env: {
          CAT_EMOJI_HOST: "  DeSkToP  ",
          PLUGIN_DATA: "/Users/me/.gemini/antigravity-cli/plugin_data/cat-emoji",
          ANTIGRAVITY_CLI: "1",
        },
        platform: "darwin",
        execFileSync: neverCallExec,
      });
      assert.deepEqual(result, {
        isDesktop: true,
        hostKind: "desktop",
        reason: "env_override_desktop",
      });
    });

    it("非桌面覆写覆盖 cli / ide / acp / headless / none / off 及大小写与空格", () => {
      const cases = [
        ["cli", "cli", "env_override_cli"],
        ["  IDE  ", "ide", "env_override_ide"],
        ["AcP", "acp", "env_override_acp"],
        [" headless ", "cli", "env_override_headless"],
        ["NONE", "cli", "env_override_none"],
        [" Off", "cli", "env_override_off"],
      ];

      for (const [value, expectedKind, expectedReason] of cases) {
        const result = detectHostEnvironment({
          env: {
            CAT_EMOJI_HOST: value,
            __CFBundleIdentifier: "com.google.antigravity",
          },
          dataDir: "C:\\Users\\me\\.gemini\\antigravity\\plugin_data\\cat-emoji",
          platform: "darwin",
          execFileSync: neverCallExec,
        });
        assert.deepEqual(
          result,
          {
            isDesktop: false,
            hostKind: expectedKind,
            reason: expectedReason,
          },
          `CAT_EMOJI_HOST=${JSON.stringify(value)}`,
        );
      }
    });

    it("未知或空值的 CAT_EMOJI_HOST 会忽略并继续后续检测", () => {
      const result = detectHostEnvironment({
        env: { CAT_EMOJI_HOST: "  auto  " },
        platform: "win32",
        execFileSync: neverCallExec,
      });
      assert.deepEqual(result, {
        isDesktop: true,
        hostKind: "unknown",
        reason: "default_desktop_fallback",
      });
    });
  });

  describe("2. PLUGIN_DATA 与 dataDir 路径判定", () => {
    it("识别 Windows 反斜杠路径中的 cli / ide / acp 与 plugin_data", () => {
      const cases = [
        {
          env: {
            PLUGIN_DATA:
              "C:\\Users\\example\\.gemini\\antigravity-cli\\plugin_data\\cat-emoji",
          },
          dataDir: "",
          expected: {
            isDesktop: false,
            hostKind: "cli",
            reason: "plugin_data_non_desktop",
          },
        },
        {
          env: {},
          dataDir: "C:\\Users\\example\\.gemini\\antigravity-IDE",
          expected: {
            isDesktop: false,
            hostKind: "ide",
            reason: "plugin_data_non_desktop",
          },
        },
        {
          env: {
            PLUGIN_DATA: "D:\\work\\antigravity-acp\\data",
          },
          dataDir: "",
          expected: {
            isDesktop: false,
            hostKind: "acp",
            reason: "plugin_data_non_desktop",
          },
        },
        {
          env: {
            PLUGIN_DATA:
              "C:\\Users\\example\\.gemini\\antigravity\\plugin_data\\cat-emoji",
          },
          dataDir: "",
          expected: {
            isDesktop: true,
            hostKind: "desktop",
            reason: "plugin_data_desktop",
          },
        },
      ];

      for (const { env, dataDir, expected } of cases) {
        assert.deepEqual(
          detectHostEnvironment({
            env,
            dataDir,
            platform: "win32",
            execFileSync: neverCallExec,
          }),
          expected,
        );
      }
    });

    it("识别 POSIX 正斜杠路径中的 cli / ide / acp 与 plugin_data", () => {
      assert.deepEqual(
        detectHostEnvironment({
          env: { PLUGIN_DATA: "/home/dev/.gemini/antigravity-cli" },
          platform: "linux",
          execFileSync: neverCallExec,
        }),
        {
          isDesktop: false,
          hostKind: "cli",
          reason: "plugin_data_non_desktop",
        },
      );

      assert.deepEqual(
        detectHostEnvironment({
          env: {},
          dataDir: "/Users/dev/.gemini/antigravity-ide/plugin_data/cat-emoji",
          platform: "darwin",
          execFileSync: neverCallExec,
        }),
        {
          isDesktop: false,
          hostKind: "ide",
          reason: "plugin_data_non_desktop",
        },
      );

      assert.deepEqual(
        detectHostEnvironment({
          env: {},
          dataDir: "/Users/dev/.gemini/antigravity-acp/cat-emoji",
          platform: "darwin",
          execFileSync: neverCallExec,
        }),
        {
          isDesktop: false,
          hostKind: "acp",
          reason: "plugin_data_non_desktop",
        },
      );

      assert.deepEqual(
        detectHostEnvironment({
          env: {},
          dataDir: "/Users/dev/.gemini/antigravity/plugin_data",
          platform: "darwin",
          execFileSync: neverCallExec,
        }),
        {
          isDesktop: true,
          hostKind: "desktop",
          reason: "plugin_data_desktop",
        },
      );
    });

    it("桌面内置终端运行 cli 时优先以 PLUGIN_DATA / dataDir 为准（高于父进程与 __CFBundleIdentifier）", () => {
      const result = detectHostEnvironment({
        env: {
          PLUGIN_DATA: "/Users/dev/.gemini/antigravity-cli/plugin_data/cat-emoji",
          __CFBundleIdentifier: "com.google.antigravity",
        },
        platform: "darwin",
        execFileSync: neverCallExec,
      });
      assert.deepEqual(result, {
        isDesktop: false,
        hostKind: "cli",
        reason: "plugin_data_non_desktop",
      });
    });

    it("同时存在桌面与非桌面路径时，非桌面路径特征优先", () => {
      const result = detectHostEnvironment({
        env: {
          PLUGIN_DATA: "/Users/dev/.gemini/antigravity/plugin_data/cat-emoji",
        },
        dataDir: "/Users/dev/.gemini/antigravity-cli/plugin_data/cat-emoji",
        platform: "darwin",
        execFileSync: neverCallExec,
      });
      assert.deepEqual(result, {
        isDesktop: false,
        hostKind: "cli",
        reason: "plugin_data_non_desktop",
      });
    });
  });

  describe("3. ANTIGRAVITY_CLI 环境变量", () => {
    it("为 1 / true / 其他非空真值时返回 cli", () => {
      for (const value of ["1", "true", " TRUE ", "yes"]) {
        assert.deepEqual(
          detectHostEnvironment({
            env: {
              ANTIGRAVITY_CLI: value,
              __CFBundleIdentifier: "com.google.antigravity",
            },
            platform: "darwin",
            execFileSync: neverCallExec,
          }),
          {
            isDesktop: false,
            hostKind: "cli",
            reason: "env_antigravity_cli",
          },
          `ANTIGRAVITY_CLI=${JSON.stringify(value)}`,
        );
      }
    });

    it("为 0 / false / 空串 / 空白时忽略并继续后续判定", () => {
      for (const value of ["0", "false", "FALSE", "", "   "]) {
        assert.deepEqual(
          detectHostEnvironment({
            env: { ANTIGRAVITY_CLI: value },
            platform: "win32",
            execFileSync: neverCallExec,
          }),
          {
            isDesktop: true,
            hostKind: "unknown",
            reason: "default_desktop_fallback",
          },
          `ANTIGRAVITY_CLI=${JSON.stringify(value)}`,
        );
      }
    });
  });

  describe("4. 父进程检测（POSIX vs Windows）", () => {
    it("POSIX 下校验传给 /bin/ps 的参数并识别 agy / --cli_dir_name / antigravity-cli", () => {
      const cliCommands = [
        "agy",
        "/usr/local/bin/agy --resume",
        "node /opt/app --cli_dir_name=antigravity-cli",
        "/opt/tools/ANTIGRAVITY-CLI run",
      ];

      for (const cmd of cliCommands) {
        let captured = null;
        const result = detectHostEnvironment({
          env: { __CFBundleIdentifier: "com.google.antigravity" },
          platform: "darwin",
          ppid: 4242,
          execFileSync: (file, args, opts) => {
            captured = { file, args, opts };
            return cmd;
          },
        });

        assert.deepEqual(captured, {
          file: "/bin/ps",
          args: ["-o", "command=", "-p", "4242"],
          opts: { encoding: "utf8", timeout: 1500 },
        });
        assert.deepEqual(
          result,
          {
            isDesktop: false,
            hostKind: "cli",
            reason: "parent_process_cli",
          },
          `cmd=${JSON.stringify(cmd)}`,
        );
      }
    });

    it("POSIX 下不会将包含 agy 子串的普通词误判为 cli", () => {
      const result = detectHostEnvironment({
        env: {},
        platform: "linux",
        ppid: 100,
        execFileSync: () => "/usr/bin/legacy-tool --mode fast",
      });
      assert.deepEqual(result, {
        isDesktop: true,
        hostKind: "unknown",
        reason: "default_desktop_fallback",
      });
    });

    it("POSIX 下识别 Antigravity.app/ 与 --subclient_type hub 为桌面端", () => {
      for (const cmd of [
        "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
        "/usr/local/bin/node /srv/host.js --subclient_type hub --port 3000",
      ]) {
        const result = detectHostEnvironment({
          env: {},
          platform: "darwin",
          ppid: 777,
          execFileSync: () => cmd,
        });
        assert.deepEqual(
          result,
          {
            isDesktop: true,
            hostKind: "desktop",
            reason: "parent_process_desktop",
          },
          `cmd=${JSON.stringify(cmd)}`,
        );
      }
    });

    it("POSIX 下 execFileSync 抛错时忽略错误并继续后续判定", () => {
      const result = detectHostEnvironment({
        env: { __CFBundleIdentifier: "com.google.antigravity" },
        platform: "darwin",
        ppid: 999,
        execFileSync: () => {
          throw new Error("ETIMEDOUT");
        },
      });
      assert.deepEqual(result, {
        isDesktop: true,
        hostKind: "desktop",
        reason: "cf_bundle_antigravity",
      });
    });

    it("Windows 下不调用 execFileSync", () => {
      let called = false;
      const result = detectHostEnvironment({
        env: {},
        platform: "win32",
        ppid: 1234,
        execFileSync: () => {
          called = true;
          return "agy";
        },
      });
      assert.equal(called, false);
      assert.deepEqual(result, {
        isDesktop: true,
        hostKind: "unknown",
        reason: "default_desktop_fallback",
      });
    });
  });

  describe("5. __CFBundleIdentifier 与 6. 默认回退", () => {
    it("识别 __CFBundleIdentifier === com.google.antigravity 为桌面端", () => {
      const result = detectHostEnvironment({
        env: { __CFBundleIdentifier: "com.google.antigravity" },
        platform: "darwin",
        execFileSync: () => "",
      });
      assert.deepEqual(result, {
        isDesktop: true,
        hostKind: "desktop",
        reason: "cf_bundle_antigravity",
      });
    });

    it("其他 BundleIdentifier 或无特征时回退到 default_desktop_fallback", () => {
      const result = detectHostEnvironment({
        env: { __CFBundleIdentifier: "com.apple.Terminal" },
        platform: "darwin",
        execFileSync: () => "/bin/zsh",
      });
      assert.deepEqual(result, {
        isDesktop: true,
        hostKind: "unknown",
        reason: "default_desktop_fallback",
      });
    });
  });
});
