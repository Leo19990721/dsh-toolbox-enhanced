import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export const MCP_PLUGIN_NAME = '@deepseek-ai/dsh-mcp-client';
export const JS_TAG = 'tag:yaml.org,2002:js';
export const MAX_TIMER_DELAY_MS = 2147483647;
export const UNSAFE_ROUNDTRIP_CODE = 'TOOLBOX_UNSAFE_EXPRESSION_ROUNDTRIP';
export const STARTUP_TIMEOUT_EDIT_CODE = 'TOOLBOX_STARTUP_TIMEOUT_EDIT_UNSUPPORTED';
export const STARTUP_TIMEOUT_WRITE_CODE = 'TOOLBOX_STARTUP_TIMEOUT_WRITE_UNSUPPORTED';
export const WORKSPACE_TIMEOUT_WRITE_CODE = 'TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED';
export const ATOMIC_WRITE_UNAVAILABLE_CODE = 'TOOLBOX_ATOMIC_WRITE_UNAVAILABLE';
export const COMPOSITION_API_UNAVAILABLE_CODE = 'TOOLBOX_COMPOSITION_API_UNAVAILABLE';

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const ENV_TOKEN = /^process\.env\.([A-Za-z_][A-Za-z0-9_]*)$/;
const FALLBACK_TOKEN = /^\(process\.env\.([A-Za-z_][A-Za-z0-9_]*) \?\? ("(?:\\.|[^"\\])*")\)$/;
const STRING_TOKEN = /^"(?:\\.|[^"\\])*"$/;
const INTERPOLATION = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;
const MANAGED_FIELDS = ['transport', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'toolCallTimeoutMs', 'failOnStartupError', 'reconnect'];
const PLUGIN_FIELDS = ['defer'];
const RECONNECT_FIELDS = ['enabled', 'initialDelayMs', 'maxDelayMs', 'maxAttempts'];
const NON_STRING_CONTROL_FIELDS = new Set([
  'serverName', 'name', 'transport', 'type',
  'toolCallTimeoutMs', 'startupTimeoutMs', 'failOnStartupError',
  'defer', 'disabled', 'idleTimeoutMs', 'readyTimeoutMs', 'directTools',
]);
const CONTAINER_FIELDS = new Set(['args', 'env', 'headers', 'reconnect']);

let cachedYaml;
export function loadYaml() {
  if (cachedYaml) return cachedYaml;
  const localRequire = createRequire(import.meta.url);
  try {
    const toolboxManifest = localRequire.resolve('dsh-toolbox-ui/package.json');
    cachedYaml = createRequire(toolboxManifest)('yaml');
    return cachedYaml;
  } catch {
    cachedYaml = localRequire('yaml');
    return cachedYaml;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return object !== null && object !== undefined && Object.hasOwn(object, key);
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

export function isJsExprObject(value) {
  return isPlainObject(value) && hasOwn(value, '__jsExpr') && typeof value.__jsExpr === 'string';
}

export function isExpressionString(value) {
  return typeof value === 'string' && value.startsWith('!!js ');
}

export function unsafeRoundTripError(serverName, field, detail) {
  const target = field ? `${serverName}.${field}` : serverName;
  const error = new Error(`MCP ${target} ${detail}，不能安全往返；本次未修改任何原件。`);
  error.code = UNSAFE_ROUNDTRIP_CODE;
  return error;
}

export function startupTimeoutEditError() {
  const error = new Error('该 MCP 含 startupTimeoutMs，不能在工具箱中安全编辑。请改用 DSH 原生配置编辑；本次未保存任何修改。');
  error.code = STARTUP_TIMEOUT_EDIT_CODE;
  return error;
}

export function startupTimeoutWriteError() {
  const error = new Error('无法定位当前 profile 的 cordis.patch.yml，不能无损写入 startupTimeoutMs；本次未修改任何原件。');
  error.code = STARTUP_TIMEOUT_WRITE_CODE;
  return error;
}

export function workspaceStartupTimeoutError() {
  const error = new Error('该项目配置或本次变更含 startupTimeoutMs，不能通过工具箱单次原子写入。请直接编辑项目 .dsh/mcp.json；本次未修改任何文件。');
  error.code = WORKSPACE_TIMEOUT_WRITE_CODE;
  return error;
}

export function atomicWriteUnavailableError() {
  const error = new Error('缺少 DSH 原生原子写入能力（@deepseek-ai/dsh-atomic-write），无法安全写入含 startupTimeoutMs 的配置；本次未修改任何原件。');
  error.code = ATOMIC_WRITE_UNAVAILABLE_CODE;
  return error;
}

export function compositionApiUnavailableError() {
  const error = new Error('缺少 DSH 原生组合热应用能力（@deepseek-ai/dsh-app-boot），拒绝在无法校验生效时落盘；本次未修改任何原件。');
  error.code = COMPOSITION_API_UNAVAILABLE_CODE;
  return error;
}

function splitTopLevelPlus(body) {
  const parts = [];
  let cursor = 0;
  let inString = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === '"') {
      if (!inString) {
        inString = true;
      } else {
        let slashes = 0;
        for (let prev = index - 1; prev >= 0 && body[prev] === '\\'; prev -= 1) slashes += 1;
        if (slashes % 2 === 0) inString = false;
      }
      continue;
    }
    if (char === '+' && !inString) {
      const part = body.slice(cursor, index).trim();
      if (!part) return null;
      parts.push(part);
      cursor = index + 1;
    }
  }
  if (inString) return null;
  const tail = body.slice(cursor).trim();
  if (!tail) return null;
  parts.push(tail);
  return parts;
}

export function parseRestrictedEnvExpression(source) {
  if (typeof source !== 'string') return null;
  const body = source.trim();
  if (!body) return null;
  const parts = splitTopLevelPlus(body);
  if (!parts) return null;
  const tokens = [];
  for (const part of parts) {
    if (STRING_TOKEN.test(part)) {
      try {
        tokens.push({ kind: 'literal', text: JSON.parse(part) });
      } catch {
        return null;
      }
      continue;
    }
    let match = ENV_TOKEN.exec(part);
    if (match) {
      tokens.push({ kind: 'env', name: match[1] });
      continue;
    }
    match = FALLBACK_TOKEN.exec(part);
    if (match) {
      try {
        tokens.push({ kind: 'fallback', name: match[1], fallback: JSON.parse(match[2]) });
      } catch {
        return null;
      }
      continue;
    }
    return null;
  }
  return tokens.length ? tokens : null;
}

function normalizeLegacyTemplateBody(source) {
  const legacy = /^`([^`\\]*)`$/.exec(String(source ?? '').trim());
  if (!legacy) return null;
  const body = legacy[1];
  const pattern = /\$\{process\.env\.([A-Za-z_][A-Za-z0-9_]*)\}/g;
  const tokens = [];
  let cursor = 0;
  let match;
  let hasRef = false;
  while ((match = pattern.exec(body))) {
    const literal = body.slice(cursor, match.index);
    if (literal.includes('${')) return null;
    if (literal) tokens.push({ kind: 'literal', text: literal });
    tokens.push({ kind: 'env', name: match[1] });
    hasRef = true;
    cursor = match.index + match[0].length;
  }
  const tail = body.slice(cursor);
  if (!hasRef || tail.includes('${')) return null;
  if (tail) tokens.push({ kind: 'literal', text: tail });
  return tokens;
}

function renderCanonicalTokens(tokens) {
  return '!!js ' + tokens.map(token => {
    if (token.kind === 'literal') return JSON.stringify(token.text);
    if (token.kind === 'fallback') return `(process.env.${token.name} ?? ${JSON.stringify(token.fallback)})`;
    return `(process.env.${token.name} ?? "")`;
  }).join(' + ');
}

function templateToCanonicalExpression(value) {
  const exact = /^\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?\}$/.exec(value);
  if (exact) {
    return renderCanonicalTokens([exact[2] === undefined ? { kind: 'env', name: exact[1] } : { kind: 'fallback', name: exact[1], fallback: exact[2] }]);
  }
  const tokens = [];
  let cursor = 0;
  let match;
  INTERPOLATION.lastIndex = 0;
  while ((match = INTERPOLATION.exec(value))) {
    const literal = value.slice(cursor, match.index);
    if (literal.includes('${')) return null;
    if (literal) tokens.push({ kind: 'literal', text: literal });
    tokens.push(match[2] === undefined ? { kind: 'env', name: match[1] } : { kind: 'fallback', name: match[1], fallback: match[2] });
    cursor = match.index + match[0].length;
  }
  INTERPOLATION.lastIndex = 0;
  const tail = value.slice(cursor);
  if (tail.includes('${') || !tokens.length) return null;
  if (tail) tokens.push({ kind: 'literal', text: tail });
  return renderCanonicalTokens(tokens);
}

export function assertRoundTrippableExpression(exprSource, serverName, field, { trimSensitive = false, allowLegacyTemplate = false } = {}) {
  const tokens = parseRestrictedEnvExpression(exprSource) || (allowLegacyTemplate ? normalizeLegacyTemplateBody(exprSource) : null);
  if (!tokens || !tokens.some(token => token.kind !== 'literal')) {
    throw unsafeRoundTripError(serverName, field, '含不可安全往返的 !!js 表达式');
  }
  let template = '';
  for (const token of tokens) {
    if (token.kind === 'literal') {
      if (token.text.includes('${')) throw unsafeRoundTripError(serverName, field, '含不可安全往返的 !!js 表达式');
      template += token.text;
    } else if (token.kind === 'fallback') {
      if (token.fallback.includes('}') || token.fallback.includes('${')) throw unsafeRoundTripError(serverName, field, '含不可安全往返的 !!js 表达式');
      template += token.fallback !== '' ? `\${${token.name}:-${token.fallback}}` : `\${${token.name}}`;
    } else {
      template += `\${${token.name}}`;
    }
  }
  if (trimSensitive && template !== template.trim()) {
    throw unsafeRoundTripError(serverName, field, '含首尾空白的 !!js 表达式');
  }
  const canonical = renderCanonicalTokens(tokens);
  const reimported = templateToCanonicalExpression(template);
  if (reimported !== canonical) {
    throw unsafeRoundTripError(serverName, field, '含不可无损往返的 !!js 表达式');
  }
  return { template, canonical };
}

export function validateStartupTimeoutMs(value, serverName) {
  if (value === undefined) return undefined;
  if (isJsExprObject(value) || isExpressionString(value)) {
    throw unsafeRoundTripError(serverName, 'startupTimeoutMs', '含不可安全往返的 !!js 表达式');
  }
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
    throw new Error(`${serverName}.startupTimeoutMs 必须是 1 到 ${MAX_TIMER_DELAY_MS} 之间的正整数`);
  }
  return value;
}

function yamlScalarText(node) {
  if (node === undefined || node === null) return undefined;
  return node.value;
}

function yamlGetNode(map, key, isMap) {
  return isMap(map) ? map.get(key, true) : undefined;
}

function hasAnyJsTag(node, isMap, isSeq) {
  if (!node) return false;
  if (node.tag === JS_TAG) return true;
  if (isMap(node)) return node.items.some(pair => hasAnyJsTag(pair.key, isMap, isSeq) || hasAnyJsTag(pair.value, isMap, isSeq));
  if (isSeq(node)) return node.items.some(item => hasAnyJsTag(item, isMap, isSeq));
  return false;
}

function assertSafeYamlStringLeaf(node, serverName, field, options = {}) {
  const { isMap, isSeq } = loadYaml();
  if (!node) return;
  if (node.tag === JS_TAG) {
    assertRoundTrippableExpression(String(node.value ?? ''), serverName, field, options);
    return;
  }
  if (isMap(node) || isSeq(node)) {
    throw unsafeRoundTripError(serverName, field, '包含非标量结构');
  }
  if (typeof node.value === 'string' && node.value.startsWith('!!js ')) {
    throw unsafeRoundTripError(serverName, field, '包含不可安全往返的 !!js 前缀文本');
  }
}

export function inspectManagedPatchEntries(content) {
  const { parseDocument, isMap, isSeq } = loadYaml();
  const doc = parseDocument(content || '');
  const timeouts = new Map();
  const entryIds = new Map();
  const entries = [];
  if (doc.errors.length || !isSeq(doc.contents)) return { doc, timeouts, entryIds, entries };

  for (const item of doc.contents.items) {
    const insert = yamlGetNode(item, 'insert', isMap);
    if (!isSeq(insert)) continue;
    for (const entry of insert.items) {
      if (!isMap(entry)) continue;
      const pluginNameNode = yamlGetNode(entry, 'name', isMap);
      if (pluginNameNode?.tag === JS_TAG || yamlScalarText(pluginNameNode) !== MCP_PLUGIN_NAME) continue;
      const config = yamlGetNode(entry, 'config', isMap);
      if (!isMap(config)) continue;
      const serverNameNode = yamlGetNode(config, 'serverName', isMap);
      if (serverNameNode?.tag === JS_TAG) {
        throw unsafeRoundTripError('<unknown>', 'serverName', '含不可安全往返的 !!js 表达式');
      }
      const serverName = yamlScalarText(serverNameNode);
      if (typeof serverName !== 'string') continue;
      const id = yamlScalarText(yamlGetNode(entry, 'id', isMap));
      if (typeof id === 'string') entryIds.set(serverName, id);
      const disabledNode = yamlGetNode(entry, 'disabled', isMap);
      if (disabledNode?.tag === JS_TAG) {
        throw unsafeRoundTripError(serverName, 'disabled', '含不可安全往返的 !!js 表达式');
      }
      if (typeof disabledNode?.value === 'string' && disabledNode.value.startsWith('!!js ')) {
        throw unsafeRoundTripError(serverName, 'disabled', '含不可安全往返的 !!js 表达式');
      }

      for (const pair of config.items) {
        const key = String(yamlScalarText(pair.key));
        const val = pair.value;
        if (val?.tag === JS_TAG) {
          if (key === 'command' || key === 'cwd' || key === 'url') {
            assertRoundTrippableExpression(String(val.value ?? ''), serverName, key, { trimSensitive: key === 'command' || key === 'url' });
          } else {
            throw unsafeRoundTripError(serverName, key, '含整容器或非字符串 !!js 表达式');
          }
          continue;
        }
        if (key === 'args') {
          if (!isSeq(val)) throw unsafeRoundTripError(serverName, 'args', '不是字符串数组');
          for (let index = 0; index < val.items.length; index += 1) {
            assertSafeYamlStringLeaf(val.items[index], serverName, `args[${index}]`);
          }
        } else if (key === 'env' || key === 'headers') {
          if (!isMap(val)) throw unsafeRoundTripError(serverName, key, '不是字符串映射对象');
          for (const child of val.items) {
            const childKey = String(yamlScalarText(child.key));
            assertSafeYamlStringLeaf(child.value, serverName, `${key}.${childKey}`);
          }
        } else if (key === 'reconnect') {
          if (!isMap(val)) throw unsafeRoundTripError(serverName, 'reconnect', '不是重连配置对象');
          for (const child of val.items) {
            const childKey = String(yamlScalarText(child.key));
            if (hasAnyJsTag(child.value, isMap, isSeq) || isMap(child.value) || isSeq(child.value) || (typeof child.value?.value === 'string' && child.value.value.startsWith('!!js '))) {
              throw unsafeRoundTripError(serverName, `reconnect.${childKey}`, '含不可安全往返的表达式');
            }
          }
        } else if (key === 'startupTimeoutMs') {
          if (isMap(val) || isSeq(val)) throw unsafeRoundTripError(serverName, 'startupTimeoutMs', '不是有效正整数');
          const timeout = validateStartupTimeoutMs(val?.value, serverName);
          if (timeout !== undefined) timeouts.set(serverName, timeout);
        } else if (key === 'command' || key === 'cwd' || key === 'url') {
          assertSafeYamlStringLeaf(val, serverName, key, { trimSensitive: key === 'command' || key === 'url' });
        } else if (hasAnyJsTag(val, isMap, isSeq) || (typeof val?.value === 'string' && val.value.startsWith('!!js '))) {
          throw unsafeRoundTripError(serverName, key, '含不可安全往返的 !!js 表达式');
        }
      }
      entries.push({ serverName, id, entry, config });
    }
  }
  return { doc, timeouts, entryIds, entries };
}

export function readManagedPatchEntryIds(content) {
  const { parseDocument, isMap, isSeq } = loadYaml();
  const doc = parseDocument(content || '');
  const entryIds = new Map();
  if (doc.errors.length || !isSeq(doc.contents)) return entryIds;
  for (const item of doc.contents.items) {
    const insert = yamlGetNode(item, 'insert', isMap);
    if (!isSeq(insert)) continue;
    for (const entry of insert.items) {
      if (!isMap(entry)) continue;
      if (yamlScalarText(yamlGetNode(entry, 'name', isMap)) !== MCP_PLUGIN_NAME) continue;
      const config = yamlGetNode(entry, 'config', isMap);
      if (!isMap(config)) continue;
      const serverName = yamlScalarText(yamlGetNode(config, 'serverName', isMap));
      const id = yamlScalarText(yamlGetNode(entry, 'id', isMap));
      if (typeof serverName === 'string' && typeof id === 'string') entryIds.set(serverName, id);
    }
  }
  return entryIds;
}

export function patchHasStartupTimeout(content, serverNames) {
  const { parseDocument, isMap, isSeq } = loadYaml();
  const doc = parseDocument(content || '');
  if (doc.errors.length || !isSeq(doc.contents)) return false;
  for (const item of doc.contents.items) {
    const insert = yamlGetNode(item, 'insert', isMap);
    if (!isSeq(insert)) continue;
    for (const entry of insert.items) {
      if (!isMap(entry)) continue;
      if (yamlScalarText(yamlGetNode(entry, 'name', isMap)) !== MCP_PLUGIN_NAME) continue;
      const config = yamlGetNode(entry, 'config', isMap);
      if (!isMap(config)) continue;
      const name = yamlScalarText(yamlGetNode(config, 'serverName', isMap));
      if (typeof serverNames === 'string' ? name !== serverNames : !serverNames.has(name)) continue;
      if (yamlGetNode(config, 'startupTimeoutMs', isMap) !== undefined) return true;
    }
  }
  return false;
}

function assertSafeRuntimeConfig(config, serverName) {
  const checkLeaf = (value, field, options = {}) => {
    if (isJsExprObject(value)) {
      assertRoundTrippableExpression(value.__jsExpr, serverName, field, options);
      return;
    }
    if (isExpressionString(value)) {
      assertRoundTrippableExpression(value.slice(5), serverName, field, options);
      return;
    }
    if (value !== null && typeof value === 'object') {
      throw unsafeRoundTripError(serverName, field, '包含不可安全往返的对象值');
    }
  };
  for (const [key, value] of Object.entries(config || {})) {
    if (value === undefined) continue;
    if (isJsExprObject(value) || isExpressionString(value)) {
      if (key === 'command' || key === 'cwd' || key === 'url') {
        checkLeaf(value, key, { trimSensitive: key === 'command' || key === 'url' });
      } else {
        throw unsafeRoundTripError(serverName, key, '含整容器或非字符串 !!js 表达式');
      }
      continue;
    }
    if (key === 'args') {
      if (!Array.isArray(value)) throw unsafeRoundTripError(serverName, 'args', '不是字符串数组');
      value.forEach((item, index) => checkLeaf(item, `args[${index}]`));
    } else if (key === 'env' || key === 'headers') {
      if (!isPlainObject(value)) throw unsafeRoundTripError(serverName, key, '不是字符串映射对象');
      for (const [childKey, child] of Object.entries(value)) checkLeaf(child, `${key}.${childKey}`);
    } else if (key === 'reconnect') {
      if (!isPlainObject(value)) throw unsafeRoundTripError(serverName, 'reconnect', '不是重连配置对象');
      for (const [childKey, child] of Object.entries(value)) {
        if (isJsExprObject(child) || isExpressionString(child)) {
          throw unsafeRoundTripError(serverName, `reconnect.${childKey}`, '含不可安全往返的 !!js 表达式');
        }
      }
    } else if (key === 'startupTimeoutMs') {
      validateStartupTimeoutMs(value, serverName);
    }
  }
}

export function inspectLoaderEntries(loaderEntries, exportedNames) {
  const timeouts = new Map();
  for (const entry of loaderEntries) {
    if (entry?.options?.name !== MCP_PLUGIN_NAME) continue;
    const config = entry.options.config || {};
    const serverName = config.serverName;
    if (typeof serverName !== 'string') continue;
    if (exportedNames && !exportedNames.has(serverName)) continue;
    assertSafeRuntimeConfig(config, serverName);
    if (config.startupTimeoutMs !== undefined) {
      timeouts.set(serverName, validateStartupTimeoutMs(config.startupTimeoutMs, serverName));
    }
  }
  return timeouts;
}

function assertNoJsExprObjects(value, serverName, path = '') {
  if (isJsExprObject(value)) throw unsafeRoundTripError(serverName, path, '含原始表达式对象');
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoJsExprObjects(item, serverName, path ? `${path}[${index}]` : `[${index}]`));
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      assertNoJsExprObjects(item, serverName, path ? `${path}.${key}` : key);
    }
  }
}

function inspectIncomingEntry(keyName, input) {
  if (!isPlainObject(input)) return { sanitized: input, serverName: keyName, timeout: undefined };
  const raw = isPlainObject(input.transport) ? { ...input, ...input.transport } : input;
  const rawName = raw.serverName ?? raw.name ?? keyName;
  const serverName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : String(keyName);
  assertNoJsExprObjects(input, serverName);

  for (const field of CONTAINER_FIELDS) {
    if (!hasOwn(raw, field) || raw[field] === undefined) continue;
    const val = raw[field];
    if (isExpressionString(val)) {
      throw unsafeRoundTripError(serverName, field, '含整容器 !!js 表达式');
    }
    if (field === 'args' && Array.isArray(val)) {
      val.forEach((item, index) => {
        if (isExpressionString(item)) assertRoundTrippableExpression(item.slice(5), serverName, `args[${index}]`, { allowLegacyTemplate: true });
      });
    } else if ((field === 'env' || field === 'headers') && isPlainObject(val)) {
      for (const [childKey, child] of Object.entries(val)) {
        if (isExpressionString(child)) assertRoundTrippableExpression(child.slice(5), serverName, `${field}.${childKey}`, { allowLegacyTemplate: true });
      }
    } else if (field === 'reconnect' && isPlainObject(val)) {
      for (const [childKey, child] of Object.entries(val)) {
        if (isExpressionString(child)) throw unsafeRoundTripError(serverName, `reconnect.${childKey}`, '含不可安全往返的 !!js 表达式');
      }
    }
  }
  for (const field of ['command', 'cwd', 'url', 'serverUrl', 'server_url']) {
    if (hasOwn(raw, field) && isExpressionString(raw[field])) {
      assertRoundTrippableExpression(raw[field].slice(5), serverName, field, {
        trimSensitive: field !== 'cwd',
        allowLegacyTemplate: true,
      });
    }
  }
  for (const field of NON_STRING_CONTROL_FIELDS) {
    if (hasOwn(raw, field) && isExpressionString(raw[field])) {
      throw unsafeRoundTripError(serverName, field, '含不可安全往返的 !!js 表达式');
    }
  }

  let timeout;
  let sanitized = input;
  if (hasOwn(raw, 'startupTimeoutMs') && raw.startupTimeoutMs !== undefined) {
    timeout = validateStartupTimeoutMs(raw.startupTimeoutMs, serverName);
    sanitized = { ...input };
    delete sanitized.startupTimeoutMs;
    if (isPlainObject(sanitized.transport) && hasOwn(sanitized.transport, 'startupTimeoutMs')) {
      sanitized.transport = { ...sanitized.transport };
      delete sanitized.transport.startupTimeoutMs;
    }
  }
  return { sanitized, serverName, timeout, raw };
}

export function prepareIncomingImport(rawInput) {
  const parsed = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
  const timeoutsByName = new Map();
  const entriesByName = new Map();
  let hasAnyTimeout = false;

  if (!isPlainObject(parsed)) {
    return { parsed, sanitized: parsed, timeoutsByName, entriesByName, hasAnyTimeout };
  }
  if (hasOwn(parsed, 'mcpServers') && hasOwn(parsed, 'servers')) {
    return { parsed, sanitized: parsed, timeoutsByName, entriesByName, hasAnyTimeout };
  }

  const rootKey = hasOwn(parsed, 'mcpServers') ? 'mcpServers' : hasOwn(parsed, 'servers') ? 'servers' : null;
  if (rootKey) {
    const source = parsed[rootKey];
    if (!isPlainObject(source)) {
      return { parsed, sanitized: parsed, timeoutsByName, entriesByName, hasAnyTimeout };
    }
    const cleanSource = {};
    for (const [key, value] of Object.entries(source)) {
      const inspected = inspectIncomingEntry(key, value);
      setOwn(cleanSource, key, inspected.sanitized);
      if (!timeoutsByName.has(inspected.serverName)) {
        timeoutsByName.set(inspected.serverName, inspected.timeout);
        entriesByName.set(inspected.serverName, { key, raw: value, timeout: inspected.timeout });
      }
      if (inspected.timeout !== undefined) hasAnyTimeout = true;
    }
    const sanitized = { ...parsed };
    setOwn(sanitized, rootKey, cleanSource);
    return { parsed, sanitized, timeoutsByName, entriesByName, hasAnyTimeout };
  }

  if (parsed.command || parsed.url || parsed.serverUrl || parsed.server_url) {
    const fallbackName = parsed.name || parsed.serverName || 'mcp-server';
    const inspected = inspectIncomingEntry(fallbackName, parsed);
    timeoutsByName.set(inspected.serverName, inspected.timeout);
    entriesByName.set(inspected.serverName, { key: fallbackName, raw: parsed, timeout: inspected.timeout });
    if (inspected.timeout !== undefined) hasAnyTimeout = true;
    return { parsed, sanitized: inspected.sanitized, timeoutsByName, entriesByName, hasAnyTimeout };
  }

  return { parsed, sanitized: parsed, timeoutsByName, entriesByName, hasAnyTimeout };
}

export function prepareIncomingSingleSpec(spec) {
  if (!isPlainObject(spec)) return { sanitized: spec, serverName: '', timeout: undefined };
  return inspectIncomingEntry(spec.name || spec.serverName || '', spec);
}

function expressionValueForPatch(value) {
  if (typeof value !== 'string') return value;
  if (value.startsWith('!!js ')) {
    const { canonical } = assertRoundTrippableExpression(value.slice(5), 'mcp', '', { allowLegacyTemplate: true });
    return canonical;
  }
  const canonical = templateToCanonicalExpression(value);
  return canonical ?? value;
}

export function normalizeIncomingSpecForPatch(keyName, input) {
  if (!isPlainObject(input)) throw new Error(`${keyName} 必须是对象`);
  const raw = isPlainObject(input.transport) ? { ...input, ...input.transport } : input;
  const serverName = String(raw.serverName || raw.name || keyName).trim();
  if (!SERVER_NAME_PATTERN.test(serverName)) throw new Error(`${serverName || keyName} 不符合 DSH serverName 格式：[A-Za-z0-9_-]{1,32}`);
  const hasCommand = typeof raw.command === 'string' && raw.command.trim() !== '';
  const url = raw.url ?? raw.serverUrl ?? raw.server_url;
  const hasUrl = typeof url === 'string' && url.trim() !== '';
  if (hasCommand && hasUrl) throw new Error(`${serverName} 同时包含 command 和 url，无法判断传输方式`);
  let transport = raw.type ?? (typeof raw.transport === 'string' ? raw.transport : undefined);
  if (!transport) transport = hasCommand ? 'stdio' : hasUrl ? 'streamable-http' : undefined;
  const aliases = { http: 'streamable-http', streamableHttp: 'streamable-http', 'streamable-http': 'streamable-http', stdio: 'stdio' };
  transport = aliases[transport] || transport;
  if (transport !== 'stdio' && transport !== 'streamable-http') throw new Error(`${serverName} 缺少可识别的 stdio 或 HTTP 传输类型`);

  const spec = { name: serverName, transport };
  if (transport === 'stdio') {
    if (!hasCommand) throw new Error(`${serverName} 的 stdio 配置缺少 command`);
    spec.command = expressionValueForPatch(raw.command.trim());
    if (Array.isArray(raw.args) && raw.args.length) {
      spec.args = raw.args.map(item => expressionValueForPatch(item));
    } else if (typeof raw.args === 'string') {
      spec.args = [raw.args];
    }
    if (isPlainObject(raw.env)) {
      const env = {};
      for (const [k, v] of Object.entries(raw.env)) {
        if (typeof v === 'string') setOwn(env, k, expressionValueForPatch(v));
        else if (v === null) setOwn(env, k, '');
        else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') setOwn(env, k, String(v));
      }
      if (Object.keys(env).length) spec.env = env;
    }
    if (typeof raw.cwd === 'string' && raw.cwd) spec.cwd = expressionValueForPatch(raw.cwd);
  } else {
    if (!hasUrl) throw new Error(`${serverName} 的 HTTP 配置需要 http(s):// URL`);
    spec.url = expressionValueForPatch(url.trim());
    if (isPlainObject(raw.headers)) {
      const headers = {};
      for (const [k, v] of Object.entries(raw.headers)) {
        if (typeof v === 'string') setOwn(headers, k, expressionValueForPatch(v));
        else if (v === null) setOwn(headers, k, '');
        else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') setOwn(headers, k, String(v));
      }
      if (Object.keys(headers).length) spec.headers = headers;
    }
  }
  if (raw.toolCallTimeoutMs !== undefined) spec.toolCallTimeoutMs = raw.toolCallTimeoutMs;
  if (raw.startupTimeoutMs !== undefined) spec.startupTimeoutMs = validateStartupTimeoutMs(raw.startupTimeoutMs, serverName);
  if (raw.failOnStartupError !== undefined) spec.failOnStartupError = raw.failOnStartupError;
  if (raw.defer !== undefined) spec.defer = raw.defer;
  if (isPlainObject(raw.reconnect)) {
    const reconnect = {};
    for (const k of RECONNECT_FIELDS) {
      if (raw.reconnect[k] !== undefined) reconnect[k] = raw.reconnect[k];
    }
    spec.reconnect = reconnect;
  }
  if (raw.disabled !== undefined) spec.disabled = raw.disabled;
  else if (raw.directTools === true) spec.disabled = false;
  else if (raw.directTools === false) spec.disabled = true;
  return spec;
}

function makeYamlNode(value) {
  const { Scalar, YAMLMap, YAMLSeq } = loadYaml();
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    for (const item of value) seq.items.push(makeYamlNode(item));
    return seq;
  }
  if (isPlainObject(value)) {
    const map = new YAMLMap();
    for (const [k, item] of Object.entries(value)) map.set(k, makeYamlNode(item));
    return map;
  }
  if (typeof value === 'string' && value.startsWith('!!js ')) {
    const scalar = new Scalar(value.slice(5));
    scalar.tag = JS_TAG;
    return scalar;
  }
  return value;
}

function collectYamlIds(node, isMap, isSeq, ids = new Set()) {
  if (isMap(node)) {
    const id = yamlScalarText(yamlGetNode(node, 'id', isMap));
    if (typeof id === 'string') ids.add(id);
    for (const pair of node.items) collectYamlIds(pair.value, isMap, isSeq, ids);
  } else if (isSeq(node)) {
    for (const item of node.items) collectYamlIds(item, isMap, isSeq, ids);
  }
  return ids;
}

function nextEntryId(name, ids) {
  const base = `mcp-${name}`;
  let id = base;
  let suffix = 2;
  while (ids.has(id)) id = `${base}-${suffix++}`;
  ids.add(id);
  return id;
}

function makePatchEntry(spec, id) {
  const { Scalar, YAMLMap } = loadYaml();
  const entry = new YAMLMap();
  entry.set('id', id);
  const pluginName = new Scalar(MCP_PLUGIN_NAME);
  pluginName.type = Scalar.QUOTE_SINGLE;
  entry.set('name', pluginName);
  if (spec.disabled) entry.set('disabled', true);
  const config = new YAMLMap();
  config.set('serverName', spec.name);
  for (const field of [...MANAGED_FIELDS, 'startupTimeoutMs', ...PLUGIN_FIELDS]) {
    if (spec[field] !== undefined) config.set(field, makeYamlNode(spec[field]));
  }
  entry.set('config', config);
  return entry;
}

function updatePatchEntry(entry, spec, isMap) {
  if (hasOwn(spec, 'disabled')) {
    if (spec.disabled) entry.set('disabled', true);
    else entry.delete('disabled');
  }
  const config = yamlGetNode(entry, 'config', isMap);
  config.set('serverName', spec.name);
  for (const field of [...MANAGED_FIELDS, 'startupTimeoutMs', ...PLUGIN_FIELDS]) {
    if (spec[field] === undefined) config.delete(field);
    else config.set(field, makeYamlNode(spec[field]));
  }
}

export function applyServersToPatchYaml(content, specs, { replace = false, reservedIds = [] } = {}) {
  const { parseDocument, YAMLMap, YAMLSeq, isMap, isSeq } = loadYaml();
  const doc = parseDocument(content || '');
  if (doc.errors.length) throw new Error(`MCP patch YAML 无法解析：${doc.errors[0].message}`);
  if (!isSeq(doc.contents)) throw new Error('MCP patch 必须是 YAML 列表');

  const specByName = new Map(specs.map(spec => [spec.name, spec]));
  const updated = new Set();
  const isMcp = entry => {
    if (!isMap(entry) || yamlScalarText(yamlGetNode(entry, 'name', isMap)) !== MCP_PLUGIN_NAME) return null;
    const config = yamlGetNode(entry, 'config', isMap);
    const serverName = isMap(config) ? yamlScalarText(yamlGetNode(config, 'serverName', isMap)) : undefined;
    return typeof serverName === 'string' ? serverName : null;
  };

  for (let index = doc.contents.items.length - 1; index >= 0; index -= 1) {
    const item = doc.contents.items[index];
    const insert = yamlGetNode(item, 'insert', isMap);
    if (!isSeq(insert)) continue;
    insert.items = insert.items.filter(entry => {
      const serverName = isMcp(entry);
      if (!serverName) return true;
      if (replace && !specByName.has(serverName)) return false;
      const spec = specByName.get(serverName);
      if (spec && !updated.has(serverName)) {
        updatePatchEntry(entry, spec, isMap);
        updated.add(serverName);
      }
      return true;
    });
    if (insert.items.length === 0 && isMap(item) && item.items.length === 1) {
      doc.contents.items.splice(index, 1);
    }
  }

  const additions = specs.filter(spec => !updated.has(spec.name));
  const addedIds = new Map();
  if (additions.length) {
    const ids = collectYamlIds(doc.contents, isMap, isSeq, new Set(reservedIds));
    let targetInsert = null;
    for (const item of doc.contents.items) {
      const insert = yamlGetNode(item, 'insert', isMap);
      if (isSeq(insert) && insert.items.some(entry => isMcp(entry))) {
        targetInsert = insert;
        break;
      }
    }
    if (!targetInsert) {
      const patch = new YAMLMap();
      targetInsert = new YAMLSeq();
      patch.set('insert', targetInsert);
      doc.contents.items.push(patch);
    }
    for (const spec of additions) {
      const id = nextEntryId(spec.name, ids);
      addedIds.set(spec.name, id);
      targetInsert.items.push(makePatchEntry(spec, id));
    }
  }

  return { content: doc.toString({ flowCollectionPadding: false }), addedIds };
}

export function toMcpClientConfigWithTimeout(spec, wsPath) {
  const config = {
    serverName: spec.name,
    transport: spec.transport,
  };
  if (spec.toolCallTimeoutMs !== undefined) config.toolCallTimeoutMs = spec.toolCallTimeoutMs;
  if (spec.startupTimeoutMs !== undefined) config.startupTimeoutMs = spec.startupTimeoutMs;
  if (spec.failOnStartupError !== undefined) config.failOnStartupError = spec.failOnStartupError;
  if (spec.reconnect !== undefined) config.reconnect = structuredClone(spec.reconnect);
  if (spec.transport === 'stdio') {
    config.command = spec.command;
    if (Array.isArray(spec.args) && spec.args.length) config.args = [...spec.args];
    if (spec.env && Object.keys(spec.env).length) config.env = { ...spec.env };
    const cwd = spec.cwd || wsPath;
    if (cwd !== undefined) config.cwd = cwd;
  } else {
    config.url = spec.url;
    if (spec.headers && Object.keys(spec.headers).length) config.headers = { ...spec.headers };
  }
  return config;
}

export function containsExpressionValue(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') return value.includes('!!js') || value.includes('${');
  if (typeof value !== 'object') return false;
  if (hasOwn(value, '__jsExpr')) return true;
  if (Array.isArray(value)) return value.some(item => containsExpressionValue(item, depth + 1));
  return Object.values(value).some(item => containsExpressionValue(item, depth + 1));
}

export function workspaceConfigPath(wsPath) {
  return join(wsPath, '.dsh', 'mcp.json');
}

export async function inspectWorkspaceConfigFile(wsPath) {
  const path = workspaceConfigPath(wsPath);
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, timeouts: new Map(), raw: null };
    throw error;
  }
  const parsed = JSON.parse(text);
  const { timeoutsByName } = prepareIncomingImport({ mcpServers: parsed?.mcpServers ?? {} });
  const timeouts = new Map();
  for (const [name, timeout] of timeoutsByName) {
    if (timeout !== undefined) timeouts.set(name, timeout);
  }
  return { exists: true, timeouts, raw: parsed };
}

export async function workspaceHasStartupTimeout(wsPath) {
  let text;
  try {
    text = await readFile(workspaceConfigPath(wsPath), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Let upstream readWorkspaceConfig report invalid JSON without writing.
    return false;
  }
  if (!isPlainObject(parsed?.mcpServers)) return false;
  for (const value of Object.values(parsed.mcpServers)) {
    if (!isPlainObject(value)) continue;
    const raw = isPlainObject(value.transport) ? { ...value, ...value.transport } : value;
    if (hasOwn(raw, 'startupTimeoutMs') && raw.startupTimeoutMs !== undefined) return true;
  }
  return false;
}

export function readWorkspaceStartupTimeoutSync(wsPath, serverName) {
  try {
    const parsed = JSON.parse(readFileSync(workspaceConfigPath(wsPath), 'utf8'));
    if (!isPlainObject(parsed?.mcpServers)) return undefined;
    for (const [key, value] of Object.entries(parsed.mcpServers)) {
      if (!isPlainObject(value)) continue;
      const raw = isPlainObject(value.transport) ? { ...value, ...value.transport } : value;
      const name = String(raw.serverName || raw.name || key).trim();
      if (name !== serverName) continue;
      if (Number.isSafeInteger(raw.startupTimeoutMs) && raw.startupTimeoutMs >= 1 && raw.startupTimeoutMs <= MAX_TIMER_DELAY_MS) {
        return raw.startupTimeoutMs;
      }
      return undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
