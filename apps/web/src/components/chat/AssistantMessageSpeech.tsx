import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MessageSpeechSynthesisResult } from "@t3tools/contracts/voice";
import {
  formatIdleListeningClock,
  formatListeningClock,
  formatListeningSpeed,
  LISTENING_SPEED_MAX,
  LISTENING_SPEED_MIN,
  LISTENING_SPEED_PRESETS,
  listeningSpeedSpokenLabel,
} from "@t3tools/shared/listeningPlayback";
import { HeadphonesIcon, MinusIcon, PauseIcon, PlayIcon, PlusIcon } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, use, useRef, useState } from "react";

import { useAssetUrlState, watchAssetUrl } from "../../assets/assetUrls";
import {
  listeningPlayback,
  playListeningTrack,
  seekListeningTrack,
  useListeningPlaybackProgress,
  useListeningPlaybackSnapshot,
} from "../../state/listeningPlayback";
import { readThreadShell } from "../../state/entities";
import { useVoiceReply } from "../../state/voice";
import type { ChatMessage } from "../../types";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { TimelineRowCtx } from "./timelineRowContext";

/** The player of the message's agent voice reply, or nothing. */
export function AssistantVoiceReply({ message }: { message: ChatMessage }) {
  const { threadRef } = use(TimelineRowCtx);
  const speech = useVoiceReply(threadRef, message.id);
  return speech === null || !threadRef ? null : (
    <VoiceReplyPlayer threadRef={threadRef} message={message} speech={speech} />
  );
}

/**
 * A view over the app-scoped player: the recording keeps playing when this
 * row unmounts or the thread changes, and remounting binds back to it.
 */
function VoiceReplyPlayer({
  threadRef,
  message,
  speech,
}: {
  threadRef: ScopedThreadRef;
  message: ChatMessage;
  speech: MessageSpeechSynthesisResult;
}) {
  const { environmentId, threadId } = threadRef;
  const { speechId } = speech;
  const { blocked, speed, track } = useListeningPlaybackSnapshot();
  const audioUrlState = useAssetUrlState(environmentId, {
    _tag: "attachment",
    attachmentId: speechId,
  });
  const isActiveTrack = track !== null && track.speechId === speechId;
  const isPlaying = isActiveTrack && track.playing;
  const audioUrl = audioUrlState._tag === "Success" ? audioUrlState.url : null;
  // A voice-only reply already shows its transcript as the message text.
  const showTranscript = speech.transcript.trim() !== message.text.trim();

  const handleTogglePlayback = () => {
    if (isPlaying) {
      listeningPlayback.pauseActive();
      return;
    }
    if (audioUrl === null) return;
    playListeningTrack({
      track: { environmentId, threadId, messageId: message.id, speechId },
      metadata: { title: readThreadShell(threadRef)?.title ?? "Voice reply" },
      url: audioUrl,
      // Kept by the controller so the OS play key can re-resolve a fresh
      // signed URL long after this row unmounted.
      watchUrl: (onResolved) =>
        watchAssetUrl(environmentId, { _tag: "attachment", attachmentId: speechId }, onResolved),
    });
  };

  return (
    <div className="mt-2 rounded-xl border border-border/70 bg-secondary/35 p-3">
      <div className="mb-2 flex items-center gap-2 text-xs font-medium text-foreground">
        <HeadphonesIcon className="size-3.5 text-muted-foreground" />
        <span>Voice reply</span>
      </div>
      {audioUrlState._tag === "Failure" ? (
        <p className="text-xs text-muted-foreground">The audio file is unavailable.</p>
      ) : audioUrlState._tag === "Loading" ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner size="sm" aria-hidden />
          <span>Loading audio…</span>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <button
              type="button"
              aria-label={
                blocked
                  ? "Play voice reply unavailable while recording"
                  : isPlaying
                    ? "Pause voice reply"
                    : "Play voice reply"
              }
              disabled={blocked}
              onClick={handleTogglePlayback}
              className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background outline-none transition-opacity hover:opacity-85 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
            >
              {isPlaying ? (
                <PauseIcon aria-hidden className="size-4 fill-current" />
              ) : (
                <PlayIcon aria-hidden className="size-4 translate-x-px fill-current" />
              )}
            </button>
            {isActiveTrack ? (
              <ListeningTransportProgress blocked={blocked} />
            ) : (
              // Same footprint as the live transport so first play causes no
              // layout shift; disabled communicates not-yet-seekable.
              <div className="min-w-0 flex-1">
                <input
                  aria-label="Playback position"
                  aria-valuetext="Not started"
                  className="settings-slider block w-full"
                  disabled
                  max={1}
                  min={0}
                  style={listeningSliderFillStyle(0)}
                  type="range"
                  value={0}
                />
                <p className="mt-0.5 text-2xs tabular-nums text-muted-foreground">
                  {formatIdleListeningClock(speech.durationMs)}
                </p>
              </div>
            )}
          </div>
          {blocked ? (
            <p className="mt-1 text-xs text-muted-foreground">Finish recording to listen.</p>
          ) : null}
          <ListeningSpeedControl speed={speed} />
        </>
      )}
      {showTranscript ? (
        <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none hover:text-foreground">
            View transcript
          </summary>
          <p className="mt-2 whitespace-pre-wrap leading-relaxed text-foreground/85">
            {speech.transcript}
          </p>
        </details>
      ) : null}
    </div>
  );
}

/** Progress + fill offset for the settings-slider chrome, like sliderFillStyle. */
function listeningSliderFillStyle(ratio: number): CSSProperties {
  return {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
}

const LISTENING_SEEK_JUMP_S = 5;
const LISTENING_SEEK_PAGE_JUMP_S = 15;

/**
 * Live position for the loaded recording. Mounted only in the active row so
 * the throttled progress publishes never re-render inactive players or the
 * timeline.
 */
function ListeningTransportProgress({ blocked }: { blocked: boolean }) {
  const { currentTime, duration } = useListeningPlaybackProgress();
  // While dragging, the local scrub value owns the thumb: seeking commits on
  // release, so store publishes (delayed over relay/tunnel) cannot snap the
  // thumb back mid-drag. The ref mirrors the state so commit reads the
  // pending value without side effects inside a state updater.
  const [scrubTime, setScrubTimeState] = useState<number | null>(null);
  const scrubTimeRef = useRef<number | null>(null);
  const setScrubTime = (value: number | null) => {
    scrubTimeRef.current = value;
    setScrubTimeState(value);
  };
  const playedTime = Math.min(currentTime, duration > 0 ? duration : currentTime);
  const shownTime = scrubTime ?? playedTime;
  const ratio = duration > 0 ? Math.min(1, shownTime / duration) : 0;

  const commitScrub = () => {
    const pending = scrubTimeRef.current;
    setScrubTime(null);
    if (pending !== null) seekListeningTrack(pending);
  };
  const handleSeekKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Native arrow steps are useless for audio: arrows jump 5s and
    // PageUp/PageDown 15s, applied immediately.
    const jump =
      event.key === "ArrowRight" || event.key === "ArrowUp"
        ? LISTENING_SEEK_JUMP_S
        : event.key === "ArrowLeft" || event.key === "ArrowDown"
          ? -LISTENING_SEEK_JUMP_S
          : event.key === "PageUp"
            ? LISTENING_SEEK_PAGE_JUMP_S
            : event.key === "PageDown"
              ? -LISTENING_SEEK_PAGE_JUMP_S
              : null;
    if (jump !== null) {
      event.preventDefault();
      const upperBound = duration > 0 ? duration : playedTime;
      seekListeningTrack(Math.min(Math.max(0, playedTime + jump), upperBound));
      setScrubTime(null);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      seekListeningTrack(0);
      setScrubTime(null);
      return;
    }
    if (event.key === "End" && duration > 0) {
      event.preventDefault();
      seekListeningTrack(duration);
      setScrubTime(null);
    }
  };

  return (
    <div className="min-w-0 flex-1">
      <input
        aria-label="Playback position"
        aria-valuetext={`${formatListeningClock(shownTime)} of ${formatListeningClock(duration)}`}
        className="settings-slider block w-full"
        disabled={blocked}
        max={duration > 0 ? duration : 0}
        min={0}
        onBlur={commitScrub}
        onChange={(event) => setScrubTime(event.currentTarget.valueAsNumber)}
        onKeyDown={handleSeekKeyDown}
        onPointerCancel={() => setScrubTime(null)}
        onPointerUp={commitScrub}
        // Continuous, so the thumb sits on the exact position.
        step="any"
        style={listeningSliderFillStyle(ratio)}
        type="range"
        value={shownTime}
      />
      <p className="mt-0.5 text-2xs tabular-nums text-muted-foreground">
        {formatListeningClock(shownTime)} / {formatListeningClock(duration)}
      </p>
    </div>
  );
}

function ListeningSpeedControl({ speed }: { speed: number }) {
  const speedLabel = listeningSpeedSpokenLabel(speed);

  return (
    <div className="mt-2 flex items-center justify-between gap-3 text-xs text-muted-foreground">
      <span>Playback speed</span>
      <div aria-label="Playback speed" className="flex items-center gap-1" role="group">
        <Button
          aria-label="Decrease playback speed"
          disabled={speed <= LISTENING_SPEED_MIN}
          onClick={() => listeningPlayback.nudgeSpeed(-1)}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <MinusIcon className="size-3.5" />
        </Button>
        <Menu>
          <MenuTrigger
            aria-label={`Playback speed, ${speedLabel}`}
            render={<Button size="xs" variant="outline" />}
          >
            <span aria-live="polite" className="min-w-12 tabular-nums">
              {formatListeningSpeed(speed)}
            </span>
          </MenuTrigger>
          <MenuPopup align="center" side="top" className="min-w-32">
            <MenuRadioGroup
              value={String(speed)}
              onValueChange={(value) => listeningPlayback.setSpeed(Number(value))}
            >
              {LISTENING_SPEED_PRESETS.map((preset) => (
                <MenuRadioItem key={preset} value={String(preset)}>
                  {formatListeningSpeed(preset)}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
        <Button
          aria-label="Increase playback speed"
          disabled={speed >= LISTENING_SPEED_MAX}
          onClick={() => listeningPlayback.nudgeSpeed(1)}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <PlusIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
