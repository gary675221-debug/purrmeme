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
  getPluginBackupDir,
  isRelativeInside,
  parseArgs,
  runCli,
  sha256Buffer,
} from '../scripts/install.mjs';
import { syncRulesFile } from '../src/repo.mjs';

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

test('parseArgs 正确解析参数默认值、未配对引号保留与边界错误', () => {
  const home = path.resolve(os.tmpdir(), 'fake-home');
  const parsed = parseArgs(['--home', home, '--repo', 'd:\\my\\repo\\']);
  assert.equal(parsed.target, 'plugin');
  assert.equal(parsed.dest, path.join(home, '.gemini', 'config', 'plugins', 'cat-emoji'));
  assert.equal(parsed.rulesFile, path.join(home, '.gemini', 'config', 'AGENTS.md'));
  assert.equal(parsed.repo, 'd:/my/repo');

  const parsedTilde = parseArgs(['--home', home, '--repo', '"~/emoji/"']);
  assert.equal(parsedTilde.repo, path.join(home, 'emoji').replace(/\\/g, '/'));

  // M-09: 保留未配对的单引号
  assert.equal(parseArgs(['--home', home, '--repo', "/tmp/gary's-emoji"]).repo, "/tmp/gary's-emoji");
  assert.equal(parseArgs(['--home', home, '--repo', "/tmp/cat'"]).repo, "/tmp/cat'");

  assert.throws(() => parseArgs(['--target', 'invalid']), /无效的 --target/);
  assert.throws(() => parseArgs(['--check', '--uninstall']), /不能同时使用/);
  assert.throws(() => parseArgs(['--unknown-flag']), /未知参数/);
});

test('M-03 isRelativeInside 及含 .. 前缀文件名的安装/校验/卸载', () => {
  assert.equal(isRelativeInside('..file.txt'), true);
  assert.equal(isRelativeInside('..'), false);
  assert.equal(isRelativeInside('../x'), false);

  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    writeText(path.join(srcDir, 'assets', '..cat.png'), 'dotdot-cat');
    const destDir = path.join(tmp, 'installed-dotdot');
    const { io } = makeSilentIo();

    const installRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io);
    assert.equal(installRes.ok, true);
    assert.equal(fs.existsSync(path.join(destDir, 'assets', '..cat.png')), true);
    assert.equal(runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--check'], io).ok, true);
    assert.equal(runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--uninstall'], io).ok, true);
    assert.equal(fs.existsSync(destDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

    const destMcpPath = path.join(destDir, 'mcp_config.json');
    const destMcpRaw = fs.readFileSync(destMcpPath);
    const destMcp = JSON.parse(destMcpRaw.toString('utf8'));
    assert.ok(destMcp.mcpServers.emoji.args.includes(`--default-repo=${expectedRepoPosix}`));

    const manifest = JSON.parse(fs.readFileSync(path.join(destDir, MANIFEST_FILENAME), 'utf8'));
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.files['mcp_config.json'], sha256Buffer(destMcpRaw));

    writeText(
      path.join(destDir, 'rules', 'AGENTS.md'),
      '# plugin rules\n<!-- CAT_EMOJI_DYNAMIC_START -->\n- 运行时自动刷新的 145 张表情包\n<!-- CAT_EMOJI_DYNAMIC_END -->\n'
    );

    const checkRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--check'], io);
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.errors.length, 0);

    const checkWithRepo = runCli(
      ['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--repo', customRepo, '--check'],
      io
    );
    assert.equal(checkWithRepo.ok, true);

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

test('M-09 备份目录置于 plugins/ 父级 .cat-emoji-backups，且干净卸载时一并清理', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const destDir = path.join(tmp, 'plugins', 'cat-emoji');
    const expectedBackupDir = path.join(tmp, '.cat-emoji-backups');
    const { io } = makeSilentIo();

    assert.equal(getPluginBackupDir(destDir), expectedBackupDir);
    assert.equal(runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io).ok, true);

    // 第一次更新生成备份
    writeText(path.join(destDir, 'mcp_config.json'), '{"old":true}\n');
    writeText(path.join(destDir, 'rules', 'AGENTS.md'), '# old user rules\n');
    const updateRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io);
    assert.equal(updateRes.ok, true);
    assert.equal(updateRes.backups.length, 2);
    assert.equal(fs.existsSync(expectedBackupDir), true);
    assert.equal(fs.existsSync(path.join(tmp, 'plugins', '.cat-emoji-backups')), false);

    const mcpBaks = fs.readdirSync(expectedBackupDir).filter((f) => /^mcp_config\.json\.bak\.\d{8}-\d{6}/.test(f));
    const rulesBaks = fs.readdirSync(expectedBackupDir).filter((f) => /^rules__AGENTS\.md\.bak\.\d{8}-\d{6}/.test(f));
    assert.equal(mcpBaks.length, 1);
    assert.equal(rulesBaks.length, 1);
    assert.equal(fs.readFileSync(path.join(expectedBackupDir, mcpBaks[0]), 'utf8'), '{"old":true}\n');
    assert.equal(fs.readFileSync(path.join(expectedBackupDir, rulesBaks[0]), 'utf8'), '# old user rules\n');
    assert.equal(fs.readdirSync(path.join(destDir, 'rules')).length, 1);

    // 连续再更新一次生成 -1 备份
    const updateRes2 = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io);
    assert.equal(updateRes2.ok, true);
    assert.equal(
      fs.readdirSync(expectedBackupDir).filter((f) => /^mcp_config\.json\.bak\.\d{8}-\d{6}/.test(f)).length,
      2
    );

    // 干净卸载应移除 .cat-emoji-backups 并设置 removedBackupDir
    const uninstallRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--uninstall'], io);
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.removedBackupDir, expectedBackupDir);
    assert.equal(fs.existsSync(expectedBackupDir), false);
    assert.equal(fs.existsSync(destDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M-09 升级安装清理未改动的旧版残留文件，保留已修改的旧版文件，且 --dry-run 不删文件', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const destDir = path.join(tmp, 'installed-upgrade');
    const { io } = makeSilentIo();

    const oldUnmodified = 'src/old.mjs';
    const oldModified = 'src/custom.mjs';
    const oldUnmodifiedDir = 'legacy/obsolete.mjs';
    const oldContent = '// old v1\n';
    const modifiedOrig = '// old custom orig\n';
    const modifiedUser = '// user edited custom\n';

    writeText(path.join(destDir, oldUnmodified), oldContent);
    writeText(path.join(destDir, oldModified), modifiedUser);
    writeText(path.join(destDir, oldUnmodifiedDir), oldContent);
    writeText(
      path.join(destDir, MANIFEST_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        files: {
          [oldUnmodified]: sha256Buffer(oldContent),
          [oldModified]: sha256Buffer(modifiedOrig),
          [oldUnmodifiedDir]: sha256Buffer(oldContent),
        },
      }, null, 2)
    );

    // --dry-run 报告但不删
    const dryRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--dry-run'], io);
    assert.equal(dryRes.ok, true);
    assert.ok(dryRes.removedObsolete.includes(oldUnmodified));
    assert.ok(dryRes.removedObsolete.includes(oldUnmodifiedDir));
    assert.ok(dryRes.keptObsolete.some((x) => x.rel === oldModified));
    assert.equal(fs.existsSync(path.join(destDir, oldUnmodified)), true);
    assert.equal(fs.existsSync(path.join(destDir, oldUnmodifiedDir)), true);

    // 真实升级安装
    const upRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io);
    assert.equal(upRes.ok, true);
    assert.ok(upRes.removedObsolete.includes(oldUnmodified));
    assert.ok(upRes.removedObsolete.includes(oldUnmodifiedDir));
    assert.ok(upRes.keptObsolete.some((x) => x.rel === oldModified));

    assert.equal(fs.existsSync(path.join(destDir, oldUnmodified)), false);
    assert.equal(fs.existsSync(path.join(destDir, oldUnmodifiedDir)), false);
    assert.equal(fs.existsSync(path.join(destDir, 'legacy')), false, '空的 legacy/ 应被清理');
    assert.equal(fs.existsSync(path.join(destDir, oldModified)), true);
    assert.equal(fs.readFileSync(path.join(destDir, oldModified), 'utf8'), modifiedUser);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('syncRulesFile 与 --check / --uninstall 动态规则区往返兼容', async () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const destDir = path.join(tmp, 'installed-sync');
    const { io } = makeSilentIo();

    assert.equal(runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir], io).ok, true);

    const installedRules = path.join(destDir, 'rules', 'AGENTS.md');
    const syncRes = await syncRulesFile(installedRules, {
      frequency: 'mood',
      packs: [{ id: 'demo', name: '演示套系', count: 2 }],
      catalog: [
        { id: 'c1', pack: 'demo', caption: '贴贴', mood: '开心', sizeBytes: 100 },
        { id: 'c2', pack: 'demo', caption: '晚安', mood: '睡觉', sizeBytes: 120 },
      ],
    });
    assert.equal(syncRes.skipped, false);

    const checkRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--check'], io);
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.errors.length, 0);

    const uninstallRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--uninstall'], io);
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.kept.length, 0);
    assert.equal(uninstallRes.manifestRemoved, true);
    assert.equal(fs.existsSync(destDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M-02 plugin 自我覆盖防护：source === dest（含 win32 与 darwin 大小写变体）时拒绝执行', () => {
  const tmp = makeTempWorkspace();
  try {
    const srcDir = createFakeSourceRepo(tmp);
    const { io } = makeSilentIo();

    const resSame = runCli(['--target', 'plugin', '--source', srcDir, '--dest', srcDir], io);
    assert.equal(resSame.ok, false);
    assert.ok(resSame.errors.some((e) => e.includes('自我覆盖')));

    if (process.platform === 'win32' || process.platform === 'darwin') {
      const altCase = srcDir === srcDir.toUpperCase() ? srcDir.toLowerCase() : srcDir.toUpperCase();
      const resCase = runCli(['--target', 'plugin', '--source', srcDir, '--dest', altCase], io);
      assert.equal(resCase.ok, false);
      assert.ok(resCase.errors.some((e) => e.includes('自我覆盖')));
    }

    const resUninstallSelf = runCli(['--target', 'plugin', '--source', srcDir, '--dest', srcDir, '--uninstall'], io);
    assert.equal(resUninstallSelf.ok, false);
    assert.ok(resUninstallSelf.errors.some((e) => e.includes('误删源仓库')));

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

    const modifiedPath = path.join(destDir, 'rules', 'AGENTS.md');
    writeText(modifiedPath, '# user customized rules\n');

    const checkRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--check'], io);
    assert.equal(checkRes.ok, false);
    assert.ok(checkRes.errors.some((e) => e.includes('rules/AGENTS.md') && e.includes('哈希不一致')));

    const uninstallRes = runCli(['--target', 'plugin', '--source', srcDir, '--dest', destDir, '--uninstall'], io);
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.kept.length, 1);
    assert.equal(uninstallRes.kept[0].rel, 'rules/AGENTS.md');
    assert.equal(uninstallRes.manifestRemoved, false);

    assert.equal(fs.existsSync(modifiedPath), true);
    assert.equal(fs.readFileSync(modifiedPath, 'utf8'), '# user customized rules\n');
    assert.equal(fs.existsSync(path.join(destDir, MANIFEST_FILENAME)), true);

    assert.equal(fs.existsSync(path.join(destDir, 'mcp_config.json')), false);
    assert.equal(fs.existsSync(path.join(destDir, 'dist')), false);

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

    const checkRes = runCli(['--target', 'rules', '--rules-file', rulesFile, '--check'], io);
    assert.equal(checkRes.ok, true);

    const secondInstall = runCli(['--target', 'rules', '--rules-file', rulesFile], io);
    assert.equal(secondInstall.ok, true);
    const afterSecond = fs.readFileSync(rulesFile, 'utf8');
    assert.equal(afterSecond.split(RULES_START_MARKER).length - 1, 1);
    assert.equal(afterSecond.split(RULES_END_MARKER).length - 1, 1);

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

    const blocked = runCli(['--target', 'rules', '--rules-file', rulesFile], io);
    assert.equal(blocked.ok, false);
    assert.ok(blocked.errors.some((e) => e.includes('AGENTS.override.md')));
    assert.equal(fs.readFileSync(rulesFile, 'utf8'), '# Base rules\n');

    const allowed = runCli(['--target', 'rules', '--rules-file', rulesFile, '--allow-override'], io);
    assert.equal(allowed.ok, true);
    assert.ok(fs.readFileSync(rulesFile, 'utf8').includes(RULES_START_MARKER));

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
