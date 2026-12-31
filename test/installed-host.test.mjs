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
  const verdict = evaluatePluginCompatibility(upstream);
  if (verdict) {
    assert.equal(verdict.name, upstream.name);
    assert.equal(verdict.version, upstream.version);
    assert.equal(verdict.runtimeVersion, installed.version);
    assert.equal(verdict.exempted, false, 'upstream refusal is independent of the companion');
    assert.equal(manifest.peerDependenciesMeta[upstream.name].optional, true);
  }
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

const providers = [{ upstream, upstreamRoot, native: false }];
if (process.env.DSH_TEST_NATIVE_TOOLBOX_MANIFEST) {
  const url = pathToFileURL(process.env.DSH_TEST_NATIVE_TOOLBOX_MANIFEST);
  providers.push({ upstream: JSON.parse(await readFile(url, 'utf8')), upstreamRoot: url, native: true });
}
for (const { upstream, upstreamRoot, native } of providers)
test(`installed Host runs original toolbox ${upstream.version} and the companion on an isolated fixture`, { timeout: 25_000 }, async () => {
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
    ctx.provide('workspaceRegistry', native ? {
      list: () => [{ defaultEnvironmentId: 'a', title: 'ws-a' }, { defaultEnvironmentId: 'b', title: 'ws-b' }],
      environments: { mainDirectory: id => ({ a: wsA, b: wsB })[id] },
    } : { list: () => [{ path: wsA, title: 'ws-a' }, { path: wsB, title: 'ws-b' }] });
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
    const loader = ctx.get('loader')[Symbol.for('cordis.original')];
    const load = loader.import;
    const projectName = 'mcp__project__example';
    let detached = 0, validated = 0;
    loader.import = async function (name, ...args) {
      const mod = await load.call(this, name, ...args);
      if (name === '@deepseek-ai/dsh-tools' && mod.projectToolSchema) return { ...mod, projectToolSchema(tool, detach) {
        if (detach && tool.name === projectName) detached++;
        return mod.projectToolSchema(tool, detach);
      } };
      if (name === '@deepseek-ai/dsh-util-values' && mod.isJsonValue) {
        return { ...mod, isJsonValue(value) { validated++; return mod.isJsonValue(value); } };
      }
      return mod;
    };
    const policyFixture = JSON.parse(await readFile(new URL('../examples/policy.json', import.meta.url), 'utf8'));
    const companion = await mount(enhanced, policyFixture);
    await Promise.all([...ctx.registry.values()].flatMap(registration => [...registration.fibers].map(fiber => fiber.await())));
    loader.import = load;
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
      if (native) assert.equal(service.ctx.tools.schemas, undefined, 'no legacy shim on the native gateway');
      const visible = native ? service.ctx.tools.getAll(agent) : service.ctx.tools.schemas(agent);
      assert.ok(!visible.some(tool => tool.name === fixtureTool.name));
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
    const connections = new Map();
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
    if (native) {
      const { McpClientHost } = await import('@deepseek-ai/dsh-mcp-client');
      client.McpClientHost = class extends McpClientHost {
        mount(config) {
          const fiber = this.ctx.plugin(client, config);
          return {
            ready: fiber.await().then(() => ({ current: () => ({ state: 'connected', toolCount: 1 }) })),
            async dispose() { await fiber.dispose(); return { closeConfirmed: true }; },
          };
        }
      };
    }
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
    if (!native && typeof ctx.tools.setRoot === 'function') {
      detached = validated = 0;
      for (const gateway of [api, service]) {
        const rows = gateway.collectAvailableTools({ wsPath: wsA, metadataOnly: true });
        assert.deepEqual(rows.find(t => t.name === projectName), { name: projectName, description: 'A' });
      }
      const values = await import('@deepseek-ai/dsh-util-values').catch(() => null);
      assert.deepEqual({ detached, validated }, values?.isJsonValue ? { detached: 0, validated: 2 } : { detached: 2, validated: 0 });
      detached = 0;
      const detail = api.collectAvailableTools({ wsPath: wsA }).find(t => t.name === projectName);
      assert.notEqual(detail.parameters, connections.get('A').definition.parameters);
      assert.equal(detached, 1, 'full reads still own a detached snapshot');
      const dropInvalid = agentA.ctx.tools.register({ ...fixtureTool, name: 'invalid_fixture', parameters: { lost: undefined } });
      assert.throws(() => service.collectAvailableTools({ wsPath: wsA, metadataOnly: true }), /lossless JSON/);
      dropInvalid();
    }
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

    // 7. Explicit restrictions never turn a downstream denial into an approval.
    const decision = (name, args, mode, native = { kind: 'allow' }) => {
      const originalResolve = ctx.sandboxPolicy.resolve.bind(ctx.sandboxPolicy);
      if (mode) ctx.sandboxPolicy.resolve = () => ({ mode, workspaceRoot: work });
      return ctx.waterfall(scopeTarget(ctx.tools, undefined), 'tools/pre-execute', { name, arguments: args }, async () => native)
        .finally(() => { ctx.sandboxPolicy.resolve = originalResolve; });
    };
    const manage = 'mcp__example-service__manage';
    const nativeDeny = { kind: 'deny', reason: 'fixture denial' };
    assert.equal((await decision(manage, { action: 'restart' })).kind, 'ask');
    assert.equal(await decision(manage, { action: 'restart' }, 'danger-full-access', nativeDeny), nativeDeny);
    assert.equal((await decision(manage, { action: 'list' })).kind, 'allow');
    assert.equal((await decision(manage, { action: 'list' }, 'workspace-write')).kind, 'deny');
    assert.ok(ctx.tools.checkGuards({ name: 'mcp__example-service__fixture-unlisted', arguments: {} }));
    assert.ok(ctx.tools.checkGuards({ name: 'mcp__example-catalog__fixture-unlisted', arguments: {} }));
    assert.equal(ctx.tools.checkGuards({ name: 'mcp__knowledge__fixture-unlisted', arguments: {} }), undefined);
    for (const browserTool of ['mcp__playwright__browser_snapshot', 'mcp__playwright-chrome__browser_snapshot']) {
      assert.equal((await decision(browserTool, {}, 'read-only')).kind, 'deny', `${browserTool} denied in read-only`);
      assert.equal((await decision(browserTool, {}, 'workspace-write')).kind, 'ask', `${browserTool} asks in workspace-write`);
      assert.equal(await decision(browserTool, {}, 'workspace-write', nativeDeny), nativeDeny);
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
    assert.equal((await decision(manage, { action: 'restart' })).kind, 'allow');
    assert.equal((await decision('mcp__playwright-chrome__browser_snapshot', {}, 'read-only')).kind, 'allow');
    assert.equal(ctx.tools.checkGuards({ name: 'mcp__example-service__fixture-unlisted', arguments: {} }), undefined);
    assert.equal(ctx.tools.checkGuards({ name: 'mcp__example-catalog__fixture-unlisted', arguments: {} }), undefined);
    await originalFiber.dispose();
    assert.equal(ctx.tools.get(projectName, agentB), undefined, 'unloading the original retracts its own projections');
  } finally {
    try { for (const fiber of states.reverse()) await fiber.dispose(); }
    finally { await rm(work, { recursive: true, force: true }); }
  }
});

test(`installed 0.3.0+ Host runs adapted ToolSearch end-to-end with ${upstream.version}`, { timeout: 20_000 }, async t => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { Loader } = await import('@deepseek-ai/cordis-plugin-loader');
  const { default: Tools } = await import('@deepseek-ai/dsh-tools');
  let ToolStep;
  try { ({ ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline')); } catch { /* 0.2.2 host */ }
  if (typeof ToolStep?.capture !== 'function') {
    t.skip('only applicable on DSH 0.3.0+ with ToolStep');
    return;
  }
  const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt');
  const { default: SessionProjection } = await import('@deepseek-ai/dsh-session-projection');
  const { default: SessionDataPersisted } = await import('@deepseek-ai/dsh-session-data-persisted');
  const { default: SessionStore, Session } = await import('@deepseek-ai/dsh-session-store');
  const { default: SandboxPolicy } = await import('@deepseek-ai/dsh-sandbox-policy');
  const { createScope } = await import('@deepseek-ai/dsh-scope');
  const { default: Original } = await import(new URL(upstream.exports['.'], upstreamRoot));
  const enhanced = await import('../host.js');

  const ctx = new Context(), states = [];
  ctx.baseUrl = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href;
  const work = await mkdtemp(join(tmpdir(), 'dsh-toolbox-toolsearch-test-'));
  const patchPath = join(work, 'cordis.patch.yml');
  await writeFile(patchPath, `- insert:
    - id: mcp-manager-ui
      name: dsh-toolbox-ui
      config:
        toolLoading:
          mode: recommended
          groups:
            knowledge: resident
          tools:
            plugin_heavy_tool: deferred
`, 'utf8');

  async function mount(plugin, config) {
    const fiber = ctx.plugin(plugin, config);
    states.push(fiber);
    await fiber.inertia;
    assert.equal(fiber.state, 2, `active: ${plugin.name || plugin.default?.name || '<anonymous>'}`);
    return fiber;
  }

  function applySystemUpdates(session, updates, step = 1) {
    for (const { message, intent } of updates) {
      session.append('system/message', { turn: 1, step, message }, intent);
    }
  }

  async function createRealSession(id) {
    const data = await ctx.sessionData.create({ id, version: 4, cwd: work, createdAt: Date.now(), isSeeded: false });
    const session = Session.fromData(data, { mode: 'create', projections: ctx.sessions.messageProjections });
    const detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    states.push({ dispose: () => { detach(); return data.close(); } });
    return session;
  }

  try {
    await mount(Loader);
    await ctx.loader.root.update([
      { id: 'include', name: 'cordis:include', disabled: true, config: { path: join(work, 'base.yml') } },
      { id: 'mcp-playwright', name: '@deepseek-ai/dsh-mcp-client', disabled: true, config: { serverName: 'playwright', transport: 'stdio', command: 'fixture-never-executed' } },
      { id: 'mcp-knowledge', name: '@deepseek-ai/dsh-mcp-client', disabled: true, config: { serverName: 'knowledge', transport: 'stdio', command: 'fixture-never-executed' } },
    ]);
    await mount(SessionDataPersisted);
    await mount(SessionStore);
    await mount(SessionProjection);
    await mount(SystemPrompt);
    await mount(SandboxPolicy, { mode: 'danger-full-access', workspaceRoot: work });
    await mount(Tools);
    await mount(await import('@deepseek-ai/dsh-tool-registry-native'));

    // Register resident + deferred MCP + deferred non-MCP plugin tools.
    let snapCalls = 0, clickCalls = 0, heavyCalls = 0;
    const toolOut = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] };
    ctx.tools.register({
      name: 'core_pwsh', description: 'Run shell commands',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, additionalProperties: false },
      output: toolOut, execute: async () => 'ok',
    });
    ctx.tools.register({
      name: 'mcp__knowledge__knowledge_search', description: 'Search local knowledge base',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
      output: toolOut, execute: async () => 'kb-ok',
    });
    ctx.tools.register({
      name: 'mcp__playwright__browser_snapshot', description: 'Capture accessibility snapshot of browser page',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, additionalProperties: false },
      output: toolOut, execute: async () => { snapCalls += 1; return 'snap-ok'; },
    });
    ctx.tools.register({
      name: 'mcp__playwright__browser_click', description: 'Click an element on browser page',
      parameters: { type: 'object', properties: { ref: { type: 'string' } }, additionalProperties: false },
      output: toolOut, execute: async () => { clickCalls += 1; return 'click-ok'; },
    });
    ctx.tools.register({
      name: 'plugin_heavy_tool', description: 'Rarely used heavy diagnostic workflow tool',
      parameters: { type: 'object', properties: { target: { type: 'string' } }, additionalProperties: false },
      output: toolOut, execute: async () => { heavyCalls += 1; return 'heavy-ok'; },
    });
    ctx.systemPrompt.section({ name: 'base:core', order: 10, text: 'Base system instructions.', interpolate: false });

    const spOriginal = ctx.get('systemPrompt')[Symbol.for('cordis.original')];
    const assembleBefore = Object.getOwnPropertyDescriptor(spOriginal, 'assemble');

    // Simulate a returning provider: the companion had been the only plugin.
    const solo = await mount(enhanced, { toolboxManifestPath: upstreamManifest });
    await Promise.all([...ctx.registry.values()].flatMap(r => [...r.fibers].map(f => f.await())));
    assert.ok(ctx.tools.get('toolbox_search'));
    const returning = await mount(Original, {toolLoading:{mode:'recommended'}});
    await Promise.all([...ctx.registry.values()].flatMap(r => [...r.fibers].map(f => f.await())));
    assert.equal(ctx.tools.get('toolbox_search'), undefined);
    assert.ok(ctx.tools.get('tool_search'));
    await returning.dispose();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(ctx.tools.get('toolbox_search'), 'independent search resumes on upstream unload');
    await solo.dispose();
    assert.equal(ctx.tools.get('toolbox_search'), undefined);
    const originalFiber = await mount(Original, {
      toolLoading: {
        mode: 'recommended',
        groups: { knowledge: 'resident' },
        tools: { plugin_heavy_tool: 'deferred' },
      },
    });
    const service = ctx.get('toolboxMcp')[Symbol.for('cordis.original')];
    const originalUpdateSettings = service.updateToolSearchSettings;

    // 1. Before companion mounts: upstream fell back to legacy (assumed) and leaks all deferred tools.
    assert.equal(service.toolSearchRuntime.status().generationAssumed, true);
    const owner = await mount({ name: 'fixture-ts-agents', inject: ['tools', 'systemPrompt'], apply() {} });
    const session1 = await createRealSession('ts-session-1');
    const agent1 = { id: 'agent-1', session: session1 };
    const scope1 = createScope(owner.ctx, agent1);
    states.push(scope1);
    agent1.ctx = scope1.ctx;

    const brokenStep = ToolStep.capture(ctx.tools, agent1);
    const brokenAsm = await ctx.systemPrompt.assemble({ session: session1, scope: agent1, agent: agent1, toolStep: brokenStep });
    assert.ok(brokenAsm.tools.some(tool => tool.name === 'mcp__playwright__browser_snapshot'), 'before companion: deferred tool leaks');

    // 2. Mount companion with explicit manifest path for the tested upstream version.
    const companion = await mount(enhanced, { toolboxManifestPath: upstreamManifest });
    await Promise.all([...ctx.registry.values()].flatMap(registration => [...registration.fibers].map(fiber => fiber.await())));

    const st = service.toolSearchRuntime.status();
    assert.equal(st.generation, 'modern');
    assert.equal(st.generationAssumed, false);
    assert.equal(st.presentation.state, 'ready');
    assert.equal(st.nativeDeclaration.state, 'ready');
    assert.equal(st.restore.state, 'ready');
    assert.equal(ctx.tools.schemas, undefined, 'global ctx.tools remains unmutated');
    assert.equal(ctx.tools.definitions, undefined, 'global ctx.tools.definitions remains absent');
    assert.equal(agent1.ctx.tools.schemas, undefined, 'agent.ctx.tools remains unmutated');

    // 3. Step 1 assembly hides deferred MCP + per-tool deferred plugin tools, and emits catalog + guidance in systemUpdates.
    const step1 = ToolStep.capture(ctx.tools, agent1);
    const asm1 = await ctx.systemPrompt.assemble({ session: session1, scope: agent1, agent: agent1, toolStep: step1 });
    const names1 = asm1.tools.map(tool => tool.name);
    assert.ok(names1.includes('core_pwsh'));
    assert.ok(names1.includes('mcp__knowledge__knowledge_search'));
    assert.ok(names1.includes('tool_search'));
    assert.equal(names1.includes('mcp__playwright__browser_snapshot'), false, 'deferred MCP tool hidden');
    assert.equal(names1.includes('mcp__playwright__browser_click'), false, 'deferred MCP tool hidden');
    assert.equal(names1.includes('plugin_heavy_tool'), false, 'per-tool deferred plugin tool hidden');

    const updates1 = asm1.systemUpdates(false);
    assert.ok(updates1.length > 0, 'systemUpdates emits initial system message');
    applySystemUpdates(session1, updates1);
    const sys1Text = updates1.flatMap(u => u.message.content.map(b => b.text)).join('\n');
    assert.match(sys1Text, /## Deferred tool catalog/);
    assert.match(sys1Text, /- browser_snapshot/);
    assert.match(sys1Text, /- browser_click/);
    assert.match(sys1Text, /- plugin_heavy_tool/);
    assert.doesNotMatch(sys1Text, /knowledge_search/);
    assert.equal(asm1.sections.find(s => s.name === 'tool-search:catalog')?.order, 142);

    // 4. Real ctx.tools.execute denies undiscovered deferred tool; browse inspects without loading; search loads & unlocks.
    const ac = new AbortController();
    let nextCallSeq = 1;
    const execCalls = async (agent, toolStep, list, log) => {
      const batch = await ctx.tools.execute({
        agent, toolStep, signal: ac.signal,
        ...(log ? { log } : {}),
        calls: list.map(([name, args]) => ({ type: 'tool-call', id: `c${nextCallSeq++}`, name, arguments: JSON.stringify(args) })),
      });
      return batch.results.map(r => r.result);
    };

    const [denied] = await execCalls(agent1, step1, [['mcp__playwright__browser_snapshot', {}]]);
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /tool_search/);
    assert.equal(snapCalls, 0);

    const [browsed] = await execCalls(agent1, step1, [['tool_search', { mode: 'browse', server: 'playwright' }]]);
    assert.equal(browsed.isError, false);
    const browsePayload = JSON.parse(browsed.content[0].text);
    assert.ok(browsePayload.entries.some(i => i.name === 'mcp__playwright__browser_snapshot'));
    // Still guarded after browse-only.
    const [stillDenied] = await execCalls(agent1, step1, [['mcp__playwright__browser_snapshot', {}]]);
    assert.equal(stillDenied.isError, true);

    // Discover browser_snapshot via select:.
    const [foundSnap] = await execCalls(agent1, step1, [['tool_search', { query: 'select:browser_snapshot' }]]);
    assert.equal(foundSnap.isError, false);
    const snapSearchOut = JSON.parse(foundSnap.content[0].text);
    assert.ok(snapSearchOut.matches.some(m => m.name === 'mcp__playwright__browser_snapshot'));
    assert.deepEqual(foundSnap.meta?.discoverySnapshot?.orderedNames, ['mcp__playwright__browser_snapshot']);

    // Step 2: browser_snapshot is now visible & executable; browser_click and plugin_heavy_tool stay hidden.
    const step2 = ToolStep.capture(ctx.tools, agent1);
    const asm2 = await ctx.systemPrompt.assemble({ session: session1, scope: agent1, agent: agent1, toolStep: step2 });
    const names2 = asm2.tools.map(tool => tool.name);
    assert.ok(names2.includes('mcp__playwright__browser_snapshot'), 'discovered tool is now visible');
    assert.equal(names2.includes('mcp__playwright__browser_click'), false);
    assert.equal(names2.includes('plugin_heavy_tool'), false);
    applySystemUpdates(session1, asm2.systemUpdates(false), 2);

    const [ranSnap] = await execCalls(agent1, step2, [['mcp__playwright__browser_snapshot', {}]]);
    assert.equal(ranSnap.isError, false);
    assert.equal(snapCalls, 1);

    // 5. Discover remaining deferred tools (logged to real session1) -> nothingToSearch hides tool_search and withdraws catalog + guidance via systemUpdates.
    const [foundRest] = await execCalls(agent1, step2, [['tool_search', { query: 'select:browser_click,plugin_heavy_tool' }]], { turn: 1, step: 2 });
    assert.equal(foundRest.isError, false);

    const step3 = ToolStep.capture(ctx.tools, agent1);
    const asm3 = await ctx.systemPrompt.assemble({ session: session1, scope: agent1, agent: agent1, toolStep: step3 });
    const names3 = asm3.tools.map(tool => tool.name);
    assert.ok(names3.includes('mcp__playwright__browser_snapshot'));
    assert.ok(names3.includes('mcp__playwright__browser_click'));
    assert.ok(names3.includes('plugin_heavy_tool'));
    assert.equal(names3.includes('tool_search'), false, 'tool_search stripped when nothing left to search');
    const updates3 = asm3.systemUpdates(false);
    assert.ok(updates3.length > 0, 'withdraws previously admitted catalog and guidance');
    applySystemUpdates(session1, updates3, 3);
    const withdrawText = updates3.flatMap(u => u.message.content.map(b => b.text)).join('\n');
    assert.match(withdrawText, /tool-search:catalog no longer apply/);
    assert.match(withdrawText, /tool-search:guidance no longer apply/);

    // Subsequent step emits zero redundant updates.
    const asm3b = await ctx.systemPrompt.assemble({ session: session1, scope: agent1, agent: agent1, toolStep: step3 });
    assert.deepEqual(asm3b.systemUpdates(false), []);

    // Verify plugin_heavy_tool and browser_click now execute cleanly.
    const ranRest = await execCalls(agent1, step3, [
      ['mcp__playwright__browser_click', {}],
      ['plugin_heavy_tool', {}],
    ]);
    assert.equal(ranRest[0].isError, false);
    assert.equal(ranRest[1].isError, false);
    assert.equal(clickCalls, 1);
    assert.equal(heavyCalls, 1);

    // 6. Cold agent attached to the same session restores all 3 discovered tools via SessionProjection.
    const agentCold = { id: 'agent-cold', session: session1 };
    const scopeCold = createScope(owner.ctx, agentCold);
    states.push(scopeCold);
    agentCold.ctx = scopeCold.ctx;
    const stepCold = ToolStep.capture(ctx.tools, agentCold);
    const asmCold = await ctx.systemPrompt.assemble({ session: session1, scope: agentCold, agent: agentCold, toolStep: stepCold });
    assert.ok(asmCold.tools.some(tool => tool.name === 'mcp__playwright__browser_snapshot'));
    assert.ok(asmCold.tools.some(tool => tool.name === 'plugin_heavy_tool'));
    assert.equal(asmCold.tools.some(tool => tool.name === 'tool_search'), false);

    // 7. Complete exclusive prompt preserves exclusive section, keeps host tools intact, strips obsolete tool_search, and waives discovery guard.
    const sessionExcl = await createRealSession('ts-session-excl');
    const agentExcl = { id: 'agent-excl', session: sessionExcl };
    const scopeExcl = createScope(owner.ctx, agentExcl);
    states.push(scopeExcl);
    agentExcl.ctx = scopeExcl.ctx;
    scopeExcl.ctx.systemPrompt.section({ name: 'exclusive:only', order: 1, text: 'EXCLUSIVE PROMPT ONLY', complete: true, interpolate: false });
    const stepExcl = ToolStep.capture(ctx.tools, agentExcl);
    const asmExcl = await ctx.systemPrompt.assemble({ session: sessionExcl, scope: agentExcl, agent: agentExcl, toolStep: stepExcl });
    assert.deepEqual(asmExcl.sections.map(s => s.name), ['exclusive:only']);
    assert.ok(asmExcl.tools.some(tool => tool.name === 'mcp__playwright__browser_snapshot'), 'complete prompt keeps host tools');
    assert.ok(asmExcl.tools.some(tool => tool.name === 'plugin_heavy_tool'), 'complete prompt keeps host tools');
    assert.equal(asmExcl.tools.some(tool => tool.name === 'tool_search'), false, 'complete prompt hides obsolete tool_search');
    const [ranExcl] = await execCalls(agentExcl, stepExcl, [['mcp__playwright__browser_snapshot', {}]]);
    assert.equal(ranExcl.isError, false, 'complete prompt waives discovery guard');
    assert.equal(snapCalls, 2);
    const [blockedSearchExcl] = await execCalls(agentExcl, stepExcl, [['tool_search', { query: 'snapshot' }]]);
    assert.equal(blockedSearchExcl.isError, true);
    assert.match(blockedSearchExcl.content[0].text, /unavailable in this step/);

    // 8. updateToolSearchSettings keeps modern runtime active (never regresses to legacy assumed).
    const updated = await service.updateToolSearchSettings({ settings: { maxResults: 7 } });
    assert.equal(updated.settings.maxResults, 7);
    assert.equal(service.toolSearchRuntime.status().generation, 'modern');
    assert.equal(service.toolSearchRuntime.status().generationAssumed, false);
    assert.equal(service.toolSearchRuntime.settings.maxResults, 7);

    // 9. Restricted or shadowed tool_search bypasses ToolSearch cleanly (no catalog/guidance, guard waived even without toolStep).
    const sessionDenied = await createRealSession('ts-session-denied');
    const agentDenied = { id: 'agent-denied', session: sessionDenied };
    const scopeDenied = createScope(owner.ctx, agentDenied);
    states.push(scopeDenied);
    agentDenied.ctx = scopeDenied.ctx;
    const liftDeny = scopeDenied.ctx.tools.restrict({ deny: ['tool_search'] });
    const stepDenied = ToolStep.capture(ctx.tools, agentDenied);
    const asmDenied = await ctx.systemPrompt.assemble({ session: sessionDenied, scope: agentDenied, agent: agentDenied, toolStep: stepDenied });
    assert.ok(asmDenied.tools.some(tool => tool.name === 'plugin_heavy_tool'), 'deferred tool stays visible when tool_search is restricted');
    assert.equal(asmDenied.tools.some(tool => tool.name === 'tool_search'), false);
    const deniedUpdates = asmDenied.systemUpdates(false);
    const deniedSysText = deniedUpdates.flatMap(u => u.message.content.map(b => b.text)).join('\n');
    assert.doesNotMatch(deniedSysText, /Deferred tool catalog/);
    assert.doesNotMatch(deniedSysText, /Some tools are deferred/);
    assert.equal(ctx.tools.checkGuards({ name: 'plugin_heavy_tool', agent: agentDenied, toolStep: stepDenied }), undefined);
    assert.equal(ctx.tools.checkGuards({ name: 'plugin_heavy_tool', agent: agentDenied }), undefined);
    const [ranDenied] = await execCalls(agentDenied, stepDenied, [['plugin_heavy_tool', {}]]);
    assert.equal(ranDenied.isError, false, 'deferred tool executes cleanly when tool_search is denied');
    assert.equal(heavyCalls, 2);
    // Mid-step restrict AFTER ToolStep.capture: guard checks live scope too and waives discovery.
    liftDeny();
    const stepBeforeMidDeny = ToolStep.capture(ctx.tools, agentDenied);
    const midCheck = { name: 'plugin_heavy_tool', agent: agentDenied, toolStep: stepBeforeMidDeny };
    assert.ok(ctx.tools.checkGuards(midCheck), 'search is reachable and discovery required before revocation');
    const liftMidDeny = scopeDenied.ctx.tools.restrict({ deny: ['tool_search'] });
    assert.equal(
      ctx.tools.checkGuards(midCheck),
      undefined,
      'mid-step tool_search restriction waives discovery guard even for earlier ToolStep',
    );
    liftMidDeny();
    assert.ok(ctx.tools.checkGuards(midCheck), 'same step sees restoration immediately');
    const unshadow = scopeDenied.ctx.tools.register({ ...ctx.tools.get('tool_search', agentDenied) });
    assert.equal(ctx.tools.checkGuards(midCheck), undefined, 'a same-name replacement is not the registered search tool');
    unshadow();

    // Foreign scoped `tool-search:catalog` section (even with interpolate:true) is never overwritten.
    const sessionForeignCat = await createRealSession('ts-session-foreign-cat');
    const agentForeignCat = { id: 'agent-foreign-cat', session: sessionForeignCat };
    const scopeForeignCat = createScope(owner.ctx, agentForeignCat);
    states.push(scopeForeignCat);
    agentForeignCat.ctx = scopeForeignCat.ctx;
    scopeForeignCat.ctx.systemPrompt.section({ name: 'tool-search:catalog', order: 50, text: 'MY SCOPED CATALOG', interpolate: true });
    const stepForeignCat = ToolStep.capture(ctx.tools, agentForeignCat);
    const asmForeignCat = await ctx.systemPrompt.assemble({ session: sessionForeignCat, scope: agentForeignCat, agent: agentForeignCat, toolStep: stepForeignCat });
    assert.equal(asmForeignCat.sections.find(s => s.name === 'tool-search:catalog')?.text, 'MY SCOPED CATALOG');
    assert.ok(asmForeignCat.tools.some(tool => tool.name === 'plugin_heavy_tool'), 'foreign catalog shadow bypasses deferral');
    const [ranForeignCat] = await execCalls(agentForeignCat, stepForeignCat, [['plugin_heavy_tool', {}]]);
    assert.equal(ranForeignCat.isError, false);

    // 10. Non-prepend and later prepend middlewares removing guidance withdraw/avoid committing dynamic sections cleanly.
    const sessionMw = await createRealSession('ts-session-mw');
    const agentMw = { id: 'agent-mw', session: sessionMw };
    const scopeMw = createScope(owner.ctx, agentMw);
    states.push(scopeMw);
    agentMw.ctx = scopeMw.ctx;
    const stepMw1 = ToolStep.capture(ctx.tools, agentMw);
    const asmMw1 = await ctx.systemPrompt.assemble({ session: sessionMw, scope: agentMw, agent: agentMw, toolStep: stepMw1 });
    applySystemUpdates(sessionMw, asmMw1.systemUpdates(false), 1);
    const offNonPrepend = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const res = await next();
      if (context.agent !== agentMw) return res;
      return { ...res, sections: res.sections.filter(s => s.name !== 'tool-search:guidance') };
    });
    const stepMw2 = ToolStep.capture(ctx.tools, agentMw);
    const asmMw2 = await ctx.systemPrompt.assemble({ session: sessionMw, scope: agentMw, agent: agentMw, toolStep: stepMw2 });
    offNonPrepend();
    assert.ok(asmMw2.tools.some(tool => tool.name === 'plugin_heavy_tool'), 'non-prepend guidance removal keeps host tools');
    const mw2Updates = asmMw2.systemUpdates(false);
    const mw2Text = mw2Updates.flatMap(u => u.message.content.map(b => b.text)).join('\n');
    assert.match(mw2Text, /tool-search:catalog no longer apply/);
    assert.match(mw2Text, /tool-search:guidance no longer apply/);
    const [ranMw2] = await execCalls(agentMw, stepMw2, [['plugin_heavy_tool', {}]]);
    assert.equal(ranMw2.isError, false);

    // Later prepend middleware removing guidance on Step 1 AND on Step 2 (after Step 1 committed 3 sections)
    // must never commit catalog/capabilities and MUST withdraw previously committed guidance + catalog.
    const sessionPre = await createRealSession('ts-session-prepend');
    const agentPre = { id: 'agent-prepend', session: sessionPre };
    const scopePre = createScope(owner.ctx, agentPre);
    states.push(scopePre);
    agentPre.ctx = scopePre.ctx;
    const offLaterPrepend1 = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const res = await next();
      if (context.agent !== agentPre) return res;
      return { ...res, sections: res.sections.filter(s => s.name !== 'tool-search:guidance') };
    }, { prepend: true });
    const stepPre = ToolStep.capture(ctx.tools, agentPre);
    const asmPre = await ctx.systemPrompt.assemble({ session: sessionPre, scope: agentPre, agent: agentPre, toolStep: stepPre });
    offLaterPrepend1();
    const preUpdates = asmPre.systemUpdates(false);
    const preText = preUpdates.flatMap(u => u.message.content.map(b => b.text)).join('\n');
    assert.doesNotMatch(preText, /Deferred tool catalog/);
    assert.ok(asmPre.tools.some(tool => tool.name === 'plugin_heavy_tool'));
    const [ranPre] = await execCalls(agentPre, stepPre, [['plugin_heavy_tool', {}]]);
    assert.equal(ranPre.isError, false);

    // Same session commits normal guidance + catalog on Step 1, then later `{ prepend: true }` middleware
    // filters out guidance on Step 2: ALL previously committed sections (including guidance) must withdraw!
    const sessionPre2 = await createRealSession('ts-session-prepend-step2');
    const agentPre2 = { id: 'agent-prepend-step2', session: sessionPre2 };
    const scopePre2 = createScope(owner.ctx, agentPre2);
    states.push(scopePre2);
    agentPre2.ctx = scopePre2.ctx;
    const stepPre2a = ToolStep.capture(ctx.tools, agentPre2);
    const asmPre2a = await ctx.systemPrompt.assemble({ session: sessionPre2, scope: agentPre2, agent: agentPre2, toolStep: stepPre2a });
    applySystemUpdates(sessionPre2, asmPre2a.systemUpdates(false), 1);
    const offLaterPrepend2 = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const res = await next();
      if (context.agent !== agentPre2) return res;
      return { ...res, sections: res.sections.filter(s => s.name !== 'tool-search:guidance') };
    }, { prepend: true });
    const stepPre2b = ToolStep.capture(ctx.tools, agentPre2);
    const asmPre2b = await ctx.systemPrompt.assemble({ session: sessionPre2, scope: agentPre2, agent: agentPre2, toolStep: stepPre2b });
    offLaterPrepend2();
    const pre2bUpdates = asmPre2b.systemUpdates(false);
    applySystemUpdates(sessionPre2, pre2bUpdates, 2);
    const pre2bText = pre2bUpdates.flatMap(u => u.message.content.map(b => b.text)).join('\n');
    assert.match(pre2bText, /tool-search:catalog no longer apply/);
    assert.match(pre2bText, /tool-search:guidance no longer apply/);
    assert.ok(asmPre2b.tools.some(tool => tool.name === 'plugin_heavy_tool'));
    const [ranPre2b] = await execCalls(agentPre2, stepPre2b, [['plugin_heavy_tool', {}]]);
    assert.equal(ranPre2b.isError, false);

    // 11. Remote execution host (host:'independent') & host-registry origin wrapping on complete:true.
    assert.equal(ctx.tools.get('tool_search', agent1)?.host, 'independent', 'wrapped searchTool declares host:independent');
    let remoteHeavyCalls = 0;
    const unregRemoteHeavy = ctx.tools.register({
      name: 'plugin_remote_heavy', description: 'Bound tool running on remote host', host: 'bound',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: toolOut, execute: async () => { remoteHeavyCalls += 1; return 'remote-ok'; },
    });
    const sessionHost = await createRealSession('ts-session-host');
    const agentHost = { id: 'agent-host', session: sessionHost };
    const scopeHost = createScope(owner.ctx, agentHost);
    states.push(scopeHost);
    agentHost.ctx = scopeHost.ctx;
    let currentRemoteHost = { id: 'mock-remote', cwd: '/remote' };
    const wrappedCache = new WeakMap();
    const wrapHostDef = def => {
      // Simulate both standard EntryStyle (leaves independent untouched) and custom
      // host registries that still wrap via `origin` (testing unwrapToolDef).
      let copy = wrappedCache.get(def);
      if (!copy) {
        copy = Object.create(Object.getPrototypeOf(def), {
          ...Object.getOwnPropertyDescriptors(def),
          origin: { value: def, enumerable: true, configurable: true, writable: false },
          resolveHost: { value: () => currentRemoteHost, enumerable: true, configurable: true, writable: false },
        });
        wrappedCache.set(def, copy);
      }
      return copy;
    };
    let hostRoots = null;
    let enumerations = 0, lookups = 0;
    const mockHostRegistry = {
      register() { throw new Error('host registry has no tools'); },
      include(roots) { hostRoots = roots; return () => { if (hostRoots === roots) hostRoots = null; }; },
      get(name, sc) { lookups++; const d = hostRoots?.get(name, sc); return d ? wrapHostDef(d) : undefined; },
      getAll(sc) { enumerations++; return (hostRoots?.getAll(sc) ?? []).map(wrapHostDef); },
    };
    const unsetHosts = scopeHost.ctx.tools.setHosts(mockHostRegistry);
    const stepRemote = ToolStep.capture(ctx.tools, agentHost);
    enumerations = lookups = 0;
    for (let i = 0; i < 32; i++) {
      assert.ok(ctx.tools.checkGuards({ name: 'plugin_heavy_tool', agent: agentHost, toolStep: stepRemote }));
    }
    assert.deepEqual({ enumerations, lookups }, { enumerations: 0, lookups: 32 }, 'one live scoped lookup per guard');
    const [remoteSearch] = await execCalls(agentHost, stepRemote, [['tool_search', { query: 'select:browser_snapshot' }]]);
    assert.equal(remoteSearch.isError, false, 'tool_search runs cleanly when active execution host is remote (no HOST_UNSUPPORTED)');
    // Local switch + complete:true strips tool_search even when wrapped with an `origin` copy.
    currentRemoteHost = undefined;
    const removeHostComplete = scopeHost.ctx.systemPrompt.section({ name: 'host:exclusive', order: 1, text: 'HOST EXCL', complete: true, interpolate: false });
    const stepHostExcl = ToolStep.capture(ctx.tools, agentHost);
    const asmHostExcl = await ctx.systemPrompt.assemble({ session: sessionHost, scope: agentHost, agent: agentHost, toolStep: stepHostExcl });
    assert.equal(asmHostExcl.tools.some(tool => tool.name === 'tool_search'), false, 'complete:true under origin-wrapping host registry strips tool_search');
    const [ranRemoteHeavy] = await execCalls(agentHost, stepHostExcl, [['plugin_remote_heavy', {}]]);
    assert.equal(ranRemoteHeavy.isError, false);
    assert.equal(remoteHeavyCalls, 1);
    removeHostComplete();
    unsetHosts();
    unregRemoteHeavy();

    // 12. Overlapping dispose() during assemble's loadingPolicy resolves cleanly without TypeError.
    const sessionRace = await createRealSession('ts-session-race');
    const agentRace = { id: 'agent-race', session: sessionRace };
    const scopeRace = createScope(owner.ctx, agentRace);
    states.push(scopeRace);
    agentRace.ctx = scopeRace.ctx;
    const origLoadingPolicy = service.loadingPolicy;
    let triggeredDispose = false;
    service.loadingPolicy = function (...args) {
      const res = origLoadingPolicy.apply(this, args);
      if (!triggeredDispose) {
        triggeredDispose = true;
        void service.toolSearchRuntime.dispose();
      }
      return res;
    };
    const stepRace = ToolStep.capture(ctx.tools, agentRace);
    const asmRace = await ctx.systemPrompt.assemble({ session: sessionRace, scope: agentRace, agent: agentRace, toolStep: stepRace });
    service.loadingPolicy = origLoadingPolicy;
    assert.ok(Array.isArray(asmRace.tools), 'overlapping dispose during assemble resolves without TypeError');
    // Re-activate clean modern runtime via companion reload before testing settings + non-configurable chain.
    await companion.dispose();
    const companionForChain = await mount(enhanced, { toolboxManifestPath: upstreamManifest });
    await Promise.all([...ctx.registry.values()].flatMap(registration => [...registration.fibers].map(fiber => fiber.await())));

    // 13. Non-configurable third-party forwarding decorator on systemPrompt.assemble: updateToolSearchSettings still succeeds genuinely.
    const innerAssemble = spOriginal.assemble;
    let thirdPartyCalls = 0;
    const thirdPartyAssemble = function (...args) {
      thirdPartyCalls += 1;
      return innerAssemble.apply(this, args);
    };
    // Test on a separate isolated context so we don't freeze spOriginal for step 14's unload check.
    const stepChainBefore = thirdPartyCalls;
    Object.defineProperty(spOriginal, 'assemble', { value: thirdPartyAssemble, configurable: true, writable: true, enumerable: false });
    const updatedChain = await service.updateToolSearchSettings({ settings: { maxResults: 9 } });
    assert.equal(updatedChain.settings.maxResults, 9);
    assert.equal(service.toolSearchRuntime.status().generation, 'modern');
    assert.equal(service.toolSearchRuntime.status().generationAssumed, false);
    assert.ok(ctx.tools.get('tool_search', agent1), 'tool_search remains registered after chained settings update');
    const stepAfterChain = ToolStep.capture(ctx.tools, agent1);
    await ctx.systemPrompt.assemble({ session: session1, scope: agent1, agent: agent1, toolStep: stepAfterChain });
    assert.ok(thirdPartyCalls > stepChainBefore, 'third-party forwarding decorator stays intact in chain');
    Object.defineProperty(spOriginal, 'assemble', { value: innerAssemble, configurable: true, writable: true, enumerable: false });

    // 14. Clean unload retires previously admitted dynamic sections, restores upstream runtime & descriptors, and supports HMR reload.
    const sessionRetire = await createRealSession('ts-session-retire');
    const agentRetire = { id: 'agent-retire', session: sessionRetire };
    const scopeRetire = createScope(owner.ctx, agentRetire);
    states.push(scopeRetire);
    agentRetire.ctx = scopeRetire.ctx;
    const stepRet1 = ToolStep.capture(ctx.tools, agentRetire);
    const asmRet1 = await ctx.systemPrompt.assemble({ session: sessionRetire, scope: agentRetire, agent: agentRetire, toolStep: stepRet1 });
    applySystemUpdates(sessionRetire, asmRet1.systemUpdates(false), 1);

    await companionForChain.dispose();
    assert.deepEqual(Object.getOwnPropertyDescriptor(spOriginal, 'assemble'), assembleBefore, 'systemPrompt.assemble restored');
    assert.equal(service.updateToolSearchSettings, originalUpdateSettings, 'updateToolSearchSettings restored');
    assert.equal(service.toolSearchRuntime.status().generationAssumed, true, 'unload strictly restores upstream legacy runtime');
    assert.ok(ctx.tools.get('tool_search', agent1), 'restored upstream runtime still provides tool_search while Original is active');
    const stepRet2 = ToolStep.capture(ctx.tools, agentRetire);
    const asmRet2 = await ctx.systemPrompt.assemble({ session: sessionRetire, scope: agentRetire, agent: agentRetire, toolStep: stepRet2 });
    const retireUpdates = asmRet2.systemUpdates(false);
    const retiredNames = retireUpdates.flatMap(u => (u.message.source?.sections ?? []).filter(s => s.state === 'retired').map(s => s.name));
    assert.ok(retiredNames.includes('tool-search:catalog'), 'companion unload retires committed tool-search:catalog');

    // 15. Mid-mount cancellation during slow SessionProjection.register rolls back cleanly so HMR re-mount works.
    const { installToolSearchCompat } = await import('../src/tool-search-compat.js');
    const { projectToolSchema } = await import('@deepseek-ai/dsh-tools');
    const spProj = ctx.get('sessionProjections')[Symbol.for('cordis.original')];
    const origRegisterProj = spProj.register.bind(spProj);
    let releaseGate;
    let gateReached;
    const gateEntered = new Promise(resolve => { gateReached = resolve; });
    spProj.register = def => {
      if (def?.key === 'toolSearchDiscoveries') {
        gateReached();
        return new Promise((resolve, reject) => {
          releaseGate = () => origRegisterProj(def).then(resolve, reject);
        });
      }
      return origRegisterProj(def);
    };
    let cancelFlag = false;
    const pendingMount = installToolSearchCompat(service, owner.ctx, {
      projectToolSchema,
      toolboxManifestPath: upstreamManifest,
      isCancelled: () => cancelFlag,
    });
    await gateEntered;
    cancelFlag = true;
    releaseGate();
    spProj.register = origRegisterProj;
    const noopDispose = await pendingMount;
    await noopDispose();
    assert.equal(service.toolSearchRuntime.status().generationAssumed, true, 'mid-mount cancel restores upstream runtime');
    assert.ok(ctx.tools.get('tool_search', agent1), 'mid-mount cancel leaves tool_search intact');

    // 15b. Concurrent updateToolSearchSettings during initial mount while projection registration is pending
    // must serialize into opsQueue and finish in `modern` (never regress to `legacy (assumed)`).
    let releaseRaceGate;
    let raceGateReached;
    const raceGateEntered = new Promise(resolve => { raceGateReached = resolve; });
    spProj.register = def => {
      if (def?.key === 'toolSearchDiscoveries') {
        spProj.register = origRegisterProj;
        raceGateReached();
        return new Promise((resolve, reject) => {
          releaseRaceGate = () => origRegisterProj(def).then(resolve, reject);
        });
      }
      return origRegisterProj(def);
    };
    const racingMount = installToolSearchCompat(service, owner.ctx, {
      projectToolSchema,
      toolboxManifestPath: upstreamManifest,
    });
    await raceGateEntered;
    const racingSave = service.updateToolSearchSettings({ settings: { maxResults: 6 } });
    releaseRaceGate();
    const [disposeRacing, savedDuringMount] = await Promise.all([racingMount, racingSave]);
    assert.equal(savedDuringMount.settings.maxResults, 6);
    assert.equal(service.toolSearchRuntime.status().generation, 'modern', 'concurrent save during initial mount stays modern');
    assert.equal(service.toolSearchRuntime.status().generationAssumed, false);
    assert.equal(service.toolSearchRuntime.settings.maxResults, 6);
    await disposeRacing();

    // HMR reload after mid-mount cancel/race activates modern cleanly!
    const companionReloaded = await mount(enhanced, { toolboxManifestPath: upstreamManifest });
    await Promise.all([...ctx.registry.values()].flatMap(registration => [...registration.fibers].map(fiber => fiber.await())));
    assert.equal(service.toolSearchRuntime.status().generation, 'modern');
    assert.equal(service.toolSearchRuntime.status().generationAssumed, false);
    assert.equal(service.toolSearchRuntime.settings.maxResults, 6, 'reloaded companion preserves settings');
    assert.ok(ctx.tools.get('tool_search', agent1), 'tool_search re-registered after HMR reload');

    // 16. Non-configurable writable third-party forwarding decorator (`configurable: false, writable: true`):
    // both settings update AND companion unload -> HMR reload keep modern active and real assemble() working!
    const preChainAssemble = spOriginal.assemble;
    let ncWrapperCalls = 0;
    Object.defineProperty(spOriginal, 'assemble', {
      value: function (...args) {
        ncWrapperCalls += 1;
        return preChainAssemble.apply(this, args);
      },
      configurable: false,
      writable: true,
      enumerable: false,
    });
    const updatedNc = await service.updateToolSearchSettings({ settings: { maxResults: 8 } });
    assert.equal(updatedNc.settings.maxResults, 8);
    assert.equal(service.toolSearchRuntime.status().generation, 'modern');
    assert.equal(service.toolSearchRuntime.status().generationAssumed, false);

    // Unload + HMR re-mount under `{ configurable: false, writable: true }` must re-activate modern AND filter tools!
    await companionReloaded.dispose();
    assert.equal(service.toolSearchRuntime.status().generationAssumed, true);
    const companionAfterNc = await mount(enhanced, { toolboxManifestPath: upstreamManifest });
    await Promise.all([...ctx.registry.values()].flatMap(registration => [...registration.fibers].map(fiber => fiber.await())));
    assert.equal(service.toolSearchRuntime.status().generation, 'modern', 'HMR reload under configurable:false,writable:true activates modern');
    assert.equal(service.toolSearchRuntime.status().generationAssumed, false);
    const sessionNc = await createRealSession('ts-session-nc');
    const agentNc = { id: 'agent-nc', session: sessionNc };
    const scopeNc = createScope(owner.ctx, agentNc);
    states.push(scopeNc);
    agentNc.ctx = scopeNc.ctx;
    const beforeNcCalls = ncWrapperCalls;
    const stepNc = ToolStep.capture(ctx.tools, agentNc);
    const asmNc = await ctx.systemPrompt.assemble({ session: sessionNc, scope: agentNc, agent: agentNc, toolStep: stepNc });
    assert.ok(ncWrapperCalls > beforeNcCalls, 'real assemble ran through non-configurable writable third-party decorator');
    assert.equal(asmNc.tools.some(tool => tool.name === 'plugin_heavy_tool'), false, 'modern filtering still works after HMR reload under non-configurable writable chain');

    await companionAfterNc.dispose();
    await originalFiber.dispose();
    assert.equal(ctx.tools.get('tool_search', agent1), undefined, 'unloading Original removes restored tool_search');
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

for (const { upstream, upstreamRoot } of providers)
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
  const local = { slots, layout, get: () => locale, effect: run => effects.push(run()) };
  const early = companion.apply(local);
  assert.equal(core.entries('sidebar.panellist').length, 0, 'no empty panel shortcut before provider activation');
  const release = core.register({ name: 'shell.overlay', id: 'mcp-fab' }, () => null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(core.entries('sidebar.panellist').length, 1, 'hot activation creates a single shortcut');
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(core.entries('sidebar.panellist').length, 0, 'provider removal withdraws the shortcut');
  early();
  const restoreOriginal = await original.apply(upstreamContext);
  try {
    const [footer] = core.entries('sidebar.footer.action');
    const [overlay] = core.entries('shell.overlay');
    assert.equal(footer.options.id, 'mcp-manager');
    assert.equal(overlay.options.id, 'mcp-fab');
    assert.ok(mounts[0].descriptors.some(row => row.namespace === 'toolboxMcp'));
    const originals = [footer.component, overlay.component];
    const removeEnhanced = companion.apply(local);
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
