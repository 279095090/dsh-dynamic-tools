import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, inject } from '../index.js'
import { ACTIVATE_TOOL, CORE_TOOLS, GROUPS, GROUP_IDS, TOOL_GROUPS } from '../groups.js'
import { createAgentInstaller } from '../runtime.js'
import {
  activationStateSchema,
  applyActivationEvent,
  createActivationProjectionDefinition,
  emptyActivationState,
} from '../state.js'

const packageDir = fileURLToPath(new URL('../', import.meta.url))
const outputDir = path.join(packageDir, 'tests')
const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
const checks = []
const passed = (name) => checks.push({ name, status: 'passed' })
const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

// Packaging and the reviewed upgrade boundary.
assert.equal(packageJson.type, 'module')
assert.equal(packageJson.engines.dsh, '^0.4.0-rc.1')
for (const relative of packageJson.files) {
  if (relative === 'locale') continue
  assert.ok(fs.readFileSync(path.join(packageDir, relative), 'utf8').length > 0, relative)
}
for (const locale of ['en', 'zh']) {
  const data = JSON.parse(fs.readFileSync(path.join(packageDir, `locale/${locale}.json`), 'utf8'))
  assert.ok(data.meta.title && data.meta.description)
}
const icon = fs.readFileSync(path.join(packageDir, 'icon.svg'), 'utf8')
assert.match(icon, /width="36" height="36" viewBox="0 0 36 36"/)
assert.doesNotMatch(icon, /<(script|style|image|foreignObject)\b/)
passed('package metadata, version range, locales, and SVG')

// Every copied Standard row is unchanged except the added dynamic-tools row.
assert.ok(process.env.DSH_INSTALL_DIR)
const standardPath = path.join(path.dirname(process.env.DSH_INSTALL_DIR), 'dsh-web-app/presets/standard.patch.yml')
const standard = fs.readFileSync(standardPath, 'utf8')
const dynamicPatch = fs.readFileSync(path.join(packageDir, 'cordis.patch.yml'), 'utf8')
const startMarker = '          - id: persona'
const dynamicEndMarker = '          - id: dynamic-tools'
const standardBody = standard.slice(standard.indexOf(startMarker)).trimEnd()
const dynamicBody = dynamicPatch.slice(dynamicPatch.indexOf(startMarker), dynamicPatch.indexOf(dynamicEndMarker)).trimEnd()
const withoutComments = (text) => text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).map((line) => line.trimEnd()).join('\n').trimEnd()
assert.equal(withoutComments(dynamicBody), withoutComments(standardBody))
assert.match(dynamicPatch, /id: standard-dynamic-tools/)
assert.match(dynamicPatch, /name: '@local\/dsh-dynamic-tools'/)
passed('all original Standard plugin/tool rows preserved')

const grouped = GROUPS.flatMap((group) => group.tools)
assert.equal(new Set(grouped).size, grouped.length, 'duplicate deferred mapping')
assert.equal(new Set(CORE_TOOLS).size, CORE_TOOLS.length, 'duplicate core mapping')
for (const name of CORE_TOOLS) assert.equal(TOOL_GROUPS.has(name), false, `${name} is both core and deferred`)
passed('tool group mappings are unique and core/deferred sets are disjoint')

// Pure durable fold: success activates, failure does not, replay is deterministic.
const definition = createActivationProjectionDefinition()
assert.equal(definition.key, 'dynamicToolGroups')
assert.equal(definition.stateVersion, 1)
const call = (callId, groups) => ({ type: 'tool/call', data: { callId, name: ACTIVATE_TOOL, arguments: JSON.stringify({ groups }) } })
const result = (callId, isError = false) => ({
  type: 'tool/result',
  data: { message: { toolCallId: callId, source: { kind: 'tool', callId }, ...isError ? { isError: true } : {} } },
})
let replayed = emptyActivationState()
replayed = applyActivationEvent(replayed, call('call-web', ['web', 'web']))
assert.deepEqual(replayed.activeGroups, [])
replayed = applyActivationEvent(replayed, result('call-web'))
assert.deepEqual(replayed.activeGroups, ['web'])
replayed = applyActivationEvent(replayed, call('call-jobs', ['jobs']))
replayed = applyActivationEvent(replayed, result('call-jobs', true))
assert.deepEqual(replayed.activeGroups, ['web'])
assert.deepEqual(replayed.pendingActivations, {})
replayed = applyActivationEvent(replayed, call('call-memory', ['memory', 'web']))
replayed = applyActivationEvent(replayed, result('call-memory'))
assert.deepEqual(replayed.activeGroups, ['memory', 'web'])
assert.equal(activationStateSchema.parse(replayed), replayed)
let replayCopy = emptyActivationState()
for (const event of [call('call-web', ['web', 'web']), result('call-web'), call('call-jobs', ['jobs']), result('call-jobs', true), call('call-memory', ['memory', 'web']), result('call-memory')]) {
  replayCopy = applyActivationEvent(replayCopy, event)
}
assert.deepEqual(replayCopy, replayed)
assert.throws(() => activationStateSchema.parse({ activeGroups: ['unknown'], pendingActivations: {} }))
const untouched = emptyActivationState()
assert.equal(applyActivationEvent(untouched, { type: 'turn/start', data: {} }), untouched)
passed('durable activation fold, failed calls, idempotence, replay, and schema validation')

function tool(name) {
  return { name, description: `original ${name}`, parameters: { type: 'object' }, marker: `original:${name}` }
}

class FakeTools {
  constructor(definitions) {
    this.globals = new Map(definitions.map((definition) => [definition.name, definition]))
  }

  names(agent) {
    return {
      restrictable: new Set(this.globals.keys()),
      known: new Set([...this.globals.keys(), ...agent.local.keys()]),
    }
  }

  register(agent, definition) {
    if (agent.local.has(definition.name)) throw new Error(`tool "${definition.name}" is already registered in this scope`)
    agent.local.set(definition.name, definition)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (agent.local.get(definition.name) === definition) agent.local.delete(definition.name)
    }
  }

  restrict(agent, filter) {
    if (!filter.allow && !filter.deny) throw new Error('restriction requires allow or deny')
    const restriction = {
      allow: filter.allow === undefined ? undefined : new Set(filter.allow),
      deny: filter.deny === undefined ? undefined : new Set(filter.deny),
    }
    agent.restrictions.add(restriction)
    let active = true
    return () => {
      if (!active) return
      active = false
      agent.restrictions.delete(restriction)
    }
  }

  visible(agent) {
    const visible = new Set(agent.local.keys())
    for (const name of this.globals.keys()) {
      let admitted = true
      for (const restriction of agent.restrictions) {
        if (restriction.deny?.has(name)) admitted = false
        if (restriction.allow && !restriction.allow.has(name)) admitted = false
      }
      if (admitted) visible.add(name)
    }
    return [...visible]
  }

  // DSH 0.4 resolves one visible registration as a scope sees it: a nearer
  // (Agent-owned) contribution shadows farther ones, and a restricted
  // inherited tool reads as absent.
  getRegistration(name, scope) {
    const own = scope.local.get(name)
    if (own !== undefined) return own
    let admitted = true
    for (const restriction of scope.restrictions) {
      if (restriction.deny?.has(name)) admitted = false
      if (restriction.allow && !restriction.allow.has(name)) admitted = false
    }
    if (!admitted) return undefined
    return this.globals.get(name)
  }
}

function makeAgent(tools, id, state = emptyActivationState()) {
  const agent = {
    id,
    local: new Map(),
    restrictions: new Set(),
    session: { state },
    cleanups: [],
    sections: new Map(),
    sessionListeners: new Set(),
  }
  agent.ctx = {
    tools: {
      register: (definition) => tools.register(agent, definition),
      restrict: (filter) => tools.restrict(agent, filter),
      names: () => tools.names(agent),
      getRegistration: (name, scope) => tools.getRegistration(name, scope),
    },
    systemPrompt: {
      section: (section) => {
        agent.sections.set(section.name, section)
        return () => agent.sections.delete(section.name)
      },
    },
    on: (name, listener) => {
      assert.equal(name, 'session/event')
      agent.sessionListeners.add(listener)
      return () => agent.sessionListeners.delete(listener)
    },
    effect: (setup) => {
      const cleanup = setup()
      let active = true
      const dispose = async () => {
        if (!active) return
        active = false
        await cleanup?.()
      }
      agent.cleanups.push(dispose)
      return dispose
    },
  }
  agent.emitSessionEvent = (event) => {
    for (const listener of [...agent.sessionListeners]) listener(agent.session, event)
  }
  return agent
}

async function visibleNames(tools, agent) {
  return tools.visible(agent).sort()
}

async function activateThroughResult(agent, callId, groups, isError = false) {
  agent.session.state = applyActivationEvent(agent.session.state, call(callId, groups))
  agent.session.state = applyActivationEvent(agent.session.state, result(callId, isError))
  agent.emitSessionEvent(result(callId, isError))
  await flushMicrotasks()
}

const initialNames = [
  ...CORE_TOOLS,
  ...GROUPS.flatMap((group) => group.tools).filter((name) => name !== 'mnemon_related'),
  'custom_future',
]
const tools = new FakeTools([...new Set(initialNames)].map(tool))
const warnings = []
const ctx = {
  tools,
  logger: { warn: (message) => warnings.push(message) },
}
const projection = { stateOf: (session) => session.state }
const installer = createAgentInstaller(ctx, projection)
const agentA = makeAgent(tools, 'A')
const agentB = makeAgent(tools, 'B')
installer.install(agentA)
installer.install(agentB)

const initialVisible = await visibleNames(tools, agentA)
assert.deepEqual(initialVisible, [...CORE_TOOLS, ACTIVATE_TOOL, 'custom_future'].sort())
assert.equal(initialVisible.length, CORE_TOOLS.length + 2)
assert.equal(initialVisible.includes('web_search'), false)
assert.equal(initialVisible.includes('mnemon_recall'), false)
assert.equal(initialVisible.includes('schedule_create'), false)
assert.ok(agentA.sections.has('dynamic-tools:policy'))
passed('default catalog exposes only core + activation; deferred tools are denied by name')

const activationDefinition = agentA.local.get(ACTIVATE_TOOL)
assert.equal(activationDefinition.parameters.type, 'object')
await assert.rejects(() => activationDefinition.execute({ groups: [] }, { agent: agentA, signal: new AbortController().signal }))
await assert.rejects(() => activationDefinition.execute({ groups: ['not-a-group'] }, { agent: agentA, signal: new AbortController().signal }))
const activationValue = await activationDefinition.execute({ groups: ['web'] }, { agent: agentA, signal: new AbortController().signal })
assert.deepEqual(activationValue, { activeGroups: ['web'], newlyActivated: ['web'] })
await activateThroughResult(agentA, 'live-web', ['web'])
assert.ok((await visibleNames(tools, agentA)).includes('web_search'))
assert.ok((await visibleNames(tools, agentA)).includes('web_fetch'))
assert.equal((await visibleNames(tools, agentB)).includes('web_search'), false)
assert.equal(agentA.local.has('web_search'), false)
assert.equal(tools.globals.get('web_search').marker, 'original:web_search')
assert.equal(installer.records.get(agentA).groupDisposers.has('web'), false)
assert.equal(installer.records.get(agentB).groupDisposers.has('web'), true)
const repeated = await activationDefinition.execute({ groups: ['web'] }, { agent: agentA, signal: new AbortController().signal })
assert.deepEqual(repeated.newlyActivated, [])
passed('activation releases one group restriction without replacing original definitions; Agent isolation holds')

// Name restrictions cover late registration, removal, and replacement.
assert.equal(TOOL_GROUPS.has('office_render'), false)
assert.equal(TOOL_GROUPS.has('office_convert'), false)
assert.equal(TOOL_GROUPS.has('office_recalculate'), false)
tools.globals.set('mnemon_related', tool('mnemon_related'))
installer.reconcileAll()
assert.equal(agentA.local.has('mnemon_related'), false)
assert.equal((await visibleNames(tools, agentA)).includes('mnemon_related'), false)
await activateThroughResult(agentA, 'live-memory', ['memory'])
assert.ok((await visibleNames(tools, agentA)).includes('mnemon_related'))
tools.globals.delete('mnemon_related')
installer.reconcileAll()
assert.equal((await visibleNames(tools, agentA)).includes('mnemon_related'), false)
tools.globals.set('mnemon_related', { ...tool('mnemon_related'), marker: 'replacement:mnemon_related' })
installer.reconcileAll()
assert.ok((await visibleNames(tools, agentA)).includes('mnemon_related'))
assert.ok((await visibleNames(tools, agentA)).includes('custom_future'))
passed('late registration, removal, replacement, unknown fail-open tools, and Office skill gates')

// An Agent-only mapped registration is exempt from inherited restrictions.
const inheritedPluginManager = tools.globals.get('plugin_manager')
tools.globals.delete('plugin_manager')
const agentC = makeAgent(tools, 'C')
tools.register(agentC, tool('plugin_manager'))
installer.install(agentC)
assert.ok(warnings.some((message) => message.includes('plugin_manager')))
assert.ok((await visibleNames(tools, agentC)).includes('plugin_manager'))
assert.ok((await visibleNames(tools, agentC)).includes(ACTIVATE_TOOL))
passed('Agent-only mapped registration fails open with a diagnostic')

await installer.remove(agentA)
assert.equal(agentA.local.size, 0)
assert.equal(agentA.restrictions.size, 0)
assert.equal(agentA.sessionListeners.size, 0)
assert.equal(installer.records.has(agentA), false)
assert.equal(installer.records.get(agentB).groupDisposers.has('web'), true)
await installer.dispose()
assert.equal(installer.records.size, 0)
assert.equal(agentB.local.size, 0)
assert.equal(agentB.restrictions.size, 0)
assert.equal(agentC.local.size, 1)
assert.equal(agentC.local.get('plugin_manager').marker, 'original:plugin_manager')
tools.globals.set('plugin_manager', inheritedPluginManager)
passed('per-agent and plugin disposal restore inherited tools without affecting peers')

// Root composition handles direct creation, existing agents, and preset switching.
const listeners = new Map()
let rootCleanup
const liveAgents = new Map()
let composedPreset = 'standard-dynamic-tools'
const existing = makeAgent(tools, 'existing-blank')
liveAgents.set(existing.id, existing)
const rootCtx = {
  sessionProjections: {
    register: async (unit) => {
      assert.equal(unit.key, 'dynamicToolGroups')
      return { stateOf: (session) => session.state }
    },
  },
  tools,
  agents: {
    list: () => [...liveAgents.values()],
    get: (id) => liveAgents.get(id),
  },
  agentPresets: { composedPreset: () => composedPreset },
  logger: ctx.logger,
  on: (name, listener) => listeners.set(name, listener),
  effect: (setup) => {
    rootCleanup = setup()
    return () => {}
  },
}
await apply(rootCtx)
assert.deepEqual([...listeners.keys()].sort(), ['agent-preset/selected', 'agent/created', 'agent/disposed', 'tools/change'])
assert.deepEqual(inject, ['tools', 'sessionProjections', 'systemPrompt', 'agents', 'agentPresets'])
assert.ok(rootCleanup)
assert.ok((await visibleNames(tools, existing)).includes(ACTIVATE_TOOL))
assert.equal((await visibleNames(tools, existing)).includes('web_search'), false)
passed('plugin activation synchronizes an already-existing matching blank Agent')

composedPreset = 'standard'
await listeners.get('agent-preset/selected')(existing.id)
assert.equal(existing.local.size, 0)
assert.equal(existing.restrictions.size, 0)
composedPreset = 'standard-dynamic-tools'
await listeners.get('agent-preset/selected')(existing.id)
assert.ok((await visibleNames(tools, existing)).includes(ACTIVATE_TOOL))
assert.equal((await visibleNames(tools, existing)).includes('web_search'), false)
passed('blank-session selection installs gates and switching away removes them')

// Registry.recompose emits tools/change after rebinding an existing Agent;
// agent-preset/selected itself is appended to the Session log, not emitted here.
composedPreset = 'standard'
await listeners.get('tools/change')()
await flushMicrotasks()
assert.equal(existing.local.size, 0)
assert.equal(existing.restrictions.size, 0)
composedPreset = 'standard-dynamic-tools'
await listeners.get('tools/change')()
await flushMicrotasks()
assert.ok((await visibleNames(tools, existing)).includes(ACTIVATE_TOOL))
assert.equal((await visibleNames(tools, existing)).includes('web_search'), false)
passed('tools/change after preset recompose installs or removes existing-Agent gates')

const direct = makeAgent(tools, 'direct-dynamic')
liveAgents.set(direct.id, direct)
listeners.get('agent/created')({ agent: direct })
assert.ok((await visibleNames(tools, direct)).includes(ACTIVATE_TOOL))
assert.equal((await visibleNames(tools, direct)).includes('web_search'), false)
passed('direct creation with the Dynamic preset installs gates before the first step')

const mnemonChild = makeAgent(tools, 'mnemon-run-v1-test')
liveAgents.set(mnemonChild.id, mnemonChild)
listeners.get('agent/created')({ agent: mnemonChild })
const mnemonVisible = await visibleNames(tools, mnemonChild)
assert.ok(mnemonVisible.includes('mnemon_memory_bodies'))
assert.ok(mnemonVisible.includes('mnemon_subagent_result'))
assert.equal(mnemonVisible.includes('web_search'), false)
assert.equal(mnemonVisible.includes('schedule_create'), false)

const ordinaryChild = makeAgent(tools, 'session-ordinary-child')
liveAgents.set(ordinaryChild.id, ordinaryChild)
listeners.get('agent/created')({ agent: ordinaryChild })
assert.equal((await visibleNames(tools, ordinaryChild)).includes('mnemon_memory_bodies'), false)
passed('Mnemon delegated children keep memory tools visible without ungating other subagents')

const resumedState = emptyActivationState()
resumedState.activeGroups = ['web']
const resumed = makeAgent(tools, 'resumed-dynamic', resumedState)
liveAgents.set(resumed.id, resumed)
listeners.get('agent/created')({ agent: resumed })
assert.ok((await visibleNames(tools, resumed)).includes('web_search'))
assert.equal((await visibleNames(tools, resumed)).includes('schedule_create'), false)
passed('resume/replay state releases previously activated groups during installation')

await rootCleanup()
assert.equal(existing.local.size, 0)
assert.equal(direct.local.size, 0)
assert.equal(resumed.local.size, 0)
assert.equal(mnemonChild.local.size, 0)
assert.equal(mnemonChild.restrictions.size, 0)
assert.equal(ordinaryChild.local.size, 0)
assert.equal(ordinaryChild.restrictions.size, 0)

const report = {
  status: 'passed',
  dshVersion: packageJson.engines.dsh,
  testedDshVersion: '0.4.0-rc.1',
  coreOriginalToolCount: CORE_TOOLS.length,
  activationToolCount: 1,
  expectedDefaultFakeCatalogTools: CORE_TOOLS.length + 2,
  groups: GROUPS.map((group) => ({ id: group.id, mappedTools: group.tools.length, tools: group.tools })),
  checks,
}
fs.writeFileSync(path.join(outputDir, 'verification.json'), `${JSON.stringify(report, null, 2)}\n`)
console.log(JSON.stringify(report, null, 2))
