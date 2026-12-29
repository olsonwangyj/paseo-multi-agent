Orchestrator Kit adds model routing, a manual three-round expert council, and code-level guardrails to Paseo. The three modules work independently with any providers and models discovered on your Paseo host. The plugin does not change agent system prompts.

## How it works

1. **Model routing**: On by default. Discovers enabled providers, models, thinking options, and usage windows through the Paseo SDK, then ranks models by remaining quota for each role (such as `architecture`, `review`, `feature`, and `docs`). You can pin models in order or exclude them. The plugin attaches the `route_model` agent tool, and optionally `record_cooldown`, to interactive sessions that support tools.
2. **Expert council**: Off by default and started only by you, through `/council <question>` or the dashboard. Two or three temporary background agents run blind proposals, anonymized critique, and a final vote. The result is combined in code without an extra model call and posted as a short card in the agent that asked. Temporary agents are archived afterwards.
3. **Guardrails**: Off by default. Five rules (`force-push`, `force-with-lease`, `hard-reset`, `secret-read`, `secret-export`) start as audit only and can be set to off, audit, or deny. They check pending tool permission requests, terminal launches, and setup, teardown, and port commands.

A pill appears above the composer only while a council is running, a guardrail has fired, a cooldown is active, or quota is low. You can dismiss each alert.

## Setup

Requires Paseo `>=0.22.4` with at least one provider configured.

1. Open **Settings -> Plugins -> Orchestrator Kit** to turn modules on or off. Less common options are under **Advanced**.
2. Run **Open Orchestrator Kit** from the Command Center to see models and quota, clear cooldowns, run councils, and review guardrail events.

## Data access, settings, and limits

- **Council provider data flow**: When you manually start an expert council, your question and anonymized peer proposals from Round 1 are sent to the selected model providers configured in Paseo. Billing classification is not universally exposed by Paseo, so the dashboard shows the selected models and requires explicit approval before dispatch when billing review is needed. The approval covers only the panel shown; if the panel changes first, the council does not start. You can turn this confirmation off in Settings.
- **Local state and retention**: Operational state (active cooldowns, sanitized audit entries up to 500 records, recent council runs up to your configured retention count and byte cap, and pending participant cleanup records) is stored locally in `~/.paseo/orchestrator-kit-state.json` using atomic writes. You can clear council history and audit entries from the dashboard. Archived Paseo agent histories and provider-side data retention are managed separately from this local state file.
- **Optional local Git inspection**: When the protected-branch hard-reset guardrail evaluates a reset command and the workspace descriptor does not already identify the branch, the plugin runs `git symbolic-ref --quiet --short HEAD` directly without a shell inside the workspace directory.
- **Guardrail enforcement limits on Paseo 0.22.4**: The `terminal.create.before` and `command.run.before` hooks wait for guardrail rejection before launch. By contrast, `agent.permission.before` is non-waiting in Paseo 0.22.4: the plugin submits an asynchronous denial and correlates the final outcome in `agent.permission.after`. A rapid manual approval can race ahead of plugin denial, and commands executed internally by a provider or under previously approved tool policies without a Paseo permission prompt are not intercepted.
- **No hidden network traffic or secret storage**: The plugin makes no external telemetry or hidden network calls, never stores credentials or API keys in settings or state, and never writes raw commands, filenames, or secret substrings into audit logs or notifications.
