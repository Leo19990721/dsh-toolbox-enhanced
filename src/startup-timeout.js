import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MCP_PLUGIN_NAME,
  applyServersToPatchYaml,
  atomicWriteUnavailableError,
  compositionApiUnavailableError,
  containsExpressionValue,
  inspectLoaderEntries,
  inspectManagedPatchEntries,
  inspectWorkspaceConfigFile,
  normalizeIncomingSpecForPatch,
  patchHasStartupTimeout,
  prepareIncomingImport,
  prepareIncomingSingleSpec,
  readManagedPatchEntryIds,
  readWorkspaceStartupTimeoutSync,
  startupTimeoutEditError,
  startupTimeoutWriteError,
  toMcpClientConfigWithTimeout,
  workspaceHasStartupTimeout,
  workspaceStartupTimeoutError,
} from './mcp-roundtrip.js';

const ROOT_INCLUDE_ID = 'include';
const CORDIS_ROOT = Symbol.for('cordis.root');
const BIN_NAME = 'dsh';
const REDACTED_VALUE = '__DSH_MCP_REDACTED__';

function rootContextOf(ctx) {
  return ctx?.[CORDIS_ROOT] ?? ctx?.root ?? ctx;
}

function patchPath(ctx) {
  const entry = [...(ctx?.loader?.entries?.() ?? [])].find(
    candidate => candidate?.options?.id === ROOT_INCLUDE_ID && candidate?.options?.name === 'cordis:include',
  );
  const path = entry?.options?.config?.path;
  if (typeof path !== 'string') return null;
  const filename = path.startsWith('file:') ? fileURLToPath(path) : path;
  return join(dirname(filename), 'cordis.patch.yml');
}

function canonicalWsPath(value) {
  return typeof value === 'string' && value.trim() ? resolve(value.trim()) : '';
}

function registeredWorkspacePaths(ctx) {
  const root = rootContextOf(ctx);
  const registry = (typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined)
    ?? (typeof root?.get === 'function' ? root.get('workspaceRegistry') : undefined);
  if (!registry || typeof registry.list !== 'function') {
    throw new Error('当前宿主没有提供工作区注册表，无法确认目标工作区');
  }
  let records;
  try {
    records = registry.list() || [];
  } catch (error) {
    throw new Error(`读取工作区注册表失败，无法确认目标工作区：${error?.message ?? error}`);
  }
  return records.map(record => canonicalWsPath(String(record?.path ?? ''))).filter(Boolean);
}

function assertRegisteredWorkspace(ctx, wsPath) {
  if (!wsPath || !registeredWorkspacePaths(ctx).includes(wsPath)) {
    throw new Error('目标工作区不在已注册的工作区列表里：请先在 DSH 中打开它一次');
  }
}

function isRegisteredWorkspace(ctx, wsPath) {
  try {
    return Boolean(wsPath) && registeredWorkspacePaths(ctx).includes(wsPath);
  } catch {
    return false;
  }
}

function containsRedactedSentinel(value) {
  if (value === REDACTED_VALUE) return true;
  if (Array.isArray(value)) return value.some(containsRedactedSentinel);
  if (value && typeof value === 'object') return Object.values(value).some(containsRedactedSentinel);
  return false;
}

async function importHostModule(ctx, specifier) {
  const root = rootContextOf(ctx);
  const loader = typeof root?.get === 'function' ? root.get('loader') : ctx?.loader;
  if (typeof loader?.import === 'function') {
    try {
      return await loader.import(specifier);
    } catch {
      return null;
    }
  }
  return null;
}

async function requireAtomicWrite(ctx) {
  const mod = await importHostModule(ctx, '@deepseek-ai/dsh-atomic-write');
  if (typeof mod?.withFileLock !== 'function' || typeof mod?.writeFileAtomic !== 'function') {
    throw atomicWriteUnavailableError();
  }
  return {
    withFileLock: mod.withFileLock,
    writeFileAtomic: (target, content, opts = {}) => mod.writeFileAtomic(target, content, opts),
  };
}

async function withPatchLock(ctx, targetPath, operation) {
  const atomic = await requireAtomicWrite(ctx);
  const locked = () => atomic.withFileLock(targetPath, () => operation(atomic));
  const hmr = typeof ctx?.get === 'function' ? ctx.get('hmr') : undefined;
  if (typeof hmr?.runExclusive === 'function') return hmr.runExclusive(locked);
  return locked();
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalJson(value[key])]));
}

function sameJson(left, right) {
  return JSON.stringify(canonicalJson(left ?? null)) === JSON.stringify(canonicalJson(right ?? null));
}

function findComposedRow(api, patches, entryId) {
  const stack = [...api.composeEntries([patches])];
  while (stack.length > 0) {
    const row = stack.pop();
    if (row?.id === entryId) return row;
    if (Array.isArray(row?.config)) stack.push(...row.config);
  }
  return undefined;
}

async function commitPatchWithHost(ctx, atomic, targetPath, beforeContent, fileMode, nextContent, { entryId, expect, doomedIds = [], requiredIds = [] } = {}) {
  const root = rootContextOf(ctx);
  const profileContext = typeof root?.get === 'function' ? root.get('profileContext') : undefined;
  if (profileContext === undefined) {
    await atomic.writeFileAtomic(targetPath, nextContent, { mode: fileMode });
    return {
      persisted: 'applied',
      live: 'skipped',
      liveReason: 'profileContext 服务不存在（这个部署没有 dsh profile 启动器）',
      diagnostics: [],
    };
  }

  const boot = await importHostModule(ctx, '@deepseek-ai/dsh-app-boot');
  const requiredFns = ['composeEntries', 'readProfilePatches', 'reconcileProfilePatches'];
  if (!boot || requiredFns.some(fn => typeof boot[fn] !== 'function')) {
    throw compositionApiUnavailableError();
  }
  // Verify composition read works before modifying cordis.patch.yml on disk.
  try {
    boot.readProfilePatches(BIN_NAME, profileContext);
  } catch {
    throw compositionApiUnavailableError();
  }

  await atomic.writeFileAtomic(targetPath, nextContent, { mode: fileMode });
  try {
    const patches = boot.readProfilePatches(BIN_NAME, profileContext);
    if (entryId && expect) {
      const row = findComposedRow(boot, patches, entryId);
      if (expect.present && !row) throw new Error(`写入的 MCP 条目 ${entryId} 未出现在最终组合配置中`);
      if (expect.disabled !== undefined && Boolean(row?.disabled) !== expect.disabled) {
        throw new Error(`写入的 MCP 条目 ${entryId} 启停状态被更高层配置覆盖`);
      }
      if (expect.config !== undefined && !sameJson(row?.config, expect.config)) {
        throw new Error(`写入的 MCP 条目 ${entryId} 配置被更高层配置覆盖`);
      }
    }
    if (doomedIds.length) {
      const doomed = new Set(doomedIds);
      for (const entry of ctx.loader.entries()) {
        if (doomed.has(entry?.options?.id)) entry.options.disabled = true;
      }
    }
    const warnings = await boot.reconcileProfilePatches(root, patches, BIN_NAME, requiredIds);
    return {
      persisted: 'applied',
      live: 'applied',
      diagnostics: Array.isArray(warnings) ? warnings : [],
    };
  } catch (error) {
    try {
      await atomic.writeFileAtomic(targetPath, beforeContent, { mode: fileMode });
      const previousPatches = boot.readProfilePatches(BIN_NAME, profileContext);
      await boot.reconcileProfilePatches(root, previousPatches, BIN_NAME);
    } catch {
      // Best-effort rollback recovery; surface original failure.
    }
    throw error;
  }
}

function reservedLoaderIds(ctx, released = new Set()) {
  const ids = [];
  for (const entry of ctx?.loader?.entries?.() ?? []) {
    const id = entry?.options?.id;
    if (typeof id === 'string' && !released.has(id)) ids.push(id);
  }
  return ids;
}

function withSkipped(note, names) {
  const unique = [...new Set(names)];
  return unique.length ? `${note}（跳过 ${unique.length} 条同名条目：${unique.join('、')}）` : note;
}

// Toolbox's insert-row persistence and the native editor's overrides are distinct.
// Never mix those persistence paths, degrade atomic persistence, or double-write files.
export function installStartupTimeout(service, ctx) {
  const saved = new Map();
  const disposers = [];
  const originals = {};
  const decorate = (name, wrapper) => {
    if (typeof service[name] !== 'function') return;
    const own = Object.getOwnPropertyDescriptor(service, name);
    const original = service[name];
    originals[name] = original;
    const next = wrapper(original);
    service[name] = next;
    saved.set(name, { own, next });
  };

  const loaderEntries = () => [...(ctx?.loader?.entries?.() ?? [])].filter(entry => entry?.options?.name === MCP_PLUGIN_NAME);

  // Inject startupTimeoutMs into scoped workspace mcp-client fibers via Cordis's native
  // internal/config waterfall hook so upstream toMcpClientConfig cannot drop it at mount time.
  let scopeOfFn = null;
  let disposed = false;
  if (typeof ctx?.on === 'function') {
    importHostModule(ctx, '@deepseek-ai/dsh-scope').then(mod => {
      if (!disposed && typeof mod?.scopeOf === 'function') scopeOfFn = mod.scopeOf;
    }).catch(() => {});
    const offConfig = ctx.on('internal/config', (fiber, next) => {
      const cfg = next();
      if (!scopeOfFn || !cfg || typeof cfg !== 'object' || cfg.startupTimeoutMs !== undefined || typeof cfg.serverName !== 'string') {
        return cfg;
      }
      const scopeKey = scopeOfFn(fiber.ctx);
      if (scopeKey?.dshMcpProjectConn === true && typeof scopeKey.wsPath === 'string' && scopeKey.serverName === cfg.serverName) {
        const wsPath = canonicalWsPath(scopeKey.wsPath);
        if (isRegisteredWorkspace(ctx, wsPath)) {
          const timeout = readWorkspaceStartupTimeoutSync(wsPath, scopeKey.serverName);
          if (timeout !== undefined) return { ...cfg, startupTimeoutMs: timeout };
        }
      }
      return cfg;
    });
    if (typeof offConfig === 'function') disposers.push(offConfig);
  }

  // 1. Existing global edit protection: reject timeout-bearing edits before any write.
  decorate('update', original => async function(spec, ...args) {
    const name = String(spec?.name || '').trim();
    let hasTimeout = spec?.startupTimeoutMs !== undefined
      || loaderEntries().some(entry => entry.options.config?.serverName === name && entry.options.config.startupTimeoutMs !== undefined);
    if (!hasTimeout && name) {
      const file = patchPath(ctx);
      if (file) {
        try {
          hasTimeout = patchHasStartupTimeout(await readFile(file, 'utf8'), name);
        } catch {
          // Missing or unreadable patch file falls through to upstream error.
        }
      }
    }
    if (hasTimeout) throw startupTimeoutEditError();
    return original.call(this, spec, ...args);
  });

  // 2. Global export: reject unsafe !!js containers/expressions before exporting; preserve startupTimeoutMs.
  decorate('exportGlobalJson', original => async function(...args) {
    const file = patchPath(ctx);
    let patchTimeouts = null;
    if (file) {
      const content = await readFile(file, 'utf8');
      patchTimeouts = inspectManagedPatchEntries(content).timeouts;
    }
    const result = await original.apply(this, args);
    if (typeof result?.json !== 'string') return result;
    const document = JSON.parse(result.json);
    const mcpServers = document?.mcpServers && typeof document.mcpServers === 'object' ? document.mcpServers : {};
    const timeouts = patchTimeouts ?? inspectLoaderEntries(loaderEntries(), new Set(Object.keys(mcpServers)));
    for (const [serverName, timeout] of timeouts) {
      if (Object.hasOwn(mcpServers, serverName)) mcpServers[serverName].startupTimeoutMs = timeout;
    }
    return { ...result, json: JSON.stringify(document, null, 2) + '\n' };
  });

  // 3. Global import preview: validate startupTimeoutMs & expressions without bogus unknown-field warnings.
  decorate('previewImport', original => async function(payload, ...args) {
    const prepared = prepareIncomingImport(payload?.json);
    const nextPayload = prepared.hasAnyTimeout ? { ...payload, json: prepared.sanitized } : payload;
    return original.call(this, nextPayload, ...args);
  });

  // 4. Global import: single atomic write with real Host lock/boot when startupTimeoutMs is involved;
  // fail closed before any write if patch/atomic-write/composition API is unavailable.
  decorate('importJson', original => async function(payload, ...args) {
    const prepared = prepareIncomingImport(payload?.json);
    const mode = payload?.mode === 'replace' ? 'replace' : 'merge';
    const file = patchPath(ctx);
    if (!file) {
      if (prepared.hasAnyTimeout) throw startupTimeoutWriteError();
      return original.call(this, payload, ...args);
    }

    let touchesTimeout = prepared.hasAnyTimeout;
    if (!touchesTimeout && prepared.timeoutsByName.size > 0) {
      try {
        const before = await readFile(file, 'utf8');
        for (const name of prepared.timeoutsByName.keys()) {
          if (patchHasStartupTimeout(before, name)) {
            touchesTimeout = true;
            break;
          }
        }
      } catch {
        // Let upstream handle missing/unreadable patch file.
      }
    }
    if (!touchesTimeout) return original.call(this, payload, ...args);

    const previewFn = originals.previewImport;
    if (typeof previewFn === 'function') {
      await previewFn.call(this, { ...payload, json: prepared.sanitized });
    }

    return withPatchLock(ctx, file, async atomic => {
      const [beforeContent, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
      const fileMode = (info.mode & 0o777) || 0o600;
      const preview = typeof previewFn === 'function'
        ? await previewFn.call(this, { ...payload, json: prepared.sanitized })
        : { added: [], updated: [], removed: [], conflicts: [], warnings: [] };
      const blocked = new Set(preview.conflicts ?? []);
      const specs = [];
      for (const [serverName, infoEntry] of prepared.entriesByName) {
        if (blocked.has(serverName)) continue;
        specs.push(normalizeIncomingSpecForPatch(infoEntry.key, infoEntry.raw));
      }
      const existingEntryIds = readManagedPatchEntryIds(beforeContent);
      const releasedNames = mode === 'replace' ? [...existingEntryIds.keys()] : (preview.updated ?? []);
      const releasedIds = new Set(releasedNames.map(name => existingEntryIds.get(name)).filter(Boolean));
      const { content: nextContent, addedIds } = applyServersToPatchYaml(beforeContent, specs, {
        replace: mode === 'replace',
        reservedIds: reservedLoaderIds(ctx, releasedIds),
      });
      const nextEntryIds = readManagedPatchEntryIds(nextContent);
      const nextIdSet = new Set(nextEntryIds.values());
      const doomedIds = mode === 'replace' ? [...existingEntryIds.values()].filter(id => !nextIdSet.has(id)) : [];
      const requiredIds = (preview.added ?? []).map(name => addedIds.get(name) ?? nextEntryIds.get(name)).filter(Boolean);
      const outcome = await commitPatchWithHost(ctx, atomic, file, beforeContent, fileMode, nextContent, { doomedIds, requiredIds });
      return {
        added: preview.added,
        updated: preview.updated,
        removed: mode === 'replace' ? preview.removed : [],
        warnings: preview.warnings,
        ...outcome,
        note: withSkipped(mode === 'replace' ? '已替换当前 profile 管理的 MCP 配置' : '已合并 MCP 配置', preview.conflicts ?? []),
      };
    });
  });

  // 5. Global add: single atomic write preserving startupTimeoutMs; fail closed if patch/atomic/boot unavailable.
  decorate('add', original => async function(spec, ...args) {
    const prepared = prepareIncomingSingleSpec(spec);
    if (prepared.timeout === undefined) return original.call(this, spec, ...args);
    if (containsRedactedSentinel(spec)) throw new Error('新增 MCP 不能包含保留原值标记');
    if (spec && Object.hasOwn(spec, 'preserveFields')) throw new Error('preserveFields 只允许用于当前 MCP 的更新保留');
    const file = patchPath(ctx);
    if (!file) throw startupTimeoutWriteError();

    const normalized = normalizeIncomingSpecForPatch(prepared.serverName, spec);
    if (typeof originals.previewImport === 'function') {
      await originals.previewImport.call(this, { json: { mcpServers: { [normalized.name]: prepared.sanitized } } });
    }

    return withPatchLock(ctx, file, async atomic => {
      const [beforeContent, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
      const fileMode = (info.mode & 0o777) || 0o600;
      const existingEntryIds = readManagedPatchEntryIds(beforeContent);
      const hasExternal = loaderEntries().some(
        entry => entry.options?.config?.serverName === normalized.name && !existingEntryIds.has(normalized.name),
      );
      if (hasExternal || existingEntryIds.has(normalized.name)) {
        throw new Error('MCP already exists: ' + normalized.name);
      }
      const { content: nextContent, addedIds } = applyServersToPatchYaml(beforeContent, [normalized], {
        replace: false,
        reservedIds: reservedLoaderIds(ctx),
      });
      const entryId = addedIds.get(normalized.name);
      const outcome = await commitPatchWithHost(ctx, atomic, file, beforeContent, fileMode, nextContent, {
        entryId,
        expect: {
          present: true,
          disabled: false,
          ...(containsExpressionValue(normalized) ? {} : { config: toMcpClientConfigWithTimeout(normalized) }),
        },
        requiredIds: entryId ? [entryId] : [],
      });
      return {
        ...outcome,
        note: outcome.live === 'applied'
          ? '已添加并开始连接（无需重启宿主）'
          : `已写入 profile 配置；${outcome.liveReason ?? '本部署没有热应用入口'}，重启宿主后生效`,
      };
    });
  });

  // 6. Workspace read-only export: verify registered workspace first, reject unsafe expressions, preserve startupTimeoutMs.
  decorate('exportWorkspaceJson', original => async function(payload, ...args) {
    const wsPath = canonicalWsPath(payload?.wsPath);
    assertRegisteredWorkspace(ctx, wsPath);
    const inspected = await inspectWorkspaceConfigFile(wsPath);
    const result = await original.call(this, payload, ...args);
    if (typeof result?.json !== 'string') return result;
    const document = JSON.parse(result.json);
    const mcpServers = document?.mcpServers && typeof document.mcpServers === 'object' ? document.mcpServers : {};
    for (const [serverName, timeout] of inspected.timeouts) {
      if (Object.hasOwn(mcpServers, serverName)) mcpServers[serverName].startupTimeoutMs = timeout;
    }
    return { ...result, json: JSON.stringify(document, null, 2) + '\n' };
  });

  // 7. Workspace preview/writes: verify registered workspace before reading; reject any change that
  // involves startupTimeoutMs before any write (no unsafe double-write); keep native path when absent.
  decorate('previewWorkspaceImport', original => async function(payload, ...args) {
    const prepared = prepareIncomingImport(payload?.json);
    const wsPath = canonicalWsPath(payload?.wsPath);
    assertRegisteredWorkspace(ctx, wsPath);
    if (prepared.hasAnyTimeout || await workspaceHasStartupTimeout(wsPath)) {
      throw workspaceStartupTimeoutError();
    }
    return original.call(this, payload, ...args);
  });

  decorate('importWorkspaceJson', original => async function(payload, ...args) {
    const prepared = prepareIncomingImport(payload?.json);
    const wsPath = canonicalWsPath(payload?.wsPath);
    assertRegisteredWorkspace(ctx, wsPath);
    if (prepared.hasAnyTimeout || await workspaceHasStartupTimeout(wsPath)) {
      throw workspaceStartupTimeoutError();
    }
    return original.call(this, payload, ...args);
  });

  for (const method of ['addWorkspaceServer', 'updateWorkspaceServer']) {
    decorate(method, original => async function(payload, ...args) {
      const prepared = prepareIncomingSingleSpec(payload?.spec);
      const wsPath = canonicalWsPath(payload?.wsPath);
      assertRegisteredWorkspace(ctx, wsPath);
      if (prepared.timeout !== undefined || await workspaceHasStartupTimeout(wsPath)) {
        throw workspaceStartupTimeoutError();
      }
      return original.call(this, payload, ...args);
    });
  }

  decorate('copyWorkspaceServers', original => async function(payload, ...args) {
    const fromPath = canonicalWsPath(payload?.from);
    const toPath = canonicalWsPath(payload?.to);
    assertRegisteredWorkspace(ctx, toPath);
    assertRegisteredWorkspace(ctx, fromPath);
    const fromInspected = await inspectWorkspaceConfigFile(fromPath);
    const wanted = Array.isArray(payload?.names) ? new Set(payload.names) : null;
    const copiesTimeout = wanted === null
      ? fromInspected.timeouts.size > 0
      : [...wanted].some(name => fromInspected.timeouts.has(name));
    if (copiesTimeout || await workspaceHasStartupTimeout(toPath)) {
      throw workspaceStartupTimeoutError();
    }
    return original.call(this, payload, ...args);
  });

  for (const method of ['removeWorkspaceServer', 'setWorkspaceExclude', 'installWorkspaceBuiltins', 'importSource', 'setDefer', 'setDeferAll', 'setWorkspaceToolLoading']) {
    decorate(method, original => async function(payload, ...args) {
      const wsPath = canonicalWsPath(payload?.wsPath ?? payload?.path);
      if (!wsPath) return original.call(this, payload, ...args);
      assertRegisteredWorkspace(ctx, wsPath);
      if (await workspaceHasStartupTimeout(wsPath)) {
        throw workspaceStartupTimeoutError();
      }
      return original.call(this, payload, ...args);
    });
  }

  return () => {
    disposed = true;
    for (const dispose of disposers.reverse()) dispose?.();
    disposers.length = 0;
    for (const [name, { own, next }] of saved) {
      if (service[name] === next) {
        if (own) Object.defineProperty(service, name, own);
        else delete service[name];
      }
    }
  };
}
