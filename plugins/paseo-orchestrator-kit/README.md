# Paseo Orchestrator Kit

A provider-agnostic Paseo plugin (`>=0.22.4`) providing quota-aware role routing, a deterministic manual 3-round expert council, scoped workflow instructions, and code-level guardrails.

## Modules

All four modules operate independently and work with any provider and model catalog discovered dynamically from the Paseo daemon:

1. **Quota-Aware Role Router**:
   - Discovers enabled providers, selectable models, thinking options, and available usage windows via `paseo.providers`.
   - Supports built-in roles (`architecture`, `acceptance`, `hard-dev`, `review`, `feature`, `simple-dev`, `docs`, `docs-deep`, `council`) and arbitrary user-defined custom roles.
   - Supports ordered pinned models with thinking-option selection, per-role and global exclusions, optional minimum quota tiers, custom quota pools, and bounded cooldowns.
   - Exposes native agent tools `route_model` and (optionally) `record_cooldown`.

2. **Deterministic Expert Council (Manual Only)**:
   - Started exclusively by explicit user actions (`/council <question>`, Command Center, or Dashboard).
   - Supports automatic diverse panel selection (2-3 distinct families) or manual selection of any 2-3 distinct selectable models (including multiple models from the same provider).
   - Executes a synchronized 3-round protocol (blind proposals, anonymized cross-critique, forced convergence) with deterministic TypeScript synthesis, timeline result cards, and durable participant cleanup/reconciliation.

3. **Workflow Instructions**:
   - Disabled by default (`none`). Supports a generic English `three-track` workflow preset or custom instructions.
   - Injects via `agent.open.before` only for interactive sessions matching workspace filters and explicit orchestrator agent selection (or `orchestratorKit.role = "orchestrator"` metadata), preserving existing instructions and excluding background, delegated, council, worker, and history sessions.

4. **Code-Level Guardrails**:
   - Disabled by default; individual rules (`force-push`, `force-with-lease`, `hard-reset`, `secret-read`, `secret-export`) default to `audit-only` and support `off`, `audit-only`, and `deny`.
   - Covers waiting hooks (`terminal.create.before`, `command.run.before`) and asynchronous pending tool permission requests (`agent.permission.before` + `agent.permission.after` reconciliation).
   - Persists strictly sanitized audit entries (allowlisted reason codes and opaque references only) and optional notifications after confirmed denials.

## Local Development & Verification

Run the TypeScript compiler check, automated test suite (100% mocked SDK, zero live LLM calls), and tarball verification from `plugins/paseo-orchestrator-kit/`:

```bash
npm run typecheck
npm test
npm pack --dry-run --ignore-scripts
```

## Architecture & Directory Layout

- `shared/`: Zod v4 schemas, settings definition, RPC/subscription contracts, and pure helpers.
- `server/`: Node 22 runtime, atomic state store (`~/.paseo/orchestrator-kit-state.json`), provider/quota catalog, role router, 3-round council coordinator & cleanup, prompt injection, and guardrails engine.
- `client/`: React Native primitives and `@getpaseo/plugin/client/ui` surfaces (Dashboard, Settings with searchable model picker and role editor, Composer Pill, Slash Command & Command Center registrations, Council timeline card).
- `tests/`: Unit, lifecycle, cleanup, guardrail, prompt, and integration tests using a deterministic fake Paseo harness.

## License

MIT. See [LICENSE](./LICENSE).
