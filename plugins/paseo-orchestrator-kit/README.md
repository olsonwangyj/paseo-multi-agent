# Paseo Orchestrator Kit

A provider-agnostic Paseo plugin (`>=0.22.4`) with quota-aware role routing, a manual 3-round expert council, and code-level guardrails. It never modifies an agent's system prompt.

## Modules

The three modules are independent and work with any provider and model that Paseo discovers.

1. **Routing** (on by default)
   - Attaches the `route_model` tool, and optionally `record_cooldown`, to interactive sessions. Background, delegated, council, worker, and history sessions are skipped.
   - Ranks models by quota for each role: `architecture`, `acceptance`, `hard-dev`, `review`, `feature`, `simple-dev`, `docs`, `docs-deep`. The tool also accepts `council` and existing custom roles.
   - Supports ordered pins, thinking options, exclusions, minimum tiers, and cooldowns.

2. **Expert Council** (off by default, manual only)
   - Starts from `/council <question>` or the dashboard, with 2-3 models chosen automatically or by hand.
   - Runs blind proposals, anonymized critique, and a final vote. TypeScript code combines the votes, with no moderator model.
   - An approval covers only the panel that was shown. If the panel changes before the start, the server rejects it.

3. **Guardrails** (off by default)
   - Rules: `force-push`, `force-with-lease`, `hard-reset`, `secret-read`, `secret-export`. Each is `off`, `audit-only`, or `deny`.
   - Covers terminal launches, setup/teardown/port commands, and tool permission requests.
   - Audit entries hold reason codes and opaque references only.

## Interface

- **Composer pill**: hidden unless a council is running, a guardrail fired, a cooldown is active, or quota is low. Each alert can be dismissed and returns only if it recurs or escalates.
- **Dashboard**: Routing, Council, and Audit. Audit is hidden while guardrails are off and there are no events.
- **Settings**: one switch per module, with rarely used controls under **Advanced**.

## Upgrading from settings v1

Settings migrate to v2 automatically. The workflow prompt and the pill switch are removed. Quota pools, model mappings, and custom roles have no editor any more, but stay saved and in effect; **Advanced** shows `Legacy overrides active` when there are any.

## Development

```bash
npm run typecheck
npm test
npm pack --dry-run --ignore-scripts
```

Tests use a fake Paseo harness and make no model calls.

- `shared/`: Zod schemas, settings and migration, RPC and subscription contracts.
- `server/`: state store (`~/.paseo/orchestrator-kit-state.json`), model catalog, router, council, tool attachment, guardrails.
- `client/`: React Native dashboard, settings, composer pill, timeline card, and commands.
- `tests/`: unit and integration tests.

## License

MIT. See [LICENSE](./LICENSE).
