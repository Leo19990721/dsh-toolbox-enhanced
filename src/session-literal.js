import { AsyncLocalStorage } from 'node:async_hooks';

const NAME = 'session_event_search';
const ORIGINAL = Symbol.for('cordis.original');
const original = service => service?.[ORIGINAL] ?? service;
const MAX_WINDOW = 256;
const MAX_NODES = 65_536;
const isMessage = type => type === 'user/message' || type === 'assistant/message';

function eligible(exec) {
  const args = exec.arguments;
  return exec.name === NAME && !exec.parent && exec.agent?.session && exec.definition
    && exec.toolStep?.agent === exec.agent && exec.toolStep.declares?.(exec.definition)
    && typeof args?.session_id === 'string' && args.session_id.trim().length > 0
    && typeof args.query === 'string' && args.query.length <= 96 && /\p{Script=Han}/u.test(args.query)
    && ((args.seq_from === undefined && args.seq_to === undefined)
      || (Number.isSafeInteger(args.seq_from) && args.seq_from >= 0 && Number.isSafeInteger(args.seq_to)
        && args.seq_to >= args.seq_from && args.seq_to - args.seq_from < MAX_WINDOW))
    && (args.surfaces === undefined || (Array.isArray(args.surfaces) && args.surfaces.includes('current')));
}

// The bounded path substitutes literal search for FTS only when the requested
// surface and types explicitly exclude every other kind of native result.
function messagesOnly(args) {
  return args.seq_from !== undefined && args.surfaces?.length === 1 && args.surfaces[0] === 'current'
    && Array.isArray(args.event_types) && args.event_types.length > 0 && args.event_types.length <= 2
    && args.event_types.every(isMessage);
}

function snippetOf(message, query, width, budget) {
  for (const block of message.content) {
    if (--budget.blocks < 0) throw new Error('literal search block budget exceeded');
    if (block.type !== 'text') continue;
    budget.chars -= block.text.length;
    if (budget.chars < 0) throw new Error('literal search text budget exceeded');
    const at = block.text.indexOf(query);
    if (at < 0) continue;
    if (block.text.length <= width) return block.text.toWellFormed();
    const start = Math.max(0, at - Math.max(0, Math.floor((width - query.length) / 2)));
    // Count code points without materializing the entire source block.
    const from = start > 0 && /[\uDC00-\uDFFF]/u.test(block.text[start]) ? start - 1 : start;
    return [...block.text.slice(from, from + width * 2)].slice(0, width).join('').toWellFormed();
  }
}

async function literalPage(service, request, signal, state, api, live, nativePage) {
  const { session, seq } = state;
  const { sessionId, filters, query } = request;
  const range = filters.find(f => f.kind === 'seq');
  const from = range?.from ?? 0;
  const to = Math.min(seq - 1, range?.to ?? seq - 1);
  const current = () => live() && api.sessions.get(sessionId) === session && session.seq === seq;
  // A cold observeSession would open the complete log before exposing a cursor.
  // Check attachment immediately before observing, and never read cut.events.
  signal.throwIfAborted();
  if (!current()) return nativePage ?? stale(api);
  const cut = await service.observeSession(sessionId, { signal, projectionMode: 'none' });
  try {
    signal.throwIfAborted();
    api.assertSessionHeadersCompatible(session.header, cut.header);
    api.assertSessionHeadersCompatible(cut.header, cut.data.header);
    if (!current() || cut.source !== 'live' || cut.cursor !== seq - 1 || session.readonlyView() !== cut.data) {
      return nativePage ?? stale(api);
    }
    const empty = nativePage ?? { session: cut.header, items: [] };
    if (from > to) return empty;
    if (to - from >= MAX_WINDOW) throw new Error('literal search window exceeded');
    const events = await cut.data.readEvents(from, to + 1);
    signal.throwIfAborted();
    if (!current()) return nativePage ?? stale(api);
    if (events.length !== to - from + 1 || events.some((event, i) => event.seq !== from + i)) {
      throw new Error('incomplete session observation');
    }
    // Replacements can make surface order differ from seq order. Keep only
    // in-window node ids, never a copy or Set of the entire surface.
    const nodes = session.surface.nodes;
    if (nodes.length > MAX_NODES) throw new Error('literal search surface budget exceeded');
    const visible = new Set();
    for (let i = 0; i < nodes.length; i++) {
      const id = nodes[i];
      if (id >= from && id <= to) visible.add(id);
    }
    const candidates = [];
    for (const { seq, type, time } of events) {
      if (visible.has(seq) && isMessage(type)) candidates.push({ sessionId, seq, type, time, surface: 'current' });
    }
    const items = [];
    const budget = { blocks: 4096, chars: 1_048_576 };
    const width = Math.min(120, service.config.snippetChars);
    for (const hit of api.filterSessionEventDocuments(candidates, filters)) {
      signal.throwIfAborted();
      const human = hit.type === 'user/message';
      const message = session.deriveEventMessage(events[hit.seq - from]);
      if (message?.role !== (human ? 'user' : 'assistant') || message.source?.kind !== (human ? 'user' : 'model')) continue;
      const snippet = snippetOf(message, query, width, budget);
      if (snippet !== undefined) items.push({ ...hit, snippet });
    }
    signal.throwIfAborted();
    if (!current()) return nativePage ?? stale(api);
    // The native consumer rechecks the observation header, caps and renders.
    return items.length ? { session: cut.header, items } : empty;
  } finally {
    cut[Symbol.dispose]();
  }
}

function stale(api) {
  throw new api.SessionQueryError('live session changed', 'SESSION_QUERY_STALE_CURSOR');
}

export async function installLiteralSearch(scope) {
  let disposed = false;
  scope.effect(() => () => { disposed = true; }, 'toolbox-enhanced: retire session literal search');
  const load = name => scope.loader.import(`@deepseek-ai/dsh-${name}`);
  const { getDshRuntimeVersion } = await load('app-boot');
  if (disposed || getDshRuntimeVersion?.() !== '0.3.0-rc.5') return;
  const [native, sqlite, query] = await Promise.all([
    load('tool-session-query'), load('session-query-sqlite'), load('session-query'),
  ]);
  if (disposed || typeof native.apply !== 'function' || typeof sqlite.SqliteSessionQueryEngine !== 'function') return;
  const api = { sessions: scope.sessions, assertSessionHeadersCompatible: query.assertSessionHeadersCompatible,
    filterSessionEventDocuments: query.filterSessionEventDocuments, SessionQueryError: query.SessionQueryError };
  const calls = new AsyncLocalStorage();
  scope.on('tools/execute', async (exec, next) => {
    const session = eligible(exec) && api.sessions.get(exec.arguments.session_id);
    const caller = exec.agent?.session;
    if (!session || session.header.cwd !== caller.header.cwd || (session.id !== caller.id && caller.header.cwd === undefined)
        || (session.id === caller.id && session !== caller) || (session.seq > MAX_WINDOW && !messagesOnly(exec.arguments))) {
      return calls.getStore() ? calls.run(undefined, next) : next();
    }
    const state = { exec, session, seq: session.seq, open: true };
    try { return await calls.run(state, next); } finally { state.open = false; }
  });
  scope.on('internal/get', (caller, key, _error, next) => {
    const service = next();
    if (key !== 'sessionQuery' || !service) return service;
    const state = calls.getStore();
    if (!state?.open || caller.fiber.runtime?.callback !== native.apply) return service;
    const { exec, session, seq } = state;
    const engine = original(service);
    if (engine.constructor !== sqlite.SqliteSessionQueryEngine || engine.config.openAt === 'never') return service;
    // Desktop isolates the official search tool and its SQLite engine in a
    // child group. Check its binding, never substitute the root query engine.
    // Only the session store may be shared across that boundary.
    const store = original(api.sessions);
    const live = () => !disposed && state.open && calls.getStore() === state && caller.fiber.state === 2
      && original(caller.get('sessionQuery')) === engine && original(caller.get('sessions')) === store
      && original(engine.ctx.get('sessions')) === store
      && scope.tools.get(NAME) === exec.definition && scope.tools.get(NAME, exec.agent) === exec.definition;
    if (!live()) return service;
    return new Proxy(service, {
      get(target, prop) {
        // rc.5 calls this after native workspace authorization. Its usual title
        // fold takes a full log snapshot; use the live title projection instead.
        if (prop === 'readTitleSnapshots' && seq > MAX_WINDOW) return async (ids, signal) => {
          if (ids.length !== 1 || ids[0] !== session.id || signal !== exec.signal) return target.readTitleSnapshots(ids, signal);
          signal.throwIfAborted();
          if (!live() || api.sessions.get(session.id) !== session || session.seq !== seq) stale(api);
          const title = scope.get('sessionTitle')?.get(session);
          return [{ sessionId: session.id, status: 'fulfilled', value: { session: session.header, title } }];
        };
        if (prop !== 'searchEvents') return Reflect.get(target, prop, target);
        return async (request, options) => {
          if (request.cursor !== undefined || request.sessionId !== session.id || options.signal !== exec.signal
              || request.query !== exec.arguments.query.trim().replace(/\s+/gu, ' ')) return target.searchEvents(request, options);
          // rc.5 SQLite reconciles *all* sessions, even for a narrow seq filter.
          // Never enter that path for an explicitly bounded long-session read.
          if (seq > MAX_WINDOW) return literalPage(target, request, options.signal, state, api, live);
          const page = await target.searchEvents(request, options);
          if (page.nextCursor !== undefined || page.items.length || !live()) return page;
          api.assertSessionHeadersCompatible(page.session, session.header);
          return literalPage(target, request, options.signal, state, api, live, page);
        };
      },
    });
  });
}
