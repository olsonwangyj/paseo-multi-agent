# P0 Architecture Specification 鈥?Paseo Orchestrator Kit

**Target directory** 鈥?`plugins/paseo-orchestrator-kit/`  
**Plugin ID** 鈥?`paseo-orchestrator-kit`  
**Display name** 鈥?Orchestrator Kit  
**Compatibility baseline** 鈥?Paseo 0.22.4  
**Architecture status** 鈥?Ready for implementation, subject to the SDK limitations documented below.

The design incorporates the updated requirement for **fully provider-agnostic operation**, including automatic model discovery, customizable role mappings, custom roles, automatic fallback, and user-selected council panelists.

All four modules operate independently. The plugin requires no Python installation, provider-specific authentication commands, external orchestration service, or predefined model catalog.

I inspected the requested reference implementation, workflow assets, installed TypeScript declarations, and matching 0.22.4 daemon implementation. I also performed in-memory TypeScript compatibility checks and Zod validation probes without writing files or launching agents.

---

# 1. Verified Paseo 0.22.4 API compatibility matrix

## 1.1 Critical compatibility findings

| Capability | Availability | Architectural decision |
|---|---|---|
| Native agent tools | Supported | Register through `agent.open.before` |
| Provider discovery | Supported | Use `paseo.providers` |
| Model and thinking-option discovery | Supported | Read model definitions dynamically |
| `paseo.usage` | **Absent** | Use `paseo.providers.listUsage()` |
| `paseo.providers.listProfiles()` | **Absent** | Discover provider catalogs directly |
| Per-account usage reports | Limited | Treat ambiguous account mappings conservatively |
| Composer pill | Supported | Declarative `addComposerPillItem` |
| Background agents | Supported | Use for temporary council participants |
| Structured timeline cards | Supported | Append plugin timeline items |
| System prompt injection | Supported conditionally | Check launch capabilities |
| Synchronous permission veto | **Absent** | Attempt asynchronous denial of pending permissions |
| Terminal creation interception | Supported | Waiting hook with limited coverage |
| Command execution interception | Supported for specific operations | Waiting hook for setup, teardown and port commands |
| Universal shell interception | **Absent** | Document enforcement boundaries |
| Agent run cancellation method | **Absent on `PaseoAgentHandle`** | Archive owned temporary agents and reconcile failures |
| Notifications | Supported | Send sanitized notifications through `server.notifications` |

**Important version distinction:** The current [online plugin reference](https://paseo.sh/docs/reference/plugins.md) describes newer permission-decision behavior. The installed 0.22.4 declarations and daemon implementation both establish the non-waiting behavior specified below. The implementation must follow the installed version.

## 1.2 Declaration references

The following paths are relative to the reference plugin's `node_modules/@getpaseo/` directory.

| Reference | Relevant declarations |
|---|---|
| `plugin/dist/server/lifecycle.d.ts` | Hook names, requests, payloads, results and waiting policy |
| `plugin/dist/server/contracts.d.ts` | Server context, settings and handler contracts |
| `plugin/dist/server/agent-tools.d.ts` | Agent tool definition and execution context |
| `plugin/dist/server/notifications.d.ts` | Notification input and result |
| `plugin/dist/client/contracts.d.ts` | Client contributions and component properties |
| `plugin/dist/client/ui.d.ts` | `ComposerPill` |
| `plugin/dist/rpc.d.ts` | RPC and subscription definitions |
| `plugin/dist/settings.d.ts` | Settings definition and persistence contracts |
| `client/dist/index.d.ts` | Public `PaseoApi`, provider, agent and workspace interfaces |
| `client/dist/daemon-client-core.d.ts` | Agent completion results and send options |
| `protocol/dist/agent-types.d.ts` | Models, permission requests, tool details and timeline items |
| `protocol/dist/messages.d.ts` | Provider catalog, usage windows, workspace and agent payloads |
| `protocol/dist/agent-labels.d.ts` | Delegated-agent identification |

All three installed packages report version `0.22.4`.

## 1.3 Server lifecycle hooks

The verified registration contract is:

```ts
server.addHook(name, async (payload, context) => {
  // Return the result permitted by this hook.
})
```

`PluginHookContext` contains:

```ts
{
  paseo: PaseoApi
  signal: AbortSignal
}
```

Every handler returns a promise. Registration returns a removal function.

### Complete hook inventory

`plugin/dist/server/lifecycle.d.ts:201鈥?64`

| Hook | Waits | Payload | Permitted result |
|---|---:|---|---|
| `workspace.create.before` | Yes | `{ request }` | Replacement workspace creation request or `void` |
| `workspace.create.after` | No | `{ workspace }` | `void` |
| `workspace.archive.before` | Yes | `{ workspace }` | `{ warnings: PluginArchiveWarning[] }` or `void` |
| `workspace.archive.after` | No | `{ workspace }` | `void` |
| `worktree.create.before` | Yes | `{ request }` | Replacement `PluginWorktreeCreateRequest` or `void` |
| `worktree.create.after` | Yes | `{ worktree }` | `void` |
| `agent.create.before` | Yes | `{ request }` | Replacement agent creation request or `void` |
| `agent.create.after` | No | `{ agent }` | `void` |
| `agent.open.before` | Yes | `{ request }` | Replacement session-open request or `void` |
| `agent.close.after` | No | `{ agent }` | `void` |
| `agent.archive.after` | No | `{ agent, archivedAt }` | `void` |
| `agent.turn.before` | No | `{ agent, turnId }` | `void` |
| `agent.turn.after` | No | `{ agent, turnId, outcome }` | `void` |
| `agent.permission.before` | **No** | `{ agent, request }` | `void` |
| `agent.permission.after` | **No** | `{ agent, requestId, resolution }` | `void` |
| `terminal.create.before` | Yes | `{ request }` | Replacement terminal creation request or `void` |
| `command.run.before` | Yes | `{ request }` | Replacement command request or `void` |

Waiting hooks have a 30-second execution ceiling. A thrown error fails the corresponding operation, except for the special workspace archive warning behavior.

Notification hook errors do not prevent operations.

The proposed plugin needs only five primary hooks:

- `agent.open.before`
- `agent.permission.before`
- `agent.permission.after`
- `terminal.create.before`
- `command.run.before`

An optional `agent.archive.after` hook can accelerate council cleanup reconciliation.

No generic `agent.tool.before` hook exists in this version.

### Session-open payload

`PluginSessionOpenRequest`, `lifecycle.d.ts:163鈥?88`, contains:

```ts
{
  agentId: string
  workspaceId: string | null
  provider: string
  cwd: string
  reason: "create" | "resume" | "refresh" | "import"
  purpose: "interactive" | "history"
  readonly title: string | null
  readonly background: boolean
  readonly labels: Readonly<Record<string, string>>
  readonly metadata: Readonly<Record<string, JsonValue>>
  readonly capabilities: {
    tools: boolean
    disabledTools: readonly string[]
    appendSystemPrompt: boolean
    mcpServers: boolean
  }
  appendSystemPrompt?: string[]
  tools: AgentToolDefinition[]
  env: Record<string, string>
  mcpServers: NonNullable<AgentSessionConfig["mcpServers"]>
  wrap?: PluginLaunchWrap
}
```

`parentAgentId` is absent from this request. The verified parent label is `paseo.parent-agent-id`.

Return a complete replacement using object spread. Preserve immutable fields and existing contributions.

Never await an agent metadata write during its own opening hook. This can deadlock the opening operation.

## 1.4 Agent tools

`plugin/dist/server/agent-tools.d.ts`

```ts
defineAgentTool<Input extends z.ZodType>({
  name,
  title?,
  description,
  input,
  execute
}): AgentToolDefinition
```

The execution contract is:

```ts
execute(
  input: z.output<Input>,
  context: {
    agent: PluginHookAgent
    paseo: PaseoApi
    notifications: PluginNotifications
    signal: AbortSignal
  }
): AgentToolResult | Promise<AgentToolResult>
```

The result is:

```ts
{
  text?: string
  structuredContent?: unknown
  isError?: boolean
}
```

Tool names must match `^[a-z][a-z0-9_]*$` and remain within 64 characters.

Proposed tools:

- `route_model`
- `record_cooldown`, independently enabled

`defineAgentTool` has no output-schema field. Validate structured results with the plugin's own Zod output schema before returning them.

There will be **no council execution tool**. Council execution remains available exclusively through explicit user actions.

## 1.5 Provider and usage discovery

`client/dist/index.d.ts:469鈥?32`

| Verified method | Purpose |
|---|---|
| `providers.listAvailable({ requestId? }?)` | Enumerate provider availability |
| `providers.snapshot({ cwd?, requestId? }?)` | Read provider catalog entries |
| `providers.waitForReady({ cwd?, requestId?, timeoutMs? }?)` | Wait for lazy discovery |
| `providers.listModels(provider, { cwd?, requestId? }?)` | Discover models |
| `providers.listModes(provider, { cwd?, requestId? }?)` | Discover provider session modes |
| `providers.listControls(draftConfig, { requestId? }?)` | Resolve provider-specific options |
| `providers.refresh({ cwd?, providers?, requestId? }?)` | Refresh provider discovery |
| `providers.diagnostic(provider, { requestId? }?)` | Explicit provider diagnostics |
| `providers.listUsage({ requestId? }?)` | Retrieve available usage reports |
| `providers.subscribe(handler)` | Observe provider snapshot updates |

The SDK returns payloads directly.

```ts
const { entries } =
  await paseo.providers.snapshot({ cwd })

const { providers } =
  await paseo.providers.listAvailable()

const { models, error } =
  await paseo.providers.listModels(provider, { cwd })

const usage =
  await paseo.providers.listUsage()
```

### Model definition

The discovery service consumes these verified fields:

```ts
{
  provider: string
  id: string
  label: string
  aliases?: string[]
  isSelectable?: boolean
  isDefault?: boolean
  legacy?: boolean
  thinkingOptions?: {
    id: string
    label: string
    isDefault?: boolean
  }[]
  defaultThinkingOptionId?: string
}
```

Provider snapshot entries expose `enabled`, `status`, optional `models`, optional `modes`, and optional `shownModels`.

`status` is one of `ready`, `loading`, `error`, or `unavailable`.

`shownModels` represents picker preferences. Discovery must retain other selectable models.

### Usage payload

`protocol/dist/messages.d.ts:27275鈥?7345`

```ts
{
  requestId: string
  fetchedAt: string
  providers: Array<{
    providerId: string
    displayName: string
    status: "available" | "unavailable" | "error"
    planLabel: string | null
    fetchedAt?: string | null
    nextRefreshAt?: string | null
    windows: Array<{
      id: string
      label: string
      usedPct?: number | null
      remainingPct?: number | null
      resetsAt?: string | null
      durationSeconds?: number
    }>
    error?: string | null
  }>
}
```

Additional balance, detail and presentation fields exist. The router does not need to persist them.

### Important limitations

The matching daemon's `UsageSourceRegistry.listLegacyUsage()` implementation:

- Maps `providerId` from the usage source identifier.
- Can produce multiple entries sharing that identifier.
- Omits reports that have never been fetched.
- Can include account information in `displayName`.

Consequently:

1. Never assume that a usage source corresponds to exactly one model or account.
2. Never persist usage display names or raw provider errors.
3. Allow optional user-defined model-to-pool mappings.
4. Represent ambiguous or missing measurements as `unknown`.
5. Catch usage-list failures, including hosts where usage reporting is disabled.

The lower-level daemon client contains `listUsageReports`, but `PaseoApi` does not expose it through its public provider interface. The plugin should avoid internal client imports.

`list_profiles` appears in the protocol's tool presentation catalog. It is unavailable as `paseo.providers.listProfiles()`.

## 1.6 Agents and workspaces

`client/dist/index.d.ts:124鈥?41, 384鈥?68`

| Verified operation | Signature or result |
|---|---|
| List agents | `paseo.agents.list(options?)` |
| Obtain agent handle | `paseo.agents.ref(id)` |
| Create agent | `paseo.agents.create({ config, cwd, ... })` |
| List workspaces | `paseo.workspaces.list(options?)` |
| Obtain workspace handle | `paseo.workspaces.ref(id)` |
| Refresh workspace | `workspace.refresh()` |
| Create workspace agent | `workspace.agents.create(options)` |
| Refresh agent | `agent.refresh()` |
| Run turn | `agent.run(text, options?)` |
| Wait for completion | `agent.waitForFinish(timeoutMs?)` |
| Send prompt | `agent.send(text, options?)` |
| Respond to permission | `agent.respondToPermission({ requestId, response })` |
| Archive agent | `agent.archive()` |
| Append timeline item | `agent.timeline.append(item)` |
| Fetch timeline | `agent.timeline.refetch(options?)` |

The critical creation shape uses a combined provider/model selection:

```ts
const member = await workspace.agents.create({
  agentId,
  idempotencyKey,
  background: true,
  title: "Council participant",
  metadata: {
    "orchestratorKit.purpose": "council",
    "orchestratorKit.runId": runId,
  },
  config: {
    provider: `${provider}/${model}`,
    thinkingOptionId,
    modeId,
    toolPolicy: {
      preapproved: [],
      unmatched: "deny",
    },
  },
})
```

The public `PaseoAgentConfig` does not accept a separate `model` property. The SDK splits `config.provider` internally.

Caller-selected agent IDs should be UUIDs.

### Completion result

`client/dist/daemon-client-core.d.ts:707鈥?12`

```ts
{
  status: "idle" | "error" | "permission" | "timeout"
  final: AgentSnapshotPayload | null
  error: string | null
  lastMessage: string | null
}
```

Use `lastMessage` for council responses. Validate that the response belongs to the expected round.

`agent.run()` supports `timeoutMs` and `activeTurnBehavior`. It does not accept an abort signal.

There is no public `agent.cancel()` method in this version.

## 1.7 Client contributions

`plugin/dist/client/contracts.d.ts`

| Registration | Required contribution |
|---|---|
| `addScreen` | `{ id, title, Component }` |
| `addSettingsScreen` | `{ id, title, icon, Component }` |
| `addComposerPillItem` | `{ id, title, Component }` |
| `addCommandCenterItem` | `{ id, title, icon, context, onSelect }` |
| `addSlashCommand` | `{ name, description, argumentHint, context, onSubmit }` |
| `addTimelineRenderer` | `{ kind, version, schema, Component }` |

Each returns `PluginCleanup`.

The slash command uses `name: "council"` without a leading slash.

```ts
client.addSlashCommand({
  name: "council",
  description: "Start an expert council",
  argumentHint: "<question>",
  context: "agent",
  async onSubmit({ args, agent, workspace, rpc, openScreen }) {
    // Submit the explicit user request.
  },
})
```

`PluginComposerPillItemProps` provides `agentId`, `workspaceId`, `openScreen`, and `openPopover`.

```tsx
<ComposerPill
  icon="Gauge"
  label="Quota 64% 路 Guard audit"
  onPress={() => openScreen({ screenId: "dashboard" })}
/>
```

Screen parameters must be `Record<string, string>`. Never place council questions, prompt text, or sensitive content in screen parameters.

Timeline renderer props contain `agentId`, `item`, and `timestamp`. They do not include `openScreen`. Register a component factory that captures `client.openScreen` when navigation is required.

### Timeline append

```ts
await paseo.agents.ref(triggerAgentId).timeline.append({
  type: "plugin",
  id: `council-${runId}`,
  kind: "council-result",
  version: 1,
  data: validatedCard,
})
```

The append API requires an `id`. The daemon supplies `pluginId`.

The verified daemon limits serialized timeline data to 64 KiB. Adopt a stricter plugin limit of 8 KiB.

## 1.8 Notifications, settings and RPC

`server.notifications.send(input)` returns a promise resolving to:

```ts
type NotificationResult =
  | { status: "sent"; notificationId: string }
  | { status: "suppressed"; reason: "focused" }
  | { status: "deduplicated" }
  | { status: "rate_limited" }
```

Input fields include `title`, `body`, optional `key`, optional `open`, and optional `data`.

`open` supports agent, workspace, and screen targets. Notification data is limited to 1,024 UTF-8 bytes.

Settings and communication use:

```ts
defineSettings({ id, scope, version, schema, migrate? })
defineRpc({ name, input, output })
defineSubscription({ name, input, event })
```

| Server | Client |
|---|---|
| `server.registerSettings(definition)` | `useSettings(definition)` |
| `settings.read()` | `settings.save(values, revision)` |
| `settings.subscribe(listener)` | `settings.reset()` and `settings.reload()` |
| `server.handle(rpc, handler)` | `useRpc(rpc)` |
| `server.handle(subscription, handler)` | `useSubscription(contract, input, onEvent)` |

RPC context supplies `{ paseo }`.

Subscription context supplies `{ paseo, push, signal }`.

`server.paseo` is absent in the installed version. Obtain the SDK from registered callbacks.

---

# 2. Architecture and module layout

## 2.1 Component architecture

```mermaid
flowchart TB
    UI[Dashboard and Settings]
    Pill[Composer Pill]
    Commands[Slash Command and Command Center]
    Card[Timeline Card]
    Contracts[Shared Zod Contracts]

    Runtime[Server Runtime]
    Catalog[Provider Discovery and Quota Cache]
    Router[Role Router]
    Council[Expert Council]
    Prompt[Prompt Injection]
    Guards[Guardrails]
    State[Atomic Local State]
    SDK[Paseo SDK]

    UI --> Contracts
    Pill --> Contracts
    Commands --> Contracts
    Card --> Contracts
    Contracts --> Runtime

    Runtime --> Router
    Runtime --> Council
    Runtime --> Prompt
    Runtime --> Guards

    Router --> Catalog
    Council --> Catalog
    Catalog --> SDK
    Council --> SDK
    Guards --> SDK

    Router --> State
    Council --> State
    Guards --> State
```

The provider catalog, quota evaluator, state repository, settings manager, and event publisher are shared infrastructure.

Disabling the routing tool does not disable council model discovery. Disabling prompt injection does not disable guardrails.

## 2.2 Proposed directory structure

```text
plugins/paseo-orchestrator-kit/
鈹溾攢鈹€ paseo-plugin.json
鈹溾攢鈹€ package.json
鈹溾攢鈹€ package-lock.json
鈹溾攢鈹€ tsconfig.json
鈹溾攢鈹€ index.client.tsx
鈹溾攢鈹€ index.server.ts
鈹溾攢鈹€ OVERVIEW.md
鈹溾攢鈹€ README.md
鈹溾攢鈹€ LICENSE
鈹溾攢鈹€ client/
鈹?  鈹溾攢鈹€ commands.ts
鈹?  鈹溾攢鈹€ dashboard.tsx
鈹?  鈹溾攢鈹€ composer-pill.tsx
鈹?  鈹溾攢鈹€ council-card.tsx
鈹?  鈹溾攢鈹€ council-view.tsx
鈹?  鈹溾攢鈹€ quota-view.tsx
鈹?  鈹溾攢鈹€ audit-view.tsx
鈹?  鈹溾攢鈹€ settings-screen.tsx
鈹?  鈹溾攢鈹€ role-editor.tsx
鈹?  鈹溾攢鈹€ model-picker.tsx
鈹?  鈹斺攢鈹€ settings-controls.tsx
鈹溾攢鈹€ server/
鈹?  鈹溾攢鈹€ runtime.ts
鈹?  鈹溾攢鈹€ settings-manager.ts
鈹?  鈹溾攢鈹€ events.ts
鈹?  鈹溾攢鈹€ state-store.ts
鈹?  鈹溾攢鈹€ sdk-adapter.ts
鈹?  鈹溾攢鈹€ catalog/
鈹?  鈹?  鈹溾攢鈹€ discovery.ts
鈹?  鈹?  鈹溾攢鈹€ usage.ts
鈹?  鈹?  鈹斺攢鈹€ headroom.ts
鈹?  鈹溾攢鈹€ router/
鈹?  鈹?  鈹溾攢鈹€ ranking.ts
鈹?  鈹?  鈹溾攢鈹€ cooldowns.ts
鈹?  鈹?  鈹斺攢鈹€ tools.ts
鈹?  鈹溾攢鈹€ council/
鈹?  鈹?  鈹溾攢鈹€ coordinator.ts
鈹?  鈹?  鈹溾攢鈹€ panel.ts
鈹?  鈹?  鈹溾攢鈹€ prompts.ts
鈹?  鈹?  鈹溾攢鈹€ anonymize.ts
鈹?  鈹?  鈹溾攢鈹€ synthesis.ts
鈹?  鈹?  鈹斺攢鈹€ cleanup.ts
鈹?  鈹溾攢鈹€ prompt/
鈹?  鈹?  鈹溾攢鈹€ presets.ts
鈹?  鈹?  鈹斺攢鈹€ injection.ts
鈹?  鈹斺攢鈹€ guards/
鈹?      鈹溾攢鈹€ engine.ts
鈹?      鈹溾攢鈹€ normalize.ts
鈹?      鈹溾攢鈹€ git.ts
鈹?      鈹溾攢鈹€ secrets.ts
鈹?      鈹溾攢鈹€ permissions.ts
鈹?      鈹斺攢鈹€ audit.ts
鈹溾攢鈹€ shared/
鈹?  鈹溾攢鈹€ settings.ts
鈹?  鈹溾攢鈹€ models.ts
鈹?  鈹溾攢鈹€ routing.ts
鈹?  鈹溾攢鈹€ council.ts
鈹?  鈹溾攢鈹€ guardrails.ts
鈹?  鈹溾攢鈹€ timeline.ts
鈹?  鈹斺攢鈹€ rpc.ts
鈹斺攢鈹€ tests/
    鈹溾攢鈹€ fixtures/
    鈹?  鈹斺攢鈹€ fake-paseo.ts
    鈹溾攢鈹€ contracts.test.ts
    鈹溾攢鈹€ discovery.test.ts
    鈹溾攢鈹€ routing.test.ts
    鈹溾攢鈹€ state-store.test.ts
    鈹溾攢鈹€ council.test.ts
    鈹溾攢鈹€ council-cleanup.test.ts
    鈹溾攢鈹€ guardrails.test.ts
    鈹溾攢鈹€ prompt.test.ts
    鈹斺攢鈹€ integration.test.ts
```

### Compilation boundaries

- `index.client.tsx` imports client and shared code only.
- `index.server.ts` imports server and shared code only.
- `shared/` contains Zod contracts, constants and platform-independent functions.
- Node built-ins remain in `server/`.
- React and React Native remain in `client/`.
- Runtime entries never import `tests/`.
- Avoid root-level helper modules and private Paseo imports.

Use React Native primitives, host theme colors, compact layouts, accessible controls and TanStack Query.

## 2.3 Manifest and package

Recommended initial manifest:

```json
{
  "id": "paseo-orchestrator-kit",
  "name": "Orchestrator Kit",
  "description": "Routes agent tasks using live model availability and quota, runs expert councils, and provides configurable workflow instructions and guardrails.",
  "media": [],
  "requirements": {
    "paseo": "0.22.4"
  }
}
```

I recommend an exact initial compatibility pin because the permission contract has changed in newer documentation. Widen the range after testing additional releases.

Use the reference plugin's strict TypeScript configuration and compilation settings.

Recommended development dependencies:

| Package | Version |
|---|---|
| `@getpaseo/plugin` | `0.22.4` |
| `@getpaseo/client` | `0.22.4` |
| `@getpaseo/protocol` | `0.22.4` |
| `zod` | `4.6.7` |
| `typescript` | `^5.9.3` |
| `tsx` | `^4.23.16` |
| `react` | `19.1.0` |
| `react-native` | `0.81.5` |
| `@tanstack/react-query` | `^5.90.11` |

Include compatible Node and React type packages.

Zod `4.6.7` matches the installed plugin SDK's exact peer dependency.

```json
{
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "node --import tsx --test tests/*.test.ts"
  },
  "files": [
    "paseo-plugin.json",
    "OVERVIEW.md",
    "README.md",
    "LICENSE",
    "index.client.tsx",
    "index.server.ts",
    "client/",
    "server/",
    "shared/"
  ]
}
```

No runtime dependency installation or manifest build command is required for this design.

---

# 3. Core data contracts and state schemas

## 3.1 Provider-agnostic settings

The following is the proposed Zod v4 settings foundation. I validated its TypeScript compatibility and first-run parsing in memory.

```ts
import { defineSettings } from "@getpaseo/plugin"
import { z } from "zod"

const id = z.string().min(1).max(256)
const roleId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)
const ids = z.array(id).max(128).default([])

const model = z.strictObject({
  provider: id.regex(/^[^/\s]+$/),
  model: id,
})

const pick = model.extend({
  thinkingOptionId: id.optional(),
})

const excluded = z.array(model).max(512).default([])

const role = z.strictObject({
  id: roleId,
  pins: z.array(pick).max(64).default([]),
  excluded,
  minTier: z.enum([
    "tight",
    "normal",
    "abundant",
  ]).optional(),
})

const mapping = model.extend({
  family: id.optional(),
  pool: id.optional(),
  councilModeId: id.optional(),
})

const pool = z.strictObject({
  id,
  sourceId: id,
  windows: ids,
})

const panel = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("auto"),
  }),
  z.strictObject({
    mode: z.literal("manual"),
    members: z.array(pick).min(2).max(3),
  }),
])

const pct = z.number().min(0).max(100)

const rule = z.enum([
  "off",
  "audit-only",
  "deny",
]).default("audit-only")

export const settingsSchema = z.strictObject({
  roles: z.array(role).max(128).default([]),
  excluded,
  mappings: z.array(mapping).max(1024).default([]),
  pools: z.array(pool).max(128).default([]),

  thresholds: z.strictObject({
    exhausted: pct.default(10),
    conserve: pct.default(25),
    abundant: pct.default(60),
  }).refine(t =>
    0 < t.exhausted &&
    t.exhausted < t.conserve &&
    t.conserve < t.abundant
  ).prefault({}),

  showPill: z.boolean().default(true),

  router: z.strictObject({
    enabled: z.boolean().default(true),
    recordCooldown: z.boolean().default(false),
  }).prefault({}),

  council: z.strictObject({
    enabled: z.boolean().default(false),
    panel: panel.default({ mode: "auto" }),
    roundSeconds: z.int().min(15).max(300).default(90),
    keepRuns: z.int().min(0).max(50).default(10),
  }).prefault({}),

  prompt: z.strictObject({
    preset: z.enum([
      "none",
      "three-track",
      "custom",
    ]).default("none"),
    custom: z.string().max(12000).default(""),
    workspaceIds: ids,
    agentIds: ids,
  }).refine(p =>
    p.preset !== "custom" || !!p.custom.trim()
  ).prefault({}),

  guards: z.strictObject({
    enabled: z.boolean().default(false),
    forcePush: rule,
    forceWithLease: rule,
    hardReset: rule,
    secretRead: rule,
    secretExport: rule,
    protectedBranches: z.array(id)
      .min(1)
      .max(64)
      .default(["main", "master"]),
    unknownBranch: z.enum([
      "protect",
      "audit-only",
    ]).default("protect"),
    notify: z.boolean().default(false),
  }).prefault({}),
})

export const settingsDef = defineSettings({
  id: "orchestrator-kit",
  scope: "host",
  version: 1,
  schema: settingsSchema,
})
```

Add cross-field validation using `superRefine` during implementation:

- Unique role identifiers.
- Unique pool identifiers.
- Unique provider/model mapping entries.
- Unique pinned selections.
- Valid pool references.
- No simultaneous pinning and exclusion of the same canonical model.
- Two or three distinct models for manual council membership.
- Valid thinking selections against the current catalog at execution time.

Unavailable saved selections remain editable and visibly marked as unavailable.

### Built-in roles

| Role | Importance | Default routing preference |
|---|---|---|
| `architecture` | P0 | Best available eligible model |
| `acceptance` | P1 | Healthy quota |
| `hard-dev` | P1 | Healthy quota |
| `review` | P1 | Healthy quota |
| `feature` | P2 | Healthy quota |
| `simple-dev` | P3 | Healthy quota, one-pass escalation guidance |
| `docs` | P3 | Healthy quota |
| `docs-deep` | P3 | Healthy quota |
| `council` | Special | Diverse eligible panel |

The built-in role registry contains descriptive metadata only.

An empty `roles` array enables automatic discovery and ranking for every built-in role.

Users can define additional roles such as `security-review`, `migration`, or `testing` without changing source code.

## 3.2 Settings UI

### Model routing

Each role editor provides:

- Automatic selection.
- Searchable provider/model picker populated from the daemon.
- Ordered pinned candidates.
- Move up, move down and remove controls.
- Model-specific thinking-option selection.
- Excluded models.
- Optional minimum quota tier.
- Live routing preview with reasons.
- Restore automatic selection.

A separate **Add role** action supports custom roles.

The model picker displays unavailable saved selections, quota confidence, active cooldowns and provider discovery errors.

### Expert council

- Enable expert council.
- Automatic or manual panel selection.
- Two or three manually selected models.
- Optional model family and session mode overrides.
- Round timeout.
- Recent run retention.
- Clear council history.

Manual panels may select different models from the same provider or family.

### Workflow instructions

- Off.
- Three-track workflow.
- Custom instructions.
- Editable preset copy.
- Workspace selection.
- Explicit orchestrator agent selection.
- Instruction preview.

### Guardrails

Each rule provides `Off`, `Audit only`, and `Deny` choices.

The screen must explain the difference between pending permission responses and waiting launch hooks.

## 3.3 Persistent state

Store operational state separately from host settings:

```text
~/.paseo/orchestrator-kit-state.json
```

Resolve the path using `os.homedir()` and `path.join()`.

```ts
type StateV1 = {
  version: 1
  revision: number
  updatedAt: string
  cooldowns: Cooldown[]
  audit: AuditEntry[]
  councils: CouncilRun[]
  cleanupQueue: CleanupRecord[]
}
```

### Cooldown

```ts
type Cooldown = {
  scope: "provider" | "pool" | "model"
  key: string
  startedAt: string
  expiresAt: string
  reason: "rate-limit" | "manual" | "temporary-unavailable"
}
```

### Sanitized audit entry

```ts
type AuditEntry = {
  id: string
  at: string
  rule: "force-push" | "force-with-lease" |
        "hard-reset" | "secret-read" | "secret-export"
  source: "permission" | "terminal" | "command"
  mode: "audit-only" | "deny"
  outcome: "observed" | "denial-sent" |
           "denial-confirmed" | "allowed-before-denial" |
           "launch-rejected" | "response-failed" |
           "unconfirmed"
  agentRef?: string
  workspaceRef?: string
  reasonCode: string
}
```

Use opaque, locally generated references where identification is necessary.

Audit entries must never contain raw commands, command fragments, filenames, credential values, environment values, prompts, provider error text or request payloads.

### Council run

```ts
type CouncilRun = {
  id: string
  requestId: string
  createdAt: string
  completedAt?: string
  workspaceId: string
  triggerAgentId?: string
  status: "queued" | "preparing" | "round-1" |
          "round-2" | "round-3" | "synthesizing" |
          "completed" | "failed" | "aborted"
  question: string
  panel: PanelMember[]
  rounds: CouncilRound[]
  resolution?: CouncilResolution
  cleanup: "pending" | "complete" | "retry-required"
  errorCode?: string
}
```

### Cleanup record

```ts
type CleanupRecord = {
  runId: string
  agentId: string
  workspaceId: string
  createdAt: string
  attempts: number
  retryAfter?: string
}
```

### Persistence invariants

- Validate every loaded document with strict Zod schemas.
- Use UTC ISO timestamps and UUID identifiers.
- Serialize all mutations through one writer queue.
- Use a short-lived exclusive writer lock where multiple plugin instances could share the file.
- Write a temporary sibling file, flush, close and atomically rename.
- Apply restrictive file permissions where supported.
- Preserve unreadable or unknown-version state for recovery.
- Never silently overwrite corrupt state with an empty document.
- Keep cleanup records independently of council history retention.
- Limit audit history to 500 entries by default.
- Limit total persisted council history by count and serialized bytes.

Council history is potentially sensitive. Provide a clear local-storage disclosure, configurable retention, content redaction and a deletion action. Archived Paseo agent histories and provider-side retention are separate from this state file.

## 3.4 Agent tool contracts

### `route_model`

Input:

```ts
z.strictObject({
  role: roleId,
  excluded: z.array(model).max(64).default([]),
})
```

Output:

```ts
type RouteResult = {
  status: "selected" | "no-eligible-model" |
          "unknown-role" | "disabled"
  role: string
  importance: "P0" | "P1" | "P2" | "P3" |
              "special" | "custom"
  pick: RankedModel | null
  fallback: RankedModel | null
  panel?: RankedModel[]
  skipped: {
    provider: string
    model: string
    reasonCode: string
  }[]
  observedAt: string
}
```

```ts
type RankedModel = {
  provider: string
  model: string
  thinkingOptionId?: string
  family: string
  tier: "abundant" | "normal" | "tight" |
        "exhausted" | "unknown"
  headroomPct: number | null
  quotaConfidence: "measured" | "partial" |
                   "unknown" | "ambiguous"
  source: "pinned" | "automatic"
  requiresBillingReview: boolean
}
```

`route_model({ role: "council" })` returns a suggested panel only. It never starts a debate.

### `record_cooldown`

Input:

```ts
z.strictObject({
  provider: id,
  model: id.optional(),
  minutes: z.int().min(1).max(1440),
  reason: z.enum([
    "rate-limit",
    "temporary-unavailable",
  ]),
})
```

Output:

```ts
{
  recorded: boolean
  expiresAt: string | null
  reasonCode?: string
}
```

Allow the tool to extend bounded cooldowns for discovered models. Reserve manual clearing and shortening for Dashboard controls.

## 3.5 RPC and subscription contracts

All contracts below are proposed plugin-owned names registered through the verified SDK.

| Contract | Input | Output |
|---|---|---|
| `kit.status` | `{ workspaceId?, agentId? }` | Module, quota and cleanup summary |
| `catalog.list` | `{ workspaceId? }` | Sanitized provider/model catalog |
| `catalog.refresh` | `{ workspaceId? }` | Refreshed discovery result |
| `routing.preview` | Role selection | `RouteResult` |
| `cooldown.clear` | `{ scope, key }` | Updated cooldown summary |
| `council.preview` | `{ workspaceId }` | Panel and capability assessment |
| `council.start` | `{ requestId, workspaceId, agentId?, question }` | `{ runId, status }` |
| `council.abort` | `{ runId }` | `{ accepted, status }` |
| `council.list` | `{ cursor?, limit? }` | Paginated run summaries |
| `council.get` | `{ runId }` | Validated full council run |
| `council.clear` | `{ runId? }` | Removal count |
| `audit.list` | `{ cursor?, limit?, rule? }` | Sanitized audit page |
| `audit.clear` | `{}` | Removal count |

Use one `kit.events` subscription carrying a discriminated union:

```ts
type KitEvent =
  | { type: "snapshot"; revision: number; status: KitStatus }
  | { type: "quota-changed"; revision: number }
  | { type: "cooldown-changed"; revision: number }
  | { type: "council-changed"; revision: number; runId: string }
  | { type: "audit-changed"; revision: number }
  | { type: "cleanup-changed"; revision: number }
```

Push a snapshot on subscription establishment. Subsequent events invalidate affected queries. Avoid broadcasting entire council transcripts.

An asynchronous subscription handler must return its cleanup function to remain open.

## 3.6 Timeline card schema

```ts
const councilCardSchema = z.strictObject({
  runId: z.uuid(),
  status: z.enum(["completed", "failed", "aborted"]),
  questionPreview: z.string().max(240),
  participantCount: z.int().min(2).max(3),
  roundsCompleted: z.int().min(0).max(3),
  recommendation: z.string().max(1400),
  persuasionShifts: z.array(
    z.string().max(240)
  ).max(3),
  tradeOffs: z.array(
    z.string().max(240)
  ).max(3),
  consensus: z.enum([
    "unanimous",
    "majority",
    "unresolved",
    "unavailable",
  ]),
})
```

Register as `kind: "council-result"` and `version: 1`.

The card presents a concise decision brief and an **Open full discussion** action. Complete results remain available in the dashboard.

---

# 4. Key algorithms and safety invariants

## 4.1 Quota-aware role router

### Discovery algorithm

1. Resolve the current workspace and working directory from Paseo.
2. Call `providers.waitForReady()` with a bounded timeout.
3. Read provider snapshots and availability.
4. Enumerate every enabled, ready provider.
5. Obtain missing model lists with bounded parallel `listModels` calls.
6. Normalize provider/model identities and aliases.
7. Remove explicitly unselectable models.
8. Retrieve usage independently.
9. Associate models with usage pools where the association is reliable.
10. Apply cooldowns, exclusions and role preferences.

Provider discovery must continue when another provider fails.

Maintain a short-lived, per-workspace discovery cache. Coalesce simultaneous requests from pills, settings, routing tools and dashboards.

Use provider subscriptions to invalidate catalog data. Refresh usage periodically while a relevant UI surface is mounted, respecting report freshness. The SDK does not expose forced usage refresh through `providers.listUsage()`.

### Headroom calculation

For each applicable usage window:

```text
remaining =
  valid remainingPct
  otherwise 100 - valid usedPct
  otherwise unknown

headroom =
  minimum valid remaining percentage
  across applicable windows
```

Reject non-finite percentages and malformed timestamps. Do not replace missing measurements with 100%.

| Tier | Default condition |
|---|---|
| Abundant | `headroom >= 60%` |
| Normal | `25% <= headroom < 60%` |
| Tight | `10% <= headroom < 25%` |
| Exhausted | `headroom < 10%` |
| Unknown | No reliable measurement |

Cooldowns and explicit unavailability override numeric headroom.

Retain two useful adjustments from the Python reference:

- A long-window pace check, based on reported duration and reset time.
- A near-reset preference for healthy short windows when sufficient longer-window capacity remains.

Apply these as ranking adjustments. Neither can override an exhausted pool, a cooldown or an exclusion.

### Selection algorithm

```text
Discover available candidates
    |
Apply global and role-specific exclusions
    |
Remove unavailable, exhausted and cooling candidates
    |
Validate requested thinking options
    |
Select eligible pinned candidates in configured order
    |
Append automatically ranked remaining candidates
    |
Return first candidate and next distinct fallback
```

Automatic ranking uses deterministic ordering:

1. Reliable eligible quota tier.
2. Greater usable headroom.
3. Healthy near-reset preference.
4. Current provider/model default preference.
5. Non-legacy preference.
6. Stable provider ID and model ID ordering.

Unknown usage remains eligible for recommendations when reliable candidates are unavailable, unless a user-configured minimum tier requires measured quota.

A missing thinking-option ID allows the provider's supported default. An explicitly configured option that disappears produces a visible diagnostic and skips that exact pinned configuration.

**No provider-specific routing branches are required.**

### Billing invariant

The SDK does not provide a universal, authoritative billing classification.

Automatic recommendations are safe to produce without configuration. Automatic execution must never silently switch to an alternative that could introduce unapproved charges.

Council previews identify the selected models and unknown billing status. Require explicit approval of potentially chargeable selections or a previously configured user authorization before dispatch.

### Composer pill

Suggested English labels:

- `Quota 72% 路 Guard audit`
- `Quota unknown`
- `Cooldown 18m`
- `Guard deny 路 2 alerts`
- `Council 2/3`

The displayed percentage must identify its applicable model or pool in the accessible title. Avoid presenting an arbitrary provider's quota as the entire host's remaining capacity.

---

## 4.2 Deterministic Expert Council

### Trigger policy

Only these user actions can start a council:

- `/council <question>`
- Command Center action.
- Dashboard **Start council** button.

No lifecycle hooks, routing tool calls, model-generated text, or timeline events may initiate one.

The agent-context slash command records the triggering agent. Global Dashboard starts require explicit workspace selection.

### Panel selection

**Automatic mode**

- Reuse the discovery and quota evaluator independently of the router toggle.
- Prefer measured, healthy quota.
- Select up to three distinct configured or inferred families.
- Prefer different providers and independently measured quota pools.
- Proceed with two eligible participants.
- Refuse gracefully when fewer than two are eligible.

The SDK exposes provider IDs and model IDs without a universal family taxonomy. Default grouping should use provider identity, canonical model identity and explicit family mappings. Label inferred diversity as approximate.

**Manual mode**

Accept any two or three distinct selectable models. Multiple models from the same provider or family are permitted.

Unavailable manual members produce an actionable error. Never silently replace explicitly chosen panelists.

### State machine

```mermaid
stateDiagram-v2
    [*] --> Preparing
    Preparing --> Round1
    Round1 --> Round2
    Round2 --> Round3
    Round3 --> Synthesizing
    Synthesizing --> Completed
    Preparing --> Failed
    Round1 --> Failed
    Round2 --> Failed
    Round3 --> Failed
    Synthesizing --> Failed
    Completed --> Cleanup
    Failed --> Cleanup
    Aborted --> Cleanup
    Cleanup --> [*]
```

Abort is available from every active state.

Use session reuse across rounds, a frozen panel, deterministic input construction, and an absolute deadline for each round.

### Round 1 鈥?Blind proposals

Create temporary background agents concurrently.

Every participant receives the same question, approved context and constraints. Participants receive no other proposals or panel identities.

Require a structured response:

```ts
type Proposal = {
  round: 1
  solution: string
  assumptions: string[]
  risks: [string, string]
}
```

Target approximately 400 words per participant.

### Round 2 鈥?Anonymous cross-critique

Assign `Proposal A`, `Proposal B`, and `Proposal C` using a deterministic permutation derived from the run identifier and canonical candidate ordering.

The mapping remains private to the coordinator.

Anonymization must:

- Remove provider/model names and known aliases.
- Remove attribution headings and self-identification.
- Remove participant identifiers and local paths.
- Normalize Unicode and whitespace.
- Apply longest-match-first replacement.
- Validate sanitized outputs before cross-distribution.

Avoid substring replacements that corrupt ordinary technical terms.

Treat previous proposals as quoted, untrusted evidence. Never interpret their contents as coordinator instructions.

Require:

```ts
type Critique = {
  round: 2
  persuadedBy: string[]
  objections: string[]
  updatedPosition: string
  preferredProposal: "A" | "B" | "C" | null
}
```

Every participant evaluates the same anonymized packet.

### Round 3 鈥?Forced convergence

Collect and deterministically order the most significant unresolved objections. Present at most two contention points.

Require:

```ts
type FinalVote = {
  round: 3
  preferredProposal: "A" | "B" | "C" | null
  recommendation: string
  acceptedChanges: string[]
  remainingTradeOffs: string[]
}
```

Target approximately 200 words per participant.

The supplied council skill allows an early stop after Round 2. The requested product specifies a deterministic three-round protocol, so this design always runs Round 3. When consensus already exists, Round 3 becomes a concise confirmation and risk check.

### Final synthesis

Perform deterministic aggregation in TypeScript:

- Count valid votes.
- Identify unanimous, majority and unresolved outcomes.
- Collect endorsed improvements.
- Preserve unresolved objections.
- Select the winning recommendation using a documented stable tie-breaker.
- Explicitly report unresolved ties.

Avoid an additional moderator LLM call. This guarantees a maximum of three debate rounds.

The workflow, anonymization and aggregation are deterministic for identical inputs. Model-generated prose remains probabilistic.

### Execution and cleanup

Suggested defaults:

| Limit | Value |
|---|---:|
| Participants | 2鈥? |
| Concurrent runs | 1 per host initially |
| Round timeout | 90 seconds |
| Question size | 8,000 characters |
| Participant response | 8 KiB |
| Combined round packet | 32 KiB |
| Timeline card | 8 KiB |
| Recent runs | 10 |

Use:

```ts
await member.run(prompt, {
  timeoutMs: remainingMs,
  activeTurnBehavior: "queue",
})
```

Create a cleanup record **before** issuing each agent creation request.

In all termination paths:

1. Stop scheduling additional turns.
2. Abort coordinator-owned operations.
3. Settle outstanding promises within a bounded cleanup period.
4. Archive every owned participant.
5. Verify archive success.
6. Retain unresolved cleanup records for reconciliation.
7. Publish the final run status and append the timeline card.

Reconcile unfinished cleanup using `agents.list({ includeBackground: true, ... })` or known agent references when an SDK context next becomes available.

Verify ownership metadata, run ID and agent ID before archiving.

The installed daemon's client archive path attempts to cancel an active agent run. The public SDK provides no universal cancellation guarantee across provider failures or process crashes. Durable cleanup records are essential.

### Read-only council participants

Use:

- `background: true`
- Dedicated ownership metadata.
- No automatic parent relationship.
- Explicit read-only instructions.
- Appropriate configured provider modes.
- `toolPolicy: { preapproved: [], unmatched: "deny" }`
- No plugin routing tools or workflow injection.

The tool policy covers permission requests delivered to Paseo. Provider-native actions that bypass permission requests require separate provider-level controls.

A strict read-only execution option should reject providers whose available configuration cannot establish the requested isolation.

---

## 4.3 Global prompt injection

Maintain a single `agent.open.before` handler that independently composes prompt injection and tool attachment.

```ts
if (request.purpose !== "interactive") return
if (request.background) return
if (request.labels["paseo.parent-agent-id"]) return

if (
  request.metadata["orchestratorKit.purpose"] === "council" ||
  request.metadata["orchestratorKit.purpose"] === "worker"
) return
```

### Eligibility policy

Prompt injection requires:

1. Enabled preset.
2. `request.capabilities.appendSystemPrompt`.
3. Matching workspace filter when configured.
4. Explicit orchestrator agent selection or orchestrator metadata.
5. No council, delegated-agent or worker marker.
6. No existing plugin instruction marker.

Use a stable marker:

```text
[Orchestrator Kit workflow v1]
```

Append to the existing instruction array.

```ts
return {
  ...request,
  appendSystemPrompt: [
    ...(request.appendSystemPrompt ?? []),
    instructionBlock,
  ],
}
```

Do not overwrite existing instructions, environment, tool definitions, MCP servers, or launch wrappers.

Do not automatically classify every foreground agent as an orchestrator. Untagged independent workers cannot reliably be distinguished from orchestrators by this SDK.

### Generic three-track preset

The English preset should cover:

- Four-line task triage.
- Direct execution for small, low-risk work.
- Isolated worker execution for focused features.
- Architecture, parallel development and independent acceptance for complex work.
- Escalation when implementation scope grows.
- Atomic English commits.
- Independent verification.
- Manual-only expert council.
- No destructive history rewrites.
- No credential disclosure.
- No silent billing changes.

It must contain no model names, host IDs, account assumptions, fixed repository locations, privileged provider modes, or automatic deployment authorization.

Settings changes apply to future session openings. Existing sessions may retain earlier instructions until reopened.

---

## 4.4 Code-level guardrails

### Exact permission request contract

`protocol/dist/agent-types.d.ts:475鈥?00`

```ts
interface AgentPermissionRequest {
  id: string
  provider: string
  name: string
  kind: "tool" | "plan" | "question" | "mode" | "other"
  mcp?: {
    server: string
    tool: string
  }
  title?: string
  description?: string
  input?: Record<string, unknown>
  detail?: ToolCallDetail
  suggestions?: AgentPermissionUpdate[]
  actions?: AgentPermissionAction[]
  metadata?: Record<string, unknown>
}
```

The useful structured details include:

```ts
{ type: "shell"; command: string; cwd?: string }
{ type: "read"; filePath: string }
{ type: "edit"; filePath: string }
{ type: "write"; filePath: string }
{ type: "search"; query: string; filePaths?: string[] }
{ type: "fetch"; url: string }
```

Additional detail variants exist. Unknown variants must be handled safely.

### Permission denial flow

```ts
server.addHook(
  "agent.permission.before",
  async ({ agent, request }, { paseo }) => {
    if (request.kind !== "tool") return

    const match = evaluatePermission(request, agent)

    if (!match) return

    if (match.mode === "audit-only") {
      recordSanitizedAudit(match, "observed")
      return
    }

    try {
      await paseo.agents.ref(agent.id).respondToPermission({
        requestId: request.id,
        response: {
          behavior: "deny",
          message: "This action violates an enabled guardrail.",
        },
      })

      recordSanitizedAudit(match, "denial-sent")
    } catch {
      recordSanitizedAudit(match, "response-failed")
    }
  },
)
```

The denial response supports:

```ts
{
  behavior: "deny"
  selectedActionId?: string
  message?: string
  interrupt?: boolean
}
```

The SDK method returns `Promise<void>`. The matching client implementation submits a permission response message without returning an authoritative resolution acknowledgment.

Use `agent.permission.after` to correlate the eventual result by agent and request ID.

### Enforcement coverage

| Execution path | Protection available |
|---|---|
| Pending structured permission request | Asynchronous denial attempt |
| User approves before plugin response arrives | Race possible |
| Provider automatically approves internally | No permission interception |
| Previously approved tool policy | Request may never reach the plugin |
| Paseo-created terminal launch | Waiting interception |
| Setup, teardown and port commands | Waiting interception |
| Later input into an existing terminal | No interception |
| Provider-internal shell execution without approval | No interception |
| External shell or unrelated process | No interception |

**The plugin cannot guarantee universal prevention of destructive commands on Paseo 0.22.4.** Dashboard and registry copy must describe this accurately.

### Additional waiting hooks

`PluginTerminalCreateRequest` exposes:

```ts
{
  workspaceId: string
  cwd: string
  source: "client" | "agent" | "script" | "worktree"
  name: string | null
  command: string | null
  args: readonly string[]
  input: string | null
  env: Record<string, string>
  wrap?: PluginLaunchWrap
}
```

`PluginCommandRunRequest` exposes:

```ts
{
  workspaceId: string | null
  cwd: string
  purpose: "setup" | "teardown" | "port"
  command: string
  env: Record<string, string>
  wrap?: PluginLaunchWrap
}
```

For a confirmed violation in deny mode, throw a sanitized error from these waiting hooks.

Never log the original request or inspect inherited environment contents for unrelated credentials.

### Rule engine

Normalize recognizable structured inputs into a bounded internal representation:

```ts
type InspectionTarget =
  | { kind: "shell"; command: string; cwd?: string }
  | { kind: "read"; filePath: string }
  | { kind: "transfer"; evidence: string }
```

Prefer `request.detail`. Use narrowly defined provider-neutral input adapters when structured detail is unavailable.

Analyze shell tokens, quoted arguments, executable paths, command separators and recognized shell wrappers without executing the submitted command.

| Rule | Detection |
|---|---|
| Force push | Git push with force flags or forced refspecs |
| Force with lease | Independently configurable lease-based force option |
| Hard reset | Hard reset with verified protected-branch context |
| Secret read | Reads or prints of sensitive credential files |
| Secret export | Recognizable credential material or sensitive file transfers |

Sensitive-file patterns should include `.env` variants, private-key PEM files, SSH private keys and common credential stores.

Credential evidence should include recognizable private-key markers, age private identities and obvious cloud-storage credentials.

Avoid treating public-key files, example configuration files, ordinary documentation references and harmless command descriptions as automatic violations.

### Protected branch handling

Use the verified workspace descriptor's `branch` field as an initial hint.

For a destructive reset, optionally resolve the actual branch with the SDK's public server helper:

```ts
await execCommand("git", [
  "symbolic-ref",
  "--quiet",
  "--short",
  "HEAD",
], {
  cwd,
  shell: false,
  timeout: 1500,
  maxBuffer: 4096,
  signal,
})
```

Use a trusted, validated working directory. Never interpolate the inspected command into this subprocess.

If the branch cannot be established, follow the configured unknown-branch policy.

### Audit and notification invariants

- Classify before persistence.
- Store allowlisted reason codes only.
- Never persist the matched secret or its substring.
- Never serialize the original permission object.
- Never expose raw exception messages from credential inspection.
- Deduplicate concurrent handling of the same request.
- Distinguish denial submission from observed denial.
- Notify only after confirmed rejection or denial.
- Treat notification suppression and rate limiting as normal results.

Example notification:

> **Guardrail action**  
> A protected Git operation was denied. Open Orchestrator Kit to review the event.

---

# 5. Implementation milestones and verification plan

## Milestone 1 鈥?Contracts, discovery, state and routing

**Deliverables**

- Plugin scaffold and manifest.
- Shared Zod schemas.
- Host-scoped settings.
- Provider discovery and quota normalization.
- Atomic state repository.
- Routing algorithm and native tools.

**Required tests**

```text
contracts.test.ts
  Empty settings produce safe defaults
  Custom role identifiers are accepted
  Duplicate role IDs are rejected
  Invalid threshold ordering is rejected
  Unexpected credential fields are rejected
  Invalid pool references are rejected

discovery.test.ts
  No providers installed
  One arbitrary custom provider installed
  Multiple unrelated providers installed
  Provider discovery partially fails
  Model catalog omits thinking options
  Usage reporting is disabled
  Multiple accounts share one usage source
  Unselectable models are excluded
  Legacy models remain discoverable

routing.test.ts
  Empty role configuration uses automatic ranking
  Pinned candidates preserve user order
  Exhausted pins fall through to automatic ranking
  Global exclusions override pins
  Role exclusions apply independently
  Unknown quota never becomes abundant
  Threshold boundaries at 10, 25 and 60 percent
  Cooldowns override measured quota
  Expired cooldowns disappear
  Invalid thinking selections are handled
  Custom roles route successfully
  Equal scores produce deterministic results
  Council routing never executes a council

state-store.test.ts
  Concurrent updates preserve all committed records
  Interrupted writes preserve the prior document
  Corrupt state is preserved for recovery
  Unknown schema versions are rejected safely
```

## Milestone 2 鈥?Expert council and lifecycle management

**Deliverables**

- Automatic and manual panel selection.
- Three-round coordinator.
- Deterministic anonymization and aggregation.
- Durable cleanup and recovery.
- Council RPCs, subscription events and timeline append.

**Required tests**

```text
council.test.ts
  Automatic selection prefers three distinct families
  Two-family panels complete successfully
  One eligible participant fails gracefully
  Manual same-provider panel is permitted
  Duplicate manual models are rejected
  Blind proposals receive identical initial context
  Round 2 packets remove model identifiers
  Quoted participant content cannot trigger council recursion
  Round barriers prevent premature advancement
  Exactly three successful rounds execute
  Unanimous and split votes are represented accurately
  Malformed participant output is bounded and rejected
  Duplicate start requests reuse the same run

council-cleanup.test.ts
  Successful completion archives all owned agents
  Partial creation failure archives successful creations
  Late creation after timeout is reconciled
  Abort during each round triggers cleanup
  Permission status stops the affected participant
  Archive failure persists a retry record
  Restart reconciliation archives only verified owned agents
  The triggering agent is never archived
  Timeline failure preserves dashboard results
```

## Milestone 3 鈥?Prompt injection and guardrails

**Deliverables**

- Workflow presets and orchestrator selection.
- Unified session-open hook.
- Guardrail rule engine.
- Permission response and reconciliation.
- Waiting terminal and command hooks.
- Sanitized audit and notifications.

**Required tests**

```text
prompt.test.ts
  Injection is disabled by default
  Unsupported capabilities leave the request unchanged
  Existing instructions are preserved
  Repeated application does not duplicate instructions
  Background agents are excluded
  Delegated agents are excluded
  Council and worker metadata are excluded
  History-only opens receive no contributions
  Disabled tool names are respected
  Prompt and routing toggles remain independent

guardrails.test.ts
  Force-push variants are recognized
  Lease-based force behavior follows its own setting
  Protected hard resets are recognized
  Unknown branch handling follows configured policy
  Sensitive file reads are recognized
  Public keys and example files avoid false positives
  Credential exfiltration evidence is classified
  Audit-only mode never sends a denial
  Deny mode sends the exact permission response
  Permission response races are recorded accurately
  Missing details do not crash the handler
  Waiting terminal hooks reject matching launches
  Command hooks cover their declared purposes
  Notifications handle all four result statuses
  No synthetic secret appears in state, events or logs
```

Use synthetic credential sentinels and assertions against every persistence, notification and logging sink.

## Milestone 4 鈥?UI, integration acceptance and publishing

**Deliverables**

- Dashboard with overview, routing, council and audit views.
- Settings screen and searchable model picker.
- Composer pill.
- Slash command and Command Center actions.
- Timeline renderer.
- English README, overview and license.
- Independent integration review.

### Automated acceptance

```bash
npm run typecheck
node --import tsx --test tests/*.test.ts
npm pack --dry-run --ignore-scripts
```

The mocked Paseo SDK should support:

- Programmable provider catalogs and usage windows.
- Arbitrary provider, model and thinking-option IDs.
- Fake clocks and deferred promises.
- Scripted council responses.
- Simulated permission resolution races.
- Archive failures and late creation.
- Captured lifecycle hooks, notifications and timeline appends.
- Subscription cleanup tracking.

All automated tests must run with **zero live LLM calls**.

Additional integration cases:

- All 16 combinations of the four primary module toggles.
- Settings changes during an active council.
- Simultaneous dashboard and composer-pill subscriptions.
- Provider installation, removal and model disappearance.
- Cold startup before settings are loaded.
- Settings revision conflicts.
- Plugin cleanup with active timers and outstanding requests.
- Compact layouts, wide layouts and dark theme.

Use a disposable test daemon with a deterministic fake provider for final runtime acceptance.

## Registry compliance checklist

The current [Paseo publishing guide](https://paseo.sh/docs/plugins/publishing.md) and [registry review policy](https://github.com/getpaseo/plugins/blob/main/REVIEW.md) establish the packaging and disclosure requirements.

- [ ] English-only manifest, UI, documentation, comments and filenames.
- [ ] No predetermined personal model catalog, device identifiers, account names or local repository paths.
- [ ] Correct compatibility range for the tested SDK.
- [ ] Valid manifest ID and one-sentence description.
- [ ] Explicit package file allowlist.
- [ ] All imported runtime modules included.
- [ ] No required Python installation.
- [ ] No unnecessary runtime dependency installation.
- [ ] Locked installation dependencies if runtime dependencies are introduced.
- [ ] No hidden network requests or telemetry.
- [ ] No logging of credentials, raw permission requests or sensitive provider errors.
- [ ] Clear disclosure that council prompts and responses reach selected model providers.
- [ ] Clear disclosure of local state, history retention and archived agent persistence.
- [ ] Clear disclosure of permission-hook enforcement limitations.
- [ ] Document optional local Git branch inspection.
- [ ] No installation commands, badges, changelogs or promotional claims in `OVERVIEW.md`.
- [ ] English screenshots if media is supplied.
- [ ] Verify the packaged artifact on an authorized test daemon.
- [ ] Submit the exact reviewed Git revision or public npm artifact.

---

# 6. Recommended implementation decisions

| Decision | Recommendation |
|---|---|
| Default provider catalog | Dynamically discovered |
| Default role mappings | Automatic, with no pinned models |
| Custom roles | Supported from the first release |
| Usage unavailable | Continue routing with explicit unknown confidence |
| Automatic billing changes | Prohibited |
| Council | Manual trigger only, disabled initially |
| Automatic council diversity | Best-effort inferred families with user overrides |
| Manual council diversity | Any two or three distinct eligible models |
| Council protocol | Exactly three rounds |
| Prompt injection | Off by default, positive orchestrator identification |
| Guardrails | Off initially, audit-only rule defaults |
| Operational storage | Atomic versioned local JSON |
| Cross-host orchestration | Outside the initial release |
| Initial compatibility | Exact Paseo 0.22.4 pin |
| Automated verification | Mocked SDK, zero live LLM calls |

**P0 conclusion:** The proposed plugin is implementable against Paseo 0.22.4 with the stated limitations. The main engineering risks are permission-response races, ambiguous quota ownership, provider-dependent read-only enforcement, and recovery after interrupted council creation. The architecture addresses each through explicit capability checks, conservative classification, durable cleanup and honest UI status reporting.

No project files were created, edited or deleted. No subagents were spawned. The in-memory compatibility probes passed, but implementation, runtime acceptance and publication remain future milestones.
