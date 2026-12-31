const browserPrefixes = ['mcp__playwright__', 'mcp__playwright-chrome__'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const names = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim());
const deny = reason => ({ kind: 'deny', reason });

// Additional restrictions come only from the plugin's own config. A malformed
// server rule must not silently drop its allowlist or approval requirements.
function validRule(rule) {
  return record(rule) && Object.keys(rule).every(key => key === 'allow' || key === 'privileged')
    && names(rule.allow) && (!Object.hasOwn(rule, 'privileged') || (record(rule.privileged)
      && Object.entries(rule.privileged).every(([tool, actions]) => rule.allow.includes(tool) && names(actions))));
}

export function createPolicy(config = {}) {
  const rules = record(config) ? Object.entries(config).map(([server, rule]) => ({
    prefix: `mcp__${server}__`, rule, valid: validRule(rule),
  })) : null;
  return (name, mode, args) => {
    if (typeof name !== 'string' || !name.startsWith('mcp__')) return;
    if (!rules) return deny('mcpPolicy 配置无效，请检查插件配置。');
    let reason;
    if (browserPrefixes.some(prefix => name.startsWith(prefix)) && mode !== 'danger-full-access') {
      if (mode !== 'workspace-write') return deny('浏览器 MCP 在只读模式下不可用；请切到「工作区读写」或「完全权限」。');
      reason = '此操作会通过浏览器 MCP 访问或操作网页，请确认后继续。';
    }
    for (const { prefix, rule, valid } of rules) {
      if (!name.startsWith(prefix)) continue;
      if (!valid) return deny(`mcpPolicy 配置无效：${prefix}`);
      const tool = name.slice(prefix.length);
      if (!rule.allow.includes(tool)) return deny(`工具未列入允许清单：${name}`);
      if (!Object.hasOwn(rule.privileged ?? {}, tool)) continue;
      if (mode !== 'danger-full-access') return deny(`此工具仅在完全权限下可用：${name}`);
      if (!record(args) || !Object.hasOwn(args, 'action') || !rule.privileged[tool].includes(args.action)) {
        reason = `请确认工具 ${name} 的操作对象和参数。`;
      }
    }
    if (reason) return { kind: 'ask', reason };
  };
}
