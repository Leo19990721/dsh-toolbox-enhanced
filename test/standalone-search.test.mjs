import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import '../scripts/runtime-hook.mjs';
import * as enhanced from '../host.js';

const knowledge = 'mcp__knowledge__knowledge_search';
const read = 'mcp__tencent-docs__sheet_read';
const edit = 'mcp__tencent-docs__sheet_edit';
const heavy = 'plugin_heavy_tool';
const search = 'toolbox_search';
const browse = { mode: 'browse', server: 'tencent-docs' };
const text = result => result.content.map(block => block.text).join('\n');
const workspace = fileURLToPath(new URL('./standalone-fixture/', import.meta.url));

// Use the installed DSH registry, prompt assembler and execution pipeline. No
// Toolbox gateway, MCP clients, profile loader or session storage backend.
async function fixture(t, config) {
  const { Context } = await import('@deepseek-ai/cordis');
  const { Loader } = await import('@deepseek-ai/cordis-plugin-loader');
  const { ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline');
  const { createScope, scopeTarget } = await import('@deepseek-ai/dsh-scope');
  const ctx = new Context();
  ctx.baseUrl = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href;
  const cleanup = [];
  t.after(async () => {
    try { for (const dispose of cleanup.reverse()) await dispose(); }
    finally { await ctx.fiber.dispose(); }
  });
  async function mount(plugin, options) {
    const fiber = ctx.plugin(plugin, options);
    await fiber.inertia;
    assert.equal(fiber.state, 2, `active: ${plugin.name || plugin.default?.name}`);
    return fiber;
  }
  await mount(Loader);
  for (const name of ['session-data-persisted', 'session-store', 'session-projection', 'system-prompt', 'tools']) {
    await mount((await import(`@deepseek-ai/dsh-${name}`)).default);
  }
  await mount(await import('@deepseek-ai/dsh-tool-registry-native'));
  await mount((await import('@deepseek-ai/dsh-sandbox-policy')).default, { mode: 'read-only', workspaceRoot: workspace });
  const calls = [];
  function register(name) {
    ctx.tools.register({
      name, description: `Fixture ${name}`,
      parameters: { type: 'object', properties: { target: { type: 'string', description: `schema:${name}` } } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(_args, exec) { calls.push([exec.agent.id, name]); return name; },
    });
  }
  for (const name of ['core_read', knowledge, read, edit, heavy]) register(name);
  const owner = await mount({ name: 'standalone-agents', inject: ['tools', 'systemPrompt'], apply() {} });
  const plugin = await mount(enhanced, config);
  await Promise.all([...ctx.registry.values()].flatMap(r => [...r.fibers].map(f => f.await())));
  assert.equal(ctx.get('toolboxMcp'), undefined);
  assert.equal(ctx.tools.get('tool_search'), undefined, 'the original search name remains free');

  let seq = 0;
  async function start(id) {
    const data = await ctx.sessionData.create(id, { cwd: workspace });
    cleanup.push(() => data.close());
    const session = ctx.sessions.prepare(data, { mode: 'create' });
    await data.flush();
    cleanup.push(ctx.sessions.enter(session));
    ctx.sessions.announce(session);
    const agent = { id, session };
    const scope = createScope(owner.ctx, agent);
    cleanup.push(() => scope.dispose());
    agent.ctx = scope.ctx;
    await ctx.serial(scopeTarget(agent), 'agent/created', { agent, source: 'startup' });
    return agent;
  }
  async function step(agent) {
    const toolStep = ToolStep.capture(ctx.tools, agent);
    const assembly = await ctx.systemPrompt.assemble({ agent, session: agent.session, scope: agent, toolStep });
    const call = async (name, args = {}) => {
      const batch = await ctx.tools.execute({
        agent, toolStep, signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: `standalone-${++seq}`, name, arguments: JSON.stringify(args) }],
      });
      return batch.results[0].result;
    };
    const lookup = async args => {
      const result = await call(search, args);
      assert.equal(result.isError, false, text(result));
      return JSON.parse(text(result));
    };
    return { assembly, names: assembly.tools.map(tool => tool.name).sort(), call, lookup };
  }
  return { ctx, start, step, plugin, calls, register, mount };
}

test('standalone Host: a third-party knowledge server uses normal discovery and native restrictions', async t => {
  const { start, step, register, calls } = await fixture(t);
  const tool = 'mcp__knowledge__third_party_lookup';
  register(tool);
  const a = await start('third-party');
  const first = await step(a);
  assert.equal(first.names.includes(knowledge), false);
  assert.equal(first.names.includes(tool), false);
  assert.equal((await first.call(tool)).isError, true);
  assert.deepEqual((await first.lookup({ query: `select:${tool}` })).entries.map(item => item.name), [tool]);
  const next = await step(a);
  assert.ok(next.names.includes(tool));
  assert.equal((await next.call(tool)).isError, false);
  const restore = a.ctx.tools.restrict({ deny: [tool] });
  assert.equal((await next.call(tool)).isError, true);
  assert.deepEqual(calls, [[a.id, tool]]);
  restore();
});

test('standalone Host: explicit resident group, discovery, session isolation, revocation and unload', async t => {
  const { ctx, start, step, plugin, calls } = await fixture(t, { toolLoading: { groups: { knowledge: 'resident' } } });
  assert.ok(ctx.tools.get(search), 'enhancement registers toolbox_search without the original Toolbox');
  const a = await start('standalone-a');
  const b = await start('standalone-b'); // Same workspace, independent Session.
  const first = await step(a);
  const resident = ['core_read', knowledge, heavy, search].sort();
  assert.deepEqual(first.names, resident);
  const initial = first.assembly.systemUpdates(false);
  assert.doesNotMatch(JSON.stringify(initial), /schema:mcp__tencent-docs/, 'no deferred parameter schemas in the prompt');
  for (const { message, intent } of initial) a.session.append('system/message', { turn: 1, step: 1, message }, intent);
  assert.equal((await first.call(knowledge)).isError, false);
  const blocked = await first.call(read);
  assert.equal(blocked.isError, true);
  assert.match(text(blocked), /toolbox_search/);
  const listed = await first.lookup(browse);
  assert.deepEqual(listed.entries.map(item => item.name).sort(), [edit, read]);
  assert.deepEqual((await step(a)).names, resident, 'browse does not load tools');
  assert.deepEqual(calls, [[a.id, knowledge]]);

  const selected = await first.lookup({ query: 'select:sheet_read' });
  assert.deepEqual(selected.entries.map(item => item.name), [read]);
  assert.equal((await first.call(read)).isError, false, 'discovery unlocks the current step');
  const next = await step(a);
  assert.deepEqual(next.names, [...resident, read].sort());
  assert.equal(next.assembly.tools.find(tool => tool.name === read).parameters.properties.target.description, `schema:${read}`);
  const other = await step(b);
  assert.deepEqual(other.names, resident);
  assert.equal((await other.call(read)).isError, true);

  const lift = a.ctx.tools.restrict({ deny: [read] });
  assert.equal((await next.call(read)).isError, true, 'the previously declared tool has lost access');
  assert.deepEqual((await next.lookup(browse)).entries.map(item => item.name), [edit], 'old steps also respect current visibility');
  const restricted = await step(a);
  assert.deepEqual(restricted.names, resident);
  assert.deepEqual((await restricted.lookup(browse)).entries.map(item => item.name), [edit]);
  assert.equal((await restricted.call(read)).isError, true);
  assert.deepEqual(calls, [[a.id, knowledge], [a.id, read]]);
  lift();

  const restoreSearch = b.ctx.tools.restrict({ deny: [search] });
  assert.equal((await other.call(edit)).isError, false, 'revoking the search entry also releases its guard mid-step');
  const direct = await step(b);
  assert.deepEqual(direct.names, ['core_read', knowledge, heavy, read, edit].sort());
  assert.equal((await direct.call(edit)).isError, false, 'no unreachable tools when search itself is restricted');
  restoreSearch();
  assert.equal((await other.call(edit)).isError, true, 'restoring search reinstates discovery without granting access');
  await plugin.dispose();
  assert.equal(ctx.tools.get(search), undefined);
  const restored = await step(a);
  assert.deepEqual(restored.names, direct.names);
  assert.equal((await restored.call(edit)).isError, false, 'unload removes the discovery guard');
});

test('standalone Host: explicit loading policy, paging and LRU by actual use', async t => {
  const { start, step } = await fixture(t, {
    toolLoading: { mode: 'recommended', groups: { knowledge: 'resident' }, tools: { [heavy]: 'deferred' } },
    toolSearch: { maxDiscovered: 2, maxResults: 2 },
  });
  const a = await start('standalone-lru');
  const current = await step(a);
  const resident = ['core_read', knowledge, search];
  assert.deepEqual(current.names, [...resident].sort());
  const pages = [];
  for (const offset of [0, 1]) {
    const page = await current.lookup({ ...browse, max_results: 1, offset });
    assert.equal(page.entries.length, 1);
    pages.push(page.entries[0].name);
  }
  assert.deepEqual(pages.sort(), [edit, read]);
  await current.lookup({ query: 'select:sheet_read' });
  await current.lookup({ query: 'select:sheet_edit' });
  const full = await step(a);
  assert.deepEqual(full.names, [...resident, read, edit].sort());
  assert.equal((await full.call(read)).isError, false);
  await full.lookup({ query: `select:${heavy}` });
  const after = await step(a);
  assert.deepEqual(after.names, [...resident, read, heavy].sort(), 'use refreshed read; edit was evicted');
  assert.equal((await after.call(edit)).isError, true);
  assert.equal((await after.call(heavy)).isError, false);
});

test('standalone Host: all-resident leaves native declarations and execution intact', async t => {
  const { start, step } = await fixture(t, { toolLoading: { mode: 'all-resident' } });
  const direct = await step(await start('standalone-direct'));
  assert.deepEqual(direct.names, ['core_read', knowledge, heavy, read, edit].sort());
  assert.equal((await direct.call(read)).isError, false);
});

test('standalone Host: a late-loading 257-tool MCP exposes only the selected schema', async t => {
  const { start, step, register } = await fixture(t);
  const agent = await start('standalone-large');
  const prefix = 'mcp__tencent-docs__';
  // Two tools already registered at boot; the remaining definitions arrive later.
  for (let i = 3; i < 257; i++) register(`${prefix}sheet_fixture_${i}`);
  const last = `${prefix}sheet_get_cell_data_d6c20bd7763f`;
  register(last);
  const first = await step(agent);
  assert.deepEqual(first.names.filter(name => name.startsWith(prefix)), []);
  assert.match(first.assembly.tools.find(tool => tool.name === search).description, /tencent-docs/);
  assert.doesNotMatch(JSON.stringify([first.assembly.tools, first.assembly.systemUpdates(false)]), /schema:mcp__tencent-docs/);
  assert.equal((await first.lookup(browse)).total, 257);
  assert.deepEqual((await first.lookup({ query: `select:${last}` })).entries.map(item => item.name), [last]);
  assert.deepEqual((await first.lookup({ query: 'select:sheet_get_cell_data' })).entries.map(item => item.name), [last]);
  const next = await step(agent);
  assert.deepEqual(next.names.filter(name => name.startsWith(prefix)), [last]);
  assert.equal((await next.call(last)).isError, false);
});

// Keep the actual native provider separate from the legacy compatibility suite.
// Only connection metadata is loaded: all MCP clients are disabled fixtures.
const nativeManifest = process.env.DSH_TEST_NATIVE_TOOLBOX_MANIFEST;
if (nativeManifest) {
  const pkg = JSON.parse(await readFile(nativeManifest, 'utf8'));
  assert.equal(pkg.name, 'dsh-toolbox-ui');
  const { evaluatePluginCompatibility } = await import('@deepseek-ai/dsh-app-boot');
  assert.equal(evaluatePluginCompatibility(pkg), undefined, 'native Toolbox must be accepted without an exemption');
  const { default: Original } = await import(new URL(pkg.exports['.'], pathToFileURL(nativeManifest)));
  test(`installed native Toolbox ${pkg.version}: provider first, then companion and teardown`, async t => {
    const { ctx, plugin, mount, start, step } = await fixture(t);
    await plugin.dispose();
    await ctx.loader.root.update([{ id: 'docs', name: '@deepseek-ai/dsh-mcp-client', disabled: true,
      config: { serverName: 'tencent-docs', transport: 'stdio', command: 'fixture-never-executed' } }]);
    await mount(Original, { toolLoading: { mode: 'recommended' } });
    const service = ctx.get('toolboxMcp')[Symbol.for('cordis.original')];
    const runtime = service.toolSearchRuntime;
    await runtime.ready;
    const prompt = ctx.get('systemPrompt')[Symbol.for('cordis.original')];
    const originalAssembly = prompt.assemble;
    const companion = await mount(enhanced);
    await Promise.all([...ctx.registry.values()].flatMap(r => [...r.fibers].map(f => f.await())));
    assert.equal(service.toolSearchRuntime, runtime, 'preserve native discovery and its policy');
    const agent = await start('cold');
    const first = await step(agent);
    assert.ok(first.names.includes('tool_search'));
    assert.equal(first.names.includes(search), false);
    assert.equal(first.names.includes(read), false);
    assert.equal((await first.call('tool_search', { query: 'select:sheet_read' })).isError, false);
    assert.equal((await (await step(agent)).call(read)).isError, false);
    await companion.dispose();
    assert.equal(prompt.assemble, originalAssembly);
    assert.equal(service.toolSearchRuntime, runtime);
    assert.equal((await (await step(agent)).call(read)).isError, false);
  });
  for (const mode of ['recommended', 'default', 'all-resident']) {
    test(`installed native Toolbox ${pkg.version}: ${mode}, single provider and runtime handover`, async t => {
      const { ctx, mount, step, start, register, calls } = await fixture(t);
      await ctx.loader.root.update(['knowledge', 'tencent-docs'].map(serverName => ({
        id: `fixture-${serverName}`, name: '@deepseek-ai/dsh-mcp-client', disabled: true,
        config: { serverName, transport: 'stdio', command: 'fixture-never-executed' },
      })));
      for (let i = 3; i <= 257; i++) register(`mcp__tencent-docs__fixture_${i}`);
      const before = await start('existing');
      assert.ok((await step(before)).names.includes(search));
      const original = await mount(Original, mode === 'default' ? {} : { toolLoading: { mode, groups: { knowledge: 'resident' } } });
      await Promise.all([...ctx.registry.values()].flatMap(r => [...r.fibers].map(f => f.await())));
      const service = ctx.get('toolboxMcp')[Symbol.for('cordis.original')];
      await service.toolSearchRuntime.ready;
      assert.equal(service.toolSearchRuntime.toolName, 'tool_search');
      assert.equal(ctx.tools.get(search), undefined);
      const a = await start('native-a');
      const docs = s => s.names.filter(name => name.startsWith('mcp__tencent-docs__'));
      const first = await step(a);
      assert.ok(first.names.includes(knowledge));
      if (mode !== 'recommended') {
        assert.equal(docs(first).length, 257);
        assert.equal((await first.call(read)).isError, false);
        assert.equal(first.names.includes('tool_search'), false, 'do not advertise a search with no deferred tools');
        assert.doesNotMatch(JSON.stringify(first.assembly.systemUpdates(false)), /use tool_search/i);
      } else {
        assert.equal(docs(first).length, 0, 'deferred tools must not leak into the native prompt');
        assert.deepEqual(first.names.filter(name => name.endsWith('tool_search') || name === search), ['tool_search']);
        assert.equal((await first.call(read)).isError, true);
        const result = await first.call('tool_search', { query: 'select:sheet_read' });
        assert.equal(result.isError, false, text(result));
        assert.match(text(result), /sheet_read/);
        const next = await step(a);
        assert.deepEqual(docs(next), [read]);
        assert.equal((await next.call(read)).isError, false);
        assert.deepEqual(calls, [[a.id, read]]);
        assert.equal(docs(await step(await start('native-b'))).length, 0);
        const live = await step(before);
        assert.equal(docs(live).length, 0, 'hot activation must not disclose the entire catalog to earlier sessions');
        assert.deepEqual(live.names.filter(name => name.endsWith('tool_search') || name === search), ['tool_search']);
        assert.equal((await live.call(edit)).isError, true, 'discovery still required in the pre-existing session');
        const found = await live.call('tool_search', { query: 'select:sheet_edit' });
        assert.equal(found.isError, false, text(found));
        const active = await step(before);
        assert.deepEqual(docs(active), [edit]);
        assert.equal((await active.call(edit)).isError, false);
        const revoke = before.ctx.tools.restrict({ deny: [edit] });
        assert.equal((await active.call(edit)).isError, true);
        assert.equal(docs(await step(before)).length, 0, 'upstream discovery cannot override a restriction');
        revoke();
      }
      await original.dispose();
      await new Promise(resolve => setImmediate(resolve));
      for (const agent of [a, before]) {
        const back = await step(agent);
        assert.deepEqual(back.names.filter(name => name.endsWith('tool_search') || name === search), [search]);
        assert.equal(docs(back).length, 0);
        await back.lookup({ query: 'select:sheet_edit' });
        const selected = await step(agent);
        assert.deepEqual(docs(selected), [edit]);
        assert.equal((await selected.call(edit)).isError, false);
      }
    });
  }
}
