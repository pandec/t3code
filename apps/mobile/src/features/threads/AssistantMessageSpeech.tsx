import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type MessageSpeechSynthesisResult,
  speechAudioFileExtension,
} from "@t3tools/contracts/voice";
import {
  formatIdleListeningClock,
  formatListeningClock,
  formatListeningSpeed,
  LISTENING_SPEED_MAX,
  LISTENING_SPEED_MIN,
  LISTENING_SPEED_PRESETS,
  listeningSpeedSpokenLabel,
} from "@t3tools/shared/listeningPlayback";
import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useAssetUrlState, watchAssetUrl } from "../../state/assets";
import { readThreadShell } from "../../state/entities";
import {
  listeningPlayback,
  useListeningPlaybackProgress,
  useListeningPlaybackSnapshot,
} from "../../state/listeningPlayback";
import { requestListeningTrack, usePendingListeningSpeechId } from "../../state/listeningPlayer";
import { useVoiceReply } from "../../state/voice";
import { listeningPlayerChrome } from "./listeningPlayerChrome";

interface VoiceReplyProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  /** The written reply; a transcript identical to it (a voice-only reply) is not repeated. */
  readonly messageText: string;
}

/** The player of the message's agent voice reply, or nothing. */
export function AssistantVoiceReply(props: VoiceReplyProps) {
  const speech = useVoiceReply(props, props.messageId);
  return speech === null ? null : <VoiceReplyPlayer {...props} speech={speech} />;
}

/**
 * A view over the app-scoped player: the recording keeps playing when this
 * row unmounts (thread switches, virtualization), and remounting binds back
 * to it. The audio is fetched only when play is pressed, since a thread can
 * hold many recordings and the app may be on a remote or cellular link.
 */
function VoiceReplyPlayer(
  props: VoiceReplyProps & { readonly speech: MessageSpeechSynthesisResult },
) {
  const { environmentId, threadId, messageId, speech } = props;
  const { blocked, speed, track } = useListeningPlaybackSnapshot();
  const [transcriptExpanded, setTranscriptExpanded] = useState(false);
  const theme = useUniwindTheme();
  const iconSubtleColor = theme["--color-icon-subtle"];
  // From the background family, so the glyph stays legible on the `bg-foreground` play button.
  const onForegroundColor = theme["--color-sheet"];
  const { trackColor, outlineColor } = listeningPlayerChrome(String(theme["--color-foreground"]));
  const showTranscript = speech.transcript.trim() !== props.messageText.trim();
  const { speechId } = speech;
  const asset = {
    _tag: "attachment" as const,
    attachmentId: speechId,
    fileName: `${speechId}${speechAudioFileExtension(speech.mimeType)}`,
    mimeType: speech.mimeType,
  };
  const audioUrlState = useAssetUrlState(environmentId, asset);
  const audioUrl = audioUrlState._tag === "Success" ? audioUrlState.url : null;
  const isActiveTrack = track !== null && track.speechId === speechId;
  const isPlaying = isActiveTrack && track.playing;
  // The play-before-URL intent lives in the controller, not this row; the
  // row only mirrors it for the loading spinner.
  const pendingSpeechId = usePendingListeningSpeechId();

  const onTogglePlayback = () => {
    if (isPlaying) {
      listeningPlayback.pauseActive();
      return;
    }
    if (blocked) return;
    requestListeningTrack({
      track: { environmentId, threadId, messageId, speechId },
      metadata: { title: readThreadShell({ environmentId, threadId })?.title ?? "Voice reply" },
      url: audioUrl,
      watchUrl: (onResolved) => watchAssetUrl(environmentId, asset, onResolved),
    });
  };

  return (
    <View className="mt-2 gap-2 rounded-2xl border border-border bg-subtle p-3">
      <View className="flex-row items-center gap-2">
        <SymbolView name="headphones" size={14} tintColor={iconSubtleColor} type="monochrome" />
        <Text className="font-t3-bold text-xs text-foreground">Voice reply</Text>
      </View>
      {audioUrlState._tag === "Failure" ? (
        <Text className="py-1 text-xs text-foreground-muted">The audio file is unavailable.</Text>
      ) : audioUrl === null && pendingSpeechId === speechId ? (
        <View className="flex-row items-center gap-2 py-1">
          <ActivityIndicator size="small" color={iconSubtleColor} />
          <Text className="text-xs text-foreground-muted">Loading audio…</Text>
        </View>
      ) : (
        <View className="gap-2">
          <View className="flex-row items-center gap-3">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                blocked
                  ? "Play voice reply unavailable while recording"
                  : isPlaying
                    ? "Pause voice reply"
                    : "Play voice reply"
              }
              accessibilityState={{ disabled: blocked }}
              className={cn(
                "size-9 items-center justify-center rounded-full bg-foreground active:opacity-75",
                blocked && "opacity-50",
              )}
              disabled={blocked}
              onPress={onTogglePlayback}
            >
              <SymbolView
                name={isPlaying ? "pause.fill" : "play"}
                size={15}
                tintColor={onForegroundColor}
                type="monochrome"
              />
            </Pressable>
            {isActiveTrack ? (
              <ListeningTransportProgress trackColor={trackColor} />
            ) : (
              // Same footprint as the live transport so first play causes no
              // layout shift.
              <View className="flex-1 gap-1.5">
                <View
                  className="h-1.5 overflow-hidden rounded-full"
                  style={{ backgroundColor: trackColor }}
                />
                <Text className="font-t3-medium text-[11px] tabular-nums text-foreground-muted">
                  {formatIdleListeningClock(speech.durationMs)}
                </Text>
              </View>
            )}
          </View>
          {blocked ? (
            <Text className="text-xs text-foreground-muted">Finish recording to listen.</Text>
          ) : null}
          <ListeningSpeedControl outlineColor={outlineColor} speed={speed} />
        </View>
      )}
      {showTranscript ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: transcriptExpanded }}
          className="min-h-8 flex-row items-center gap-1"
          onPress={() => setTranscriptExpanded((current) => !current)}
        >
          <Text className="font-t3-medium text-xs text-foreground-muted">View transcript</Text>
          <SymbolView
            name={transcriptExpanded ? "chevron.up" : "chevron.down"}
            size={13}
            tintColor={iconSubtleColor}
            type="monochrome"
          />
        </Pressable>
      ) : null}
      {showTranscript && transcriptExpanded ? (
        <Text className="text-sm leading-5 text-foreground-muted">{speech.transcript}</Text>
      ) : null}
    </View>
  );
}

/**
 * Live position for the loaded recording. Mounted only in the active row so
 * the player's progress tick never re-renders inactive players or the feed.
 */
function ListeningTransportProgress(props: { readonly trackColor: string }) {
  const { currentTime, duration } = useListeningPlaybackProgress();
  const progress = duration > 0 ? Math.min(1, currentTime / duration) : 0;

  return (
    <View className="flex-1 gap-1.5">
      <View
        className="h-1.5 overflow-hidden rounded-full"
        style={{ backgroundColor: props.trackColor }}
      >
        <View
          className="h-full rounded-full bg-foreground"
          style={{ width: `${progress * 100}%` }}
        />
      </View>
      <Text className="font-t3-medium text-[11px] tabular-nums text-foreground-muted">
        {formatListeningClock(currentTime)} / {formatListeningClock(duration)}
      </Text>
    </View>
  );
}

function ListeningSpeedControl(props: { readonly speed: number; readonly outlineColor: string }) {
  const speedActions = useMemo(
    () =>
      LISTENING_SPEED_PRESETS.map((preset) => ({
        id: String(preset),
        title: formatListeningSpeed(preset),
        state: preset === props.speed ? ("on" as const) : ("off" as const),
      })),
    [props.speed],
  );
  const spokenSpeed = listeningSpeedSpokenLabel(props.speed);

  return (
    <View
      accessibilityLabel="Playback speed"
      accessibilityRole="none"
      className="flex-row items-center justify-between gap-3"
    >
      <Text className="text-xs text-foreground-muted">Playback speed</Text>
      <View className="flex-row items-center gap-1">
        <Pressable
          accessibilityLabel="Decrease playback speed"
          accessibilityRole="button"
          accessibilityState={{ disabled: props.speed <= LISTENING_SPEED_MIN }}
          className="size-8 items-center justify-center rounded-lg active:bg-foreground/10 disabled:opacity-40"
          disabled={props.speed <= LISTENING_SPEED_MIN}
          hitSlop={6}
          onPress={() => listeningPlayback.nudgeSpeed(-1)}
        >
          <Text className="text-lg leading-5 text-foreground">−</Text>
        </Pressable>
        <Menu
          accessibilityLabel={`Playback speed, ${spokenSpeed}. Choose preset.`}
          androidActionAccessibilityRole="radio"
          actions={speedActions}
          onPressAction={({ nativeEvent }) => listeningPlayback.setSpeed(Number(nativeEvent.event))}
        >
          <Pressable
            accessibilityLabel={`Playback speed, ${spokenSpeed}. Choose preset.`}
            accessibilityRole="button"
            className="h-8 min-w-16 items-center justify-center rounded-lg border px-2 active:bg-foreground/10"
            style={{ borderColor: props.outlineColor }}
          >
            <Text className="font-t3-bold text-xs tabular-nums text-foreground">
              {formatListeningSpeed(props.speed)}
            </Text>
          </Pressable>
        </Menu>
        <Pressable
          accessibilityLabel="Increase playback speed"
          accessibilityRole="button"
          accessibilityState={{ disabled: props.speed >= LISTENING_SPEED_MAX }}
          className="size-8 items-center justify-center rounded-lg active:bg-foreground/10 disabled:opacity-40"
          disabled={props.speed >= LISTENING_SPEED_MAX}
          hitSlop={6}
          onPress={() => listeningPlayback.nudgeSpeed(1)}
        >
          <Text className="text-lg leading-5 text-foreground">+</Text>
        </Pressable>
      </View>
    </View>
  );
}
