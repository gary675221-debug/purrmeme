import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MANIFEST_FILENAME,
  RULES_END_MARKER,
  RULES_START_MARKER,
  collectSourceFiles,
  parseArgs,
  runCli,
  sha256Buffer,
} from '../scripts/install.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_SCRIPT = path.resolve(TEST_DIR, '..', 'scripts', 'install.mjs');

function makeSilentIo() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    io: {
      log: (msg) => logs.push(String(msg)),
      error: (msg) => errors.push(String(msg)),
    },
  };
}

function makeTempWorkspace(prefix = 'cat-emoji-install-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createFakeSourceRepo(rootDir) {
  const srcDir = path.join(rootDir, 'source');
  const mcpConfig = {
    mcpServers: {
      emoji: {
        command: 'node',
        args: [
          '${PLUGIN_ROOT}/dist/server.mjs',
          '--default-repo=d:/old/emoji/repo',
          '--data-dir=${PLUGIN_DATA}',
          '--rules-file=${PLUGIN_ROOT}/rules/AGENTS.md',
        ],
      },
    },
  };

  writeText(path.join(srcDir, 'plugin.json'), '{"name":"cat-emoji","displayName":"PurrMeme"}\n');
  writeText(path.join(srcDir, 'mcp_config.json'), `${JSON.stringify(mcpConfig, null, 2)}\n`);
  writeText(
    path.join(srcDir, 'rules', 'AGENTS.md'),
    '# plugin rules\n<!-- CAT_EMOJI_DYNAMIC_START -->\n- 初始动态段\n<!-- CAT_EMOJI_DYNAMIC_END -->\n'
  );
  writeText(path.join(srcDir, 'assets', 'logo.png'), 'png-placeholder');
  writeText(path.join(srcDir, 'skills', 'emoji', 'SKILL.md'), '# skill\n');
  writeText(path.join(srcDir, 'dist', 'server.mjs'), 'console.log("server");\n');
  writeText(path.join(srcDir, 'dist', 'inline.html'), '<!doctype html>\n');
  writeText(path.join(srcDir, 'dist', 'panel.html'), '<!doctype html>\n');

  // 应当被排除的开发源码、测试与临时目录/文件
  writeText(path.join(srcDir, 'src', 'host-guard.mjs'), 'export const guard = true;\n');
  writeText(path.join(srcDir, 'scripts', 'install.mjs'), '// installer copy\n');
  writeText(path.join(srcDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeText(path.join(srcDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n');
  writeText(path.join(srcDir, '.data', 'state.json'), '{}\n');
  writeText(path.join(srcDir, 'test', 'dummy.test.mjs'), '// ignored\n');
  writeText(path.join(srcDir, MANIFEST_FILENAME), '{}');
  writeText(path.join(srcDir, 'scratch.tmp'), 'tmp');
  writeText(path.join(srcDir, 'mcp_config.json.bak.20260101-000000'), '{}');
  writeText(path.join(srcDir, 'state.json.corrupt.123'), '{}');

  return srcDir;
}

test('parseArgs 正确解析参数默认值与边界错误', () => {
  const home = path.resolve(os.tmpdir(), 'fake-home');
  const parsed = parseArgs(['--home', home, '--repo', 'd:\\my\\repo\\']);
  assert.equal(parsed.target, 'plugin');
  assert.equal(parsed.dest, path.join(home, '.gemini', 'config', 'plugins', 'cat-emoji'));
  assert.equal(parsed.rulesFile, path.join(home, '.gemini', 'config', 'AGENTS.md'));
  assert.equal(parsed.repo, 'd:/my/repo');

  const parsedTilde = parseArgs(['--home', home, '--repo', '"~/emoji/"']);
  assert.equal(parsedTilde.repo, path.join(home, 'emoji').replace(/\\/g, '/'));

  assert.throws(() => parseArgs(['--target', 'invalid']), /无效的 --target/);
  assert.throws(() => parseArgs(['--check', '--uninstall']), /不能同时使用/);
  assert.throws(() => parseArgs(['--unknown-flag']), /未知参数/);
});

test('plugin --dry-run 零写入且不创建目标目录', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const destDir = path.join(tmp, 'never-created-dest');
    const customRepo = path.join(tmp, 'emoji-repo');
    const { io, logs } = makeSilentIo();

    const res = runCli(
      ['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--repo', customRepo, '--dry-run'],
      io
    );

    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(fs.existsSync(destDir), false, '--dry-run 不得创建目标目录');
    assert.ok(logs.some((line) => line.includes('[dry-run]')));
    assert.ok(res.files.includes('dist/server.mjs'));
    assert.ok(res.files.includes('dist/inline.html'));
    assert.ok(res.files.includes('dist/panel.html'));
    assert.ok(res.files.includes('plugin.json'));
    assert.ok(!res.files.some((f) => f.startsWith('src/') || f.startsWith('scripts/') || f.startsWith('.git/') || f.startsWith('node_modules/') || f.startsWith('.data/') || f.startsWith('test/')));
    assert.ok(!res.files.some((f) => f.endsWith('.tmp') || f.includes('.bak.') || f.includes('.corrupt.')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin 安装、--repo 覆写 mcp_config.json 及 --check 校验通过', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const destDir = path.join(tmp, 'installed-plugin');
    const customRepo = path.join(tmp, 'my-custom-emoji-repo');
    const expectedRepoPosix = customRepo.replace(/\\/g, '/');
    const { io } = makeSilentIo();

    const installRes = runCli(
      ['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--repo', customRepo],
      io
    );
    assert.equal(installRes.ok, true);

    // 验证排除了开发文件与不应安装的文件，仅包含运行时文件
    assert.equal(fs.existsSync(path.join(destDir, '.git')), false);
    assert.equal(fs.existsSync(path.join(destDir, 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(destDir, '.data')), false);
    assert.equal(fs.existsSync(path.join(destDir, 'test')), false);
    assert.equal(fs.existsSync(path.join(destDir, 'src')), false);
    assert.equal(fs.existsSync(path.join(destDir, 'scripts')), false);
    assert.equal(fs.existsSync(path.join(destDir, 'scratch.tmp')), false);
    assert.equal(fs.existsSync(path.join(destDir, 'dist', 'server.mjs')), true);
    assert.equal(fs.existsSync(path.join(destDir, 'dist', 'inline.html')), true);
    assert.equal(fs.existsSync(path.join(destDir, 'dist', 'panel.html')), true);
    assert.equal(fs.existsSync(path.join(destDir, 'plugin.json')), true);

    // 验证 --default-repo= 已被覆写
    const destMcpPath = path.join(destDir, 'mcp_config.json');
    const destMcpRaw = fs.readFileSync(destMcpPath);
    const destMcp = JSON.parse(destMcpRaw.toString('utf8'));
    assert.ok(destMcp.mcpServers.emoji.args.includes(`--default-repo=${expectedRepoPosix}`));

    // 验证清单记录的是覆写后的实际 SHA-256
    const manifest = JSON.parse(fs.readFileSync(path.join(destDir, MANIFEST_FILENAME), 'utf8'));
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.files['mcp_config.json'], sha256Buffer(destMcpRaw));

    // 模拟运行时动态更新 rules/AGENTS.md 的动态区，--check 仍应通过
    writeText(
      path.join(destDir, 'rules', 'AGENTS.md'),
      '# plugin rules\n<!-- CAT_EMOJI_DYNAMIC_START -->\n- 运行时自动刷新的 145 张表情包\n<!-- CAT_EMOJI_DYNAMIC_END -->\n'
    );

    // 不带 --repo 执行 --check 也应兼容通过
    const checkRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--check'], io);
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.errors.length, 0);

    // 带匹配 --repo 执行 --check 也通过
    const checkWithRepo = runCli(
      ['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--repo', customRepo, '--check'],
      io
    );
    assert.equal(checkWithRepo.ok, true);

    // 带不匹配 --repo 执行 --check 应失败
    const checkWrongRepo = runCli(
      ['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--repo', path.join(tmp, 'wrong-repo'), '--check'],
      io
    );
    assert.equal(checkWrongRepo.ok, false);
    assert.ok(checkWrongRepo.errors.some((e) => e.includes('--default-repo=')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin 更新安装时为已存在的 mcp_config.json 和 rules/AGENTS.md 生成 .bak.* 备份', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const destDir = path.join(tmp, 'installed-plugin');
    const { io } = makeSilentIo();

    // 第一次安装
    assert.equal(runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io).ok, true);

    // 修改目标配置与规则以便验证备份内容确为旧版
    writeText(path.join(destDir, 'mcp_config.json'), '{"old":true}\n');
    writeText(path.join(destDir, 'rules', 'AGENTS.md'), '# old user rules\n');

    // 第二次更新安装（备份存放在同级 .cat-emoji-backups 目录，不污染插件目录）
    const updateRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io);
    assert.equal(updateRes.ok, true);
    assert.equal(updateRes.backups.length, 2);

    const backupDir = path.join(path.dirname(destDir), '.cat-emoji-backups');
    const mcpBaks = fs.readdirSync(backupDir).filter((f) => /^mcp_config\.json\.bak\.\d{8}-\d{6}/.test(f));
    const rulesBaks = fs.readdirSync(backupDir).filter((f) => /^rules__AGENTS\.md\.bak\.\d{8}-\d{6}/.test(f));
    assert.equal(mcpBaks.length, 1);
    assert.equal(rulesBaks.length, 1);
    assert.equal(fs.readFileSync(path.join(backupDir, mcpBaks[0]), 'utf8'), '{"old":true}\n');
    assert.equal(fs.readFileSync(path.join(backupDir, rulesBaks[0]), 'utf8'), '# old user rules\n');
    assert.equal(fs.readdirSync(path.join(destDir, 'rules')).length, 1);

    // 连续同秒再更新一次，备份应加 -1 后缀而不是覆盖旧备份
    const updateRes2 = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io);
    assert.equal(updateRes2.ok, true);
    const mcpBaksAfter = fs.readdirSync(backupDir).filter((f) => /^mcp_config\.json\.bak\.\d{8}-\d{6}/.test(f));
    assert.equal(mcpBaksAfter.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin 自我覆盖防护：source === dest（含大小写变体）时拒绝执行', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const { io } = makeSilentIo();

    const resSame = runCli(['--target', 'plugin', '--source', srcDir, '--dest', srcDir], io);
    assert.equal(resSame.ok, false);
    assert.ok(resSame.errors.some((e) => e.includes('自我覆盖')));

    if (process.platform === 'win32') {
      const altCase = srcDir === srcDir.toUpperCase() ? srcDir.toLowerCase() : srcDir.toUpperCase();
      const resCase = runCli(['--target', 'plugin', '--source', srcDir, '--dest', altCase], io);
      assert.equal(resCase.ok, false);
      assert.ok(resCase.errors.some((e) => e.includes('自我覆盖')));
    }

    const resUninstallSelf = runCli(['--target', 'plugin', '--source', srcDir, '--dest', srcDir, '--uninstall'], io);
    assert.equal(resUninstallSelf.ok, false);
    assert.ok(resUninstallSelf.errors.some((e) => e.includes('误删源仓库')));

    // 源目录文件完好无损
    assert.equal(fs.existsSync(path.join(srcDir, 'mcp_config.json')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin 修改文件后 --check 检出哈希不一致，--uninstall 保留修改文件并删除未改动文件', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const destDir = path.join(tmp, 'installed-plugin');
    const { io } = makeSilentIo();

    assert.equal(runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io).ok, true);

    // 用户手工修改 rules/AGENTS.md
    const modifiedPath = path.join(destDir, 'rules', 'AGENTS.md');
    writeText(modifiedPath, '# user customized rules\n');

    const checkRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--check'], io);
    assert.equal(checkRes.ok, false);
    assert.ok(checkRes.errors.some((e) => e.includes('rules/AGENTS.md') && e.includes('哈希不一致')));

    // 执行安全卸载
    const uninstallRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--uninstall'], io);
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.kept.length, 1);
    assert.equal(uninstallRes.kept[0].rel, 'rules/AGENTS.md');
    assert.equal(uninstallRes.manifestRemoved, false);

    // 修改过的文件与清单必须保留
    assert.equal(fs.existsSync(modifiedPath), true);
    assert.equal(fs.readFileSync(modifiedPath, 'utf8'), '# user customized rules\n');
    assert.equal(fs.existsSync(path.join(destDir, MANIFEST_FILENAME)), true);

    // 未改动的文件及已空目录必须被清理
    assert.equal(fs.existsSync(path.join(destDir, 'mcp_config.json')), false);
    assert.equal(fs.existsSync(path.join(destDir, 'dist')), false);

    // 仅动态区被运行时同步修改后，卸载仍应连清单与空目标目录一并移除
    const cleanDest = path.join(tmp, 'clean-plugin');
    assert.equal(runCli(['--target', 'plugin', '--source', srcDir, '--dest', cleanDest], io).ok, true);
    writeText(
      path.join(cleanDest, 'rules', 'AGENTS.md'),
      '# plugin rules\n<!-- CAT_EMOJI_DYNAMIC_START -->\n- 自动更新的内容\n<!-- CAT_EMOJI_DYNAMIC_END -->\n'
    );
    const cleanUninstall = runCli(['--target', 'plugin', '--source', srcDir, '--dest', cleanDest, '--uninstall'], io);
    assert.equal(cleanUninstall.ok, true);
    assert.equal(cleanUninstall.kept.length, 0);
    assert.equal(cleanUninstall.manifestRemoved, true);
    assert.equal(fs.existsSync(cleanDest), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rules 模式保留其他规则、生成时间戳备份、--check 通过、--uninstall 精准剥离', () => {
  const tmp = makeTempWorkspace();
  try {
    const rulesFile = path.join(tmp, 'AGENTS.md');
    const header = '# 全局规则\n\n- 保持友善。\n';
    const footer = '\n# 末尾规则\n\n- 认真写测试。\n';
    writeText(rulesFile, `${header}${footer}`);
    const { io } = makeSilentIo();

    // 追加安装
    const installRes = runCli(['--target', 'rules', '--rules-file', rulesFile], io);
    assert.equal(installRes.ok, true);
    assert.equal(installRes.mode, 'appended');
    assert.equal(installRes.backups.length, 1);
    assert.ok(fs.existsSync(installRes.backups[0]));
    assert.equal(fs.readFileSync(installRes.backups[0], 'utf8'), `${header}${footer}`);

    const afterInstall = fs.readFileSync(rulesFile, 'utf8');
    assert.ok(afterInstall.includes(header));
    assert.ok(afterInstall.includes(footer.trim()));
    assert.ok(afterInstall.includes(RULES_START_MARKER));
    assert.ok(afterInstall.includes(RULES_END_MARKER));

    // --check 通过
    const checkRes = runCli(['--target', 'rules', '--rules-file', rulesFile, '--check'], io);
    assert.equal(checkRes.ok, true);

    // 幂等再安装一次，标记区只出现一次
    const secondInstall = runCli(['--target', 'rules', '--rules-file', rulesFile], io);
    assert.equal(secondInstall.ok, true);
    const afterSecond = fs.readFileSync(rulesFile, 'utf8');
    assert.equal(afterSecond.split(RULES_START_MARKER).length - 1, 1);
    assert.equal(afterSecond.split(RULES_END_MARKER).length - 1, 1);

    // 卸载精准剥离（先在中间插入标记区验证前后规则都完整保留）
    const wrapped = `${header}\n${RULES_START_MARKER}\n旧内容\n${RULES_END_MARKER}\n${footer}`;
    writeText(rulesFile, wrapped);
    const uninstallRes = runCli(['--target', 'rules', '--rules-file', rulesFile, '--uninstall'], io);
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.changed, true);
    assert.equal(uninstallRes.backups.length, 1);
    assert.ok(fs.existsSync(uninstallRes.backups[0]));

    const afterUninstall = fs.readFileSync(rulesFile, 'utf8');
    assert.ok(!afterUninstall.includes(RULES_START_MARKER));
    assert.ok(!afterUninstall.includes(RULES_END_MARKER));
    assert.ok(afterUninstall.includes('# 全局规则'));
    assert.ok(afterUninstall.includes('- 保持友善。'));
    assert.ok(afterUninstall.includes('# 末尾规则'));
    assert.ok(afterUninstall.includes('- 认真写测试。'));

    // 卸载后再 --check 应失败
    const checkAfter = runCli(['--target', 'rules', '--rules-file', rulesFile, '--check'], io);
    assert.equal(checkAfter.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rules 模式 AGENTS.override.md 冲突检测（默认报错）与 --allow-override 放行', () => {
  const tmp = makeTempWorkspace();
  try {
    const rulesFile = path.join(tmp, 'AGENTS.md');
    const overrideFile = path.join(tmp, 'AGENTS.override.md');
    writeText(rulesFile, '# Base rules\n');
    writeText(overrideFile, '# Override rules\n');
    const { io } = makeSilentIo();

    // 默认应报错且不改动 AGENTS.md
    const blocked = runCli(['--target', 'rules', '--rules-file', rulesFile], io);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.errors.some((e) => e.includes('AGENTS.override.md')));
    assert.equal(fs.readFileSync(rulesFile, 'utf8'), '# Base rules\n');

    // --allow-override 应放行
    const allowed = runCli(['--target', 'rules', '--rules-file', rulesFile, '--allow-override'], io);
    assert.equal(allowed.ok, true);
    assert.ok(fs.readFileSync(rulesFile, 'utf8').includes(RULES_START_MARKER));

    // 目标本身就是 AGENTS.override.md 时无需 --allow-override
    const directOverride = runCli(['--target', 'rules', '--rules-file', overrideFile], io);
    assert.equal(directOverride.ok, true);
    assert.ok(fs.readFileSync(overrideFile, 'utf8').includes(RULES_START_MARKER));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI 子进程入口守卫与退出码验证', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const badRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--source', srcDir, '--dest', srcDir], {
      encoding: 'utf8',
    });
    assert.equal(badRes.status, 1);
    assert.ok(badRes.stderr.includes('自我覆盖'));

    const helpRes = spawnSync(process.execPath, [INSTALL_SCRIPT, '--help'], {
      encoding: 'utf8',
    });
    assert.equal(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('--target'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('collectSourceFiles 返回排序后的 POSIX 运行时白名单路径并排除开发/无关文件', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const files = collectSourceFiles(srcDir);
    assert.ok(files.every((f) => !f.includes('\\')));
    const sorted = [...files].sort();
    assert.deepEqual(files, sorted);
    assert.ok(files.includes('dist/server.mjs'));
    assert.ok(files.includes('dist/inline.html'));
    assert.ok(files.includes('dist/panel.html'));
    assert.ok(files.includes('plugin.json'));
    assert.ok(!files.includes('src/host-guard.mjs'));
    assert.ok(!files.includes('scripts/install.mjs'));
    assert.ok(!files.includes(MANIFEST_FILENAME));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin 安装在缺少 dist 构建产物时直接报错拦截', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    fs.rmSync(path.join(srcDir, 'dist', 'server.mjs'));
    const destDir = path.join(tmp, 'dest-missing-dist');
    const { io } = makeSilentIo();
    const res = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('缺少构建产物') && e.includes('npm run build')));
    assert.equal(fs.existsSync(destDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
