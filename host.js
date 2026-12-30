import { realpathSync } from 'node:fs';
import { toolDenial, sideEffectApprovalReason } from './lib/local-policy.js';
import { installStartupTimeout } from './src/startup-timeout.js';
import { installToolSearchCompat } from './src/tool-search-compat.js';
import { installLiteralSearch } from './src/session-literal.js';
import { installIndependentSearch, installNativePresentation } from './src/standalone-search.js';
export const name = 'toolbox-enhanced';
export const inject = ['tools', 'sandboxPolicy'];
export function apply(ctx, config) {
  ctx.inject(['loader', 'tools', 'sessions', 'sessionQuery'], installLiteralSearch);
  ctx.inject(['loader', 'tools', 'systemPrompt'], scope => installIndependentSearch(scope, config));
  ctx.tools.guard(exec => toolDenial(exec.name, ctx.sandboxPolicy.resolve({ session: exec.agent?.session }).mode, exec.arguments ?? {}));
  ctx.on('tools/pre-execute', async (exec, next) => {
    const mode = ctx.sandboxPolicy.resolve({ session: exec.agent?.session }).mode;
    const denial = toolDenial(exec.name, mode, exec.arguments ?? {});
    if (denial) return { kind: 'deny', reason: denial };
    const reason = sideEffectApprovalReason(exec.name, exec.arguments ?? {}, mode);
    if (reason) return { kind: 'ask', reason };
    return next();
  });
  // Original bundle alone owns toolboxMcp/skillsManager and its update RPC.
  ctx.inject(['toolboxMcp', 'loader'], async scope => {
    const service = scope.get('toolboxMcp')[Symbol.for('cordis.original')];
    scope.effect(() => installStartupTimeout(service, scope), 'toolbox-enhanced: protect startup timeout');
    // The registry-aware gateway owns discovery, visibility and tool inventory.
    // Never inject legacy registry methods into its feature detection.
    if (typeof service.toolSearchRuntime?.nativeDeferralFor === 'function') {
      scope.effect(() => installNativePresentation(scope, service), 'toolbox-enhanced: align native declarations');
      return;
    }
    // Toolbox 1.16 still reads ctx.tools.schemas() in list/status/tools and
    // workspace excludes. Adapt only this gateway's property reads, including
    // Cordis calls traced to its definition site. Never modify the Host registry.
    if (typeof ctx.tools.schemas !== 'function' && typeof ctx.tools.getAll === 'function') {
      let compatCancelled = false;
      let disposeToolSearchCompat = null;
      scope.effect(() => () => {
        compatCancelled = true;
        return disposeToolSearchCompat?.();
      }, 'toolbox-enhanced: adapt ToolSearch for 0.3.0+');
      const { projectToolSchema } = await scope.loader.import('@deepseek-ai/dsh-tools');
      let isJsonValue;
      if (!compatCancelled && typeof service.collectAvailableTools === 'function') {
        try { ({ isJsonValue } = await scope.loader.import('@deepseek-ai/dsh-util-values')); } catch { /* Older Host. */ }
      }
      if (compatCancelled) return;
      // A traced .tools read may already have passed through internal/get.
      const adapted = Symbol('toolbox-enhanced: adapted tools');
      const handler = {
        get(target, property) {
          if (property === adapted) return true;
          if (property === 'schemas') return key => target.getAll(key).map(tool => projectToolSchema(tool, true));
          if (property === 'definitions') return key => target.getAll(key);
          return Reflect.get(target, property);
        },
      };
      const adapt = tools => tools[adapted] ? tools : new Proxy(tools, handler);
      const gateway = service.ctx;
      scope.on('internal/get', (caller, key, _error, next) => {
        const tools = next();
        if (key !== 'tools' || (caller[Symbol.for('cordis.shadow')] ?? caller) !== gateway) return tools;
        return adapt(tools);
      });
      // Explicit get('tools') bypasses internal/get. The listener captured the
      // original gateway context; traced calls have a separate use-site shadow.
      {
        function replace(target, key, value) {
          const own = Object.getOwnPropertyDescriptor(target, key);
          scope.effect(() => {
            Object.defineProperty(target, key, { configurable: true, writable: true, value });
            return () => {
              if (target[key] !== value) return;
              if (own) Object.defineProperty(target, key, own);
              else delete target[key];
            };
          }, `toolbox-enhanced: restore ${key}`);
        }
        const get = function (key, ...args) {
          const value = this.reflect.get(key, ...args);
          if (key !== 'tools' || !value || (this[Symbol.for('cordis.shadow')] ?? this) !== gateway) return value;
          return adapt(value);
        };
        replace(gateway, 'get', get);
        // The original collector reads agent.ctx.tools.schemas directly. Keep
        // the agent untouched and complete the panel's read-only inventory
        // from its existing live set, under the agent's actual registry key.
        const collect = service.collectAvailableTools;
        if (typeof collect === 'function') replace(service, 'collectAvailableTools', function (options = {}) {
          const rows = collect.call(this, options);
          const { metadataOnly } = options;
          let seen;
          for (const agent of service.liveAgents ?? []) {
            if (options.wsPath !== undefined) {
              const cwd = agent.session?.header?.cwd;
              if (typeof cwd !== 'string' || !cwd) continue;
              try { if (realpathSync(cwd) !== options.wsPath) continue; } catch { continue; }
            }
            const tools = agent.ctx?.get('tools');
            if (!tools) continue;
            seen ??= new Set(rows.map(row => row.name));
            for (const tool of tools.getAll(agent)) {
              if (seen.has(tool.name)) continue;
              // Metadata still must pass the Host's lossless JSON check. Older
              // hosts without the validator keep the original snapshot path.
              const schema = metadataOnly && typeof isJsonValue === 'function' && isJsonValue(tool.parameters)
                ? tool : projectToolSchema(tool, true);
              rows.push(metadataOnly ? { name: schema.name, description: schema.description ?? '' } : schema);
              seen.add(tool.name);
            }
          }
          return rows;
        });
        for (const name of ['list', 'status', 'tools', 'collectAvailableTools', 'toolLoadingSettings', 'workspaceToolLoading',
          'getWorkspaceView', 'projectConnections', 'reconnectWorkspaceServer',
          'addWorkspaceServer', 'updateWorkspaceServer', 'removeWorkspaceServer', 'installWorkspaceBuiltins',
          'copyWorkspaceServers', 'importWorkspaceJson']) {
          const original = service[name];
          if (typeof original !== 'function') continue;
          replace(service, name, function (...args) {
            const caller = this.ctx;
            if (caller[Symbol.for('cordis.shadow')] !== gateway) return original.apply(this, args);
            const local = new Proxy(caller, {
              get(target, key) {
                if (key === 'get') return get.bind(target);
                if (key === 'tools') return adapt(target.tools);
                return Reflect.get(target, key);
              },
            });
            return original.apply(new Proxy(this, {
              get(target, key) { return key === 'ctx' ? local : Reflect.get(target, key); },
            }), args);
          });
        }
      }
      disposeToolSearchCompat = await installToolSearchCompat(service, scope, {
        projectToolSchema,
        toolboxManifestPath: config?.toolboxManifestPath,
        isCancelled: () => compatCancelled,
      });
      if (compatCancelled) {
        const pending = disposeToolSearchCompat;
        disposeToolSearchCompat = null;
        await pending?.();
      }
    }
  });
}
