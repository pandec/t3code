import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { READ_ALOUD_LABELS } from "@t3tools/contracts/readAloud";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Fork: agent voice replies for the selected environment. Their voice and key come from
 * Settings → Voice: replies use the Read aloud voice of the last listening request there.
 */
export function VoiceSettingsSection() {
  const searchableSetting = useSearchableSetting();
  const environmentId = useSettingsScope().environment?.environmentId ?? null;

  return (
    <SettingsSection {...searchableSetting("agent-voice-replies")}>
      {environmentId ? (
        <AgentVoiceReplyRow key={environmentId} environmentId={environmentId} />
      ) : (
        <p className="px-3 py-3 text-muted-foreground text-xs sm:px-4">
          Connect an environment to set up voice replies.
        </p>
      )}
    </SettingsSection>
  );
}

function AgentVoiceReplyRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const voice = useEnvironmentSettings(environmentId, (settings) => settings.voice);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const speech = voice.speech;
  const voiceLabel =
    speech === null
      ? "No voice yet: listen to a message once to choose one."
      : `Speaks with ${[READ_ALOUD_LABELS[speech.provider], speech.model, speech.voice]
          .filter(Boolean)
          .join(" · ")}.`;

  return (
    <SettingsRow
      serverScoped
      title="Agent voice replies"
      description="Gives agents a voice_reply tool. Replies use the Read aloud voice and key from Settings → Voice that last listened to a message here. Applies to new sessions."
      resetAction={
        voice.enableAgentVoiceReplies !== DEFAULT_UNIFIED_SETTINGS.voice.enableAgentVoiceReplies ? (
          <SettingResetButton
            ariaLabel="Reset agent voice replies to default"
            onClick={() =>
              updateSettings({
                voice: {
                  enableAgentVoiceReplies: DEFAULT_UNIFIED_SETTINGS.voice.enableAgentVoiceReplies,
                },
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={voice.enableAgentVoiceReplies}
          onCheckedChange={(checked) =>
            updateSettings({ voice: { enableAgentVoiceReplies: Boolean(checked) } })
          }
          aria-label="Allow agent voice replies"
        />
      }
    >
      <p className="px-3 pb-3 text-muted-foreground text-xs sm:px-4">{voiceLabel}</p>
    </SettingsRow>
  );
}
