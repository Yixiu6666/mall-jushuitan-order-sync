#!/usr/bin/env node
/**
 * 启动前自检：Node 版本、数据目录可写、口令来源。
 *
 * 单独成文件（而不是写在 start.sh 里）是为了让版本检查逻辑可被自动化测试覆盖：
 * 测试可以用 currentNode 参数模拟低版本 Node，断言提示文案。
 *
 * 用法：
 *   node scripts/preflight.js            # 正常自检，失败时 exit 1
 *   node scripts/preflight.js --json     # 机器可读输出（测试用）
 */

const fs = require('fs');
const path = require('path');

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 5;
const NODE_DOWNLOAD_URL = 'https://nodejs.org/zh-cn/download';

/** 解析 "v22.5.1" / "22.4.0" 为 {major, minor, patch}。 */
function parseVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || '').trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** 是否满足 Node >= 22.5（内置 node:sqlite 的硬门槛）。 */
function isNodeSupported(version) {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  if (parsed.major !== MIN_NODE_MAJOR) return parsed.major > MIN_NODE_MAJOR;
  return parsed.minor >= MIN_NODE_MINOR;
}

/** 数据目录是否可写：实际写探针文件再删除。 */
function isDirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.preflight-probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * 跑自检。
 * @param {object} opts
 * @param {string} [opts.currentNode] 当前 Node 版本，默认 process.version（测试可注入）
 * @param {string} [opts.projectRoot] 项目根，默认本文件的上级目录
 * @param {boolean} [opts.silent] 静默模式（--json）
 * @returns {{ok: boolean, errors: string[], warnings: string[], info: object}}
 */
function runPreflight({ currentNode = process.version, projectRoot, silent = false } = {}) {
  const root = path.resolve(projectRoot || path.join(__dirname, '..'));
  const dataDir = process.env.SYNC_DATA_DIR
    ? path.resolve(process.env.SYNC_DATA_DIR)
    : path.join(root, 'data');
  const errors = [];
  const warnings = [];

  if (!isNodeSupported(currentNode)) {
    errors.push(
      [
        `当前 Node 版本 ${currentNode} 不满足要求（需要 >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0）。`,
        '本工具使用 Node 内置的 node:sqlite，版本过低会直接启动失败。',
        `请到这里下载并安装 LTS 版本：${NODE_DOWNLOAD_URL}`,
      ].join('\n'),
    );
  }

  if (!isDirWritable(dataDir)) {
    errors.push(`数据目录不可写：${dataDir}\n请检查该目录权限，或用 SYNC_DATA_DIR 指向一个可写目录。`);
  }

  const envPassword = process.env.SYNC_ADMIN_PASSWORD;
  if (!envPassword) {
    warnings.push(
      '未设置 SYNC_ADMIN_PASSWORD：首次启动会生成随机口令，同时打印在控制台并写入 data/INITIAL_PASSWORD.txt。',
    );
  }

  const info = {
    nodeVersion: currentNode,
    nodeSupported: isNodeSupported(currentNode),
    projectRoot: root,
    dataDir,
    dataDirWritable: isDirWritable(dataDir),
    passwordFromEnv: Boolean(envPassword),
    port: Number(process.env.PORT || 8787),
    host: process.env.SYNC_HOST || '127.0.0.1',
  };

  const ok = errors.length === 0;
  if (!silent) {
    if (ok) {
      console.log(`自检通过：Node ${currentNode}，数据目录 ${info.dataDir}`);
    } else {
      console.error('启动前自检未通过：\n');
      for (const message of errors) console.error(`  ✗ ${message}\n`);
    }
    for (const message of warnings) console.error(`  ! ${message}`);
  }

  return { ok, errors, warnings, info };
}

module.exports = { runPreflight, isNodeSupported, parseVersion, isDirWritable, MIN_NODE_MAJOR, MIN_NODE_MINOR };

if (require.main === module) {
  const json = process.argv.includes('--json');
  const result = runPreflight({ silent: json });
  if (json) console.log(JSON.stringify(result));
  if (!result.ok) process.exit(1);
}
