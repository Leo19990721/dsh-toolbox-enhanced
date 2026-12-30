import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, isAbsolute } from 'node:path';
import { patchPath } from './startup-timeout.js';

// Separate name so that a returning upstream service can register its tool
// synchronously, before Cordis announces the new service to dependents.
const SEARCH = 'toolbox_search';
const ORIGINAL = Symbol.for('cordis.original');
const serverOf = name => /^mcp__(.+?)__/.exec(name)?.[1];
const localName = name => name.replace(/^mcp__.+?__/, '');
const off = () => process.env.DSH_MCP_TOOL_SEARCH?.trim().toLowerCase() === 'off';
const positive = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback;
const get = (obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined;

// Read data only. Never evaluate patch expressions, start a server, import a
// refused package, or retain unrelated fields (including connection secrets).
function profileSettings(scope) {
  const file = patchPath(scope);
  if (!file) return {};
  try {
    const source = readFileSync(file, 'utf8');
    const base = process.env.DSH_INSTALL_DIR ? join(process.env.DSH_INSTALL_DIR, 'package.json') : scope.baseUrl;
    const { parseDocument } = createRequire(base || import.meta.url)('yaml');
    const doc = parseDocument(source, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: () => null }] });
    if (doc.errors.length) throw Error('invalid patch');
    const settings = {};
    for (const patch of doc.toJS({maxAliasCount: 100}) ?? []) {
      for (const row of (Array.isArray(patch?.insert) ? patch.insert : [patch])) {
        if (row?.id !== 'mcp-manager-ui' && row?.name !== 'dsh-toolbox-ui') continue;
        for (const key of ['toolLoading', 'toolSearch']) if (row.config?.[key]) settings[key] = row.config[key];
      }
    }
    return settings;
  } catch (error) {
    if (error.code !== 'ENOENT') scope.logger?.warn?.('Independent tool search: cannot read profile policy; using explicit settings or defaults.');
    return {};
  }
}

function workspacePolicy(agent, cache) {
  const cwd = agent.session?.header?.cwd;
  if (!cwd || !isAbsolute(cwd) || agent.session?.header?.cwdHost) return {};
  const file = join(cwd, '.dsh', 'mcp.json');
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1024 * 1024) return {};
    const old = cache.get(agent);
    if (old?.file === file && old.mtime === stat.mtimeMs && old.size === stat.size) return old.value;
    const value = JSON.parse(readFileSync(file, 'utf8')).toolLoading ?? {};
    cache.set(agent, { file, mtime: stat.mtimeMs, size: stat.size, value });
    return value;
  } catch { return {}; }
}

function deferredPolicy(scope, global, project) {
  const mode = project.mode && project.mode !== 'legacy' ? project.mode : global.mode ?? 'recommended';
  const legacy = new Map();
  for (const { options } of scope.loader.entries()) {
    const cfg = options?.config;
    if (options?.name === '@deepseek-ai/dsh-mcp-client' && typeof cfg?.defer === 'boolean') {
      legacy.set(cfg.serverName, cfg.defer ? 'deferred' : 'resident');
    }
  }
  return name => {
    if (mode === 'all-resident' || [SEARCH, 'tool_search', 'run_code'].includes(name)) return false;
    const group = serverOf(name);
    const policy = get(project.tools, name) ?? get(global.tools, name) ?? (group && (
      get(project.groups, group) ?? get(global.groups, group) ?? legacy.get(group)
      ?? (group === 'knowledge' ? 'resident' : undefined)));
    return policy ? policy === 'deferred' : !!group && mode === 'recommended';
  };
}

function owns(def, search) {
  const seen = new Set();
  for (let cur = def; cur && !seen.has(cur); cur = cur.origin) {
    if (cur === search) return true;
    seen.add(cur);
  }
  return false;
}

function rank(rows, args) {
  const query = (args.query ?? '').trim().toLowerCase();
  const exact = query.startsWith('select:');
  const terms = (exact ? query.slice(7).split(',') : query.split(/[\s,，]+/)).map(s => s.trim()).filter(Boolean);
  const matches = [];
  for (const row of rows) {
    const group = serverOf(row.name) ?? 'tools';
    if (args.server && group !== args.server) continue;
    const name = row.name.toLowerCase(), short = localName(name), description = (row.description || '').toLowerCase();
    const plain = short.replace(/_[a-f0-9]{12}$/, '');
    let score = 0;
    for (const word of terms) {
      if (word === name || word === short || word === plain) score += 100;
      else if (!exact && short.includes(word)) score += 10;
      else if (!exact && (description.includes(word) || group.includes(word))) score += 1;
    }
    if (score || !terms.length && !exact && args.mode === 'browse') matches.push({ row, score });
  }
  return matches.sort((a,b) => b.score-a.score || a.row.name.localeCompare(b.row.name)).map(m => m.row);
}

// The native provider applies restrictions during agent/created. Existing
// agents miss that event on hot activation. Follow its live decisions only;
// never add a declaration or change how the provider searches or executes.
export function installNativePresentation(scope, service) {
  const prompt = scope.get('systemPrompt');
  const target = prompt?.[ORIGINAL] ?? prompt;
  if (typeof target?.assemble !== 'function') return;
  const descriptor = Object.getOwnPropertyDescriptor(target, 'assemble');
  if (descriptor && !descriptor.configurable && !descriptor.writable) return;
  const original = target.assemble;
  let active = true;
  async function assemble(context = {}) {
    const result = await original.call(this, context);
    const { agent, toolStep } = context;
    if (!active || !agent || toolStep?.agent !== agent || (context.scope && context.scope !== agent)
        || !Array.isArray(result.tools)) return result;
    const runtime = service.toolSearchRuntime;
    const name = runtime?.toolName;
    if (!name || !result.tools.some(tool => tool.name === name)) return result;
    const registry = scope.get('tools');
    const entry = registry.getRegistration?.(name) ?? registry.get(name);
    const current = registry.get(name, agent);
    if (!entry || !owns(current, entry) || !toolStep.declares(current)) return result;
    const state = runtime.nativeDeferralFor?.(agent);
    if (state?.mode !== 'native' || !(state.deferred instanceof Set)) return result;
    const omit = state.entryUnavailable || !state.deferred.size || result.sections?.some(section => section.complete);
    return { ...result, tools: result.tools.filter(tool => omit ? tool.name !== name : !state.deferred.has(tool.name)) };
  }
  Object.defineProperty(target, 'assemble', descriptor && !descriptor.configurable ? { value: assemble }
    : { value: assemble, configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false });
  return () => {
    active = false;
    if (target.assemble !== assemble) return;
    if (descriptor) Object.defineProperty(target, 'assemble', descriptor);
    else delete target.assemble;
  };
}

function mount(scope, config) {
  const prompt = scope.get('systemPrompt');
  const target = prompt?.[ORIGINAL] ?? prompt;
  const tools = scope.get('tools');
  if (off() || typeof target?.assemble !== 'function' || typeof tools.getAll !== 'function') return;
  const descriptor = Object.getOwnPropertyDescriptor(target, 'assemble');
  if (descriptor && !descriptor.configurable && !descriptor.writable) return;
  const original = target.assemble;
  const settings = profileSettings(scope);
  const loading = config?.toolLoading ?? settings.toolLoading ?? {};
  const limits = config?.toolSearch ?? settings.toolSearch ?? {};
  const capacity = positive(limits.maxDiscovered, 16);
  const max = Math.min(positive(limits.maxResults, 10), capacity);
  const sessions = new WeakMap(), steps = new WeakMap(), projects = new WeakMap();
  let active = true;
  function touch(cache, def) {
    cache.delete(def.name);
    cache.set(def.name, def);
    while (cache.size > capacity) cache.delete(cache.keys().next().value);
  }
  const search = {
    name: SEARCH, host: 'independent',
    description: 'Find and load tools for the next step, including MCP (mcp__<server>__<tool>), browser, documents, scheduling and plugin management. Search by keywords or select:exact_name,other_name. Browse previews without loading. Use server to narrow results.',
    parameters: { type:'object', properties:{
      query:{type:'string',maxLength:512}, server:{type:'string'}, mode:{type:'string',enum:['search','browse']},
      max_results:{type:'integer',minimum:1}, offset:{type:'integer',minimum:0},
    },additionalProperties:false },
    output:{schema:{type:'string'},render:(_args,text)=>[{type:'text',text}]},
    async execute(args, exec) {
      const state = steps.get(exec.toolStep);
      if (!active || !state || exec.agent !== state.agent || exec.parent || off()) throw Error('Tool search not active for this step.');
      if (!args || (args.query != null && typeof args.query !== 'string') || args.query?.length > 512) throw Error('Expected a short tool query.');
      const live = new Set(tools.getAll(exec.agent));
      const rows = state.pool.filter(def => live.has(def));
      const browse = args.mode === 'browse' || !args.query?.trim();
      const results = rank(rows, browse ? {...args,mode:'browse'} : args);
      const offset = Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
      const page = results.slice(offset, offset + Math.min(max, positive(args.max_results, browse ? max : Math.min(max, 4))));
      if (!browse) for (const def of page) touch(state.cache, def);
      return JSON.stringify({total:results.length,offset,loaded:!browse && page.length>0,entries:page.map(def=>({name:def.name,description:(def.description || '').slice(0,160)})),
        ...(offset+page.length<results.length ? {next_offset:offset+page.length}:{}),
        ...(!args.server && !args.query ? {groups:[...new Set(rows.map(def=>serverOf(def.name) ?? 'tools'))]}:{})});
    },
  };
  // Only change the already assembled model-facing schemas. Calls always go
  // through the host's captured ToolStep, current registry, sandbox and guards.
  async function assemble(context = {}) {
    const result = await original.call(this, context);
    if (!active || !Array.isArray(result.tools)) return result;
    const { agent, toolStep } = context;
    const declared = toolStep?.declarations;
    if (!agent || toolStep?.agent !== agent || (context.scope && context.scope !== agent) || !Array.isArray(declared)
        || !declared.some(def => owns(def, search)) || !result.tools.some(def => def.name === SEARCH)) return result;
    const omit = () => ({...result, tools:result.tools.filter(def=>def.name!==SEARCH)});
    if (off() || result.sections?.some(s=>s.complete) || result.tools.some(def=>def.name==='tool_search')) return omit();
    const deferred = deferredPolicy(scope, loading, workspacePolicy(agent, projects));
    const visible = new Set(result.tools.map(def => def.name));
    const pool = declared.filter(def => visible.has(def.name) && deferred(def.name));
    if (!pool.length) return omit();
    const key = agent.session ?? agent;
    const cache = sessions.get(key) ?? new Map();
    sessions.set(key,cache);
    const hidden = new Set(pool.filter(def=>cache.get(def.name)!==def).map(def=>def.name));
    steps.set(toolStep,{agent,pool,cache,hidden});
    const groups = new Map();
    for (const def of pool) {
      const group = serverOf(def.name) ?? 'tools';
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(def.name);
    }
    const catalog = [...groups].map(([group,names])=>group==='tools' ? names.sort().join(', ') : `${group} (${names.length})`).sort().join('; ');
    return {...result,tools:result.tools.filter(def=>!hidden.has(def.name)).map(def=>def.name===SEARCH
      ? {...def,description:`${def.description} Available: ${catalog.slice(0,positive(limits.maxCatalogChars,1400))}.`} : def)};
  }
  const release = [];
  function cleanup() {
    active = false;
    if (target.assemble === assemble) {
      if (descriptor) Object.defineProperty(target,'assemble',descriptor);
      else delete target.assemble;
    }
    for (const dispose of release.reverse()) dispose();
  }
  try {
    release.push(tools.register(search));
    release.push(tools.guard(exec => {
      if (!active || !exec.agent || exec.parent || off()) return;
      const state = steps.get(exec.toolStep);
      if (!state || state.agent !== exec.agent || !state.pool.includes(exec.definition)) return;
      if (!owns(tools.get(SEARCH,exec.agent),search)) return;
      if (state.hidden.has(exec.name) && state.cache.get(exec.name)!==exec.definition) return `Use ${SEARCH} with query select:${exec.name} before calling this tool.`;
      touch(state.cache,exec.definition);
    }));
    Object.defineProperty(target,'assemble',descriptor && !descriptor.configurable ? {value:assemble}
      : {value:assemble,writable:true,configurable:true,enumerable:descriptor?.enumerable??false});
    return cleanup;
  } catch (error) { cleanup(); throw error; }
}

export function installIndependentSearch(scope, config) {
  let stop, disposed = false;
  function reconcile() {
    if (disposed) return;
    if (scope.get('toolboxMcp')) { stop?.(); stop = undefined; }
    else if (!stop) stop = mount(scope,config);
  }
  scope.effect(() => () => { disposed = true; stop?.(); }, 'toolbox: retire standalone discovery');
  scope.on('internal/service', name => {
    if (name !== 'toolboxMcp') return;
    // Let the old owner's effects finish before installing the replacement.
    if (scope.get('toolboxMcp')) reconcile(); else queueMicrotask(reconcile);
  });
  reconcile();
}
