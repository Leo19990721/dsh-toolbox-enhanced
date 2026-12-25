import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const root = new URL('../', import.meta.url);
const load = name => import(new URL('../src/' + name, import.meta.url));

test('literal search never loads rc.5-only modules or hooks other hosts', async () => {
  const { installLiteralSearch } = await load('session-literal.js');
  for (const version of ['0.3.0-rc.4', '0.3.0-rc.6', '0.3.0', undefined]) {
    const loaded = [];
    await installLiteralSearch({
      effect: setup => setup(),
      loader: { import(name) { loaded.push(name); return { getDshRuntimeVersion: () => version }; } },
      on: () => assert.fail('unexpected hook'),
    });
    assert.deepEqual(loaded, ['@deepseek-ai/dsh-app-boot']);
  }
});

test('companion ships no copied toolbox backend or UI bundle', async () => {
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
  assert.equal(pkg.name, '@local/dsh-toolbox-enhanced');
  assert.ok(!pkg.files.includes('lib'));
  assert.equal(pkg.exports['./client'], './client.js');
});

test('timeout-bearing edits fail before any write and preserve raw expressions and connection values', async () => {
  const { installStartupTimeout } = await load('startup-timeout.js');
  const raw = { serverName: 'example', transport: 'stdio', command: 'node', args: ['synthetic'], env: { DEMO: { __jsExpr: 'process.env.DEMO' } }, startupTimeoutMs: 60000 };
  const entry = { options: { name: '@deepseek-ai/dsh-mcp-client', config: raw } };
  const before = structuredClone(raw);
  let writes = 0;
  const service = { update: async () => { writes++; } };
  const ctx = { loader: { entries: () => [entry] }, configEditor: { entries: () => [entry], edit: async (_entry, change) => { writes++; Object.assign(raw, change(raw)); } } };
  const dispose = installStartupTimeout(service, ctx);
  try {
    await assert.rejects(service.update({ name: 'example', transport: 'stdio', command: 'changed', env: { DEMO: '__DSH_MCP_REDACTED__' } }), error => error.code === 'TOOLBOX_STARTUP_TIMEOUT_EDIT_UNSUPPORTED' && /原生配置编辑/.test(error.message));
    assert.equal(writes, 0, 'neither upstream persistence nor native override writing runs');
    assert.deepEqual(raw, before, 'raw expression objects never pass through String(raw)');
  } finally { dispose(); }
});

test('a new explicit startup timeout is rejected even without a matching loader row', async () => {
  const { installStartupTimeout } = await load('startup-timeout.js');
  let writes = 0;
  const service = { update: async () => { writes++; } };
  const dispose = installStartupTimeout(service, { loader: { entries: () => [] } });
  try {
    await assert.rejects(service.update({ name: 'new', startupTimeoutMs: 45000 }), { code: 'TOOLBOX_STARTUP_TIMEOUT_EDIT_UNSUPPORTED' });
    assert.equal(writes, 0);
  } finally { dispose(); }
});

const reactRequire = createRequire(process.env.DSH_TEST_REACT_ANCHOR || import.meta.url);
const React = reactRequire('react');
const h = React.createElement;
function tabTree(ref) {
  const ability = h('div', { className: 'dsh-mcp-seg' }, h('button', { 'aria-selected': true }, 'MCP'));
  const head = h('div', { className: 'dsh-mcp-head' }, h('div', { className: 'dsh-mcp-title' }, '扩展中心'), ability, h('div', { className: 'dsh-mcp-head-actions' }, h('button', {}, '添加'), h(function EntryMenu() {}, {})), h('button', {}, '关闭'));
  return h('div', { className: 'dsh-mcp-panel-overlay' }, h('div', { ref, className: 'dsh-mcp-panel', role: 'dialog' }, h('div', { className: 'dsh-mcp-wrap' }, head, h('div', { id: 'live-content' }, 'original body'))));
}
function find(node, predicate) { if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean); if (!node || typeof node !== 'object') return; return predicate(node) ? node : find(node.props?.children, predicate); }
test('native shell retains original controls, content and window geometry without copying components', async () => {
  const { enhancePanel } = await load('client-shell.js');
  const original = tabTree(), body = find(original, n => n.props.id === 'live-content');
  const enhanced = enhancePanel(original, React, () => {}, key => key);
  assert.ok(find(enhanced, n => n.props.className === 'dsh-mcp-native-columns'));
  assert.equal(find(enhanced, n => n.props.id === 'live-content'), body);
  assert.equal(find(enhanced, n => n.props.className === 'dsh-mcp-panel').props.role, 'dialog');
  assert.equal(find(enhanced, n => n.type === 'h2').props.children, 'sidebarLabel');
  assert.equal(find(enhanced, n => n.type?.name === 'EntryMenu'), undefined);
});
test('dialog forwards the upstream panel ref without invoking React warning getters', async t => {
  const { enhancePanel } = await load('client-shell.js');
  const warn = t.mock.method(console, 'error', () => {});
  const upstream = React.createRef(), focus = React.createRef();
  const panel = enhancePanel(tabTree(upstream), React, () => {}, key => key, focus);
  const dialog = find(panel, n => n.props.role === 'dialog');
  const attach = Object.getOwnPropertyDescriptor(dialog.props, 'ref')?.value ?? dialog.ref;
  const node = {};
  attach(node);
  assert.equal(upstream.current, node);
  assert.equal(focus.current, node);
  attach(null);
  assert.equal(upstream.current, null);
  assert.equal(focus.current, null);
  assert.equal(warn.mock.callCount(), 0);
});
test('a recognised overlay with an unfamiliar panel structure remains untouched', async () => {
  const { enhancePanel } = await load('client-shell.js');
  const node = h('div', { className: 'dsh-mcp-panel-overlay' },
    h('div', { className: 'dsh-mcp-panel' }, h('div', { className: 'dsh-mcp-wrap' }, 'new upstream layout')));
  assert.equal(enhancePanel(node, React, () => {}, key => key), node);
});
test('original update checker detects a newer community release and caches only the original package', async () => {
  const require = createRequire(import.meta.url);
  const manifest = process.env.DSH_TEST_TOOLBOX_MANIFEST || require.resolve('dsh-toolbox-ui/package.json');
  const base = pathToFileURL(manifest);
  const { checkForUpdate } = await import(new URL('./lib/update-hint.js', base));
  const { version } = JSON.parse(await readFile(base, 'utf8'));
  const latest = `${Number(version.split('.')[0]) + 1}.0.0`;
  const before = globalThis.fetch, calls = [];
  globalThis.fetch = async url => { calls.push(url); return { ok: true, json: async () => ({ version: latest }) }; };
  try {
    const result = await checkForUpdate(Date.now(), true);
    assert.equal(result.current, version); assert.equal(result.latest, latest); assert.equal(result.updateAvailable, true);
    assert.equal(calls[0], 'https://registry.npmjs.org/dsh-toolbox-ui/latest');
    assert.deepEqual(await checkForUpdate(), result); assert.equal(calls.length, 1);
  } finally { globalThis.fetch = before; }
});

test('ordinary edits retain original arguments and result; timeout export and unload remain reversible', async () => {
  const { installStartupTimeout } = await load('startup-timeout.js');
  const entry = { options: { name: '@deepseek-ai/dsh-mcp-client', id: 'custom-not-assumed', config: { serverName: 'example', startupTimeoutMs: 60000 } } };
  const calls = [], result = { persisted: 'applied', live: 'skipped', liveReason: 'synthetic' };
  const service = { update: async function(...args) { calls.push({ owner: this, args }); return result; }, exportGlobalJson: async () => ({ count: 1, json: JSON.stringify({ mcpServers: { example: { command: 'node' } } }) }), updateHint: async () => 'original update' };
  const original = Object.getOwnPropertyDescriptors(service);
  const dispose = installStartupTimeout(service, { loader: { entries: () => [entry] } });
  assert.equal(service.updateHint, original.updateHint.value);
  const spec = { name: 'ordinary', transport: 'stdio', command: 'node' }, signal = new AbortController().signal;
  assert.equal(await service.update(spec, signal), result, 'do not fabricate success');
  assert.equal(calls[0].owner, service);
  assert.deepEqual(calls[0].args, [spec, signal]);
  const exported = await service.exportGlobalJson();
  assert.equal(exported.count, 1);
  assert.deepEqual(JSON.parse(exported.json).mcpServers.example, { command: 'node', startupTimeoutMs: 60000 });
  dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptors(service), original);
});

test('the timeout adapter leaves unavailable upstream methods alone', async () => {
  const { installStartupTimeout } = await load('startup-timeout.js');
  const service = { update: null, updateHint: async () => 'original update' };
  const before = Object.getOwnPropertyDescriptors(service);
  const dispose = installStartupTimeout(service, {});
  assert.deepEqual(Object.getOwnPropertyDescriptors(service), before);
  dispose();
  assert.deepEqual(Object.getOwnPropertyDescriptors(service), before);
});

test('local safety policy restricts both Playwright browsers identically and enforces leo-env and knowledge controls', async () => {
  const { sourceAllowlists, toolDenial, needsSideEffectApproval, sideEffectApprovalReason } = await import(new URL('lib/local-policy.js', root));
  assert.ok(Array.isArray(sourceAllowlists['leo-env']) && sourceAllowlists['leo-env'].length === 10);
  assert.deepEqual(sourceAllowlists.knowledge, ['knowledge_search', 'knowledge_read', 'knowledge_related', 'knowledge_status']);
  for (const browserTool of ['mcp__playwright__browser_snapshot', 'mcp__playwright-chrome__browser_snapshot']) {
    assert.ok(toolDenial(browserTool, 'read-only'), `${browserTool} denied in read-only`);
    assert.ok(toolDenial(browserTool, 'unknown-mode'), `${browserTool} fails closed on unknown mode`);
    assert.equal(toolDenial(browserTool, 'workspace-write'), undefined, `${browserTool} not denied in workspace-write`);
    assert.equal(needsSideEffectApproval(browserTool, {}, 'workspace-write'), true, `${browserTool} asks in workspace-write`);
    assert.ok(sideEffectApprovalReason(browserTool, {}, 'workspace-write'));
    assert.equal(toolDenial(browserTool, 'danger-full-access'), undefined);
    assert.equal(needsSideEffectApproval(browserTool, {}, 'danger-full-access'), false);
    assert.equal(sideEffectApprovalReason(browserTool, {}, 'danger-full-access'), undefined);
  }
  // leo-env: allowlist + privileged denied outside full-access + approval on mutating actions
  assert.equal(toolDenial('mcp__leo-env__port_audit', 'read-only'), undefined);
  assert.equal(needsSideEffectApproval('mcp__leo-env__port_audit', {}, 'danger-full-access'), false);
  assert.ok(toolDenial('mcp__leo-env__pm2_control', 'read-only'));
  assert.ok(toolDenial('mcp__leo-env__pm2_control', 'workspace-write'));
  assert.ok(toolDenial('mcp__leo-env__url_ssh', 'workspace-write'));
  assert.equal(toolDenial('mcp__leo-env__pm2_control', 'danger-full-access'), undefined);
  assert.equal(needsSideEffectApproval('mcp__leo-env__pm2_control', { action: 'restart' }, 'danger-full-access'), true);
  assert.ok(sideEffectApprovalReason('mcp__leo-env__pm2_control', { action: 'restart' }, 'danger-full-access'));
  assert.equal(needsSideEffectApproval('mcp__leo-env__pm2_control', { action: 'list' }, 'danger-full-access'), false);
  assert.equal(needsSideEffectApproval('mcp__leo-env__pm2_control', { action: 'jlist' }, 'danger-full-access'), false);
  assert.ok(toolDenial('mcp__leo-env__unlisted_tool', 'danger-full-access'));
  // knowledge: 4 read-only tools allowed, unlisted tools denied fail-closed
  assert.equal(toolDenial('mcp__knowledge__knowledge_search', 'read-only'), undefined);
  assert.equal(toolDenial('mcp__knowledge__knowledge_status', 'workspace-write'), undefined);
  assert.ok(toolDenial('mcp__knowledge__future_tool', 'workspace-write'));
  assert.ok(toolDenial('mcp__knowledge__future_tool', 'danger-full-access'));
  // unrelated MCP servers remain untouched
  assert.equal(toolDenial('mcp__custom__anything', 'read-only'), undefined);
  assert.equal(needsSideEffectApproval('mcp__custom__anything', {}, 'workspace-write'), false);
});

test('mcp-roundtrip rejects whole-container !!js expressions and non-round-trippable values while accepting safe env templates', async () => {
  const {
    UNSAFE_ROUNDTRIP_CODE,
    assertRoundTrippableExpression,
    inspectManagedPatchEntries,
    prepareIncomingImport,
    validateStartupTimeoutMs,
  } = await load('mcp-roundtrip.js');
  assert.deepEqual(assertRoundTrippableExpression('(process.env.DEMO ?? "")', 'demo', 'env.DEMO'), {
    template: '${DEMO}',
    canonical: '!!js (process.env.DEMO ?? "")',
  });
  assert.deepEqual(assertRoundTrippableExpression('"Bearer " + (process.env.TOKEN ?? "dev")', 'demo', 'headers.Auth'), {
    template: 'Bearer ${TOKEN:-dev}',
    canonical: '!!js "Bearer " + (process.env.TOKEN ?? "dev")',
  });
  assert.throws(() => assertRoundTrippableExpression('dshHomePath("a")', 'demo', 'cwd'), { code: UNSAFE_ROUNDTRIP_CODE });
  assert.throws(() => assertRoundTrippableExpression('"plain-only"', 'demo', 'env.X'), { code: UNSAFE_ROUNDTRIP_CODE });
  assert.throws(() => assertRoundTrippableExpression('(process.env.X ?? "a}b")', 'demo', 'env.X'), { code: UNSAFE_ROUNDTRIP_CODE });
  assert.throws(() => assertRoundTrippableExpression('"${FAKE}" + (process.env.X ?? "")', 'demo', 'env.X'), { code: UNSAFE_ROUNDTRIP_CODE });
  assert.throws(() => assertRoundTrippableExpression('" " + (process.env.X ?? "")', 'demo', 'command', { trimSensitive: true }), { code: UNSAFE_ROUNDTRIP_CODE });

  const envContainerPatch = `- insert:\n    - id: mcp-bad-env\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: bad-env\n        transport: stdio\n        command: node\n        env: !!js "{ FOO: process.env.FOO }"\n`;
  assert.throws(() => inspectManagedPatchEntries(envContainerPatch), { code: UNSAFE_ROUNDTRIP_CODE });

  const argsContainerPatch = `- insert:\n    - id: mcp-bad-args\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: bad-args\n        transport: stdio\n        command: node\n        args: !!js "['--port', '3000']"\n`;
  assert.throws(() => inspectManagedPatchEntries(argsContainerPatch), { code: UNSAFE_ROUNDTRIP_CODE });

  assert.throws(() => prepareIncomingImport({ mcpServers: { bad: { command: 'node', env: '!!js { A: "1" }' } } }), { code: UNSAFE_ROUNDTRIP_CODE });
  assert.throws(() => prepareIncomingImport({ mcpServers: { bad: { command: 'node', args: '!!js ["--a"]' } } }), { code: UNSAFE_ROUNDTRIP_CODE });
  assert.throws(() => prepareIncomingImport({ mcpServers: { bad: { command: 'node', startupTimeoutMs: '!!js 60000' } } }), { code: UNSAFE_ROUNDTRIP_CODE });
  assert.throws(() => validateStartupTimeoutMs(0, 'bad'), /startupTimeoutMs/);
  assert.throws(() => validateStartupTimeoutMs('60000', 'bad'), /startupTimeoutMs/);
  assert.equal(validateStartupTimeoutMs(60000, 'good'), 60000);

  const ok = prepareIncomingImport({ mcpServers: { good: { command: 'node', startupTimeoutMs: 60000 } } });
  assert.equal(ok.hasAnyTimeout, true);
  assert.equal(ok.timeoutsByName.get('good'), 60000);
  assert.equal(Object.hasOwn(ok.sanitized.mcpServers.good, 'startupTimeoutMs'), false);
});

test('exportGlobalJson loader fallback rejects whole-container __jsExpr and previewImport rejects unsafe expressions', async () => {
  const { installStartupTimeout } = await load('startup-timeout.js');
  const { UNSAFE_ROUNDTRIP_CODE } = await load('mcp-roundtrip.js');
  const badEntry = {
    options: {
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'expr-env', transport: 'stdio', command: 'node', env: { __jsExpr: '{ A: "1" }' } },
    },
  };
  let previewCalls = 0;
  const service = {
    exportGlobalJson: async () => ({ count: 1, json: JSON.stringify({ mcpServers: { 'expr-env': { command: 'node', env: { 0: '!' } } } }) }),
    previewImport: async payload => { previewCalls += 1; return payload; },
  };
  const dispose = installStartupTimeout(service, { loader: { entries: () => [badEntry] } });
  try {
    await assert.rejects(service.exportGlobalJson(), { code: UNSAFE_ROUNDTRIP_CODE });
    await assert.rejects(service.previewImport({ json: { mcpServers: { x: { command: 'node', args: '!!js ["--a"]' } } } }), { code: UNSAFE_ROUNDTRIP_CODE });
    assert.equal(previewCalls, 0);
  } finally { dispose(); }
});

test('batch preflight parses the patch once and still protects a late timeout match', async t => {
  const { installStartupTimeout } = await load('startup-timeout.js');
  const { loadYaml } = await load('mcp-roundtrip.js');
  const work = await mkdtemp(join(tmpdir(), 'dsh-toolbox-batch-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const patch = join(work, 'cordis.patch.yml');
  const before = `- insert:\n    - name: '@deepseek-ai/dsh-mcp-client'\n      config: { serverName: slow, startupTimeoutMs: 60000 }\n`;
  await writeFile(patch, before);
  const service = { importJson: t.mock.fn(payload => payload) };
  const upstream = service.importJson;
  const include = { options: { id: 'include', name: 'cordis:include', config: { path: join(work, 'base.yml') } } };
  t.after(installStartupTimeout(service, { loader: { entries: () => [include] } }));
  const parse = t.mock.method(loadYaml(), 'parseDocument');
  const mcpServers = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`srv${i}`, { command: 'fake' }]));
  const ordinary = { json: { mcpServers } };
  assert.equal(await service.importJson(ordinary), ordinary);
  assert.equal(parse.mock.callCount(), 1);
  await assert.rejects(service.importJson({ json: { mcpServers: { ...mcpServers, slow: { command: 'fake' } } } }),
    { code: 'TOOLBOX_ATOMIC_WRITE_UNAVAILABLE' });
  assert.equal(parse.mock.callCount(), 2);
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(await readFile(patch, 'utf8'), before);
});

test('missing patchPath, missing atomic write, missing composition API, and failed reconcile all reject without modifying original files', async () => {
  const { installStartupTimeout } = await load('startup-timeout.js');
  const {
    ATOMIC_WRITE_UNAVAILABLE_CODE,
    COMPOSITION_API_UNAVAILABLE_CODE,
    STARTUP_TIMEOUT_WRITE_CODE,
  } = await load('mcp-roundtrip.js');
  const work = await mkdtemp(join(tmpdir(), 'dsh-toolbox-failclosed-'));
  const patch = join(work, 'cordis.patch.yml');
  const originalPatch = `- insert:\n    - id: mcp-existing\n      name: '@deepseek-ai/dsh-mcp-client'\n      disabled: true\n      config:\n        serverName: existing\n        transport: stdio\n        command: node\n`;
  try {
    await writeFile(patch, originalPatch, 'utf8');

    // 1. Missing patchPath: reject startupTimeoutMs importJson & add instead of falling back to upstream.
    let upstreamCalls = 0;
    const noPatchService = {
      importJson: async () => { upstreamCalls += 1; return { persisted: 'applied' }; },
      add: async () => { upstreamCalls += 1; return { persisted: 'applied' }; },
    };
    const disposeNoPatch = installStartupTimeout(noPatchService, { loader: { entries: () => [] } });
    try {
      await assert.rejects(
        noPatchService.importJson({ json: { mcpServers: { slow: { command: 'node', startupTimeoutMs: 60000 } } } }),
        { code: STARTUP_TIMEOUT_WRITE_CODE },
      );
      await assert.rejects(
        noPatchService.add({ name: 'slow', transport: 'stdio', command: 'node', startupTimeoutMs: 60000 }),
        { code: STARTUP_TIMEOUT_WRITE_CODE },
      );
      assert.equal(upstreamCalls, 0);
    } finally { disposeNoPatch(); }

    const includeEntry = { options: { id: 'include', name: 'cordis:include', config: { path: join(work, 'base.yml') } } };

    // 2. Missing @deepseek-ai/dsh-atomic-write: reject before writing, never degrade to raw writeFile.
    const noAtomicService = {
      previewImport: async () => ({ added: ['slow'], updated: [], removed: [], conflicts: [], warnings: [] }),
      importJson: async () => { upstreamCalls += 1; },
      add: async () => { upstreamCalls += 1; },
    };
    const noAtomicCtx = {
      loader: { entries: () => [includeEntry], import: async () => { throw new Error('module unavailable'); } },
      get: () => undefined,
    };
    const disposeNoAtomic = installStartupTimeout(noAtomicService, noAtomicCtx);
    try {
      await assert.rejects(
        noAtomicService.importJson({ json: { mcpServers: { slow: { command: 'node', startupTimeoutMs: 60000 } } } }),
        { code: ATOMIC_WRITE_UNAVAILABLE_CODE },
      );
      await assert.rejects(
        noAtomicService.add({ name: 'slow', transport: 'stdio', command: 'node', startupTimeoutMs: 60000 }),
        { code: ATOMIC_WRITE_UNAVAILABLE_CODE },
      );
      assert.equal(await readFile(patch, 'utf8'), originalPatch, 'missing atomic write leaves patch untouched');
    } finally { disposeNoAtomic(); }

    // 3. profileContext present but @deepseek-ai/dsh-app-boot missing: reject before writing.
    let atomicWrites = 0;
    const mockAtomic = {
      withFileLock: async (_path, fn) => fn(),
      writeFileAtomic: async (target, content) => { atomicWrites += 1; await writeFile(target, content, 'utf8'); },
    };
    const noBootCtx = {
      loader: {
        entries: () => [includeEntry],
        import: async id => (id === '@deepseek-ai/dsh-atomic-write' ? mockAtomic : null),
      },
      get: key => (key === 'profileContext' ? { name: 'fixture' } : key === 'loader' ? noBootCtx.loader : undefined),
    };
    const noBootService = {
      previewImport: async () => ({ added: ['slow'], updated: [], removed: [], conflicts: [], warnings: [] }),
      importJson: async () => {},
      add: async () => {},
    };
    const disposeNoBoot = installStartupTimeout(noBootService, noBootCtx);
    try {
      await assert.rejects(
        noBootService.importJson({ json: { mcpServers: { slow: { command: 'node', startupTimeoutMs: 60000 } } } }),
        { code: COMPOSITION_API_UNAVAILABLE_CODE },
      );
      assert.equal(atomicWrites, 0, 'missing composition API rejects before any disk write');
      assert.equal(await readFile(patch, 'utf8'), originalPatch);
    } finally { disposeNoBoot(); }

    // 4. Reconcile failure after write: rolls back atomically so original bytes are preserved.
    let reconcileCalls = 0;
    const failingBoot = {
      composeEntries: () => [],
      readProfilePatches: () => [],
      reconcileProfilePatches: async () => {
        reconcileCalls += 1;
        if (reconcileCalls === 1) throw new Error('synthetic reconcile failure');
        return [];
      },
    };
    const rollbackCtx = {
      loader: {
        entries: () => [includeEntry],
        import: async id => (id === '@deepseek-ai/dsh-atomic-write' ? mockAtomic : id === '@deepseek-ai/dsh-app-boot' ? failingBoot : null),
      },
      get: key => (key === 'profileContext' ? { name: 'fixture' } : key === 'loader' ? rollbackCtx.loader : undefined),
    };
    const rollbackService = {
      previewImport: async () => ({ added: ['slow'], updated: [], removed: [], conflicts: [], warnings: [] }),
      importJson: async () => {},
    };
    const disposeRollback = installStartupTimeout(rollbackService, rollbackCtx);
    try {
      await assert.rejects(
        rollbackService.importJson({ json: { mcpServers: { slow: { command: 'node', startupTimeoutMs: 60000 } } } }),
        /synthetic reconcile failure/,
      );
      assert.equal(await readFile(patch, 'utf8'), originalPatch, 'failed reconcile rolls back patch bytes exactly');
    } finally { disposeRollback(); }

    // 5. Unregistered workspace is rejected before reading any file in that directory.
    const unregisteredWs = join(work, 'unregistered');
    await mkdir(join(unregisteredWs, '.dsh'), { recursive: true });
    const unregConfig = JSON.stringify({ mcpServers: { secret: { command: 'node', env: '!!js { A: "1" }', startupTimeoutMs: 60000 } } });
    await writeFile(join(unregisteredWs, '.dsh', 'mcp.json'), unregConfig, 'utf8');
    let wsUpstreamCalls = 0;
    const wsService = {
      exportWorkspaceJson: async () => { wsUpstreamCalls += 1; return { json: '{}' }; },
      importWorkspaceJson: async () => { wsUpstreamCalls += 1; return {}; },
    };
    const wsCtx = {
      loader: { entries: () => [] },
      get: key => (key === 'workspaceRegistry' ? { list: () => [] } : undefined),
    };
    const disposeWs = installStartupTimeout(wsService, wsCtx);
    try {
      await assert.rejects(wsService.exportWorkspaceJson({ wsPath: unregisteredWs }), /不在已注册的工作区列表/);
      await assert.rejects(
        wsService.importWorkspaceJson({ wsPath: unregisteredWs, json: { mcpServers: { ok: { command: 'node' } } } }),
        /不在已注册的工作区列表/,
      );
      assert.equal(wsUpstreamCalls, 0);
      assert.equal(await readFile(join(unregisteredWs, '.dsh', 'mcp.json'), 'utf8'), unregConfig);
    } finally { disposeWs(); }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('slot decoration restores original registrations exactly and keeps upstream update RPC', async () => {
  const { installClient } = await load('client-shell.js');
  const registrations = [], effects = [], listeners = new Map();
  function Footer() {} function Overlay() {}
  const footer = { options: { id: 'mcp-manager' }, component: Footer }, overlay = { options: { id: 'mcp-fab' }, component: Overlay };
  const entries = { 'sidebar.footer.action': [footer], 'shell.overlay': [overlay] };
  const originalSelect = () => 'forwarded';
  const ctx = { slots: { entries: key => entries[key] || [], inject: (_key, run) => run(), subscribe: (key, fn) => { listeners.set(key, fn); return () => listeners.delete(key); }, register: (options, component) => { registrations.push({ options, component }); return () => {}; } }, layout: { selectPanel: originalSelect }, effect: fn => { const dispose = fn(); effects.push(dispose); return dispose; } };
  const dispose = installClient(ctx, React, '', key => key);
  assert.notEqual(footer.component, Footer); assert.notEqual(overlay.component, Overlay);
  assert.equal(registrations.find(row => row.options.name === 'sidebar.panellist')?.options.label(), 'sidebarLabel');
  dispose();
  assert.equal(footer.component, Footer); assert.equal(overlay.component, Overlay); assert.equal(ctx.layout.selectPanel, originalSelect); assert.equal(listeners.size, 0);
});

test('installToolSearchCompat steps aside on legacy hosts and when upstream already supports 0.3.0+', async () => {
  const { installToolSearchCompat } = await load('tool-search-compat.js');
  // 1. Legacy host (tools.schemas present): no-op.
  let disposedLegacy = 0;
  const legacyRuntime = { status: () => ({ generationAssumed: true }), dispose: () => { disposedLegacy += 1; } };
  const legacyService = { toolSearchRuntime: legacyRuntime };
  const legacyScope = { get: key => (key === 'tools' ? { getAll: () => [], schemas: () => [] } : undefined) };
  const undoLegacy = await installToolSearchCompat(legacyService, legacyScope);
  assert.equal(legacyService.toolSearchRuntime, legacyRuntime);
  assert.equal(disposedLegacy, 0);
  await undoLegacy();

  // 2. Upstream already native modern (generationAssumed: false): no-op.
  let disposedNative = 0;
  const nativeRuntime = { status: () => ({ generation: 'modern', generationAssumed: false }), dispose: () => { disposedNative += 1; } };
  const nativeService = { toolSearchRuntime: nativeRuntime };
  const nativeScope = { get: key => (key === 'tools' ? { getAll: () => [] } : undefined) };
  const undoNative = await installToolSearchCompat(nativeService, nativeScope);
  assert.equal(nativeService.toolSearchRuntime, nativeRuntime);
  assert.equal(disposedNative, 0);
  await undoNative();
});

test('normalizeAddedSectionOrders pins deterministic dynamic orders and withdraws stale sections across hot turns and cold restarts', async () => {
  const { normalizeAddedSectionOrders } = await load('tool-search-compat.js');
  const base = [
    { name: 'base', order: 10, text: 'core' },
    { name: 'tool-search:guidance', order: 140, text: 'guidance', interpolate: false },
  ];
  const admitted = new WeakMap();

  // Live placeholders (even empty) already express every withdrawal.
  let replays = 0;
  const session = { deriveMessages() { replays++; return []; } };
  const complete = [...base, { name: 'tool-search:catalog', text: 'catalog' }, { name: 'tool-search:capabilities', text: '' }];
  for (let i = 0; i < 32; i++) normalizeAddedSectionOrders(base, complete, 'tool-search:guidance', session, admitted);
  assert.equal(replays, 0);

  // Turn 1 with nothingToSearch: no dynamic sections added, no spurious empty withdrawals.
  const emptySession = {};
  const t1None = normalizeAddedSectionOrders(base, [{ ...base[0] }, { ...base[1], text: '' }], 'tool-search:guidance', emptySession, admitted);
  assert.deepEqual(t1None.map(s => s.name), ['base', 'tool-search:guidance']);

  // Turn 1 with only catalog (no capabilities): catalog still gets fixed order 142 (not 141).
  const hotSession = {};
  const onlyCatalog = normalizeAddedSectionOrders(
    base,
    [...base, { name: 'tool-search:catalog', text: '## Deferred\n- snap', interpolate: false }],
    'tool-search:guidance',
    hotSession,
    admitted,
  );
  assert.equal(onlyCatalog.find(s => s.name === 'tool-search:catalog')?.order, 142);

  // Turn 2 adds capabilities alongside catalog: capabilities gets 141, catalog stays 142 (no order churn).
  const both = normalizeAddedSectionOrders(
    base,
    [
      ...base,
      { name: 'tool-search:capabilities', text: 'cap cue', interpolate: false },
      { name: 'tool-search:catalog', text: '## Deferred\n- snap', interpolate: false },
    ],
    'tool-search:guidance',
    hotSession,
    admitted,
  );
  assert.equal(both.find(s => s.name === 'tool-search:capabilities')?.order, 141);
  assert.equal(both.find(s => s.name === 'tool-search:catalog')?.order, 142);

  // Turn 3 (nothingToSearch omits both): emits explicit empty withdrawals with the same orders.
  const withdrawn = normalizeAddedSectionOrders(
    base,
    [{ ...base[0] }, { ...base[1], text: '' }],
    'tool-search:guidance',
    hotSession,
    admitted,
  );
  assert.deepEqual(
    withdrawn.filter(s => s.name.startsWith('tool-search:c')).map(s => ({ name: s.name, order: s.order, text: s.text })),
    [
      { name: 'tool-search:capabilities', order: 141, text: '' },
      { name: 'tool-search:catalog', order: 142, text: '' },
    ],
  );

  // Turn 4 (still nothingToSearch): no repeated empty withdrawals.
  const quiet = normalizeAddedSectionOrders(
    base,
    [{ ...base[0] }, { ...base[1], text: '' }],
    'tool-search:guidance',
    hotSession,
    admitted,
  );
  assert.deepEqual(quiet.map(s => s.name), ['base', 'tool-search:guidance']);

  // Cold restart: fresh WeakMap, session.deriveMessages() shows previously committed catalog.
  const coldMessages = [{
    role: 'system',
    content: [{ type: 'text', text: '## Deferred\n- snap' }],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'tool-search:catalog', order: 142, state: 'active', contentIndex: 0 }],
    },
  }];
  const coldSession = { deriveMessages: () => coldMessages };
  const coldWithdrawn = normalizeAddedSectionOrders(
    base,
    [{ ...base[0] }, { ...base[1], text: '' }],
    'tool-search:guidance',
    coldSession,
    new WeakMap(),
  );
  assert.deepEqual(
    coldWithdrawn.filter(s => s.name === 'tool-search:catalog').map(s => ({ name: s.name, order: s.order, text: s.text })),
    [{ name: 'tool-search:catalog', order: 142, text: '' }],
  );

  // Once withdrawn in session log, cold check stops emitting.
  coldMessages.push({
    role: 'system',
    content: [{ type: 'text', text: '' }],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'tool-search:catalog', order: 142, state: 'active', contentIndex: 0 }],
    },
  });
  const coldSettled = normalizeAddedSectionOrders(
    base,
    [{ ...base[0] }, { ...base[1], text: '' }],
    'tool-search:guidance',
    coldSession,
    new WeakMap(),
  );
  assert.equal(coldSettled.some(s => s.name === 'tool-search:catalog'), false);
});
