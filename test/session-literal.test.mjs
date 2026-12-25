import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import '../scripts/runtime-hook.mjs';
import * as enhanced from '../host.js';

test('rc.5 native session event search: bounded literal fallback', { timeout: 30_000 }, async t => {
  const { getDshRuntimeVersion } = await import('@deepseek-ai/dsh-app-boot');
  if (getDshRuntimeVersion() !== '0.3.0-rc.5') return t.skip('rc.5 only');
  const { Context } = await import('@deepseek-ai/cordis');
  const { Loader } = await import('@deepseek-ai/cordis-plugin-loader');
  const { ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline');
  const { createScope } = await import('@deepseek-ai/dsh-scope');
  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href;
  const mount = async (plugin, config, scope = ctx) => {
    const fiber = scope.plugin(plugin, config);
    await fiber.inertia;
    assert.equal(fiber.state, 2, plugin.name || plugin.default?.name);
    return fiber;
  };
  t.after(() => ctx.fiber.dispose());
  await mount(Loader);
  for (const name of ['session-data-persisted', 'session-store', 'session-projection', 'system-prompt', 'tools']) {
    await mount((await import(`@deepseek-ai/dsh-${name}`)).default);
  }
  await mount(await import('@deepseek-ai/dsh-tool-registry-native'));
  await mount(await import('@deepseek-ai/dsh-tool-call-timeout-policy'));
  await mount((await import('@deepseek-ai/dsh-session-query-sqlite')).default, { path: ':memory:', snippetChars: 12 });
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) });
  ctx.provide('agents', { turnBoundaryOf: () => ({ lastStepStartSeq: 3 }) });
  const nativePlugin = await import('@deepseek-ai/dsh-tool-session-query');
  const nativeConfig = { maxSearchResults: 1, searchTimeoutMs: 500 };
  let native = await mount(nativePlugin, nativeConfig);
  const detachSession = new Map();
  const sessionData = new Map();
  const makeSession = async (id, cwd) => {
    const data = await ctx.sessionData.create(id, { cwd });
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    sessionData.set(session, data);
    const detach = ctx.sessions.enter(session);
    detachSession.set(session, detach);
    ctx.sessions.announce(session);
    t.after(detach);
    return session;
  };
  const session = await makeSession('caller', '/allowed');
  const target = await makeSession('target', '/allowed');
  const other = await makeSession('other', '/elsewhere');
  const say = (s, text, kind = 'user', op = { surfaceOp: 'append' }) => s.append('user/message', {
    role: 'user', source: { kind }, content: [{ type: 'text', text }],
  }, op);
  const phrase = '今天完成中文片段检索功能验证';
  const hit = say(target, phrase);
  say(other, phrase);
  const agent = { session, id: session.id };
  const owner = await mount({ inject: ['tools'], apply() {} });
  agent.ctx = createScope(owner.ctx, agent).ctx;
  const args = { session_id: target.id, query: '中文片段', seq_from: 0, seq_to: 50 };
  let id = 0;
  const call = async (patch = {}, signal = new AbortController().signal) => {
    const batch = await ctx.tools.execute({ agent, toolStep: ToolStep.capture(ctx.tools, agent), signal,
      calls: [{ type: 'tool-call', id: `c${++id}`, name: 'session_event_search', arguments: JSON.stringify({ ...args, ...patch }) }] });
    return batch.results[0].result.content[0].text;
  };
  const empty = await call();
  assert.match(empty, /No prior event matches/);
  assert.equal(await call({ seq_from: undefined, seq_to: undefined }), empty);
  const bridge = await mount(enhanced);
  await Promise.all([...ctx.registry.values()].flatMap(registration => [...registration.fibers].map(fiber => fiber.await())));
  const found = await call();
  assert.equal(await call({ seq_from: undefined, seq_to: undefined }), found);
  assert.match(found, new RegExp(`seq ${hit.seq} .*current`));
  assert.match(found, /中文片段/);
  assert.ok([...found.split('Snippet: ')[1]].length <= 12);
  await t.test('empty, omitted/oversize bounds, explicit filters, and cross-workspace rejection', async () => {
    for (const patch of [{ query: '并不存在' }, { seq_to: undefined }, { seq_from: undefined }, { seq_to: 256 },
      { seq_from: hit.seq + 1 }, { surfaces: ['log-only'] }, { event_types: ['assistant/message'] },
      { time_to: '2000-01-01T00:00:00Z' }]) assert.equal(await call(patch), empty);
    assert.match(await call({ session_id: other.id }), /outside the caller workspace/);
    assert.match(await call({ session_id: 'missing' }), /outside the caller workspace/);
    assert.match(await call({ surfaces: ['current'], event_types: ['user/message'] }), /中文片段/);
    const direct = await ctx.sessionQuery.searchEvents({ sessionId: target.id, query: args.query,
      filters: [{ kind: 'seq', from: 0, to: 50 }] });
    assert.deepEqual(direct.items, []);
  });
  await t.test('current step, injected context, reasoning, tool calls and replaced messages stay excluded', async () => {
    const earlier = say(session, phrase);
    while (session.seq < 3) say(session, '普通消息');
    say(session, '测试当前步骤内容不可见');
    assert.match(await call({ session_id: session.id }), new RegExp(`seq ${earlier.seq} `));
    assert.match(await call({ session_id: session.id, query: '当前步骤' }), /No prior/);
    assert.match(await call({ session_id: undefined }), /No prior/);
    say(target, '不可披露的注入上下文消息', 'injected');
    const hidden = say(target, '不可披露的旧消息内容');
    say(target, '新消息', 'user', { surfaceOp: { op: 'replace', startSeq: hidden.seq, endSeq: hidden.seq }, sourceEventSeqs: [hidden.seq] });
    target.append('assistant/message', { turn: 1, step: 1, stream: [], message: {
      role: 'assistant', source: { kind: 'model' }, content: [
        { type: 'text', text: '助手输出的可见文本片段' },
        { type: 'reasoning', text: '不可披露的思考记录' },
        { type: 'tool-call', name: 'hidden_tool', arguments: '不可披露的隐藏调用参数', id: 'private' },
      ],
    } }, { surfaceOp: 'append' });
    for (const query of ['注入上下文', '旧消息', '思考记录', '隐藏调用']) assert.equal(await call({ query }), empty);
    const text = await call({ query: '可见文本' });
    assert.match(text, /助手输出的可见文本片段/);
    assert.doesNotMatch(text, /hidden_tool|不可披露/);
  });
  await t.test('native result cap preserved; a real FTS hit disables supplementation', async () => {
    say(target, phrase);
    assert.match(await call(), /Result cap reached/);
    const exact = say(target, args.query);
    const result = await call();
    assert.match(result, new RegExp(`seq ${exact.seq} `));
    assert.doesNotMatch(result, /Result cap reached/);
    args.seq_to = hit.seq;
  });
  const engine = ctx.get('sessionQuery')[Symbol.for('cordis.original')];
  const observe = engine.observeSession;
  const duringObservation = async (fn, run) => {
    engine.observeSession = function (id, options) { return fn(() => observe.call(this, id, options), options.signal); };
    try { return await run(); } finally { delete engine.observeSession; }
  };
  await t.test('scoped restrictions and a replaced definition cannot inherit access', async () => {
    const restrict = agent.ctx.tools.restrict({ deny: ['session_event_search'] });
    try { assert.doesNotMatch(await call(), /中文片段|No prior/); } finally { await restrict(); }
    const current = ctx.tools.get('session_event_search');
    const release = agent.ctx.tools.register({ ...current });
    try { assert.equal(await call(), empty); } finally { await release(); }
    assert.match(await call(), /中文片段/);
  });
  await t.test('changed observation header fails closed and releases its lease', async () => {
    let released = false;
    const result = await duringObservation(async original => {
      const cut = await original();
      return { header: { ...cut.header, cwd: '/elsewhere' }, [Symbol.dispose]() { released = true; cut[Symbol.dispose](); } };
    }, call);
    assert.match(result, /operation failed/);
    assert.doesNotMatch(result, /中文片段|elsewhere/);
    assert.equal(released, true);
  });
  await t.test('caller cancellation and native timeout are drained by the host', async () => {
    for (const abort of [true, false]) {
      const ac = new AbortController();
      let drained = false;
      const result = await duringObservation(async (original, signal) => {
        const cut = await original();
        if (abort) ac.abort();
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { ...cut, [Symbol.dispose]() { drained = true; cut[Symbol.dispose](); } };
      }, () => call({}, ac.signal));
      assert.equal(drained, true);
      assert.match(result, abort ? /abort|cancel/i : /timed out/i);
    }
  });
  await t.test('native plugin withdrawal during observation and subsequent rebind', async () => {
    const result = await duringObservation(async original => {
      const cut = await original();
      await native.dispose();
      return cut;
    }, call);
    assert.doesNotMatch(result, /中文片段/);
    native = await mount(nativePlugin, nativeConfig);
    assert.match(await call(), /中文片段/);
  });
  await t.test('a stale cursor or detached/replaced target cannot supply a snippet', async () => {
    assert.equal(await duringObservation(async original => {
      const cut = await original();
      say(target, '新的消息');
      return cut;
    }, call), empty);
    const ephemeral = await makeSession('ephemeral', '/allowed');
    say(ephemeral, phrase);
    const result = await duringObservation(async original => {
      const cut = await original();
      detachSession.get(ephemeral)();
      const replacement = await makeSession(ephemeral.id, '/allowed');
      say(replacement, phrase);
      return cut;
    }, () => call({ session_id: ephemeral.id }));
    assert.match(result, /No prior/);
  });
  await t.test('cold targets keep native FTS and never trigger an extra observation', async t => {
    const cold = await makeSession('cold', '/allowed');
    say(cold, phrase);
    say(cold, '精确查询');
    const events = await cold.readEvents();
    detachSession.get(cold)();
    const storage = await mount({ apply(scope) {
      scope.provide('sessionPersistence', {
        identity: Symbol(), list: async () => [{ header: cold.header, revision: 'cold-v1' }],
        open: async () => ({ header: cold.header, inheritedEventCount: 0,
          read: async () => ({ events, eventState: 'shared-frozen' }), close: async () => {} }),
      });
    } });
    t.after(() => storage.dispose());
    await Promise.all([...ctx.registry.values()].flatMap(registration => [...registration.fibers].map(fiber => fiber.await())));
    const observeCold = t.mock.method(engine, 'observeSession');
    const patch = { session_id: cold.id, seq_from: 0, seq_to: 10, surfaces: ['current'], event_types: ['user/message'] };
    assert.match(await call(patch), /No prior/);
    assert.match(await call({ ...patch, query: '精确查询' }), /seq 1 /);
    assert.equal(observeCold.mock.callCount(), 0);
  });
  await t.test('37k live events: native authorization and title projection, no full log, index or cold read', async t => {
    const titlePlugin = await mount((await import('@deepseek-ai/dsh-session-title')).default,
      { fallbackMaxWords: 8, fallbackMaxBytes: 96, maxTitleBytes: 120 });
    const long = await makeSession('long', '/allowed');
    t.after(async () => { detachSession.get(long)(); await titlePlugin.dispose(); });
    await ctx.sessionTitle.rename(long, '有界检索样本');
    const filler = ['assistant/message', { turn: 1, step: 1, stream: [], message: {
      role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '背景'.repeat(1024) }],
    } }, { surfaceOp: 'append' }];
    while (long.seq < 36_998) long.append(Array(Math.min(500, 36_998 - long.seq)).fill(filler));
    const first = say(long, phrase);
    const last = long.append('assistant/message', { turn: 1, step: 1, stream: [], message: {
      role: 'assistant', source: { kind: 'model' }, content: [
        { type: 'text', text: '模型回答中有中文片段测试' }, { type: 'reasoning', text: '隐藏推理文本' },
      ],
    } }, { surfaceOp: 'append' });
    assert.equal(long.seq, 37_000);
    const argsLong = { session_id: long.id, seq_from: first.seq, seq_to: last.seq,
      event_types: ['user/message', 'assistant/message'], surfaces: ['current'] };
    const data = long.readonlyView();
    const reads = [];
    const read = data.readEvents;
    t.mock.method(data, 'readEvents', function (...range) { reads.push(range); return read.apply(this, range); });
    const forbidden = () => { throw new Error('unbounded read attempted'); };
    const reconcile = t.mock.method(engine, '_reconcile', forbidden);
    const snapshot = t.mock.method(long, 'snapshotEvents', forbidden);
    const slices = t.mock.method(sessionData.get(long), 'snapshotEvents');
    const titles = t.mock.method(engine, 'readTitleSnapshots', forbidden);
    const auth = t.mock.method(engine, 'filterSessions');
    const derived = t.mock.method(long, 'deriveEventMessage');
    const before = process.memoryUsage();
    const peakBefore = process.resourceUsage().maxRSS;
    const result = await call(argsLong);
    const peakAfter = process.resourceUsage().maxRSS;
    const after = process.memoryUsage();
    assert.match(result, /有界检索样本/);
    assert.match(result, /seq 36998 .*user\/message.*current/);
    assert.match(result, /中文片段/);
    assert.match(result, /Result cap reached/);
    assert.deepEqual(reads, [[36_998, 37_000]]);
    assert.equal(derived.mock.callCount(), 2);
    assert.equal(auth.mock.callCount(), 1);
    t.diagnostic(`37k / 2-event read: heap delta ${after.heapUsed - before.heapUsed} B, RSS delta ${after.rss - before.rss} B, process high-water increase ${peakAfter - peakBefore} KiB`);
    assert.match(await call({ ...argsLong, event_types: ['assistant/message'] }), /seq 36999 .*assistant\/message/);
    assert.match(await call({ ...argsLong, query: '隐藏推理' }), /No prior/);
    assert.match(await call({ ...argsLong, time_to: '2000-01-01T00:00:00Z' }), /No prior/);
    assert.match(await call({ ...argsLong, seq_from: 37_000, seq_to: 37_005 }), /No prior/);
    assert.equal(reconcile.mock.callCount(), 0);
    assert.equal(snapshot.mock.callCount(), 0);
    assert.equal(titles.mock.callCount(), 0);
    assert.equal(auth.mock.callCount(), 5);
    assert.equal(reads.length, 4);
    assert.deepEqual(slices.mock.calls.map(c => c.arguments), reads);
    assert.ok(reads.every(([from, end]) => from === first.seq && end === last.seq + 1));
    const changed = await duringObservation(async original => {
      const cut = await original();
      say(long, '会话变化');
      return cut;
    }, () => call(argsLong));
    assert.match(changed, /session history changed/);
    assert.doesNotMatch(changed, /中文片段/);
    assert.equal(reconcile.mock.callCount(), 0);
    // For non-opted-in shapes verify passthrough at the native boundary without
    // actually running SQLite's whole-corpus clone on the stress fixture.
    titles.mock.restore();
    snapshot.mock.restore();
    const nativeSearch = t.mock.method(engine, 'searchEvents', async () => ({ session: long.header, items: [] }));
    for (const patch of [{ seq_from: undefined, seq_to: undefined }, { surfaces: undefined },
      { event_types: ['user/message', 'tool/result'] }, { event_types: undefined },
      { surfaces: ['current', 'shadowed'] }, { seq_from: 0 }]) {
      assert.match(await call({ ...argsLong, ...patch }), /No prior/);
    }
    assert.equal(nativeSearch.mock.callCount(), 6);
    assert.equal(reads.length, 4);
  });
  await t.test('Desktop optional search has its own SQLite engine but shares the live session store', async t => {
    await native.dispose();
    const group = ctx.isolate('sessionQuery');
    const sqlite = (await import('@deepseek-ai/dsh-session-query-sqlite')).default;
    const provider = await mount(sqlite, { path: ':memory:', openAt: 'first-search' }, group);
    const tool = await mount(nativePlugin, nativeConfig, group);
    const scoped = group.get('sessionQuery')[Symbol.for('cordis.original')];
    assert.notEqual(scoped, engine);
    const forbidden = () => { throw new Error('unexpected native full search, title fold or root access'); };
    const blocked = [engine, scoped].flatMap(e => ['searchEvents', 'readTitleSnapshots', '_reconcile'].map(k => t.mock.method(e, k, forbidden)));
    const auth = t.mock.method(scoped, 'filterSessions');
    const rootRead = t.mock.method(engine, 'observeSession', forbidden);
    const read = t.mock.method(scoped, 'observeSession');
    const cross = await makeSession('isolated-query-target', '/allowed');
    try {
      while (session.seq < 260) say(session, 'padding');
      while (cross.seq < 260) say(cross, 'padding');
      const msg = say(cross, phrase);
      const window = { session_id: session.id, seq_from: 0, seq_to: 4, event_types: ['user/message'], surfaces: ['current'] };
      assert.match(await call(window), /中文片段/);
      assert.match(await call({ ...window, query: '当前步骤' }), /No prior event matches/);
      assert.equal(auth.mock.callCount(), 0);
      assert.match(await call({ ...window, session_id: cross.id, seq_from: msg.seq, seq_to: msg.seq }), /中文片段/);
      assert.equal(auth.mock.callCount(), 1);
      assert.equal(read.mock.callCount(), 3);
      assert.equal(rootRead.mock.callCount(), 0);
      for (const fn of blocked) assert.equal(fn.mock.callCount(), 0);
      // Isolating the store as well must disable the bridge, not reveal root
      // messages even if a caller presents an identical session id and cwd.
      await tool.dispose();
      const foreign = group.isolate('sessions');
      foreign.provide('sessions', { get: () => session });
      const otherTool = await mount(nativePlugin, nativeConfig, foreign);
      try {
        assert.match(await call(window), /operation failed/);
        assert.equal(read.mock.callCount(), 3);
        assert.equal(scoped.readTitleSnapshots.mock.callCount(), 1);
      } finally { await otherTool.dispose(); }
    } finally {
      detachSession.get(cross)();
      await tool.dispose();
      await provider.dispose();
      native = await mount(nativePlugin, nativeConfig);
    }
  });
  await t.test('enhancement withdrawn mid-read is inert and releases the observation', async () => {
    let released = false;
    const result = await duringObservation(async original => {
      const cut = await original();
      await bridge.dispose();
      return Object.create(cut, { [Symbol.dispose]: { value() { released = true; cut[Symbol.dispose](); } } });
    }, call);
    assert.equal(result, empty);
    assert.equal(released, true);
  });
  assert.equal(await call(), empty);
});
