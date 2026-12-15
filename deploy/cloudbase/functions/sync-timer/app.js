/**
 * sync-timer：普通事件云函数 + 每分钟定时触发器。
 *
 * 为什么必须是「普通事件函数」而不是 HTTP 云函数：
 * 官方文档明确「定时触发器」挂在普通事件云函数上（config.json triggers），
 * 且事件函数运行环境自动注入 SDK 凭证，`cloud.init({env: SYMBOL_CURRENT_ENV})`
 * 即可访问数据库。HTTP 云函数不具备定时触发器。
 *
 * 每分钟被唤醒一次，但只有数据库里的 nextRunAt 到期才真正执行，
 * 因此用户配置的「每 N 分钟」由 nextRunAt 决定，而不是 cron。
 * 关闭浏览器、本机休眠都不影响，因为是云端定时器在唤醒。
 *
 * 依据：
 * - 定时触发器 https://docs.cloudbase.net/cloud-function/timer-trigger
 * - 调用云开发资源（事件函数自动注入凭证）https://docs.cloudbase.net/cloud-function/resource-integration/cloudbase
 */

const { createRuntime, runSync } = require('./_shared/runtime');

let runtime;

async function main(event) {
  // 惰性初始化：事件函数环境变量在首次调用时已就绪
  if (!runtime) runtime = createRuntime({ kind: 'timer' });
  await runtime.store.ensureCollections();
  return runSync({ store: runtime.store, trigger: 'timer' });
}

exports.main = main;
