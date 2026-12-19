import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const DEFAULT_GUIDANCE_ORDER = 140;
const DYNAMIC_SECTION_OFFSETS = Object.freeze({
  'tool-search:capabilities': 1,
  'tool-search:catalog': 2,
});
const DYNAMIC_SECTIONS = Object.freeze(Object.keys(DYNAMIC_SECTION_OFFSETS));

/**
 * Module-level dispatcher table keyed by the real unwrapped `SystemPrompt`
 * instance. When a third party wraps `target.assemble` with
 * `{ configurable: false, writable: true }` forwarding to our wrapper, unloading
 * leaves the wrapper as a transparent pass-through (`activeHandler = null`) and
 * keeps this entry so a later HMR re-mount reuses the live slot without calling
 * `Object.defineProperty` again.
 */
const assembleDispatchers = new WeakMap();

function unwrapOriginal(value) {
  if (value === null || typeof value !== 'object') return undefined;
  return value[CORDIS_ORIGINAL] ?? value;
}

function canonicalManifestDir(manifestPath) {
  let resolved = manifestPath;
  try { resolved = realpathSync(manifestPath); } catch { /* Use raw path when realpath fails. */ }
  return dirname(resolved);
}

function resolveToolboxRoot(service, scope, options = {}) {
  const candidates = [];
  if (typeof options.toolboxManifestPath === 'string' && options.toolboxManifestPath) {
    candidates.push(options.toolboxManifestPath);
  }
  for (const baseUrl of [service?.ctx?.baseUrl, scope?.baseUrl]) {
    if (typeof baseUrl !== 'string' || !baseUrl.startsWith('file:')) continue;
    try {
      candidates.push(createRequire(fileURLToPath(baseUrl)).resolve('dsh-toolbox-ui/package.json'));
    } catch { /* Fall through to next candidate. */ }
  }
  try {
    candidates.push(createRequire(import.meta.url).resolve('dsh-toolbox-ui/package.json'));
  } catch { /* Unavailable. */ }
  for (const manifestPath of candidates) {
    const root = canonicalManifestDir(manifestPath);
    if (existsSync(join(root, 'lib', 'tool-search-runtime.js'))) return root;
  }
  return null;
}

function collectGlobalServerEntries(gateway) {
  const entries = [];
  for (const entry of gateway?.loader?.entries?.() ?? []) {
    if (entry?.options?.name !== '@deepseek-ai/dsh-mcp-client') continue;
    const serverName = entry?.options?.config?.serverName;
    if (typeof serverName !== 'string' || !serverName) continue;
    entries.push({ name: serverName, defer: entry.options.config.defer });
  }
  return entries;
}

/**
 * Inspect committed system messages in a session log so section withdrawals
 * work across cold restarts and middleware removals as well as within one process.
 */
function committedActiveSections(session, names) {
  const active = new Set();
  if (!names.length || typeof session?.deriveMessages !== 'function') return active;
  let messages;
  try { messages = session.deriveMessages(); } catch { return active; }
  if (!Array.isArray(messages)) return active;
  const watch = new Set(names);
  for (const message of messages) {
    if (message?.role !== 'system') continue;
    const source = message.source;
    if (!source || !Array.isArray(source.sections)) continue;
    if (source.reset) active.clear();
    for (const entry of source.sections) {
      const name = entry?.name;
      if (!watch.has(name)) continue;
      if (entry.state === 'retired') {
        active.delete(name);
        continue;
      }
      const block = Array.isArray(message.content) ? message.content[entry.contentIndex] : undefined;
      const text = typeof block?.text === 'string' ? block.text.trim() : '';
      if (text.length > 0) active.add(name);
      else active.delete(name);
    }
  }
  return active;
}

function anchorOrderOf(sections, guidanceName, fallbackOrder = DEFAULT_GUIDANCE_ORDER) {
  let maxOrder = 0;
  let guidanceOrder;
  for (const s of sections ?? []) {
    if (typeof s?.order === 'number' && Number.isFinite(s.order)) {
      if (s.order > maxOrder) maxOrder = s.order;
      if (s.name === guidanceName) guidanceOrder = s.order;
    }
  }
  if (guidanceOrder !== undefined) return guidanceOrder;
  return Number.isFinite(fallbackOrder) ? fallbackOrder : maxOrder;
}

export function normalizeAddedSectionOrders(baseSections, presentedSections, guidanceName, session, admittedDynamic) {
  const baseByName = new Set((baseSections ?? []).map(s => s?.name));
  const anchorOrder = anchorOrderOf(baseSections, guidanceName, undefined);
  let extraOffset = DYNAMIC_SECTIONS.length + 1;
  const orderFor = name => (
    Object.hasOwn(DYNAMIC_SECTION_OFFSETS, name)
      ? anchorOrder + DYNAMIC_SECTION_OFFSETS[name]
      : anchorOrder + extraOffset++
  );

  const presentDynamic = new Set();
  const normalized = (presentedSections ?? []).map(section => {
    const name = section?.name;
    if (Object.hasOwn(DYNAMIC_SECTION_OFFSETS, name) && typeof section.text === 'string' && section.text.trim().length > 0) {
      presentDynamic.add(name);
    }
    if (section && !baseByName.has(name) && !(typeof section.order === 'number' && Number.isFinite(section.order))) {
      return { ...section, order: orderFor(name) };
    }
    return section;
  });

  if (session) {
    const tracked = admittedDynamic.get(session);
    // DSH 0.3.0-rc.1 systemUpdates keeps omitted previously-admitted sections
    // alive unless explicitly withdrawn with empty text. Existing placeholders
    // already express that withdrawal, so only omitted names need log replay.
    const missing = DYNAMIC_SECTIONS.filter(name => !normalized.some(s => s?.name === name));
    const committed = committedActiveSections(session, missing);
    for (const name of missing) {
      if (tracked?.has(name) || committed.has(name)) {
        normalized.push({ name, order: orderFor(name), text: '', interpolate: false });
      }
    }
    if (presentDynamic.size > 0) {
      admittedDynamic.set(session, presentDynamic);
    } else if (tracked) {
      tracked.clear();
    }
  }
  return normalized;
}

function isGatewayActive(gateway) {
  return gateway?.fiber === undefined || gateway.fiber.state === 2;
}

/**
 * Adapt dsh-toolbox-ui's ToolSearch runtime onto DSH 0.3.0+ native tool registries
 * (`tools.getAll` + `ToolStep` + `systemPrompt.assemble` + `systemUpdates`).
 *
 * Activates ONLY when:
 *   1. The host uses the 0.3.0+ tool registry (`getAll` present, legacy
 *      `definitions` / `schemas` absent);
 *   2. Upstream dsh-toolbox-ui's own ToolSearch fell back to `generationAssumed`
 *      (`legacy (assumed)`). When upstream adds native 0.3.0+ support, this
 *      bridge automatically steps aside.
 */
export async function installToolSearchCompat(service, scope, { projectToolSchema, toolboxManifestPath, isCancelled } = {}) {
  const cancelled = () => disposed || isCancelled?.() === true;
  let disposed = false;

  const rootTools = scope.get('tools');
  if (typeof rootTools?.getAll !== 'function'
      || typeof rootTools.definitions === 'function'
      || typeof rootTools.schemas === 'function') {
    return () => {};
  }
  const initialRuntime = service?.toolSearchRuntime;
  const initialStatus = typeof initialRuntime?.status === 'function' ? initialRuntime.status() : undefined;
  if (initialStatus?.generationAssumed !== true || typeof initialRuntime?.dispose !== 'function') {
    return () => {};
  }

  const toolboxRoot = resolveToolboxRoot(service, scope, { toolboxManifestPath });
  if (!toolboxRoot) return () => {};

  const runtimeMod = await import(pathToFileURL(join(toolboxRoot, 'lib', 'tool-search-runtime.js')).href);
  if (cancelled() || typeof runtimeMod?.installToolSearchRuntime !== 'function') return () => {};

  let configMod = null;
  try {
    configMod = await import(pathToFileURL(join(toolboxRoot, 'lib', 'tool-search-config.js')).href);
  } catch { /* Optional; fallback reads global loader entries directly. */ }
  if (cancelled()) return () => {};

  let ToolStepClass = null;
  for (const spec of ['@deepseek-ai/dsh-tools/pipeline', '@deepseek-ai/dsh-tools']) {
    try {
      const toolsMod = await scope.loader?.import?.(spec);
      if (typeof toolsMod?.ToolStep?.capture === 'function') {
        ToolStepClass = toolsMod.ToolStep;
        break;
      }
    } catch { /* Optional; resolve() still falls back to getAll(). */ }
  }
  if (cancelled()) return () => {};

  const gateway = service.ctx;
  const initialFallbackStatus = { ...initialStatus };
  const ownerToken = Symbol('tool-search-compat-owner');
  let activeReplacement = null;
  let activeAssembleHandler = null;
  let boundTarget = null;
  let toolEpoch = 0;

  // Per-agent proxy caches: never mutate real Agent or agent.ctx objects.
  const proxyByRealAgent = new WeakMap();
  const realByProxyAgent = new WeakMap();
  const proxyByRealAgentCtx = new WeakMap();
  const adaptedToolsCache = new WeakMap();
  const wrappedDefToOriginal = new WeakMap();
  const toolSetByStep = new WeakMap();
  const admittedDynamicBySession = new WeakMap();

  const unwrapAgent = value => realByProxyAgent.get(value) ?? value;

  /**
   * Unwrap both our execute wrapper and any execution-host `origin` copies
   * (e.g. dsh-tool-exec-host switch/parameter styles) back to the upstream
   * ToolDefinition identity.
   */
  function unwrapToolDef(def) {
    if (!def?.origin) return wrappedDefToOriginal.get(def) ?? def;
    let cur = def;
    const seen = new Set();
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      const mapped = wrappedDefToOriginal.get(cur);
      if (mapped) return mapped;
      cur = cur.origin;
    }
    return def;
  }

  function toolSetFor(toolStep) {
    if (!toolStep || typeof toolStep !== 'object') return undefined;
    let cached = toolSetByStep.get(toolStep);
    if (cached) return cached;
    const declarations = toolStep.declarations;
    if (!Array.isArray(declarations)) return undefined;
    let map;
    cached = {
      toolStep,
      view(viewScope) {
        const realScope = unwrapAgent(viewScope);
        if (realScope !== undefined && toolStep.agent !== undefined && realScope !== toolStep.agent) {
          return new Map();
        }
        if (!map) {
          map = new Map(declarations.map(def => {
            const exposed = unwrapToolDef(def);
            return [exposed.name, exposed];
          }));
        }
        return map;
      },
    };
    toolSetByStep.set(toolStep, cached);
    return cached;
  }

  function bridgeExecution(exec) {
    if (!exec || typeof exec !== 'object' || !exec.agent) return exec;
    const overrides = {
      agent: { value: proxyAgentFor(exec.agent), enumerable: true, configurable: true },
    };
    if (exec.toolSet === undefined && exec.toolStep !== undefined) {
      overrides.toolSet = { value: toolSetFor(exec.toolStep), enumerable: true, configurable: true };
    }
    if (typeof exec.concludeTurn === 'function') {
      overrides.concludeTurn = { value: exec.concludeTurn.bind(exec), enumerable: true, configurable: true };
    }
    return Object.create(exec, overrides);
  }

  function adaptTools(rawTools, { wrapRegistration = false, onRegister, hasAdmittedSearchTool } = {}) {
    if (!rawTools || typeof rawTools !== 'object') return rawTools;
    const key = wrapRegistration ? null : rawTools;
    if (key && adaptedToolsCache.has(key)) return adaptedToolsCache.get(key);
    const proxy = new Proxy(rawTools, {
      get(target, prop, receiver) {
        if (prop === 'resolve') {
          return scopeArg => {
            const realScope = unwrapAgent(scopeArg);
            if (ToolStepClass && realScope) {
              try { return toolSetFor(ToolStepClass.capture(target, realScope)); } catch { /* Fall back. */ }
            }
            const defs = target.getAll(realScope);
            const map = new Map(defs.map(d => {
              const exposed = unwrapToolDef(d);
              return [exposed.name, exposed];
            }));
            return { view: () => map };
          };
        }
        if (prop === 'definitions') {
          return (scopeArg, toolSet) => {
            const realScope = unwrapAgent(scopeArg);
            if (toolSet?.toolStep && (!realScope || toolSet.toolStep.agent === realScope)) {
              return toolSet.toolStep.declarations.map(unwrapToolDef);
            }
            return target.getAll(realScope).map(unwrapToolDef);
          };
        }
        if (prop === 'schemas') {
          return scopeArg => target.getAll(unwrapAgent(scopeArg)).map(tool => projectToolSchema(tool, true));
        }
        if (prop === 'get') {
          return (name, scopeArg) => {
            const def = target.get(name, unwrapAgent(scopeArg));
            return def ? unwrapToolDef(def) : undefined;
          };
        }
        if (prop === 'getAll') {
          return scopeArg => target.getAll(unwrapAgent(scopeArg)).map(unwrapToolDef);
        }
        if (wrapRegistration && prop === 'guard') {
          return fn => target.guard(execution => {
            // If our exact searchTool is restricted, shadowed, withdrawn mid-step, or
            // absent (e.g. PTC root), never demand calling an unreachable search tool.
            if (execution?.agent !== undefined && typeof hasAdmittedSearchTool === 'function') {
              if (!hasAdmittedSearchTool(execution, target)) return undefined;
            }
            return fn(bridgeExecution(execution));
          });
        }
        if (wrapRegistration && prop === 'register') {
          return def => {
            if (!def || typeof def.execute !== 'function') return target.register(def);
            const wrapped = {
              ...def,
              // Pure local metadata search works identically regardless of remote exec host.
              host: def.host ?? 'independent',
              execute(args, exec) {
                return def.execute.call(this, args, bridgeExecution(exec));
              },
            };
            wrappedDefToOriginal.set(wrapped, def);
            const release = target.register(wrapped);
            onRegister?.(def, release);
            return release;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    if (key) adaptedToolsCache.set(key, proxy);
    return proxy;
  }

  function proxyAgentCtxFor(realAgentCtx) {
    if (!realAgentCtx || typeof realAgentCtx !== 'object') return realAgentCtx;
    let cached = proxyByRealAgentCtx.get(realAgentCtx);
    if (cached) return cached;
    cached = new Proxy(realAgentCtx, {
      get(target, prop, receiver) {
        if (prop === 'tools') return adaptTools(target.tools);
        if (prop === 'get') {
          return (name, ...rest) => {
            const val = target.get(name, ...rest);
            return name === 'tools' ? adaptTools(val) : val;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    proxyByRealAgentCtx.set(realAgentCtx, cached);
    return cached;
  }

  function proxyAgentFor(realAgent) {
    if (!realAgent || typeof realAgent !== 'object') return realAgent;
    if (realByProxyAgent.has(realAgent)) return realAgent;
    let cached = proxyByRealAgent.get(realAgent);
    if (cached) return cached;
    cached = new Proxy(realAgent, {
      get(target, prop, receiver) {
        if (prop === 'ctx') return proxyAgentCtxFor(target.ctx);
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    proxyByRealAgent.set(realAgent, cached);
    realByProxyAgent.set(cached, realAgent);
    return cached;
  }

  function setDispatcherHandler(handler) {
    activeAssembleHandler = handler;
    if (!boundTarget) return;
    const entry = assembleDispatchers.get(boundTarget);
    if (entry && entry.owner === ownerToken) {
      entry.activeHandler = handler;
    }
  }

  function unbindHostAssemble() {
    if (!boundTarget) return;
    const target = boundTarget;
    boundTarget = null;
    const entry = assembleDispatchers.get(target);
    if (!entry || entry.owner !== ownerToken) return;
    entry.activeHandler = null;
    entry.owner = null;
    const current = Object.getOwnPropertyDescriptor(target, 'assemble');
    if (current?.value !== entry.wrapper) {
      // A third-party wrapper sits on top of ours; leave target.assemble intact
      // and keep `entry` in `assembleDispatchers` as a transparent pass-through
      // so a subsequent HMR re-mount can re-activate the live slot cleanly.
      return;
    }
    assembleDispatchers.delete(target);
    if (entry.writableDataOnly) {
      target.assemble = entry.descriptor.value;
    } else if (entry.descriptor === undefined) {
      delete target.assemble;
    } else {
      Object.defineProperty(target, 'assemble', entry.descriptor);
    }
  }

  function ensureHostAssembleBound() {
    if (disposed) return { ok: false, reason: 'compat bridge is disposed' };
    const spService = gateway.get('systemPrompt');
    const target = unwrapOriginal(spService);
    if (!target || typeof target.assemble !== 'function') {
      return { ok: false, reason: 'systemPrompt.assemble() is unavailable' };
    }
    if (boundTarget === target) {
      const existing = assembleDispatchers.get(target);
      if (existing) {
        existing.owner = ownerToken;
        existing.activeHandler = activeAssembleHandler;
        return { ok: true };
      }
    }
    // Reuse a previously installed wrapper only while an own wrapper (ours or a
    // third-party chain over ours) still sits on `target.assemble`.
    const descriptor = Object.getOwnPropertyDescriptor(target, 'assemble');
    const reused = assembleDispatchers.get(target);
    if (reused) {
      if (descriptor !== undefined && target.assemble !== reused.originalAssemble) {
        if (boundTarget && boundTarget !== target) unbindHostAssemble();
        boundTarget = target;
        reused.owner = ownerToken;
        reused.activeHandler = activeAssembleHandler;
        return { ok: true };
      }
      assembleDispatchers.delete(target);
    }

    const isNonConfigurable = descriptor !== undefined && descriptor.configurable === false;
    const isWritableData = isNonConfigurable
      && descriptor.writable === true
      && descriptor.get === undefined
      && descriptor.set === undefined;
    if (isNonConfigurable && !isWritableData) {
      return { ok: false, reason: 'systemPrompt.assemble is non-configurable and non-writable' };
    }

    unbindHostAssemble();
    const originalAssemble = target.assemble;
    const entry = {
      wrapper: null,
      descriptor,
      originalAssemble,
      activeHandler: activeAssembleHandler,
      owner: ownerToken,
      writableDataOnly: isWritableData,
    };
    const wrapper = async function assemble(realContext = {}) {
      const handler = entry.activeHandler;
      if (!handler || realContext?.agent === undefined) {
        return originalAssemble.call(this, realContext);
      }
      return handler.call(this, originalAssemble, realContext);
    };
    entry.wrapper = wrapper;
    try {
      if (isWritableData) {
        target.assemble = wrapper;
      } else {
        Object.defineProperty(target, 'assemble', {
          value: wrapper,
          configurable: true,
          writable: true,
          enumerable: false,
        });
      }
    } catch (error) {
      return { ok: false, reason: error?.message ?? String(error) };
    }
    assembleDispatchers.set(target, entry);
    boundTarget = target;
    return { ok: true };
  }

  // Pre-flight check before disposing upstream's working runtime.
  if (!ensureHostAssembleBound().ok) {
    return () => {};
  }

  const offToolsChange = typeof scope.on === 'function'
    ? scope.on('tools/change', () => { toolEpoch += 1; })
    : undefined;

  const offGlobalService = typeof gateway.on === 'function'
    ? gateway.on('internal/service', name => {
      if (name === 'systemPrompt' && !disposed) ensureHostAssembleBound();
    })
    : undefined;

  const rawServerNames = agent => {
    const real = unwrapAgent(agent);
    if (typeof configMod?.serverNamesOf === 'function') {
      try { return configMod.serverNamesOf(gateway, real); } catch { /* Fall back. */ }
    }
    return [...new Set(collectGlobalServerEntries(gateway).map(e => e.name))];
  };
  const rawDeferServers = agent => {
    const real = unwrapAgent(agent);
    if (typeof configMod?.deferServersOf === 'function') {
      try { return configMod.deferServersOf(gateway, real); } catch { /* Fall back. */ }
    }
    return [...new Set(collectGlobalServerEntries(gateway).filter(e => e.defer === true).map(e => e.name))];
  };
  const rawPolicyFor = typeof service.loadingPolicy === 'function'
    ? (agent, schemas) => service.loadingPolicy(unwrapAgent(agent), schemas)
    : undefined;

  function makeDisposedFallback(settings) {
    return {
      settings: { ...settings },
      dispose: () => {},
      ready: Promise.resolve({ state: 'disposed' }),
      status: () => ({
        ...initialFallbackStatus,
        presentation: { state: 'failed', kind: 'disposed', foreign: false },
      }),
      catalog: () => null,
      searches: () => [],
      error: undefined,
    };
  }

  /**
   * Re-install upstream's original fallback runtime on raw `gateway` whenever the
   * compat bridge unloads, cancels mid-mount, or fails to re-mount while
   * `dsh-toolbox-ui` itself remains active. Preserves strict reversibility and
   * allows subsequent HMR re-mounts to re-activate cleanly.
   */
  function restoreUpstreamRuntime(settings) {
    if (!isGatewayActive(gateway)) return makeDisposedFallback(settings);
    try {
      const rawGatewayTools = typeof gateway.reflect?.get === 'function'
        ? gateway.reflect.get('tools')
        : gateway.get('tools');
      const rawGatewayCtx = new Proxy(gateway, {
        get(target, prop, receiver) {
          if (prop === 'tools') return rawGatewayTools;
          if (prop === 'get') {
            return (name, ...rest) => (name === 'tools' ? rawGatewayTools : target.get(name, ...rest));
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const fallbackServerNames = agent => {
        if (typeof configMod?.serverNamesOf === 'function') {
          try { return configMod.serverNamesOf(gateway, agent); } catch { /* Fall back. */ }
        }
        return [...new Set(collectGlobalServerEntries(gateway).map(e => e.name))];
      };
      const fallbackDeferServers = agent => {
        if (typeof configMod?.deferServersOf === 'function') {
          try { return configMod.deferServersOf(gateway, agent); } catch { /* Fall back. */ }
        }
        return [...new Set(collectGlobalServerEntries(gateway).filter(e => e.defer === true).map(e => e.name))];
      };
      const fallbackPolicyFor = typeof service.loadingPolicy === 'function'
        ? (agent, schemas) => service.loadingPolicy(agent, schemas)
        : undefined;
      const dispose = runtimeMod.installToolSearchRuntime(rawGatewayCtx, {
        deferServers: fallbackDeferServers,
        serverNames: fallbackServerNames,
        ...(fallbackPolicyFor === undefined ? {} : { policyFor: fallbackPolicyFor }),
        ...settings,
      });
      return {
        settings: { ...settings },
        dispose,
        ready: dispose.ready,
        status: () => dispose.status?.(),
        catalog: () => dispose.catalog?.() ?? null,
        searches: () => dispose.searches?.() ?? [],
        error: undefined,
      };
    } catch {
      return makeDisposedFallback(settings);
    }
  }

  async function mountModernRuntime(settings) {
    const bound = ensureHostAssembleBound();
    if (!bound.ok) {
      throw new Error(`tool-search-compat: cannot attach presentation bridge (${bound.reason})`);
    }

    const activeAssemble = new AsyncLocalStorage();
    const pendingBridgeByContext = new WeakMap();
    let registeredGuidance = null;
    let registeredSearchTool = null;
    let innerDispose = null;
    let localDisposed = false;

    const systemPromptBridge = {
      section(def) {
        const realSp = gateway.get('systemPrompt');
        if (typeof realSp?.section !== 'function') return undefined;
        const originalText = def.text;
        const anchorOrder = Number.isFinite(def.order) ? def.order : DEFAULT_GUIDANCE_ORDER;
        const entry = {
          name: def.name,
          order: anchorOrder,
          interpolate: def.interpolate,
          originalText,
          supportsGuidanceSurvived: typeof originalText === 'function',
          expectedText: typeof originalText === 'string' ? originalText : undefined,
        };
        registeredGuidance = entry;
        const releases = [];
        try {
          releases.push(realSp.section({
            ...def,
            text: typeof originalText === 'function'
              ? realContext => {
                const state = activeAssemble.getStore();
                if (state && state.realContext === realContext) state.guidanceRan = true;
                const text = originalText(realContext);
                entry.expectedText = text;
                return text;
              }
              : originalText,
          }));
          // Register real dynamic placeholder sections on the same lifecycle as
          // guidance so DSH 0.3.0+ natively withdraws empty text and retires them
          // automatically on unload or service rebind. Track per-invocation provider
          // execution so we never overwrite a foreign scoped section with the same name.
          for (const dynamicName of DYNAMIC_SECTIONS) {
            releases.push(realSp.section({
              name: dynamicName,
              order: anchorOrder + DYNAMIC_SECTION_OFFSETS[dynamicName],
              interpolate: false,
              text: realContext => {
                const state = activeAssemble.getStore();
                if (state && state.realContext === realContext) state.ownDynamicRan.add(dynamicName);
                return '';
              },
            }));
          }
        } catch (error) {
          if (registeredGuidance === entry) registeredGuidance = null;
          for (let i = releases.length - 1; i >= 0; i -= 1) {
            try { releases[i]?.(); } catch { /* ignore */ }
          }
          throw error;
        }
        return () => {
          if (registeredGuidance === entry) registeredGuidance = null;
          for (let i = releases.length - 1; i >= 0; i -= 1) {
            try { releases[i]?.(); } catch { /* ignore */ }
          }
        };
      },
      async assemble(bridgedContext) {
        const entry = pendingBridgeByContext.get(bridgedContext);
        if (!entry) return { sections: [], contexts: [], variables: [], tools: [] };
        if (entry.contributeGuidance && typeof registeredGuidance?.originalText === 'function') {
          registeredGuidance.originalText(bridgedContext);
        }
        return entry.assembly;
      },
    };

    const guidanceMatches = (sections, entry) => {
      if (!entry || !Array.isArray(sections)) return false;
      return sections.some(s =>
        s?.name === entry.name
        && s.text === entry.expectedText
        && s.interpolate === entry.interpolate);
    };

    const guidanceMatchesPending = (sections, pending) => {
      if (!pending || !Array.isArray(sections)) return false;
      return sections.some(s =>
        s?.name === pending.guidanceName
        && s.text === pending.expectedGuidanceText
        && s.interpolate === pending.expectedGuidanceInterpolate);
    };

    const runBridgePresent = async (bridgedContext, assembly, contributeGuidance) => {
      pendingBridgeByContext.set(bridgedContext, { assembly, contributeGuidance });
      try {
        return await systemPromptBridge.assemble(bridgedContext);
      } finally {
        pendingBridgeByContext.delete(bridgedContext);
      }
    };

    /**
     * When bypassing ToolSearch (guidance removed/altered, searchTool denied/shadowed,
     * foreign scoped catalog, or PTC root), ensure our own dynamic sections stay empty
     * and any previously committed guidance/dynamic sections that were omitted are
     * explicitly withdrawn with empty text — without ever clobbering a foreign scoped
     * section of the same name.
     */
    const ensureBypassSections = (sections, guidanceEntry, session, ownDynamicRan, { maskGuidance }) => {
      let changed = false;
      const anchorOrder = anchorOrderOf(sections, guidanceEntry?.name, guidanceEntry?.order);
      const next = sections.map(section => {
        if (Object.hasOwn(DYNAMIC_SECTION_OFFSETS, section?.name)
            && ownDynamicRan.has(section.name)
            && section.text !== '') {
          changed = true;
          return { ...section, text: '' };
        }
        if (maskGuidance && guidanceEntry && section?.name === guidanceEntry.name && section.text !== '') {
          changed = true;
          return { ...section, text: '' };
        }
        return section;
      });
      if (session) {
        const tracked = admittedDynamicBySession.get(session);
        if (tracked) tracked.clear();
        const missing = DYNAMIC_SECTIONS.filter(name => ownDynamicRan.has(name) && !next.some(s => s?.name === name));
        if (guidanceEntry && !next.some(s => s?.name === guidanceEntry.name)) missing.push(guidanceEntry.name);
        const committed = committedActiveSections(session, missing);
        for (const name of missing) {
          if (!committed.has(name)) continue;
          changed = true;
          next.push(name === guidanceEntry?.name
            ? { name, order: guidanceEntry.order, text: '', interpolate: guidanceEntry.interpolate }
            : { name, order: anchorOrder + DYNAMIC_SECTION_OFFSETS[name], text: '', interpolate: false });
        }
      }
      return changed ? next : sections;
    };

    const hasAdmittedSearchTool = (execution, rawTools) => {
      if (localDisposed || registeredSearchTool === null) return false;
      const { agent, toolStep } = execution;
      const { name } = registeredSearchTool;
      if (toolStep && (toolStep.agent === undefined || toolStep.agent === agent)) {
        const captured = toolSetFor(toolStep);
        if (captured && captured.view(agent).get(name) !== registeredSearchTool) return false;
      }
      // Also check live scope admission: if searchTool was restricted after ToolStep.capture,
      // DSH rejects calls to it as UNKNOWN_TOOL, so the guard must not demand it.
      try {
        if (typeof rawTools.get === 'function') return unwrapToolDef(rawTools.get(name, agent)) === registeredSearchTool;
        return rawTools.getAll(agent).some(def => unwrapToolDef(def) === registeredSearchTool);
      } catch {
        return false;
      }
    };

    const runOutermostWaterfall = async (invocationToken, assembly, context, next) => {
      const resolved = await next();
      if (localDisposed || !context?.agent) return resolved;
      const state = activeAssemble.getStore();
      if (!state || state.invocationToken !== invocationToken || state.realContext !== context) return resolved;
      if (!Array.isArray(resolved?.sections) || resolved.sections.some(s => s?.complete === true)) return resolved;

      const guidanceEntry = registeredGuidance;
      const session = context.session ?? context.agent?.session;

      if (!guidanceEntry || !state.guidanceRan || !guidanceMatches(resolved.sections, guidanceEntry)) {
        const cleaned = ensureBypassSections(resolved.sections, guidanceEntry, session, state.ownDynamicRan, { maskGuidance: false });
        return cleaned === resolved.sections ? resolved : { ...resolved, sections: cleaned };
      }

      // If a foreign scoped provider shadowed `tool-search:catalog`, never overwrite it
      // (it may even have `interpolate: true`); bypass ToolSearch cleanly instead.
      if (!state.ownDynamicRan.has('tool-search:catalog')) {
        const cleaned = ensureBypassSections(resolved.sections, guidanceEntry, session, state.ownDynamicRan, { maskGuidance: true });
        return cleaned === resolved.sections ? resolved : { ...resolved, sections: cleaned };
      }

      const currentTools = scope.get('tools');
      const effectiveScope = context.scope ?? context.agent;
      let declared;
      try {
        declared = context.toolStep && context.toolStep.agent === effectiveScope
          ? context.toolStep.declarations
          : currentTools.getAll(effectiveScope);
      } catch {
        const cleaned = ensureBypassSections(resolved.sections, guidanceEntry, session, state.ownDynamicRan, { maskGuidance: true });
        return cleaned === resolved.sections ? resolved : { ...resolved, sections: cleaned };
      }

      // Verify our exact searchTool definition is admitted in this step (handles
      // agent.ctx.tools.restrict({ deny: ['tool_search'] }), scoped shadowing, and PTC roots).
      const hasOwnSearch = registeredSearchTool !== null
        && declared.some(def => unwrapToolDef(def) === registeredSearchTool);
      if (!hasOwnSearch) {
        const cleaned = ensureBypassSections(resolved.sections, guidanceEntry, session, state.ownDynamicRan, { maskGuidance: true });
        return cleaned === resolved.sections ? resolved : { ...resolved, sections: cleaned };
      }

      const syntheticTools = declared.map(def => projectToolSchema(def, false));
      const inputNames = new Set(syntheticTools.map(t => t.name));
      // Strip only OUR dynamic placeholders before calling upstream presentAssembly;
      // keep any foreign scoped dynamic section intact.
      const baseSectionsForUpstream = resolved.sections.filter(
        s => !(Object.hasOwn(DYNAMIC_SECTION_OFFSETS, s?.name) && state.ownDynamicRan.has(s.name)),
      );
      const projected = await runBridgePresent(
        state.bridgedContext,
        { ...resolved, sections: baseSectionsForUpstream, tools: syntheticTools },
        true,
      );
      // Re-check liveness & identity after await to survive overlapping dispose / reload.
      if (localDisposed || registeredGuidance !== guidanceEntry) return resolved;

      const keptNames = new Set((projected?.tools ?? []).map(t => t?.name));
      const removedToolNames = new Set([...inputNames].filter(name => !keptNames.has(name)));
      const projectedSections = projected?.sections ?? baseSectionsForUpstream;
      const projectedGuidance = projectedSections.find(s => s?.name === guidanceEntry.name);

      const dynamicByName = new Map();
      const nonDynamicProjected = [];
      for (const s of projectedSections) {
        if (Object.hasOwn(DYNAMIC_SECTION_OFFSETS, s?.name) && state.ownDynamicRan.has(s.name)) {
          dynamicByName.set(s.name, typeof s.text === 'string' ? s.text : '');
        } else if (Object.hasOwn(DYNAMIC_SECTION_OFFSETS, s?.name) && !state.ownDynamicRan.has(s.name)) {
          // Only preserve the pre-existing foreign scoped section (not upstream's added copy).
          if (baseSectionsForUpstream.includes(s)) nonDynamicProjected.push(s);
        } else {
          nonDynamicProjected.push(s);
        }
      }

      // Merge upstream's computed guidance/SDK edits and dynamic texts onto our
      // registered dynamic section entries so section names stay distinct and orders stable.
      const anchorOrder = anchorOrderOf(resolved.sections, guidanceEntry.name, guidanceEntry.order);
      const merged = [...nonDynamicProjected];
      const existingOwnDynamic = new Map(
        resolved.sections
          .filter(s => Object.hasOwn(DYNAMIC_SECTION_OFFSETS, s?.name) && state.ownDynamicRan.has(s.name))
          .map(s => [s.name, s]),
      );
      for (const name of DYNAMIC_SECTIONS) {
        if (!state.ownDynamicRan.has(name)) continue;
        const text = dynamicByName.get(name) ?? '';
        const placeholder = existingOwnDynamic.get(name);
        if (placeholder) {
          merged.push(placeholder.text === text ? placeholder : { ...placeholder, text });
        } else if (text.trim().length > 0) {
          merged.push({ name, order: anchorOrder + DYNAMIC_SECTION_OFFSETS[name], text, interpolate: false });
        }
      }

      const normalizedSections = normalizeAddedSectionOrders(
        resolved.sections,
        merged,
        guidanceEntry.name,
        session,
        admittedDynamicBySession,
      );
      state.pending = {
        removedToolNames,
        guidanceName: guidanceEntry.name,
        expectedGuidanceText: projectedGuidance?.text ?? guidanceEntry.expectedText,
        expectedGuidanceInterpolate: projectedGuidance?.interpolate ?? guidanceEntry.interpolate,
      };
      if (normalizedSections === resolved.sections) return resolved;
      return { ...resolved, sections: normalizedSections };
    };

    const assembleHandler = async function assemble(originalAssemble, realContext) {
      if (localDisposed) return originalAssemble.call(this, realContext);
      const proxiedAgent = proxyAgentFor(realContext.agent);
      const bridgedContext = {
        ...realContext,
        agent: proxiedAgent,
        scope: realContext.scope === realContext.agent ? proxiedAgent : realContext.scope,
        ...(realContext.toolSet === undefined && realContext.toolStep !== undefined
          ? { toolSet: toolSetFor(realContext.toolStep) }
          : {}),
      };
      const invocationToken = Symbol('assemble-invocation');
      const guidanceAtStart = registeredGuidance;
      const state = {
        invocationToken,
        realContext,
        bridgedContext,
        guidanceRan: typeof guidanceAtStart?.originalText === 'string',
        ownDynamicRan: new Set(),
        pending: null,
      };

      // Register our `{ prepend: true }` waterfall listener right before invoking
      // `originalAssemble` and dispose it in `finally`. Because it is registered
      // last with `{ prepend: true }`, it always executes outermost AFTER every
      // other middleware (including middlewares registered after this plugin),
      // seeing the final section list in one single pass with zero double-runs.
      const offStepWaterfall = gateway.on(
        'system-prompt/assemble',
        (assembly, context, next) => runOutermostWaterfall(invocationToken, assembly, context, next),
        { prepend: true },
      );
      let finalAssembly;
      try {
        finalAssembly = await activeAssemble.run(state, () => originalAssemble.call(this, realContext));
      } finally {
        try { offStepWaterfall?.(); } catch { /* ignore */ }
      }
      if (localDisposed || registeredGuidance !== guidanceAtStart) return finalAssembly;

      const hasComplete = Array.isArray(finalAssembly?.sections)
        && finalAssembly.sections.some(s => s?.complete === true);
      const pending = state.pending;
      if (pending && !hasComplete && guidanceMatchesPending(finalAssembly?.sections, pending)) {
        if (Array.isArray(finalAssembly.tools) && pending.removedToolNames.size > 0) {
          const filtered = finalAssembly.tools.filter(t => !pending.removedToolNames.has(t?.name));
          if (filtered.length !== finalAssembly.tools.length) {
            return { ...finalAssembly, tools: filtered };
          }
        }
        return finalAssembly;
      }

      // Exclusive complete prompt, restricted/shadowed searchTool, foreign scoped
      // catalog, PTC root, or middleware that removed/altered guidance: on 1.16+
      // invoke upstream's guidanceSurvived=false path so hostPresentedSteps waives
      // discovery guard and strips obsolete tool_search when appropriate.
      if (guidanceAtStart?.supportsGuidanceSurvived) {
        return runBridgePresent(bridgedContext, finalAssembly, false);
      }
      return finalAssembly;
    };

    const adaptedGatewayTools = adaptTools(scope.get('tools'), {
      wrapRegistration: true,
      onRegister: def => { registeredSearchTool = def; },
      hasAdmittedSearchTool,
    });
    const toolSearchCtx = new Proxy(gateway, {
      get(target, prop, receiver) {
        if (prop === 'tools') return adaptedGatewayTools;
        if (prop === 'get') {
          return (name, ...rest) => {
            if (name === 'tools') return adaptedGatewayTools;
            if (name === 'systemPrompt') return systemPromptBridge;
            return target.get(name, ...rest);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const loadNewRenderer = async () => {
      const loader = scope.get('loader');
      if (typeof loader?.import !== 'function') throw new Error('host loader.import() is unavailable');
      return loader.import('@deepseek-ai/dsh-tool-registry-ptc');
    };

    try {
      setDispatcherHandler(assembleHandler);
      innerDispose = runtimeMod.installToolSearchRuntime(toolSearchCtx, {
        deferServers: rawDeferServers,
        serverNames: rawServerNames,
        ...(rawPolicyFor === undefined ? {} : { policyFor: rawPolicyFor }),
        toolsGeneration: () => toolEpoch,
        loadNewRenderer,
        ...settings,
      });
    } catch (error) {
      localDisposed = true;
      if (activeAssembleHandler === assembleHandler) setDispatcherHandler(null);
      throw error;
    }

    let disposePromise;
    const wrappedDispose = () => {
      if (disposePromise !== undefined) return disposePromise;
      localDisposed = true;
      registeredSearchTool = null;
      if (activeAssembleHandler === assembleHandler) setDispatcherHandler(null);
      disposePromise = Promise.resolve().then(() => innerDispose?.()).then(() => undefined);
      return disposePromise;
    };

    return {
      settings: { ...settings },
      dispose: wrappedDispose,
      ready: innerDispose.ready,
      status: () => innerDispose.status?.(),
      catalog: () => innerDispose.catalog?.() ?? null,
      searches: () => innerDispose.searches?.() ?? [],
      error: undefined,
    };
  }

  let opsQueue = Promise.resolve();
  function serializeOp(fn) {
    const run = opsQueue.then(fn, fn);
    opsQueue = run.catch(() => {});
    return run;
  }

  async function swapBrokenRuntime() {
    if (cancelled()) return;
    const current = service.toolSearchRuntime;
    const status = typeof current?.status === 'function' ? current.status() : undefined;
    if (status?.generationAssumed !== true || typeof current?.dispose !== 'function') return;
    const settings = current.settings ? { ...current.settings } : {};
    const released = current.dispose();
    if (released !== undefined) await released;

    // Unified rollback if cancelled after disposing `current`.
    if (cancelled()) {
      if (service.toolSearchRuntime === current) {
        const restored = restoreUpstreamRuntime(settings);
        service.toolSearchRuntime = restored;
        await Promise.resolve(restored.ready).catch(() => {});
      }
      return;
    }

    let next;
    try {
      next = await mountModernRuntime(settings);
    } catch (error) {
      if (service.toolSearchRuntime === current) {
        const restored = restoreUpstreamRuntime(settings);
        service.toolSearchRuntime = restored;
        await Promise.resolve(restored.ready).catch(() => {});
      }
      throw error;
    }

    if (cancelled()) {
      await next.dispose();
      if (service.toolSearchRuntime === current) {
        const restored = restoreUpstreamRuntime(settings);
        service.toolSearchRuntime = restored;
        await Promise.resolve(restored.ready).catch(() => {});
      }
      return;
    }

    activeReplacement = next;
    service.toolSearchRuntime = next;
    await next.ready;
    if (cancelled() && activeReplacement === next) {
      activeReplacement = null;
      await next.dispose();
      if (service.toolSearchRuntime === next) {
        const restored = restoreUpstreamRuntime(settings);
        service.toolSearchRuntime = restored;
        await Promise.resolve(restored.ready).catch(() => {});
      }
    }
  }

  // Install updateToolSearchSettings interception BEFORE the initial swap so any
  // settings update arriving while initial projection registration is pending
  // serializes cleanly into the same opsQueue instead of racing and regressing to
  // `legacy (assumed)`.
  const originalUpdateDescriptor = Object.getOwnPropertyDescriptor(service, 'updateToolSearchSettings');
  const originalUpdateSettings = service.updateToolSearchSettings;
  let wrappedUpdateSettings = null;
  function restoreUpdateSettings() {
    if (wrappedUpdateSettings && service.updateToolSearchSettings === wrappedUpdateSettings) {
      if (originalUpdateDescriptor) Object.defineProperty(service, 'updateToolSearchSettings', originalUpdateDescriptor);
      else delete service.updateToolSearchSettings;
    }
  }
  if (typeof originalUpdateSettings === 'function') {
    wrappedUpdateSettings = function updateToolSearchSettings(...args) {
      return serializeOp(async () => {
        if (!cancelled()) {
          const bound = ensureHostAssembleBound();
          if (!bound.ok) {
            throw new Error(`无法重新绑定延迟加载运行时（${bound.reason}），未写入配置`);
          }
        }
        let result;
        try {
          result = await originalUpdateSettings.apply(this, args);
        } catch (error) {
          if (!cancelled()) {
            try { await swapBrokenRuntime(); } catch { /* Keep upstream rollback runtime on failure. */ }
          }
          throw error;
        }
        if (!cancelled()) {
          await swapBrokenRuntime();
        }
        return result;
      });
    };
    Object.defineProperty(service, 'updateToolSearchSettings', {
      value: wrappedUpdateSettings,
      configurable: true,
      writable: true,
    });
  }

  let initialSwapError = null;
  try {
    await serializeOp(() => swapBrokenRuntime());
  } catch (error) {
    initialSwapError = error;
  }
  if (initialSwapError || cancelled()) {
    setDispatcherHandler(null);
    restoreUpdateSettings();
    try { offToolsChange?.(); } catch { /* ignore */ }
    try { offGlobalService?.(); } catch { /* ignore */ }
    if (activeReplacement) {
      const owned = activeReplacement;
      activeReplacement = null;
      await owned.dispose();
      unbindHostAssemble();
      if (service.toolSearchRuntime === owned) {
        const restored = restoreUpstreamRuntime(owned.settings);
        service.toolSearchRuntime = restored;
        await Promise.resolve(restored.ready).catch(() => {});
      }
    } else {
      unbindHostAssemble();
    }
    if (initialSwapError) throw initialSwapError;
    return () => {};
  }

  return async () => {
    if (disposed) return;
    disposed = true;
    setDispatcherHandler(null);
    restoreUpdateSettings();
    try { offToolsChange?.(); } catch { /* ignore */ }
    try { offGlobalService?.(); } catch { /* ignore */ }
    await opsQueue;
    const owned = activeReplacement;
    activeReplacement = null;
    if (owned) {
      await owned.dispose();
      unbindHostAssemble();
      if (service.toolSearchRuntime === owned) {
        const restored = restoreUpstreamRuntime(owned.settings);
        service.toolSearchRuntime = restored;
        await Promise.resolve(restored.ready).catch(() => {});
      }
    } else {
      unbindHostAssemble();
    }
  };
}
