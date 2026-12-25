import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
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
import { Text, View } from "react-native";
import {
  retryCapsuleRpc,
  secretsSetRpc,
  secretsStatusRpc,
  statusCapsuleRpc,
  validateCapsuleRpc,
  type SecretName,
} from "../shared/rpc";
import { hostSettingsSchema, settingsDef, type HostSettings } from "../shared/settings";

export function CapsuleSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(settingsDef);
  const toast = useToast();
  const queryClient = useQueryClient();

  const fetchSecrets = useRpc(secretsStatusRpc);
  const saveSecret = useRpc(secretsSetRpc);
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
  const [repoMapJson, setRepoMapJson] = useState("{}");
  const [repoMapError, setRepoMapError] = useState<string | null>(null);

  // Local-only secret input buffers (sent ONLY to OS secret store via secrets.set RPC).
  const [accessKeyInput, setAccessKeyInput] = useState("");
  const [secretKeyInput, setSecretKeyInput] = useState("");
  const [ageIdentityInput, setAgeIdentityInput] = useState("");
  const [validationResults, setValidationResults] = useState<
    { name: string; ok: boolean; detail: string }[] | null
  >(null);

  useEffect(() => {
    if (settings.status === "ready") {
      setDraft(settings.values);
      setRepoMapJson(JSON.stringify(settings.values.repoRootMap, null, 2));
      setRepoMapError(null);
    }
  }, [settings.status, settings.status === "ready" ? settings.revision : null]);

  const secretMutation = useMutation({
    mutationFn: ({ name, value }: { name: SecretName; value: string | null }) =>
      saveSecret({ name, value }),
    onSuccess: (res) => {
      toast.show(res.message, { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-capsule-sync"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to save secret.");
    },
  });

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

  if (settings.status === "loading" || !draft) {
    return <Loading />;
  }

  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View
        style={{
          flex: 1,
          padding: layout.compact ? 16 : 24,
          backgroundColor: theme.colors.surface0,
          gap: 12,
        }}
      >
        <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14 }}>
          Settings error: {settings.error}
        </Text>
      </View>
    );
  }

  const padding = layout.compact ? 12 : 24;
  const smallFont = theme.fontSize?.sm ?? 12;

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
    } else if (settings.saveError) {
      toast.error(settings.saveError);
    }
  };

  const handleSaveAll = async () => {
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
    await commitDraft({ ...draft, repoRootMap: parsedMap });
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
          <SettingsSelect
            label="Host identity"
            hint="Unique identity for this machine's manifest namespace."
            value={draft.hostId}
            options={[
              { label: "mac (macOS)", value: "mac" },
              { label: "rog (Windows 11)", value: "rog" },
            ]}
            onValueChange={(hostId) => setDraft({ ...draft, hostId })}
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
            label="Trusted mac signing public key"
            hint="Base64url Ed25519 SPKI public key from macOS setup."
            initialValue={draft.trustedSigningKeys.mac ?? ""}
            placeholder="Base64url Ed25519 public key"
            onChangeText={(val) =>
              setDraft({
                ...draft,
                trustedSigningKeys: { ...draft.trustedSigningKeys, mac: val.trim() || null },
              })
            }
          />
          <SettingsInput
            label="Trusted rog signing public key"
            hint="Base64url Ed25519 SPKI public key from Windows setup."
            initialValue={draft.trustedSigningKeys.rog ?? ""}
            placeholder="Base64url Ed25519 public key"
            onChangeText={(val) =>
              setDraft({
                ...draft,
                trustedSigningKeys: { ...draft.trustedSigningKeys, rog: val.trim() || null },
              })
            }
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

      <SettingsSection title="OS Native Secret Store (DPAPI / Keychain)">
        <SettingsCard>
          <SettingsRow
            label="Native secret store"
            hint={
              secrets
                ? `${secrets.storeKind} · R2 ID: ${secrets.accessKeyId ? "set" : "missing"} · R2 Secret: ${secrets.secretAccessKey ? "set" : "missing"} · age Identity: ${secrets.ageIdentity ? "set" : "missing"} · Signing Key: ${secrets.manifestSigningKey ? "set" : "missing"}`
                : "Loading secret store status..."
            }
          />
          {secrets?.signingPublicKey ? (
            <SettingsRow
              label={`This host signing public key (${secrets.signingKeyFingerprint})`}
              hint={secrets.signingPublicKey}
            />
          ) : (
            <SettingsAction
              label="Generate host Ed25519 signing key"
              hint="Creates a signing key pair inside the OS secret store for authenticating manifests."
              actionLabel="Generate key"
              disabled={secretMutation.isPending}
              onPress={() =>
                secretMutation.mutate({ name: "manifestSigningKey", value: "__GENERATE__" })
              }
            />
          )}
          <SettingsInput
            label="Update R2 Access Key ID"
            hint="Stored strictly in OS secret store (never saved in host JSON)."
            secureTextEntry
            initialValue=""
            placeholder="Enter R2 Access Key ID"
            onChangeText={setAccessKeyInput}
          />
          <SettingsAction
            label="Store R2 Access Key ID"
            actionLabel="Save to OS store"
            disabled={!accessKeyInput.trim() || secretMutation.isPending}
            onPress={() => {
              secretMutation.mutate({ name: "accessKeyId", value: accessKeyInput.trim() });
              setAccessKeyInput("");
            }}
          />
          <SettingsInput
            label="Update R2 Secret Access Key"
            hint="Stored strictly in OS secret store (never saved in host JSON)."
            secureTextEntry
            initialValue=""
            placeholder="Enter R2 Secret Access Key"
            onChangeText={setSecretKeyInput}
          />
          <SettingsAction
            label="Store R2 Secret Access Key"
            actionLabel="Save to OS store"
            disabled={!secretKeyInput.trim() || secretMutation.isPending}
            onPress={() => {
              secretMutation.mutate({ name: "secretAccessKey", value: secretKeyInput.trim() });
              setSecretKeyInput("");
            }}
          />
          <SettingsInput
            label="Update age Private Identity"
            hint="Used only for interactive resume decryption. Or run `npm run setup` locally."
            secureTextEntry
            initialValue=""
            placeholder="AGE-SECRET-KEY-1..."
            onChangeText={setAgeIdentityInput}
          />
          <SettingsAction
            label="Store age Private Identity"
            actionLabel="Save to OS store"
            disabled={!ageIdentityInput.trim() || secretMutation.isPending}
            onPress={() => {
              secretMutation.mutate({ name: "ageIdentity", value: ageIdentityInput.trim() });
              setAgeIdentityInput("");
            }}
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
