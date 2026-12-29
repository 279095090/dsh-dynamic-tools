import { createActivationTool } from './activation-tool.js'
import { GROUPS } from './groups.js'

function activeGroupsOf(projection, agent) {
  return projection.stateOf(agent.session)?.activeGroups ?? []
}

/**
 * Mnemon delegated runs enforce their own tool allowlist and execution guard,
 * and their completion tool lives in the memory group. They cannot use
 * tool_activate to release a dynamic-tool gate, so keep memory tools visible
 * for host-owned sessions whose ids start with mnemon-.
 */
function isMnemonDelegatedAgent(agent) {
  const sessionId = agent.session?.header?.id ?? agent.id
  return typeof sessionId === 'string' && sessionId.startsWith('mnemon-')
}

/**
 * Hide each not-yet-active capability group with an Agent-scoped name filter.
 * Unlike shadow registrations, restrictions preserve every original tool
 * definition and its provider-specific `when` behavior, and also cover tools
 * registered after installation.
 */
export function createAgentInstaller(ctx, projection) {
  const records = new Map()

  function warn(record, message) {
    ctx.logger?.warn?.(`dynamic-tools: Agent ${record.agent.id}: ${message}`)
  }

  function callDisposer(record, dispose, label) {
    if (typeof dispose !== 'function') return
    try {
      const result = dispose()
      if (result && typeof result.then === 'function') {
        void result.catch((error) => warn(record, `${label} cleanup failed: ${error instanceof Error ? error.message : String(error)}`))
      }
    } catch (error) {
      warn(record, `${label} cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function releaseGroup(record, groupId) {
    const dispose = record.groupDisposers.get(groupId)
    if (dispose === undefined) return
    record.groupDisposers.delete(groupId)
    callDisposer(record, dispose, `group ${groupId}`)
  }

  function syncActivations(record) {
    if (record.disposed) return
    const active = new Set(activeGroupsOf(projection, record.agent))
    for (const groupId of [...record.groupDisposers.keys()]) {
      if (active.has(groupId)) releaseGroup(record, groupId)
    }
  }

  function scheduleSync(record) {
    if (record.disposed || record.syncQueued) return
    record.syncQueued = true
    // Let SessionData projection listeners fold the tool/result first.
    queueMicrotask(() => {
      record.syncQueued = false
      syncActivations(record)
    })
  }

  function warnAboutOwnMappings(record) {
    if (record.disposed) return
    // DSH 0.4 scopes `tools.names()` and keeps it private, so read visibility
    // through the public `getRegistration(name, scope)` lookup instead. An
    // Agent-owned registration still resolves while a denied inherited tool
    // reads as absent, which is exactly the difference worth reporting.
    for (const groupId of record.groupDisposers.keys()) {
      const group = GROUPS.find((candidate) => candidate.id === groupId)
      if (group === undefined) continue
      for (const name of group.tools) {
        if (record.warnedOwn.has(name)) continue
        let definition
        try {
          definition = record.agent.ctx.tools.getRegistration(name, record.agent)
        } catch {
          continue
        }
        if (definition === undefined) continue
        record.warnedOwn.add(name)
        warn(record, `cannot defer Agent-owned "${name}"; leaving it available`)
      }
    }
  }

  function install(agent) {
    if (records.has(agent)) return
    const record = {
      agent,
      groupDisposers: new Map(),
      disposers: [],
      warnedOwn: new Set(),
      syncQueued: false,
      disposed: false,
      cleanup: undefined,
    }
    records.set(agent, record)
    record.cleanup = agent.ctx.effect(() => {
      record.disposers.push(agent.ctx.tools.register(createActivationTool((session) => projection.stateOf(session))))
      record.disposers.push(agent.ctx.systemPrompt.section({
        name: 'dynamic-tools:policy',
        order: 450,
        text: 'Some tools are deferred by capability group. When a task needs one, call tool_activate with the smallest necessary group(s), then use the newly visible tools on the next model step. Core tools need no activation. Activated groups remain stable for this session.',
      }))

      const active = new Set(activeGroupsOf(projection, agent))
      for (const group of GROUPS) {
        if (active.has(group.id)) continue
        if (group.id === 'memory' && isMnemonDelegatedAgent(agent)) continue
        try {
          const dispose = agent.ctx.tools.restrict({ deny: [...group.tools] })
          record.groupDisposers.set(group.id, dispose)
        } catch (error) {
          warn(record, `cannot restrict group ${group.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      record.disposers.push(agent.ctx.on('session/event', (session, event) => {
        if (session !== agent.session || event.type !== 'tool/result') return
        scheduleSync(record)
      }))
      warnAboutOwnMappings(record)

      return () => {
        record.disposed = true
        for (const groupId of [...record.groupDisposers.keys()]) releaseGroup(record, groupId)
        for (const dispose of record.disposers.splice(0).reverse()) callDisposer(record, dispose, 'agent')
        records.delete(agent)
      }
    }, 'dynamic-tools.agent')
  }

  function reconcileAll() {
    for (const record of [...records.values()]) {
      syncActivations(record)
      warnAboutOwnMappings(record)
    }
  }

  async function remove(agent) {
    const record = records.get(agent)
    if (record === undefined) return
    records.delete(agent)
    await record.cleanup?.()
  }

  async function dispose() {
    for (const agent of [...records.keys()]) await remove(agent)
  }

  return { install, reconcileAll, remove, dispose, records, syncActivations }
}
