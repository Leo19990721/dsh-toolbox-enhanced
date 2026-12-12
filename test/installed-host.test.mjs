import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { compileFunction } from 'node:vm';

const require = createRequire(import.meta.url);
const resolve = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const pinnedManifest = require.resolve('dsh-toolbox-ui/package.json');
const upstreamManifest = process.env.DSH_TEST_TOOLBOX_MANIFEST || pinnedManifest;
const upstream = JSON.parse(await readFile(upstreamManifest, 'utf8'));
const upstreamRoot = pathToFileURL(upstreamManifest);
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

assert.equal(upstream.name, 'dsh-toolbox-ui');

test('installed DSH imposes no version gate for the enhancement and keeps the upstream gate', async () => {
  const { evaluatePluginCompatibility, getDshRuntimeVersion } = await import('@deepseek-ai/dsh-app-boot');
  const installed = JSON.parse(await readFile(join(process.env.DSH_INSTALL_DIR, 'package.json'), 'utf8'));
  assert.equal(getDshRuntimeVersion(), installed.version);
  assert.equal(evaluatePluginCompatibility(manifest), undefined, `installed DSH ${installed.version}`);
  assert.equal(evaluatePluginCompatibility(upstream), undefined, `upstream ${upstream.version} on DSH ${installed.version}`);
  for (const version of [
    '0.2.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.2', '0.2.9-rc.1', '0.2.9',
    '0.3.0-0', '0.3.0-rc.1', '0.3.0', '0.4.0-beta.1', '1.0.0', '2.0.0-rc.1',
  ]) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version);
  }
  const pinned = JSON.parse(await readFile(pinnedManifest, 'utf8'));
  const upstreamIssue = evaluatePluginCompatibility(pinned, {}, '0.3.0');
  assert.deepEqual(upstreamIssue?.requirements, { 'engines.dsh': pinned.engines.dsh });
  assert.equal(upstreamIssue?.exempted, false, `upstream ${pinned.version} retains its own requirement`);
});

test(`installed Host runs original toolbox ${upstream.version} and the companion on an isolated fixture`, { timeout: 15_000 }, async () => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { Loader } = await import('@deepseek-ai/cordis-plugin-loader');
  const { default: Tools } = await import('@deepseek-ai/dsh-tools');
  const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt');
  const { default: SessionProjection } = await import('@deepseek-ai/dsh-session-projection');
  const { default: SandboxPolicy } = await import('@deepseek-ai/dsh-sandbox-policy');
  const { createScope, scopeTarget } = await import('@deepseek-ai/dsh-scope');
  const { default: Original } = await import(new URL(upstream.exports['.'], upstreamRoot));
  const enhanced = await import('../host.js');
  const ctx = new Context(), states = [];
  ctx.baseUrl = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href;
  const work = await mkdtemp(join(tmpdir(), 'dsh-toolbox-host-test-'));
  const wsA = join(work, 'ws-a');
  const wsB = join(work, 'ws-b');
  const patch = join(work, 'cordis.patch.yml');
  const raw = {
    serverName: 'fixture-timeout', transport: 'stdio', command: 'fixture-never-executed',
    env: { DEMO: { __jsExpr: 'process.env.DEMO' } }, startupTimeoutMs: 60000,
  };
  const before = `- insert:
    - id: timeout-fixture
      name: '@deepseek-ai/dsh-mcp-client'
      disabled: true
      config:
        serverName: fixture-timeout
        transport: stdio
        command: fixture-never-executed
        env:
          DEMO: !!js 'process.env.DEMO'
        startupTimeoutMs: 60000
    - id: ordinary-fixture
      name: '@deepseek-ai/dsh-mcp-client'
      disabled: true
      config:
        serverName: fixture-ordinary
        transport: stdio
        command: fixture-never-executed
`;
  async function mount(plugin, config) {
    const fiber = ctx.plugin(plugin, config);
    states.push(fiber);
    await fiber.inertia;
    assert.equal(fiber.state, 2, `active: ${plugin.name || plugin.default?.name || '<anonymous>'}`);
    return fiber;
  }
  try {
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    await writeFile(patch, before, { flag: 'wx' });
    ctx.provide('workspaceRegistry', { list: () => [{ path: wsA, title: 'ws-a' }, { path: wsB, title: 'ws-b' }] });
    await mount(Loader);
    // These real Loader entries stay disabled: no MCP process, connection or profile boot.
    await ctx.loader.root.update([
      { id: 'include', name: 'cordis:include', disabled: true, config: { path: join(work, 'fixture-base.yml') } },
      { id: 'timeout-fixture', name: '@deepseek-ai/dsh-mcp-client', disabled: true, config: raw },
      { id: 'ordinary-fixture', name: '@deepseek-ai/dsh-mcp-client', disabled: true, config: { serverName: 'fixture-ordinary', transport: 'stdio', command: 'fixture-never-executed' } },
    ]);
    if (SessionProjection.inject?.includes('sessionData')) {
      await mount((await import('@deepseek-ai/dsh-session-data-persisted')).default);
      await mount(SessionProjection);
      await mount(SystemPrompt);
    } else {
      await mount(SystemPrompt);
      await mount(SessionProjection);
    }
    await mount(SandboxPolicy, { mode: 'danger-full-access', workspaceRoot: work });
    await mount(Tools);
    if (typeof ctx.tools.setRoot === 'function') await mount(await import('@deepseek-ai/dsh-tool-registry-native'));
    const originalFiber = await mount(Original, { toolLoading: { mode: 'all-resident' } });
    const service = ctx.get('toolboxMcp')[Symbol.for('cordis.original')];
    const {
      update: originalUpdate,
      exportGlobalJson: originalExport,
      importJson: originalImportJson,
      previewImport: originalPreviewImport,
      updateHint: originalUpdateHint,
    } = service;
    const gatewayGet = Object.getOwnPropertyDescriptor(service.ctx, 'get');
    const originalTools = service.tools;
    const originalWorkspaceAdd = service.addWorkspaceServer;
    const companion = await mount(enhanced);
    await Promise.all([...ctx.registry.values()].flatMap(registration => [...registration.fibers].map(fiber => fiber.await())));
    assert.equal(ctx.get('toolboxMcp')[Symbol.for('cordis.original')], service, 'one original service owner');
    assert.equal(service.updateHint, originalUpdateHint, 'original update checker untouched');
    assert.notEqual(service.update, originalUpdate, 'timeout adapter activated');
    assert.notEqual(service.exportGlobalJson, originalExport, 'timeout export adapter activated');
    assert.notEqual(service.importJson, originalImportJson, 'importJson adapter activated');
    assert.notEqual(service.previewImport, originalPreviewImport, 'previewImport adapter activated');

    const fixtureTool = {
      name: 'mcp__fixture-timeout__example', description: 'fixture', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] }, execute() { assert.fail('not a real MCP connection'); },
    };
    const unregister = ctx.tools.register(fixtureTool);
    const traced = ctx.get('toolboxMcp');
    const readLoading = gateway => gateway.toolLoadingSettings().then(result => result.tools.map(tool => tool.name));
    const cold = await readLoading(traced);
    assert.ok(cold.includes(fixtureTool.name), 'cold traced inventory sees managed tools');
    const listing = await traced.list();
    assert.equal(listing.servers.length, 2);
    assert.equal((await ctx.get('toolboxMcp').status('fixture-timeout')).server.toolCount, 1);
    assert.deepEqual((await service.tools({ name: 'fixture-timeout' })).tools, [{ name: fixtureTool.name, description: 'fixture', parameters: fixtureTool.parameters }]);
    assert.ok(service.collectAvailableTools().some(tool => tool.name === fixtureTool.name));
    assert.ok(traced.collectAvailableTools().some(tool => tool.name === fixtureTool.name), 'traced direct collector');
    const globalLoading = await readLoading(service);
    assert.ok(globalLoading.includes(fixtureTool.name));
    assert.deepEqual(await readLoading(ctx.get('toolboxMcp')), globalLoading, 'traced loading view matches gateway');
    if (typeof ctx.tools.setRoot === 'function') {
      assert.equal(ctx.tools.schemas, undefined, 'no global shim');
      const agent = {};
      const hidden = createScope(ctx, agent);
      const release = hidden.ctx.get('tools').restrict({ deny: [fixtureTool.name] });
      assert.ok(!service.ctx.tools.schemas(agent).some(tool => tool.name === fixtureTool.name));
      release();
      await hidden.dispose();
    }
    unregister();
    assert.equal((await service.status('fixture-timeout')).server.toolCount, 0);

    // 1. Existing global edit protection still blocks timeout-bearing update before any write.
    await assert.rejects(service.update({ name: 'fixture-timeout', transport: 'stdio', command: 'never-save' }), { code: 'TOOLBOX_STARTUP_TIMEOUT_EDIT_UNSUPPORTED' });
    assert.equal(await readFile(patch, 'utf8'), before, 'rejection leaves the fixture bytes unchanged');
    assert.deepEqual(ctx.loader.resolve('timeout-fixture').options.config.env, raw.env, 'raw expressions preserved');

    // 2. Global export -> previewImport -> importJson -> re-export lossless round-trip.
    const firstExport = await service.exportGlobalJson();
    const exported = JSON.parse(firstExport.json);
    assert.equal(exported.mcpServers['fixture-timeout'].startupTimeoutMs, 60000);
    assert.equal(exported.mcpServers['fixture-timeout'].env.DEMO, '${DEMO}');
    assert.equal(exported.mcpServers['fixture-ordinary'].startupTimeoutMs, undefined);

    const preview = await service.previewImport({ json: firstExport.json, mode: 'replace' });
    assert.equal(preview.warnings.some(msg => msg.includes('startupTimeoutMs')), false, 'no bogus startupTimeoutMs warning');

    const imported = await service.importJson({ json: firstExport.json, mode: 'replace' });
    assert.equal(imported.persisted, 'applied');
    const afterImportYaml = await readFile(patch, 'utf8');
    assert.match(afterImportYaml, /startupTimeoutMs:\s*60000/);
    assert.match(afterImportYaml, /DEMO:\s*!!js/);
    const secondExport = await service.exportGlobalJson();
    assert.deepEqual(JSON.parse(secondExport.json), exported, 'global export -> import -> export is lossless');

    // 3. Global add with startupTimeoutMs persists startupTimeoutMs cleanly.
    const addedTimeout = await service.add({ name: 'fixture-added-timeout', transport: 'stdio', command: 'fixture-never-executed', startupTimeoutMs: 45000, disabled: true });
    assert.equal(addedTimeout.persisted, 'applied');
    assert.equal(JSON.parse((await service.exportGlobalJson()).json).mcpServers['fixture-added-timeout'].startupTimeoutMs, 45000);

    // 4. Ordinary edit still uses original upstream path.
    const saved = await service.update({ name: 'fixture-ordinary', transport: 'stdio', command: 'fixture-never-executed', args: ['saved-in-fixture'], disabled: true });
    assert.equal(saved.persisted, 'applied', 'ordinary edit still uses the original toolbox');
    assert.match(await readFile(patch, 'utf8'), /saved-in-fixture/);

    // 5. Workspace authorization, lossless read-only export, safe write blocking, native non-timeout path, and internal/config hook.
    const unregisteredWs = join(work, 'ws-unregistered');
    await mkdir(join(unregisteredWs, '.dsh'), { recursive: true });
    const unregJson = JSON.stringify({ mcpServers: { hidden: { command: 'fixture-never-executed', startupTimeoutMs: 60000 } } }, null, 2) + '\n';
    await writeFile(join(unregisteredWs, '.dsh', 'mcp.json'), unregJson, 'utf8');
    await assert.rejects(service.exportWorkspaceJson({ wsPath: unregisteredWs }), /不在已注册的工作区列表/);
    await assert.rejects(
      service.importWorkspaceJson({ wsPath: unregisteredWs, json: { mcpServers: { a: { command: 'node' } } }, mode: 'merge' }),
      /不在已注册的工作区列表/,
    );
    assert.equal(await readFile(join(unregisteredWs, '.dsh', 'mcp.json'), 'utf8'), unregJson, 'unregistered workspace never modified');

    // Ordinary workspace without startupTimeoutMs stays 100% on upstream native path.
    const ordinaryWsJson = JSON.stringify({ mcpServers: { 'ws-ordinary': { command: 'fixture-never-executed', disabled: true } } });
    const ordinaryWsImport = await service.importWorkspaceJson({ wsPath: wsB, json: ordinaryWsJson, mode: 'replace' });
    assert.equal(ordinaryWsImport.persisted, 'applied');
    const ordinaryWsExport = JSON.parse((await service.exportWorkspaceJson({ wsPath: wsB })).json);
    assert.equal(ordinaryWsExport.mcpServers['ws-ordinary'].command, 'fixture-never-executed');

    // Timeout-bearing workspace import/preview/add are blocked before any write (no unsafe double-write).
    await assert.rejects(
      service.previewWorkspaceImport({ wsPath: wsA, json: firstExport.json, mode: 'replace' }),
      { code: 'TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED' },
    );
    await assert.rejects(
      service.importWorkspaceJson({ wsPath: wsA, json: firstExport.json, mode: 'replace' }),
      { code: 'TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED' },
    );
    await assert.rejects(
      service.addWorkspaceServer({ wsPath: wsA, spec: { name: 'ws-slow', transport: 'stdio', command: 'fixture-never-executed', startupTimeoutMs: 60000 } }),
      { code: 'TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED' },
    );

    // Hand-authored .dsh/mcp.json with startupTimeoutMs: lossless read-only export + internal/config runtime injection,
    // while toolbox mutations are safely blocked before any write so startupTimeoutMs is never stripped or corrupted.
    await mkdir(join(wsA, '.dsh'), { recursive: true });
    const wsATimeoutPath = join(wsA, '.dsh', 'mcp.json');
    const wsATimeoutBefore = JSON.stringify({
      mcpServers: {
        'fixture-timeout': {
          command: 'fixture-never-executed',
          env: { DEMO: '${DEMO}' },
          disabled: true,
          startupTimeoutMs: 60000,
        },
      },
    }, null, 2) + '\n';
    await writeFile(wsATimeoutPath, wsATimeoutBefore, 'utf8');

    const wsExportedA = JSON.parse((await service.exportWorkspaceJson({ wsPath: wsA })).json);
    assert.equal(wsExportedA.mcpServers['fixture-timeout'].startupTimeoutMs, 60000);
    assert.equal(wsExportedA.mcpServers['fixture-timeout'].env.DEMO, '${DEMO}');

    const wsBConfigBefore = await readFile(join(wsB, '.dsh', 'mcp.json'), 'utf8');
    await assert.rejects(
      service.updateWorkspaceServer({
        wsPath: wsA,
        spec: { name: 'fixture-timeout', transport: 'stdio', command: 'fixture-never-executed', args: ['ws-updated'], env: { DEMO: '${DEMO}' }, disabled: true },
      }),
      { code: 'TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED' },
    );
    await assert.rejects(
      service.removeWorkspaceServer({ wsPath: wsA, name: 'fixture-timeout' }),
      { code: 'TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED' },
    );
    await assert.rejects(
      service.setWorkspaceExclude({ wsPath: wsA, serverName: 'fixture-ordinary', hidden: true }),
      { code: 'TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED' },
    );
    await assert.rejects(
      service.copyWorkspaceServers({ from: wsA, to: wsB, names: ['fixture-timeout'] }),
      { code: 'TOOLBOX_WORKSPACE_STARTUP_TIMEOUT_UNSUPPORTED' },
    );
    assert.equal(await readFile(wsATimeoutPath, 'utf8'), wsATimeoutBefore, 'blocked workspace writes leave wsA bytes unchanged');
    assert.equal(await readFile(join(wsB, '.dsh', 'mcp.json'), 'utf8'), wsBConfigBefore, 'blocked copy leaves wsB bytes unchanged');

    // Cordis internal/config hook injects startupTimeoutMs into scoped workspace mcp-client fibers.
    let receivedWorkspaceConfig = null;
    const scoped = createScope(ctx, { dshMcpProjectConn: true, wsPath: wsA, serverName: 'fixture-timeout' });
    const wsFiber = scoped.ctx.plugin(
      { name: 'fixture-ws-mcp', apply(_c, config) { receivedWorkspaceConfig = config; } },
      { serverName: 'fixture-timeout', transport: 'stdio', command: 'fixture-never-executed' },
    );
    await wsFiber.inertia;
    assert.equal(receivedWorkspaceConfig?.startupTimeoutMs, 60000, 'internal/config restores startupTimeoutMs dropped by toMcpClientConfig');
    await wsFiber.dispose();
    scoped.dispose();

    // Drive upstream's real agent/created, shared connection and projection code.
    // The in-memory MCP substitute registers tools, never connects or starts a process.
    const loader = ctx.get('loader')[Symbol.for('cordis.original')];
    const load = loader.import;
    const connections = new Map();
    const projectName = 'mcp__project__example';
    const client = {
      name: 'fixture-project-client', inject: ['tools'],
      apply(connection, config) {
        const label = config.args[0];
        const definition = { ...fixtureTool, name: projectName, description: label };
        const remove = connection.tools.register(definition);
        connections.set(label, { definition, remove, connection });
      },
    };
    const mcpUrl = pathToFileURL(resolve.resolve('@deepseek-ai/dsh-mcp-client')).href;
    loader.import = async function (name, ...args) {
      if (name === '@deepseek-ai/dsh-mcp-client' || String(name) === mcpUrl) return client;
      return load.call(this, name, ...args);
    };
    const agents = [];
    const owner = await mount({ name: 'fixture-agents', inject: ['tools'], apply() {} });
    for (const [wsPath, label] of [[wsA, 'A'], [wsB, 'B']]) {
      await writeFile(join(wsPath, '.dsh', 'mcp.json'), JSON.stringify({
        mcpServers: { project: { command: 'fixture-never-executed', args: [label] } },
      }));
      const agent = { id: label, session: { id: label, header: { id: label, cwd: wsPath } } };
      const local = createScope(owner.ctx, agent);
      states.push(local);
      agent.ctx = local.ctx;
      agents.push(agent);
      await ctx.serial(scopeTarget(agent), 'agent/created', { agent });
    }
    assert.deepEqual([...connections.keys()], ['A', 'B']);
    const api = ctx.get('toolboxMcp');
    for (const agent of agents) {
      const wsPath = agent.session.header.cwd;
      const { definition } = connections.get(agent.id);
      if (typeof ctx.tools.setRoot === 'function') {
        assert.equal(agent.ctx.tools.schemas, undefined, 'do not patch the agent');
        assert.equal(agent.ctx.get('tools').definitions, undefined);
        assert.equal(connections.get(agent.id).connection.get('tools').schemas, undefined, 'not inherited by connection plugins');
      }
      assert.equal(ctx.tools.get(projectName, agent), definition, `projection in workspace ${agent.id}`);
      assert.equal(ctx.tools.get(projectName), undefined, 'no global projection');
      for (const gateway of [api, service]) {
        const detail = await gateway.tools({ name: 'project', wsPath });
        assert.deepEqual(detail.tools, [{ name: projectName, description: agent.id, parameters: fixtureTool.parameters }]);
        const view = await gateway.getWorkspaceView({ wsPath });
        assert.deepEqual(view.scopeErrors, []);
        assert.deepEqual(view.mountErrors, []);
        const loading = await gateway.workspaceToolLoading({ wsPath });
        assert.equal(loading.tools.find(tool => tool.name === projectName)?.description, agent.id, 'loading metadata follows the selected project');
        assert.equal(view.servers[0].toolCount, 1);
      }
    }
    const [agentA, agentB] = agents;
    assert.equal((await readLoading(api)).filter(name => name === projectName).length, 1, 'global management view deduplicates live project tools');
    connections.get('A').remove();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx.tools.get(projectName, agentA), undefined, 'project A disconnect removes its projection');
    assert.equal(ctx.tools.get(projectName, agentB), connections.get('B').definition);
    assert.deepEqual((await api.tools({ name: 'project', wsPath: wsA })).tools, []);
    assert.equal((await api.tools({ name: 'project', wsPath: wsB })).tools.length, 1);
    loader.import = load;

    // 6. Whole-container !!js expressions (env/args) are rejected cleanly without modifying the original file.
    const unsafeEnvPatch = `- insert:
    - id: unsafe-env-fixture
      name: '@deepseek-ai/dsh-mcp-client'
      disabled: true
      config:
        serverName: fixture-unsafe-env
        transport: stdio
        command: fixture-never-executed
        env: !!js '{ DEMO: process.env.DEMO }'
`;
    await writeFile(patch, unsafeEnvPatch);
    await assert.rejects(service.exportGlobalJson(), { code: 'TOOLBOX_UNSAFE_EXPRESSION_ROUNDTRIP' });
    assert.equal(await readFile(patch, 'utf8'), unsafeEnvPatch, 'unsafe env export leaves patch untouched');

    const unsafeArgsPatch = `- insert:
    - id: unsafe-args-fixture
      name: '@deepseek-ai/dsh-mcp-client'
      disabled: true
      config:
        serverName: fixture-unsafe-args
        transport: stdio
        command: fixture-never-executed
        args: !!js "['--flag', process.env.DEMO]"
`;
    await writeFile(patch, unsafeArgsPatch);
    await assert.rejects(service.exportGlobalJson(), { code: 'TOOLBOX_UNSAFE_EXPRESSION_ROUNDTRIP' });
    assert.equal(await readFile(patch, 'utf8'), unsafeArgsPatch, 'unsafe args export leaves patch untouched');

    await assert.rejects(
      service.importJson({ json: { mcpServers: { bad: { command: 'node', env: '!!js { A: "1" }' } } }, mode: 'merge' }),
      { code: 'TOOLBOX_UNSAFE_EXPRESSION_ROUNDTRIP' },
    );
    assert.equal(await readFile(patch, 'utf8'), unsafeArgsPatch, 'unsafe importJson leaves patch untouched');

    // 7. Permission policy in real Host: leo-env, knowledge, playwright, and playwright-chrome.
    const decision = (name, args, mode) => {
      const originalResolve = ctx.sandboxPolicy.resolve.bind(ctx.sandboxPolicy);
      if (mode) ctx.sandboxPolicy.resolve = () => ({ mode, workspaceRoot: work });
      return ctx.waterfall(scopeTarget(ctx.tools, undefined), 'tools/pre-execute', { name, arguments: args }, async () => ({ kind: 'allow' }))
        .finally(() => { ctx.sandboxPolicy.resolve = originalResolve; });
    };
    assert.equal((await decision('mcp__leo-env__pm2_control', { action: 'restart' })).kind, 'ask');
    assert.equal((await decision('mcp__leo-env__pm2_control', { action: 'list' })).kind, 'allow');
    assert.equal((await decision('mcp__leo-env__pm2_control', { action: 'list' }, 'workspace-write')).kind, 'deny');
    assert.ok(ctx.tools.checkGuards({ name: 'mcp__leo-env__fixture-unlisted', arguments: {} }));
    assert.equal(ctx.tools.checkGuards({ name: 'mcp__knowledge__knowledge_search', arguments: {} }), undefined);
    assert.ok(ctx.tools.checkGuards({ name: 'mcp__knowledge__fixture-unlisted', arguments: {} }));
    for (const browserTool of ['mcp__playwright__browser_snapshot', 'mcp__playwright-chrome__browser_snapshot']) {
      assert.equal((await decision(browserTool, {}, 'read-only')).kind, 'deny', `${browserTool} denied in read-only`);
      assert.equal((await decision(browserTool, {}, 'workspace-write')).kind, 'ask', `${browserTool} asks in workspace-write`);
      assert.equal((await decision(browserTool, {}, 'danger-full-access')).kind, 'allow', `${browserTool} allowed in danger-full-access`);
    }

    // 8. Unload restores all decorated methods and removes policy guards/hooks.
    await companion.dispose();
    if (typeof ctx.tools.setRoot === 'function') assert.equal(service.ctx.tools.schemas, undefined, 'gateway adapter removed');
    assert.deepEqual(Object.getOwnPropertyDescriptor(service.ctx, 'get'), gatewayGet, 'restore explicit getter');
    assert.equal(service.tools, originalTools, 'restore gateway method');
    assert.equal(service.addWorkspaceServer, originalWorkspaceAdd, 'remove both layers of workspace adaptation');
    assert.equal(ctx.tools.get(projectName, agentB), connections.get('B').definition, 'original still owns its project tools');
    assert.equal(service.update, originalUpdate, 'unload restores exact original update');
    assert.equal(service.exportGlobalJson, originalExport, 'unload restores exact original export');
    assert.equal(service.importJson, originalImportJson, 'unload restores exact original importJson');
    assert.equal(service.previewImport, originalPreviewImport, 'unload restores exact original previewImport');
    assert.equal(service.updateHint, originalUpdateHint);
    assert.equal((await decision('mcp__leo-env__pm2_control', { action: 'restart' })).kind, 'allow');
    assert.equal((await decision('mcp__playwright-chrome__browser_snapshot', {}, 'read-only')).kind, 'allow');
    assert.equal(ctx.tools.checkGuards({ name: 'mcp__leo-env__fixture-unlisted', arguments: {} }), undefined);
    assert.equal(ctx.tools.checkGuards({ name: 'mcp__knowledge__fixture-unlisted', arguments: {} }), undefined);
    await originalFiber.dispose();
    assert.equal(ctx.tools.get(projectName, agentB), undefined, 'unloading the original retracts its own projections');
  } finally {
    try { for (const fiber of states.reverse()) await fiber.dispose(); }
    finally { await rm(work, { recursive: true, force: true }); }
  }
});

// The pure SlotCore module is embedded in the installed frontend. Select by its
// stable export names, rather than by minified function or asset identifiers.
async function installedSlotCore() {
  const name = '@deepseek-ai/dsh-client-ui-slots';
  let clientPath;
  try { clientPath = resolve.resolve(`${name}/client`); }
  catch (error) { if (!['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code)) throw error; }
  if (clientPath) {
    const client = await readFile(clientPath, 'utf8');
    let slots;
    compileFunction(client, ['window'])({ __ModuleLoader__: { load({ id, factory }) {
      assert.equal(id, name);
      slots = factory();
    } } });
    return slots.SlotCore;
  }
  const frontend = dirname(resolve.resolve('@deepseek-ai/dsh-web-frontend/package.json'));
  const html = await readFile(join(frontend, 'dist', 'index.html'), 'utf8');
  const entry = html.match(/src="\.\/assets\/(index-[^"/]+\.js)"/)?.[1];
  assert.ok(entry, 'installed frontend asset');
  const source = await readFile(join(frontend, 'dist', 'assets', entry), 'utf8');
  const exported = /\bconst [\w$]+=Object\.freeze\(Object\.defineProperty\(\{__proto__:null,SlotCore:([\w$]+),SlotOwnershipError:[\w$]+,StaleAuthorizationError:[\w$]+,resolveSlotLabel:[\w$]+,standardHookPropName:([\w$]+)\}/.exec(source);
  assert.ok(exported, 'installed frontend pure SlotCore export');
  const [, klass, hook] = exported;
  const start = source.lastIndexOf(`function ${hook}(`, exported.index);
  assert.ok(start >= 0, 'installed frontend pure SlotCore module start');
  return compileFunction(`${source.slice(start, exported.index)};return ${klass}`, ['queueMicrotask'])(queueMicrotask);
}

async function registeredFactory(url, id, React) {
  // Read the factory declared by the shipped module, without loading a browser or supplying DOM objects.
  const source = await readFile(url, 'utf8');
  const prefix = /^window\.__ModuleLoader__\.load\(/.exec(source);
  assert.ok(prefix, `client factory wrapper: ${id}`);
  const registration = compileFunction(`return (${source.slice(prefix[0].length).trimEnd().replace(/\);$/, '')});`, [])();
  assert.equal(registration?.id, id);
  return registration.factory(name => {
    assert.equal(name, 'react');
    return React;
  });
}

test(`installed frontend SlotCore decorates actual toolbox ${upstream.version} registrations and restores them`, async () => {
  const Core = await installedSlotCore();
  const React = createRequire(process.env.DSH_TEST_REACT_ANCHOR || import.meta.url)('react');
  const original = await registeredFactory(new URL(upstream.exports['./client'], upstreamRoot), upstream.name, React);
  const companion = await registeredFactory(new URL('../client.js', import.meta.url), manifest.name, React);
  const core = new Core();
  const disposeRoot = core.register({ name: 'root', children: {
    'sidebar.footer.action': { kind: 'list', scope: 'root' },
    'sidebar.panellist': { kind: 'list', scope: 'root' },
    'shell.overlay': { kind: 'list', scope: 'root' },
  } }, () => null);
  const effects = [], mounts = [];
  const slots = {
    entries: name => core.entries(name),
    subscribe: (name, fn) => core.subscribe(name, fn),
    register: (...args) => core.register(...args),
    inject(name, run) { assert.ok(core.spec(name), `declared slot: ${name}`); return run(); },
  };
  const selectPanel = id => id;
  const layout = { selectPanel };
  let language = 'zh';
  const dictionaries = new Map();
  const locale = {
    register(name, messages) { dictionaries.set(name, messages); return () => dictionaries.delete(name); },
    bind: name => key => dictionaries.get(name)?.[language]?.[key],
  };
  const upstreamContext = {
    slots, get: () => undefined,
    remote: { async $mount(contract) { mounts.push(contract); return () => mounts.pop(); } },
  };
  const restoreOriginal = await original.apply(upstreamContext);
  try {
    const [footer] = core.entries('sidebar.footer.action');
    const [overlay] = core.entries('shell.overlay');
    assert.equal(footer.options.id, 'mcp-manager');
    assert.equal(overlay.options.id, 'mcp-fab');
    assert.ok(mounts[0].descriptors.some(row => row.namespace === 'toolboxMcp'));
    const originals = [footer.component, overlay.component];
    const removeEnhanced = companion.apply({ slots, layout, get: () => locale, effect: run => effects.push(run()) });
    try {
      assert.notEqual(footer.component, originals[0]);
      assert.notEqual(overlay.component, originals[1]);
      const sidebar = core.entries('sidebar.panellist').filter(entry => entry.options.id === 'local-toolbox');
      assert.equal(sidebar.length, 1);
      assert.equal(sidebar[0].options.label(), '工具箱');
      language = 'en';
      assert.equal(sidebar[0].options.label(), 'Toolbox');
      assert.equal(core.entries('shell.overlay').filter(entry => entry.options.id === `${manifest.name}/style`).length, 1);
      assert.equal(layout.selectPanel('plugins'), 'plugins');
      assert.equal(mounts.length, 1, 'the companion does not mount a second upstream RPC');
    } finally { removeEnhanced(); }
    assert.equal(footer.component, originals[0]);
    assert.equal(overlay.component, originals[1]);
    assert.equal(layout.selectPanel, selectPanel);
    assert.equal(core.entries('sidebar.panellist').length, 0);
    assert.equal(core.entries('shell.overlay').length, 1);
  } finally {
    for (const dispose of effects.reverse()) dispose();
    await restoreOriginal();
    disposeRoot();
  }
});
