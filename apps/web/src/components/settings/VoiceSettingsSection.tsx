import { readAloudRecordingVoice } from "@t3tools/client-runtime/read-aloud";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { READ_ALOUD_LABELS } from "@t3tools/contracts/readAloud";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";

import {
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Fork: agent voice replies for the selected environment. A reply has no device to ask, so its
 * voice is copied here from this device's Read aloud choice; the key stays in Settings → Voice.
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
  const deviceVoice = readAloudRecordingVoice(useClientSettings((settings) => settings.readAloud));
  const voiceLabel =
    speech === null
      ? "No voice yet."
      : `Speaks with ${[READ_ALOUD_LABELS[speech.provider], speech.model, speech.voice]
          .filter(Boolean)
          .join(" · ")}.`;

  return (
    <SettingsRow
      serverScoped
      title="Agent voice replies"
      description="Gives agents a voice_reply tool. Applies to new sessions."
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
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-3 text-muted-foreground text-xs sm:px-4">
        <p>
          {voiceLabel}
          {deviceVoice
            ? null
            : " To change it, choose a hosted or local Read aloud provider in Settings → Voice."}
        </p>
        {deviceVoice ? (
          <Button
            variant="outline"
            size="xs"
            onClick={() => updateSettings({ voice: { speech: deviceVoice } })}
          >
            Use my Read aloud voice
          </Button>
        ) : null}
      </div>
    </SettingsRow>
  );
}
