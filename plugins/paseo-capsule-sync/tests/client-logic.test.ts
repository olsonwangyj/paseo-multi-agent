import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { registerSlashCommands } from "../client/commands";
import {
  blockedReason,
  createOperationTracker,
  nextHostFilter,
  resumeChoices,
  statusAlert,
} from "../client/resume-logic";
import type { RepoCandidate } from "../shared/rpc";

const healthy = {
  queueDepth: 0,
  putsToday: 0,
  maxDailyPuts: 100,
  circuitState: "closed" as const,
  lastError: null,
  configIssues: [],
};

describe("statusAlert", () => {
  it("stays silent while healthy, including with a pending queue", () => {
    assert.equal(statusAlert(undefined, [], null), null);
    assert.equal(statusAlert({ ...healthy, queueDepth: 5, putsToday: 79 }, [], null), null);
  });

  it("shows only the most severe problem", () => {
    const lastError = { message: "Access denied" };
    const bad = { ...healthy, putsToday: 80, lastError, configIssues: ["Bucket missing"] };
    assert.match(statusAlert(bad, ["w"], "timeout")!.message, /Unable to load capsules: timeout/);
    assert.match(
      statusAlert({ ...bad, circuitState: "open" }, ["w"], null)!.message,
      /Uploads paused.*Access denied/,
    );
    assert.equal(statusAlert(bad, ["w"], null)!.message, "Access denied");
    assert.deepEqual(statusAlert({ ...bad, lastError: null }, ["w", "w"], null), {
      tone: "warning",
      message: "Bucket missing (+1 more)",
    });
    assert.match(statusAlert({ ...healthy, putsToday: 80 }, [], null)!.message, /80\/100/);
  });
});

describe("nextHostFilter", () => {
  it("keeps a deep-linked host until the list has loaded, then drops unknown hosts", () => {
    assert.equal(nextHostFilter("old", { isSuccess: false, knownHosts: [] }), "old");
    assert.equal(nextHostFilter("old", { isSuccess: true, knownHosts: ["new"] }), "all");
    assert.equal(nextHostFilter("new", { isSuccess: true, knownHosts: ["new"] }), "new");
    assert.equal(nextHostFilter("all", { isSuccess: true, knownHosts: [] }), "all");
  });
});

describe("resumeChoices", () => {
  const repo = (id: string, hasBase = true) => ({ id, label: id, hasBase }) as RepoCandidate;
  const input = { diverged: false, chatOnly: false, pickedRepoId: undefined };
  const code = {};

  it("asks nothing for a healthy single-repository capsule", () => {
    const choices = resumeChoices({ code, repoCandidates: [repo("r1")] }, input);
    assert.deepEqual(choices, {
      repos: [],
      selectedRepoId: "r1",
      offerChatOnly: false,
      codeUnavailable: false,
      mode: "full",
      canResume: true,
      canFork: false,
    });
  });

  it("offers a repository picker and chat-only when the base is missing or there are several", () => {
    const missing = resumeChoices({ code, repoCandidates: [repo("r1", false)] }, input);
    assert.deepEqual([missing.repos.length, missing.offerChatOnly], [1, true]);
    assert.equal(missing.canResume, true, "resuming fetches the missing base");

    const inspected = { code, repoCandidates: [repo("r1"), repo("r2")] };
    const several = resumeChoices(inspected, input);
    assert.deepEqual([several.repos.length, several.canResume], [2, false]);
    const picked = resumeChoices(inspected, { ...input, pickedRepoId: "r2" });
    assert.deepEqual([picked.selectedRepoId, picked.canResume], ["r2", true]);
    const gone = resumeChoices(inspected, { ...input, pickedRepoId: "removed" });
    assert.equal(gone.canResume, false, "a pick that disappeared is not sent");
    const chat = resumeChoices(inspected, { ...input, chatOnly: true });
    assert.deepEqual([chat.mode, chat.selectedRepoId], ["conversation-only", undefined]);
  });

  it("derives the mode from the decrypted code, not from the list row", () => {
    const noCode = resumeChoices({ code: null, repoCandidates: [] }, input);
    assert.deepEqual(
      [noCode.mode, noCode.codeUnavailable, noCode.canResume],
      ["conversation-only", false, true],
    );
    const noRepo = resumeChoices({ code, repoCandidates: [] }, input);
    assert.deepEqual(
      [noRepo.mode, noRepo.codeUnavailable, noRepo.canResume],
      ["conversation-only", true, true],
    );
  });

  it("offers Fork only on diverged capsules that can be restored", () => {
    const diverged = { ...input, diverged: true };
    assert.equal(resumeChoices({ code, repoCandidates: [repo("r1")] }, diverged).canFork, true);
    assert.equal(resumeChoices({ code: null, repoCandidates: [] }, diverged).canFork, true);
    assert.equal(resumeChoices({ code, repoCandidates: [] }, diverged).canFork, false);
  });
});

describe("blockedReason", () => {
  it("blocks exactly the untrusted and rolled-back capsules", () => {
    assert.match(blockedReason("untrusted")!, /trusted host key/);
    assert.match(blockedReason("rollback_blocked")!, /older/);
    for (const relation of ["peer_ahead", "local_ahead", "in_sync", "diverged"]) {
      assert.equal(blockedReason(relation as Parameters<typeof blockedReason>[0]), null);
    }
  });
});

describe("createOperationTracker", () => {
  it("reuses the ID for identical retries and renews it for any change", () => {
    let n = 0;
    const tracker = createOperationTracker(() => `id-${(n += 1)}`);
    assert.equal(tracker.idFor("k1"), "id-1");
    assert.equal(tracker.idFor("k1"), "id-1");
    assert.equal(tracker.idFor("k2"), "id-2");
    assert.equal(tracker.idFor("k1"), "id-3");
    tracker.clear();
    assert.equal(tracker.idFor("k1"), "id-4");
  });
});

describe("Slash commands", () => {
  type Command = {
    name: string;
    context: string;
    onSubmit(ctx: Record<string, unknown>): void | Promise<void>;
  };

  function commands() {
    const registered = new Map<string, Command>();
    const stop = registerSlashCommands({
      addSlashCommand(command: Command) {
        registered.set(command.name, command);
        return () => registered.delete(command.name);
      },
    } as unknown as PluginClientContext);
    return { registered, stop };
  }

  it("captures only top-level agents and reports refusals", async () => {
    const { registered, stop } = commands();
    const capture = registered.get("capture")!;
    assert.equal(capture.context, "agent");
    const calls: unknown[] = [];
    let reply = { scheduled: true, message: "" };
    const rpc = async (_contract: unknown, input: unknown) => {
      calls.push(input);
      return reply;
    };
    const agent = { id: "a1", background: false, parentAgentId: null };
    await capture.onSubmit({ agent, rpc });
    assert.deepEqual(calls, [{ agentId: "a1" }]);

    reply = { scheduled: false, message: "Capsule Sync is disabled" };
    await assert.rejects(async () => capture.onSubmit({ agent, rpc }), /disabled/);
    for (const other of [{ background: true }, { parentAgentId: "p" }]) {
      await assert.rejects(
        async () => capture.onSubmit({ agent: { ...agent, ...other }, rpc }),
        /top-level/,
      );
    }
    assert.equal(calls.length, 2);
    stop();
    assert.equal(registered.size, 0);
  });

  it("deep-links /resume <host> and ignores invalid hosts", () => {
    const { registered } = commands();
    const opened: unknown[] = [];
    const openScreen = (target: unknown) => opened.push(target);
    registered.get("resume")!.onSubmit({ args: "laptop", openScreen });
    registered.get("resume")!.onSubmit({ args: "", openScreen });
    assert.deepEqual(opened, [
      { screenId: "resume", params: { host: "laptop" } },
      { screenId: "resume", params: {} },
    ]);
  });
});
