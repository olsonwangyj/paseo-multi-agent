import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  copyText,
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { statusCapsuleRpc, validateCapsuleRpc, type SecretsReadiness } from "../shared/rpc";
import { hostIdSchema } from "../shared/schemas";
import {
  hostSettingsSchema,
  settingsDef,
  trustedSigningKeysSchema,
  type HostSettings,
} from "../shared/settings";
import { ActionButton } from "./controls";

const SECRET_LABEL: Record<SecretsReadiness["missingSecrets"][number], string> = {
  accessKeyId: "R2 access key ID",
  secretAccessKey: "R2 secret access key",
  ageIdentity: "age identity",
  manifestSigningKey: "signing key",
};

function secretsLabel(secrets: SecretsReadiness | undefined, failed: boolean): string {
  if (!secrets) return failed ? "Secrets: status unavailable" : "Secrets: checking...";
  if (secrets.storeKind === "unsupported") return "Secrets: no supported secret store on this OS";
  if (secrets.ready) return "Secrets: ready";
  return `Secrets missing: ${secrets.missingSecrets.map((name) => SECRET_LABEL[name]).join(", ")}`;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function CapsuleSettingsScreen({ theme, layout, host }: PluginSurfaceProps) {
  const settings = useSettings(settingsDef);
  const toast = useToast();
  const queryClient = useQueryClient();
  const runValidate = useRpc(validateCapsuleRpc);
  const fetchStatus = useRpc(statusCapsuleRpc);

  const statusQuery = useQuery({
    queryKey: ["paseo-capsule-sync", "status", host.id],
    queryFn: () => fetchStatus({}),
  });

  const [draft, setDraft] = useState<HostSettings | null>(null);
  const [hostIdError, setHostIdError] = useState<string | null>(null);
  const [trustedKeysJson, setTrustedKeysJson] = useState("{}");
  const [trustedKeysError, setTrustedKeysError] = useState<string | null>(null);
  const [repoMapJson, setRepoMapJson] = useState("{}");
  const [repoMapError, setRepoMapError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const revision = settings.status === "ready" ? settings.revision : null;
  useEffect(() => {
    if (settings.status !== "ready") return;
    setDraft(settings.values);
    setHostIdError(null);
    setTrustedKeysJson(JSON.stringify(settings.values.trustedSigningKeys));
    setTrustedKeysError(null);
    setRepoMapJson(JSON.stringify(settings.values.repoRootMap));
    setRepoMapError(null);
  }, [settings.status, revision]);

  const validateMutation = useMutation({
    mutationFn: () => runValidate({}),
    onSuccess: (res) => {
      if (res.ok) toast.show("All checks passed.", { variant: "success" });
      void statusQuery.refetch();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Validation failed."),
  });

  const padding = layout.compact ? 12 : 24;
  const smallFont = theme.fontSize?.sm ?? 12;
  const errorText = { color: theme.colors.statusDanger, fontSize: smallFont };

  // Check error / invalid states BEFORE `!draft` so broken settings never hang on <Loading />.
  if (settings.status === "error" || settings.status === "invalid") {
    return (
      <View style={{ flex: 1, padding, backgroundColor: theme.colors.surface0, gap: 12 }}>
        <Text style={errorText}>
          Settings {settings.status}: {settings.error}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ActionButton label="Reload" onPress={() => void settings.reload()} theme={theme} />
          <ActionButton
            label="Reset to defaults"
            tone="danger"
            onPress={() =>
              void settings.reset().then((ok) => {
                if (ok) toast.show("Settings reset to defaults.", { variant: "success" });
                else toast.error("Unable to reset settings.");
              })
            }
            theme={theme}
          />
        </View>
      </View>
    );
  }

  if (settings.status === "loading" || !draft) return <Loading />;

  const update = (patch: Partial<HostSettings>) =>
    setDraft((current) => (current ? { ...current, ...patch } : current));

  const handleSave = async () => {
    const hostId = hostIdSchema.safeParse(draft.hostId);
    const keysObject = parseJsonObject(trustedKeysJson);
    const trustedKeys = keysObject ? trustedSigningKeysSchema.safeParse(keysObject) : null;
    const repoRootMap = parseJsonObject(repoMapJson);

    setHostIdError(hostId.success ? null : (hostId.error.issues[0]?.message ?? "Invalid host ID."));
    setTrustedKeysError(
      !trustedKeys
        ? "Must be a JSON object."
        : trustedKeys.success
          ? null
          : (trustedKeys.error.issues[0]?.message ?? "Invalid signing key."),
    );
    setRepoMapError(repoRootMap ? null : "Must be a JSON object.");
    if (!repoRootMap) setAdvancedOpen(true);
    if (!hostId.success || !trustedKeys?.success || !repoRootMap) return;

    const parsed = hostSettingsSchema.safeParse({
      ...draft,
      hostId: hostId.data,
      trustedSigningKeys: trustedKeys.data,
      repoRootMap,
      r2Region: draft.r2Region.trim() || "auto",
      resumeProvider: draft.resumeProvider?.trim() || null,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      if (issue?.path[0] === "repoRootMap") {
        setRepoMapError(issue.message);
        setAdvancedOpen(true);
      }
      toast.error(issue?.message ?? "Invalid settings value.");
      return;
    }
    if (await settings.save(parsed.data, settings.revision)) {
      toast.show("Settings saved.", { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["paseo-capsule-sync"] });
    } else {
      toast.error("Settings were not saved.");
    }
  };

  const secrets = statusQuery.data?.secrets;
  const signingPublicKey = secrets?.signingPublicKey ?? null;
  const failedChecks = validateMutation.data?.checks.filter((check) => !check.ok) ?? [];
  const isR2 = draft.backend === "r2";

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding, gap: 20 }}
    >
      {/* Inputs are uncontrolled, so a newly loaded revision has to remount them. */}
      <View key={revision} style={{ gap: 20 }}>
        <SettingsSection title="Capsule Sync">
          <SettingsCard>
            <SettingsSwitch
              label="Enable Capsule Sync"
              value={draft.enabled}
              onValueChange={(enabled) => update({ enabled })}
            />
            <SettingsInput
              label="Host ID"
              initialValue={draft.hostId}
              placeholder="work-laptop"
              error={hostIdError}
              onChangeText={(hostId) => update({ hostId })}
            />
            <SettingsSelect
              label="Storage"
              value={draft.backend}
              options={[
                { label: "Cloudflare R2", value: "r2" },
                { label: "Local directory", value: "local-dir" },
              ]}
              onValueChange={(backend) => update({ backend })}
            />
            {isR2 ? (
              <>
                <SettingsInput
                  label="Endpoint"
                  initialValue={draft.r2Endpoint}
                  placeholder="https://<account-id>.r2.cloudflarestorage.com"
                  onChangeText={(r2Endpoint) => update({ r2Endpoint })}
                />
                <SettingsInput
                  label="Bucket"
                  initialValue={draft.r2Bucket}
                  placeholder="paseo-capsules"
                  onChangeText={(r2Bucket) => update({ r2Bucket })}
                />
              </>
            ) : (
              <SettingsInput
                label="Local path"
                initialValue={draft.localDirPath}
                placeholder="/path/to/capsule-store"
                onChangeText={(localDirPath) => update({ localDirPath })}
              />
            )}
            <SettingsInput
              label="age public key"
              initialValue={draft.agePublicKey}
              placeholder="age1..."
              onChangeText={(value) => update({ agePublicKey: value.trim() })}
            />
            <SettingsInput
              label="Trusted signing keys (JSON)"
              initialValue={trustedKeysJson}
              placeholder='{ "work-laptop": "...", "home-desktop": "..." }'
              error={trustedKeysError}
              onChangeText={setTrustedKeysJson}
            />
            <SettingsAction
              label={secretsLabel(secrets, statusQuery.isError)}
              hint={secrets && !secrets.ready ? "Run npm run setup in the plugin folder." : undefined}
              actionLabel={validateMutation.isPending ? "Checking..." : "Validate"}
              disabled={validateMutation.isPending}
              onPress={() => validateMutation.mutate()}
            />
            {signingPublicKey ? (
              <SettingsAction
                label={`This host's signing key: ${secrets?.signingKeyFingerprint}`}
                actionLabel="Copy public key"
                onPress={() =>
                  void copyText(signingPublicKey).then(
                    () => toast.show("Copied signing public key.", { variant: "success" }),
                    () => toast.error("Unable to copy the key."),
                  )
                }
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>

        {failedChecks.length > 0 ? (
          <View style={{ gap: 4 }}>
            {failedChecks.map((check) => (
              <Text key={check.name} style={errorText}>
                [FAIL] {check.name}: {check.detail}
              </Text>
            ))}
          </View>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: advancedOpen }}
          onPress={() => setAdvancedOpen((open) => !open)}
          style={{ paddingVertical: 4 }}
        >
          <Text
            style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}
          >
            {advancedOpen ? "\u25be" : "\u25b8"} Advanced
          </Text>
        </Pressable>

        {advancedOpen ? (
          <SettingsCard>
            {isR2 ? (
              <>
                <SettingsInput
                  label="R2 region"
                  initialValue={draft.r2Region}
                  placeholder="auto"
                  onChangeText={(r2Region) => update({ r2Region })}
                />
                <SettingsInput
                  label="Object prefix"
                  initialValue={draft.r2Prefix}
                  placeholder="paseo-capsule-sync/v1"
                  onChangeText={(r2Prefix) => update({ r2Prefix })}
                />
              </>
            ) : null}
            <SettingsSwitch
              label="Capture code"
              value={draft.captureCode}
              onValueChange={(captureCode) => update({ captureCode })}
            />
            <SettingsSwitch
              label="Include untracked files"
              value={draft.captureUntracked}
              onValueChange={(captureUntracked) => update({ captureUntracked })}
            />
            <SettingsSwitch
              label="Continue automatically when a host goes offline"
              value={draft.autoRestoreOnWake}
              onValueChange={(autoRestoreOnWake) => update({ autoRestoreOnWake })}
            />
            <SettingsSwitch
              label="Notifications"
              value={draft.notifyOnPeerCapsule}
              onValueChange={(notifyOnPeerCapsule) => update({ notifyOnPeerCapsule })}
            />
            <SettingsInput
              label="Worktree folder"
              initialValue={draft.restoreRoot}
              placeholder="Default: .paseo/capsule-worktrees in your home folder"
              onChangeText={(restoreRoot) => update({ restoreRoot })}
            />
            <SettingsInput
              label="Repository map (JSON)"
              initialValue={repoMapJson}
              placeholder='{ "<repo-id>": "/path/to/repo" }'
              error={repoMapError}
              onChangeText={setRepoMapJson}
            />
            <SettingsInput
              label="Resume provider"
              initialValue={draft.resumeProvider ?? ""}
              placeholder="provider or provider/model"
              onChangeText={(resumeProvider) => update({ resumeProvider })}
            />
          </SettingsCard>
        ) : null}
      </View>

      {settings.saveError ? <Text style={errorText}>{settings.saveError}</Text> : null}
      <View style={{ flexDirection: "row" }}>
        <ActionButton
          label={settings.saving ? "Saving..." : "Save"}
          disabled={settings.saving}
          onPress={() => void handleSave()}
          theme={theme}
          tone="primary"
        />
      </View>
    </ScrollView>
  );
}
