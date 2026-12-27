import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  copyText,
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  retryCapsuleRpc,
  secretsStatusRpc,
  statusCapsuleRpc,
  validateCapsuleRpc,
} from "../shared/rpc";
import { hostIdSchema } from "../shared/schemas";
import {
  hostSettingsSchema,
  settingsDef,
  trustedSigningKeysSchema,
  type HostSettings,
} from "../shared/settings";

export function CapsuleSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(settingsDef);
  const toast = useToast();
  const queryClient = useQueryClient();

  const fetchSecrets = useRpc(secretsStatusRpc);
  const runValidate = useRpc(validateCapsuleRpc);
  const fetchStatus = useRpc(statusCapsuleRpc);
  const retryQueue = useRpc(retryCapsuleRpc);

  const secretsQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "secrets"],
    queryFn: () => fetchSecrets({}),
  });

  const statusQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "status"],
    queryFn: () => fetchStatus({}),
  });

  const [draft, setDraft] = useState<HostSettings | null>(null);
  const [hostIdError, setHostIdError] = useState<string | null>(null);
  const [trustedKeysJson, setTrustedKeysJson] = useState("{}");
  const [trustedKeysError, setTrustedKeysError] = useState<string | null>(null);
  const [repoMapJson, setRepoMapJson] = useState("{}");
  const [repoMapError, setRepoMapError] = useState<string | null>(null);
  const [validationResults, setValidationResults] = useState<
    { name: string; ok: boolean; detail: string }[] | null
  >(null);

  useEffect(() => {
    if (settings.status === "ready") {
      setDraft(settings.values);
      setHostIdError(null);
      setTrustedKeysJson(JSON.stringify(settings.values.trustedSigningKeys, null, 2));
      setTrustedKeysError(null);
      setRepoMapJson(JSON.stringify(settings.values.repoRootMap, null, 2));
      setRepoMapError(null);
    }
  }, [settings.status, settings.status === "ready" ? settings.revision : null]);

  const validateMutation = useMutation({
    mutationFn: () => runValidate({}),
    onSuccess: (res) => {
      setValidationResults(res.checks);
      toast.show(res.ok ? "All environment checks passed." : "Some checks need attention.", {
        variant: res.ok ? "success" : "warning",
      });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Validation failed.");
    },
  });

  const retryMutation = useMutation({
    mutationFn: () => retryQueue({}),
    onSuccess: (res) => {
      toast.show(`Published ${res.published}, remaining ${res.remaining}.`, {
        variant: res.remaining === 0 ? "success" : "info",
      });
      void queryClient.invalidateQueries({ queryKey: ["paseo-capsule-sync"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Retry failed.");
    },
  });

  const padding = layout.compact ? 12 : 24;
  const baseFont = theme.fontSize?.base ?? 14;
  const smallFont = theme.fontSize?.sm ?? 12;

  // Check error / invalid states BEFORE `!draft` so broken settings never hang on <Loading />.
  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View
        style={{
          flex: 1,
          padding,
          backgroundColor: theme.colors.surface0,
          gap: 12,
        }}
      >
        <Text style={{ color: theme.colors.statusDanger, fontSize: baseFont, fontWeight: "600" }}>
          Settings {settings.status}: {settings.error}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => void settings.reload()}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smallFont }}>
              Reload settings
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void settings.reset().then((ok) => {
                if (ok) {
                  toast.show("Settings reset to defaults.", { variant: "success" });
                } else {
                  toast.error("Unable to reset settings.");
                }
              });
            }}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 6,
              backgroundColor: theme.colors.statusDanger,
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: smallFont, fontWeight: "600" }}>
              Reset to defaults
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (settings.status === "loading" || !draft) {
    return <Loading />;
  }

  const commitDraft = async (next: HostSettings) => {
    const parsed = hostSettingsSchema.safeParse(next);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "Invalid settings value.");
      return;
    }
    const ok = await settings.save(parsed.data, settings.revision);
    if (ok) {
      toast.show("Settings saved.", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-capsule-sync"] });
    } else {
      toast.error(
        settings.saveError ?? "Failed to save settings (possible revision conflict; reload and retry).",
      );
    }
  };

  const handleSaveAll = async () => {
    const parsedHostId = hostIdSchema.safeParse(draft.hostId);
    if (!parsedHostId.success) {
      setHostIdError(parsedHostId.error.issues[0]?.message ?? "Invalid host identity.");
      return;
    }
    setHostIdError(null);

    let parsedTrustedKeys = draft.trustedSigningKeys;
    try {
      const candidate = JSON.parse(trustedKeysJson) as unknown;
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        setTrustedKeysError('Must be a JSON object mapping "<host-id>" to base64url Ed25519 public key.');
        return;
      }
      const validatedKeys = trustedSigningKeysSchema.safeParse(candidate);
      if (!validatedKeys.success) {
        setTrustedKeysError(validatedKeys.error.issues[0]?.message ?? "Invalid trusted signing keys.");
        return;
      }
      parsedTrustedKeys = validatedKeys.data;
      setTrustedKeysError(null);
    } catch {
      setTrustedKeysError("Invalid JSON syntax.");
      return;
    }

    let parsedMap = draft.repoRootMap;
    try {
      const candidate = JSON.parse(repoMapJson) as unknown;
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        setRepoMapError("Must be a JSON object mapping 64-char repoId to local path.");
        return;
      }
      parsedMap = candidate as Record<string, string>;
      setRepoMapError(null);
    } catch {
      setRepoMapError("Invalid JSON syntax.");
      return;
    }

    await commitDraft({
      ...draft,
      hostId: parsedHostId.data,
      trustedSigningKeys: parsedTrustedKeys,
      repoRootMap: parsedMap,
    });
  };

  const secrets = secretsQuery.data;
  const status = statusQuery.data;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding, gap: 20 }}
    >
      <SettingsSection title="Host & Sync">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Capsule Sync"
            hint="Automatically capture encrypted checkpoints during turns and on close."
            value={draft.enabled}
            onValueChange={(enabled) => setDraft({ ...draft, enabled })}
          />
          <SettingsInput
            label="Host identity"
            hint="Unique lowercase identifier for this computer (for example, laptop or desktop)."
            initialValue={draft.hostId}
            placeholder="work-laptop"
            error={hostIdError}
            onChangeText={(hostId) => {
              setHostIdError(null);
              setDraft({ ...draft, hostId });
            }}
          />
          <SettingsSelect
            label="Storage backend"
            hint="Cloudflare R2 is recommended for serverless multi-host sync."
            value={draft.backend}
            options={[
              { label: "Cloudflare R2 / S3", value: "r2" },
              { label: "Local directory", value: "local-dir" },
            ]}
            onValueChange={(backend) => setDraft({ ...draft, backend })}
          />
          <SettingsSwitch
            label="Capture Git code snapshots"
            hint="Use isolated shadow index to capture unpushed commits, staged, and unstaged edits."
            value={draft.captureCode}
            onValueChange={(captureCode) => setDraft({ ...draft, captureCode })}
          />
          <SettingsSwitch
            label="Include permitted untracked files"
            hint="Non-ignored untracked files passing the denylist and secret scanner."
            value={draft.captureUntracked}
            onValueChange={(captureUntracked) => setDraft({ ...draft, captureUntracked })}
          />
          <SettingsSwitch
            label="Auto-restore peer capsules on wake"
            hint="Pre-restore unseen peer checkpoints into a fresh worktree and standby idle agent (no automatic LLM inference)."
            value={draft.autoRestoreOnWake}
            onValueChange={(autoRestoreOnWake) => setDraft({ ...draft, autoRestoreOnWake })}
          />
          <SettingsSwitch
            label="Notify on peer capsules"
            hint="Send native Paseo notifications when a peer capsule is auto-restored, available, unmapped, or diverged."
            value={draft.notifyOnPeerCapsule}
            onValueChange={(notifyOnPeerCapsule) => setDraft({ ...draft, notifyOnPeerCapsule })}
          />
          <SettingsInput
            label="Peer poll interval (seconds)"
            hint="Background interval for checking remote peer manifests (30-3600 seconds)."
            initialValue={String(draft.peerPollIntervalSec)}
            onChangeText={(val) => {
              const n = Number.parseInt(val, 10);
              if (Number.isFinite(n)) setDraft({ ...draft, peerPollIntervalSec: n });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Storage Endpoint (Non-Secret)">
        <SettingsCard>
          {draft.backend === "r2" ? (
            <>
              <SettingsInput
                label="R2 Endpoint URL"
                hint="HTTPS endpoint without credentials (e.g. https://<account>.r2.cloudflarestorage.com)."
                initialValue={draft.r2Endpoint}
                placeholder="https://<account-id>.r2.cloudflarestorage.com"
                onChangeText={(r2Endpoint) => setDraft({ ...draft, r2Endpoint })}
              />
              <SettingsInput
                label="R2 Bucket"
                initialValue={draft.r2Bucket}
                placeholder="paseo-capsules"
                onChangeText={(r2Bucket) => setDraft({ ...draft, r2Bucket })}
              />
              <SettingsInput
                label="R2 Region"
                initialValue={draft.r2Region}
                placeholder="auto"
                onChangeText={(r2Region) => setDraft({ ...draft, r2Region })}
              />
              <SettingsInput
                label="Object Prefix"
                initialValue={draft.r2Prefix}
                placeholder="paseo-capsule-sync/v1"
                onChangeText={(r2Prefix) => setDraft({ ...draft, r2Prefix })}
              />
            </>
          ) : (
            <SettingsInput
              label="Local directory path"
              hint="Directory used for encrypted capsule blobs, revisions, and manifests."
              initialValue={draft.localDirPath}
              placeholder="/path/to/capsule-store"
              onChangeText={(localDirPath) => setDraft({ ...draft, localDirPath })}
            />
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Public Encryption & Trust Keys">
        <SettingsCard>
          <SettingsInput
            label="age Public Key (Recipient)"
            hint="Shared age1... public key used to encrypt all outgoing capsules."
            initialValue={draft.agePublicKey}
            placeholder="age1..."
            onChangeText={(agePublicKey) => setDraft({ ...draft, agePublicKey })}
          />
          <SettingsInput
            label="Trusted host signing keys (JSON)"
            hint='JSON map of "<host-id>": "<base64url-ed25519-public-key>" for every computer sharing this bucket.'
            initialValue={trustedKeysJson}
            placeholder='{ "work-laptop": "...", "home-desktop": "..." }'
            error={trustedKeysError}
            onChangeText={(value) => {
              setTrustedKeysError(null);
              setTrustedKeysJson(value);
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Worktrees, Budgets & Repo Map">
        <SettingsCard>
          <SettingsInput
            label="Restore worktree root"
            hint="Directory outside existing checkouts where fresh worktrees are created."
            initialValue={draft.restoreRoot}
            placeholder="~/.paseo/capsule-worktrees"
            onChangeText={(restoreRoot) => setDraft({ ...draft, restoreRoot })}
          />
          <SettingsInput
            label="Active capture interval (seconds)"
            initialValue={String(draft.activeIntervalSec)}
            onChangeText={(val) => {
              const n = Number.parseInt(val, 10);
              if (Number.isFinite(n)) setDraft({ ...draft, activeIntervalSec: n });
            }}
          />
          <SettingsInput
            label="Max daily PUTs"
            initialValue={String(draft.maxDailyPuts)}
            onChangeText={(val) => {
              const n = Number.parseInt(val, 10);
              if (Number.isFinite(n)) setDraft({ ...draft, maxDailyPuts: n });
            }}
          />
          <SettingsInput
            label="Max encrypted blob size (bytes)"
            hint="Hard ceiling is 10,000,000 bytes (10 MB)."
            initialValue={String(draft.maxBlobBytes)}
            onChangeText={(val) => {
              const n = Number.parseInt(val, 10);
              if (Number.isFinite(n)) setDraft({ ...draft, maxBlobBytes: n });
            }}
          />
          <SettingsInput
            label="Repository root map (JSON)"
            hint='Optional explicit mapping: { "<repoId-sha256>": "/local/repo/path" }.'
            initialValue={repoMapJson}
            error={repoMapError}
            onChangeText={setRepoMapJson}
          />
          <SettingsAction
            label="Save host configuration"
            hint={settings.saveError ?? "Persists non-secret settings to this host."}
            actionLabel={settings.saving ? "Saving..." : "Save settings"}
            disabled={settings.saving}
            onPress={() => void handleSaveAll()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="OS Native Secret Store (Local Provisioning Only)">
        <SettingsCard>
          <SettingsRow
            label="Native secret store readiness"
            hint={
              secrets
                ? `${secrets.storeKind} · R2 ID: ${secrets.accessKeyId ? "set" : "missing"} · R2 Secret: ${secrets.secretAccessKey ? "set" : "missing"} · age Identity: ${secrets.ageIdentity ? "set" : "missing"} · Signing Key: ${secrets.manifestSigningKey ? "set" : "missing"}`
                : "Loading secret store status..."
            }
          />
          {secrets?.signingPublicKey ? (
            <SettingsAction
              label={`Host signing public key (${secrets.signingKeyFingerprint})`}
              hint="Copy this public key into Trusted host signing keys under this host ID on your other computers."
              actionLabel="Copy public key"
              onPress={() => {
                void copyText(secrets.signingPublicKey!).then(() =>
                  toast.show("Copied host signing public key.", { variant: "success" }),
                );
              }}
            />
          ) : null}
          <SettingsRow
            label="How to provision or rotate credentials"
            hint="For security, R2 keys, age private identities, and Ed25519 private signing keys are never accepted over client RPCs or stored in host JSON. Run `npm run setup` locally in the plugin directory on this machine (or `npm run setup -- --status` to inspect presence) to write directly into Windows DPAPI or macOS Keychain."
          />
          <SettingsAction
            label="Refresh secret store status"
            actionLabel="Refresh"
            onPress={() => void secretsQuery.refetch()}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Diagnostics & Upload Queue">
        <SettingsCard>
          <SettingsRow
            label="Queue & budget status"
            hint={
              status
                ? `Pending: ${status.queueDepth} · PUTs today: ${status.putsToday}/${status.maxDailyPuts} · Circuit: ${status.circuitState}`
                : "Loading..."
            }
          />
          <SettingsAction
            label="Retry pending uploads"
            actionLabel={retryMutation.isPending ? "Retrying..." : "Retry now"}
            disabled={retryMutation.isPending}
            onPress={() => retryMutation.mutate()}
          />
          <SettingsAction
            label="Validate Git, age, secrets & storage"
            actionLabel={validateMutation.isPending ? "Checking..." : "Run checks"}
            disabled={validateMutation.isPending}
            onPress={() => validateMutation.mutate()}
          />
          {validationResults ? (
            <View style={{ padding: 12, gap: 6 }}>
              {validationResults.map((check) => (
                <Text
                  key={check.name}
                  style={{
                    color: check.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                    fontSize: smallFont,
                  }}
                >
                  [{check.ok ? "OK" : "FAIL"}] {check.name}: {check.detail}
                </Text>
              ))}
            </View>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
