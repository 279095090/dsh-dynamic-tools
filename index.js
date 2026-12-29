import { createAgentInstaller } from './runtime.js'
import { createActivationProjectionDefinition } from './state.js'

export const name = 'dynamic-tools'
export const PRESET_ID = 'standard-dynamic-tools'
export const inject = ['tools', 'sessionProjections', 'systemPrompt', 'agents', 'agentPresets']

/** Independent preset-scoped dynamic tool catalog; original tools stay mounted. */
export async function apply(ctx) {
  const projection = await ctx.sessionProjections.register(createActivationProjectionDefinition())
  const installer = createAgentInstaller(ctx, projection)
  const usesDynamicPreset = (agent) => ctx.agentPresets.composedPreset(agent.ctx) === PRESET_ID
  const reportSyncError = (agent, error) => {
    ctx.logger.warn(`dynamic-tools: Agent ${agent.id} preset synchronization failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const sync = async (agent) => {
    const dynamic = usesDynamicPreset(agent)
    if (dynamic) installer.install(agent)
    else await installer.remove(agent)
  }
  const syncSafely = (agent) => sync(agent).catch((error) => reportSyncError(agent, error))
  const syncAll = async () => {
    await Promise.all(ctx.agents.list().map(syncSafely))
    // Also refresh existing installations after late tool registrations.
    installer.reconcileAll()
  }

  // Direct creation binds the preset during setup, before agent/created.
  ctx.on('agent/created', ({ agent }) => {
    void syncSafely(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    void installer.remove(agent).catch((error) => reportSyncError(agent, error))
  })
  // Switching an existing blank Agent recomposes it without another created event.
  ctx.on('agent-preset/selected', (sessionId) => {
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return
    return syncSafely(agent)
  })
  // Skills and late providers can introduce mapped tools after agent creation.
  // recompose() emits this after binding a different preset, so it is also
  // the reliable existing-Agent switch path (the selection is a Session event).
  ctx.on('tools/change', () => {
    void syncAll()
  })
  // A blank Agent may already exist when this preset/plugin is first activated.
  ctx.effect(() => () => installer.dispose(), 'dynamic-tools.agents')
  await syncAll()
}
