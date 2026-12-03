"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, artSrc, fetchSimilarTracks, streamSrc } from "@/lib/api";
import type { TrackDTO } from "@/lib/types";
import { BASE_PATH } from "@/lib/base-path";
import { logAudio } from "@/lib/audio-debug";
import { listenQualificationSeconds } from "@/lib/listen-telemetry";
import { getAudio } from "@/lib/offline/audio-cache";
import { useDownloadsStore } from "@/stores/downloads";
import { useToastStore } from "@/stores/toast";
import { useCurrentTrack, usePlayerStore } from "@/stores/player";
import { usePlaySimilarRefill } from "@/components/usePlaySimilarRefill";
import { usePlaySimilarAutoStart } from "@/components/usePlaySimilarAutoStart";
import { usePlayerPreferences } from "@/components/usePlayerPreferences";
import PlayerQueueWarmers from "@/components/PlayerQueueWarmers";
import PlayerProgress from "@/components/PlayerProgress";
import { AddToPlaylistMenu } from "@/components/TrackMenus";
import TrackArt from "@/components/TrackArt";
import {
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  QueueIcon,
  ShuffleIcon,
  SimilarIcon,
  VolumeIcon,
} from "@/components/icons";

/** Target loudness (LUFS) tracks are attenuated toward; ReplayGain reference. */
const TARGET_LUFS = -18;

/** localStorage key for the persisted player session (queue/track/position),
 *  restored after an iOS page-lifecycle discard wipes the in-memory store. */
const SESSION_KEY = "wt-player-session";

/** Bounded retry/reload budget per track load, for background play() recovery. */
const MAX_ATTEMPTS = 4;

/** How long a deliberate-pause mark stays valid before it is treated as stale. */
const EXPECTED_PAUSE_MS = 2000;

const LISTEN_CHECKPOINT_SECONDS = 60;

type ListenSession = {
  id: string;
  trackId: string;
  durationSeconds: number | null;
  listenedSeconds: number;
  confirmedSeconds: number;
  nextCheckpointSeconds: number;
  inFlight: number;
  lastMediaTime: number;
};

// Keep @dnd-kit out of the initial authenticated-page bundle; idle mounting
// below still warms the interaction tree before typical first use.
const QueuePanel = dynamic(() => import("@/components/QueuePanel"), {
  ssr: false,
});
const NowPlayingScreen = dynamic(() => import("@/components/NowPlayingScreen"), {
  ssr: false,
});

export default function PlayerBar({
  initialNormalizeVolume,
  initialSimilarDrift,
  initialHideFriendDuplicates,
  initialPauseKeepAliveMinutes,
}: {
  initialNormalizeVolume: boolean;
  initialSimilarDrift: boolean;
  initialHideFriendDuplicates: boolean;
  initialPauseKeepAliveMinutes: number;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  // Installed iOS PWAs need a playing media element to retain their audio
  // session while paused; AudioContext is suspended in the background.
  const silenceRef = useRef<HTMLAudioElement>(null);
  // Stops the silence loop after the user's pause limit; an endless loop keeps
  // the audio hardware and process awake and drains the battery.
  const silenceCapRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Frozen track position shown while the silence element owns Now Playing.
  const pausedPosRef = useRef<number | null>(null);
  // Last silence-loop MediaSession re-assert; capped at 1 Hz to save battery.
  const lastSilenceSyncRef = useRef(0);
  // Telemetry is per queue slot and counts media-clock progress, not seeks.
  const listenSessionRef = useRef<ListenSession | null>(null);
  // Guards against cold streams whose clock drifts before audible playback.
  const freshLoadRef = useRef(false);
  // Inaudible tone that prevents Bluetooth sleep between tracks.
  const keepAliveRef = useRef<AudioContext | null>(null);
  // Automatic advances retain blocked play intent; direct actions do not.
  const autoAdvanceRef = useRef(false);
  // A play blocked by background autoplay policy and owed on readiness.
  const pendingPlayRef = useRef(false);
  // Bounded recovery budget per track load (reset on load and on foreground).
  const recoverAttemptsRef = useRef(0);
  // Distinguishes deliberate element pauses from system/audio-focus pauses,
  // as the timestamp of the mark: assigning src flips `paused` without firing
  // `pause`, so a source-swap mark can outlive its transition. Expiring it stops
  // that leftover from swallowing a later genuine system pause.
  const expectedPauseRef = useRef(0);
  // Track-bound restore target prevents a delayed seek leaking to another song.
  const restoredPositionRef = useRef<{
    trackId: string;
    position: number;
  } | null>(null);
  // Bounds repeated iOS seek restoration attempts.
  const restoreAttemptsRef = useRef(0);
  // Throttles media timeupdate events to roughly four store writes per second.
  const lastProgressRef = useRef(0);
  // Avoids re-fetching audio when only the queue slot changes.
  const loadedTrackIdRef = useRef<string | null>(null);
  // Rejects outgoing-slot events during the render-to-source-swap gap.
  const loadedUidRef = useRef<string | null>(null);
  // Object URL of a downloaded track played without the service worker.
  const blobUrlRef = useRef<string | null>(null);
  const track = useCurrentTrack();
  // Slot uid, rather than track id, distinguishes adjacent duplicates.
  const currentUid = usePlayerStore((s) =>
    s.index >= 0 ? s.queue[s.index].uid : null
  );
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const volume = usePlayerStore((s) => s.volume);
  const normalizeVolume = usePlayerStore((s) => s.normalizeVolume);
  // PlayerProgress owns the high-frequency time/duration subscriptions.
  const seekRequest = usePlayerStore((s) => s.seekRequest);
  const shuffled = usePlayerStore((s) => s.shuffled);
  // The remembered preference bridges the active-radio seed-fetch gap.
  const playSimilarPref = usePlayerStore((s) => s.playSimilarPref);
  const playSimilar = usePlayerStore((s) => s.playSimilar);
  const playSimilarOn = playSimilar || playSimilarPref;
  usePlayerPreferences({
    initialNormalizeVolume,
    initialSimilarDrift,
    initialHideFriendDuplicates,
    initialPauseKeepAliveMinutes,
    volume,
    playSimilarPref,
  });
  const [queueOpen, setQueueOpen] = useState(false);
  // Mobile now-playing and queue sheets.
  const [npOpen, setNpOpen] = useState(false);
  const [mobileQueueOpen, setMobileQueueOpen] = useState(false);
  // Latches the lazy overlay bundle once idle or explicitly opened.
  const [overlaysReady, setOverlaysReady] = useState(false);
  // Set when the element reports real playback for a slot; gates queue warming
  // so art/next-track fetches never compete with the tapped track's first bytes.
  const [playingUid, setPlayingUid] = useState<string | null>(null);
  // Stable callbacks preserve QueuePanel memoization.
  const closeQueue = useCallback(() => setQueueOpen(false), [setQueueOpen]);
  const closeNp = useCallback(() => setNpOpen(false), []);
  // Opened overlays remain mounted for their close animation.
  const toggleQueue = useCallback(() => {
    setOverlaysReady(true);
    setQueueOpen((o) => !o);
  }, []);
  const openNp = useCallback(() => {
    setOverlaysReady(true);
    setNpOpen(true);
  }, []);
  const openMobileQueue = useCallback(() => {
    setOverlaysReady(true);
    setMobileQueueOpen(true);
  }, []);
  const closeMobileQueue = useCallback(() => setMobileQueueOpen(false), []);

  // Pre-mount overlays after initial work settles.
  useEffect(() => {
    if (overlaysReady) return;
    const ric = window.requestIdleCallback;
    if (ric) {
      const id = ric(() => setOverlaysReady(true), { timeout: 2000 });
      return () => window.cancelIdleCallback(id);
    }
    const t = setTimeout(() => setOverlaysReady(true), 1200);
    return () => clearTimeout(t);
  }, [overlaysReady]);

  // Keep the "play similar" radio's queue topped up while it's active.
  usePlaySimilarRefill();
  // Auto-start radio when a single track is played with the pref remembered on.
  usePlaySimilarAutoStart();

  // Toggle "play similar": off → seed from the current track and fetch the
  // first batch; on → stop refilling (see stopSimilar for the queue).
  const handlePlaySimilar = async () => {
    const store = usePlayerStore.getState();
    if (store.playSimilar || store.playSimilarPref) {
      // On (active radio and/or remembered) → forget the pref and stop the radio.
      store.stopSimilar();
      store.setPlaySimilarPref(false);
      return;
    }
    // Remember it first, so it sticks even with nothing playing yet: the next
    // track you click will auto-start radio.
    store.setPlaySimilarPref(true);
    if (store.index < 0) return;
    const seed = store.queue[store.index].track;
    try {
      // Load the closest matches, excluding only the seed itself - no-repeat is
      // enforced within the session by the store's similarSeen.
      const similar = await fetchSimilarTracks(seed.id, [seed.id], 10);
      // The user may have toggled the radio back off (or moved to another
      // track) while the fetch was in flight - a stale response must not
      // re-arm it and hijack the queue. Mirrors usePlaySimilarAutoStart.
      const now = usePlayerStore.getState();
      if (!now.playSimilarPref || now.queue[now.index]?.track.id !== seed.id) {
        return;
      }
      // Nothing to play (tiny library, everything excluded, or no embedding):
      // an explicit toggle shouldn't sit lit-but-dead - tell the user and clear.
      if (similar.length === 0) {
        useToastStore.getState().show("No similar tracks for this song");
        now.setPlaySimilarPref(false);
        return;
      }
      now.startSimilar(seed.id, similar);
    } catch {
      // A failed fetch shouldn't sit lit-but-dead either - mirror the
      // empty-result branch (unless the user already toggled off meanwhile).
      const now = usePlayerStore.getState();
      if (now.playSimilarPref) {
        useToastStore.getState().show("Couldn’t load similar tracks");
        now.setPlaySimilarPref(false);
      }
    }
  };
  const {
    toggle,
    next,
    prev,
    setVolume,
    toggleShuffle,
    _setProgress,
    _setPlaying,
    _clearSeek,
    _clearStartAt,
  } = usePlayerStore.getState();

  const resetListenSample = (audio: HTMLAudioElement) => {
    const session = listenSessionRef.current;
    if (!session) return;
    session.lastMediaTime = audio.currentTime;
  };

  // Count plausible forward media-clock movement; seek handlers reset the sample.
  const sampleListen = (audio: HTMLAudioElement, allowPaused = false) => {
    const session = listenSessionRef.current;
    if (!session) return;
    const mediaTime = audio.currentTime;
    if ((!audio.paused || allowPaused) && !audio.seeking) {
      const mediaDelta = mediaTime - session.lastMediaTime;
      const maxPlausible = 300 * Math.max(1, audio.playbackRate || 1);
      if (mediaDelta > 0 && mediaDelta <= maxPlausible) {
        session.listenedSeconds = Math.min(
          86400,
          session.listenedSeconds + mediaDelta
        );
      }
    }
    session.lastMediaTime = mediaTime;
  };

  const reportListen = (session: ListenSession, force = false) => {
    const qualifySeconds = listenQualificationSeconds(session.durationSeconds);
    if (qualifySeconds == null) return;
    const listenedSeconds = Math.min(86400, Math.floor(session.listenedSeconds));
    if (
      listenedSeconds < qualifySeconds ||
      listenedSeconds <= session.confirmedSeconds ||
      (!force && listenedSeconds < session.nextCheckpointSeconds) ||
      (!force && session.inFlight > 0)
    ) {
      return;
    }

    session.inFlight += 1;
    session.nextCheckpointSeconds = listenedSeconds + LISTEN_CHECKPOINT_SECONDS;
    api(`/tracks/${session.trackId}/play`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: session.id,
        listenedSeconds,
        durationSeconds: session.durationSeconds,
      }),
      // Allows pagehide/visibility flushes to outlive the document briefly.
      keepalive: true,
    })
      .then(() => {
        session.confirmedSeconds = Math.max(
          session.confirmedSeconds,
          listenedSeconds
        );
      })
      .catch(() => {
        // Retry after another ten seconds of real playback (or immediately at
        // the next forced lifecycle flush), without creating a request storm.
        session.nextCheckpointSeconds = Math.min(
          session.nextCheckpointSeconds,
          Math.floor(session.listenedSeconds) + 10
        );
      })
      .finally(() => {
        session.inFlight = Math.max(0, session.inFlight - 1);
      });
  };

  const startListenSession = (
    trackId: string,
    mediaTime: number,
    durationSeconds: number | null
  ) => {
    const qualifySeconds = listenQualificationSeconds(durationSeconds);
    listenSessionRef.current = {
      id: crypto.randomUUID(),
      trackId,
      durationSeconds,
      listenedSeconds: 0,
      confirmedSeconds: 0,
      nextCheckpointSeconds: qualifySeconds ?? Number.POSITIVE_INFINITY,
      inFlight: 0,
      lastMediaTime: mediaTime,
    };
  };

  const finishListenSession = (audio: HTMLAudioElement | null) => {
    const session = listenSessionRef.current;
    if (!session) return;
    if (audio) sampleListen(audio, true);
    reportListen(session, true);
    listenSessionRef.current = null;
  };


  // AbortError means a newer load/pause superseded play(). Background automatic
  // advances retain their intent and retry once media or visibility permits it.
  const onPlayError = (err: unknown, autoAdvance: boolean) => {
    const name = (err as { name?: string })?.name;
    logAudio("play-reject", name);
    if (name === "AbortError") return;
    if (autoAdvance) {
      pendingPlayRef.current = true;
      return;
    }
    _setPlaying(false);
  };

  // Lazily resume an inaudible tone within the play gesture to keep Bluetooth
  // output awake between tracks.
  const ensureOutputAwake = () => {
    if (typeof window === "undefined") return;
    let ctx = keepAliveRef.current;
    if (!ctx) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!Ctor) return;
      ctx = new Ctor();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0.0001; // ~-80 dB at 40 Hz: inaudible, non-zero keeps the stream active
      osc.frequency.value = 40;
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      keepAliveRef.current = ctx;
    }
    // iOS also reports a non-standard "interrupted" state.
    if (ctx.state !== "running" && ctx.state !== "closed")
      ctx.resume().catch(() => {});
  };

  // Preserve automatic-advance context when routing play rejections.
  const attemptPlay = (autoAdvance: boolean) => {
    const audio = audioRef.current;
    if (!audio) return;
    ensureOutputAwake();
    audio
      .play()
      .then(() => {
        logAudio("play-ok");
        pendingPlayRef.current = false;
      })
      .catch((err) => onPlayError(err, autoAdvance));
  };

  // Re-attempt a background-blocked play within the per-load retry budget.
  const retryPendingPlay = () => {
    if (!pendingPlayRef.current) return;
    if (recoverAttemptsRef.current >= MAX_ATTEMPTS) return;
    recoverAttemptsRef.current += 1;
    logAudio("play-retry", String(recoverAttemptsRef.current));
    attemptPlay(true);
  };

  // Override the silence loop's 0–3s timeline with the real track position.
  // The sole MediaSession position owner. Prefer the server-measured duration:
  // iOS can misreport the element's, and then shows ±10s buttons instead of
  // previous/next-track arrows.
  const updatePositionState = (positionOverride?: number) => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    if (!("setPositionState" in navigator.mediaSession)) return;
    const audio = audioRef.current;
    if (!audio) return;
    const duration =
      track?.durationSec != null && track.durationSec > 0
        ? track.durationSec
        : audio.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const raw = positionOverride ?? audio.currentTime;
    const position = Math.min(Math.max(0, raw), duration);
    try {
      navigator.mediaSession.setPositionState({
        duration,
        position,
        playbackRate: audio.playbackRate || 1,
      });
    } catch {
      // Out-of-range mid-load - ignore; a later call corrects it.
    }
  };

  // Kept outside JSX handlers for React Compiler immutability analysis.
  const setPlaybackState = (state: "playing" | "paused") => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    // React cannot model this mutable browser API.
    // eslint-disable-next-line react-hooks/immutability
    navigator.mediaSession.playbackState = state;
  };

  const clearSilenceCap = () => {
    if (silenceCapRef.current) clearTimeout(silenceCapRef.current);
    silenceCapRef.current = null;
  };

  // Hold the installed iOS PWA's audio session while paused or loading the next
  // track. onPlaying stops the loop once the track owns the session again.
  const startSilenceLoop = (onStarted?: () => void) => {
    if ((navigator as unknown as { standalone?: boolean }).standalone !== true)
      return;
    // macOS Dock web apps are standalone too but are never suspended, and a
    // playing loop makes WebKit resolve the keyboard's play/pause toggle to
    // "pause" forever. Macs report no touch points; iPhones and iPads do.
    if (navigator.maxTouchPoints === 0) return;
    const s = silenceRef.current;
    if (!s) return;
    s.currentTime = 0;
    s.play()
      .then(() => {
        logAudio("silence:play");
        clearSilenceCap();
        silenceCapRef.current = setTimeout(() => {
          silenceCapRef.current = null;
          logAudio("silence:cap");
          s.pause();
        }, usePlayerStore.getState().pauseKeepAliveMinutes * 60_000);
        onStarted?.();
      })
      .catch((e) => logAudio("silence:reject", (e as { name?: string })?.name));
  };

  // iOS often ignores the first pre-seekable restore seek; readiness events
  // re-assert this target until it sticks or exhausts its budget.
  const tryRestorePosition = () => {
    const audio = audioRef.current;
    const target = restoredPositionRef.current;
    if (!audio || target == null) return;
    // Never let a delayed target seek a later track.
    if (target.trackId !== track?.id) {
      restoredPositionRef.current = null;
      return;
    }
    if (audio.readyState < 1) return;
    // Stay short of `ended` while restoring a past-the-end value.
    const clamped = Math.min(
      target.position,
      audio.duration || target.position
    );
    if (Math.abs(audio.currentTime - clamped) <= 0.5) {
      restoredPositionRef.current = null; // arrived - stop re-asserting
      return;
    }
    if (restoreAttemptsRef.current >= MAX_ATTEMPTS) {
      restoredPositionRef.current = null; // give up rather than loop forever
      return;
    }
    restoreAttemptsRef.current += 1;
    audio.currentTime = clamped;
    resetListenSample(audio); // restoration/seek movement is not listening
    freshLoadRef.current = false; // stop onPlaying's cold-start snap-to-0
    logAudio("restore", String(clamped));
  };

  // Retry transient network failures in place; skip hard/exhausted failures.
  const onAudioError = () => {
    const audio = audioRef.current;
    if (loadedUidRef.current !== currentUid) return; // outgoing slot: a tap already moved on
    const mediaErr = audio?.error;
    logAudio("error", mediaErr ? `code=${mediaErr.code}` : "");
    if (!usePlayerStore.getState().isPlaying) return;
    const hard =
      mediaErr &&
      (mediaErr.code === mediaErr.MEDIA_ERR_DECODE ||
        mediaErr.code === mediaErr.MEDIA_ERR_SRC_NOT_SUPPORTED);
    if (hard || recoverAttemptsRef.current >= MAX_ATTEMPTS) {
      autoAdvanceRef.current = true; // the skip is itself an automatic advance
      next();
      return;
    }
    recoverAttemptsRef.current += 1;
    pendingPlayRef.current = true;
    audio?.load(); // fresh load of the current src; onCanPlay retries play()
  };

  // Load the stable stream URL (presigned redirect online, SW cache offline).
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !track) return;
    const requestedStart = usePlayerStore.getState().startAt;
    const startFraction =
      requestedStart?.uid === currentUid ? requestedStart.fraction : null;
    const requestedPosition =
      startFraction != null &&
      track.durationSec != null &&
      track.durationSec > 0
        ? track.durationSec * startFraction
        : null;
    // Listen sessions follow queue slots, including adjacent duplicate tracks.
    finishListenSession(audio);
    // Adjacent duplicates reuse the loaded source but restart as a new slot;
    // a source that failed to load is reloaded instead (play() would reject).
    if (loadedTrackIdRef.current === track.id && !audio.error) {
      const loadedDuration =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : track.durationSec;
      const sameTrackPosition =
        startFraction != null && loadedDuration != null && loadedDuration > 0
          ? loadedDuration * startFraction
          : requestedPosition;
      const autoAdvance = autoAdvanceRef.current;
      autoAdvanceRef.current = false; // consume the flag
      recoverAttemptsRef.current = 0; // fresh recovery budget, like a load
      if (sameTrackPosition != null) {
        restoredPositionRef.current = {
          trackId: track.id,
          position: sameTrackPosition,
        };
        restoreAttemptsRef.current = 0;
      } else {
        restoredPositionRef.current = null;
      }
      audio.currentTime = sameTrackPosition ?? 0;
      loadedUidRef.current = currentUid;
      if (sameTrackPosition != null && currentUid)
        _clearStartAt(currentUid);
      startListenSession(
        track.id,
        sameTrackPosition ?? 0,
        track.durationSec
      );
      if (sameTrackPosition != null) tryRestorePosition();
      if (usePlayerStore.getState().isPlaying && audio.paused)
        attemptPlay(autoAdvance);
      return;
    }
    loadedTrackIdRef.current = track.id;
    // Source swaps emit pause; mark it deliberate before assignment.
    // eslint-disable-next-line react-hooks/purity -- effect body, not render
    if (!audio.paused) expectedPauseRef.current = Date.now();
    // A media fragment restores cold iOS sessions at load time; the fragment is
    // client-only, so the service-worker cache key remains the stable URL.
    if (requestedPosition != null) {
      restoredPositionRef.current = {
        trackId: track.id,
        position: requestedPosition,
      };
      if (currentUid) _clearStartAt(currentUid);
    }
    const restoreTarget = restoredPositionRef.current;
    const startAt =
      restoreTarget && restoreTarget.trackId === track.id
        ? restoreTarget.position
        : 0;
    const fragment = startAt > 0 ? `#t=${startAt}` : "";
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    // The SW serves downloads from wt-audio, but a page it doesn't control
    // (hard reload, SW unavailable) would stream them instead - play the
    // cached blob directly there. Resolves false when superseded.
    let sourceReady: Promise<boolean> | null = null;
    if (
      !navigator.serviceWorker?.controller &&
      useDownloadsStore.getState().tracks[track.id]
    ) {
      // Stop the previous track while the blob is read.
      audio.removeAttribute("src");
      audio.load();
      const uid = currentUid;
      const trackId = track.id;
      sourceReady = getAudio(trackId)
        .catch(() => null)
        .then((blob) => {
          if (loadedUidRef.current !== uid) return false;
          if (blob) {
            blobUrlRef.current = URL.createObjectURL(blob);
            audio.src = blobUrlRef.current + fragment;
          } else {
            audio.src = streamSrc(trackId) + fragment;
          }
          return true;
        });
    } else {
      audio.src = streamSrc(track.id) + fragment;
    }
    loadedUidRef.current = currentUid;
    startListenSession(track.id, startAt, track.durationSec);
    // Restored offsets bypass the cold-stream drift reset.
    freshLoadRef.current = startAt === 0;
    pendingPlayRef.current = false; // a new track supersedes any owed retry
    recoverAttemptsRef.current = 0; // fresh recovery budget per track
    restoreAttemptsRef.current = 0; // fresh restore budget per track
    // Drop stale restore targets; retain only one bound to this track.
    if (
      restoredPositionRef.current &&
      restoredPositionRef.current.trackId !== track.id
    )
      restoredPositionRef.current = null;
    const autoAdvance = autoAdvanceRef.current;
    autoAdvanceRef.current = false; // consume the flag
    if (sourceReady) {
      void sourceReady.then((ready) => {
        if (ready && usePlayerStore.getState().isPlaying)
          attemptPlay(autoAdvance);
      });
    } else if (usePlayerStore.getState().isPlaying) attemptPlay(autoAdvance);
  }, [currentUid]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !track) {
      // Emptying the queue unmounts the element; the tone must still stop so
      // it cannot hold the output awake while idle.
      if (!isPlaying) keepAliveRef.current?.suspend().catch(() => {});
      return;
    }
    if (isPlaying) {
      // MediaSession may already have resumed in-gesture before intent updates.
      if (audio.paused) attemptPlay(false);
    } else {
      // A deliberate stop clears stale auto-advance state and tags the element
      // pause so onPause does not mistake it for an involuntary system pause.
      autoAdvanceRef.current = false;
      pausedPosRef.current = audio.currentTime; // frozen position for the OS scrubber
      // Start the loop in-gesture before pausing so the session never closes.
      startSilenceLoop(() => {
        // Re-assert the paused display AFTER the silence element starts:
        // iOS otherwise derives "playing" from the actively-playing loop.
        setPlaybackState("paused");
        updatePositionState(pausedPosRef.current ?? undefined);
      });
      // eslint-disable-next-line react-hooks/purity -- effect body, not render
      if (!audio.paused) expectedPauseRef.current = Date.now();
      audio.pause();
      keepAliveRef.current?.suspend().catch(() => {});
      updatePositionState(pausedPosRef.current ?? undefined); // pin to frozen position
    }
  }, [isPlaying]); // eslint-disable-line react-hooks/exhaustive-deps

  // Release the keep-alive context and any download blob when the player unmounts.
  useEffect(() => {
    return () => {
      clearSilenceCap();
      keepAliveRef.current?.close().catch(() => {});
      keepAliveRef.current = null;
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    };
  }, []);

  // Foregrounding resets recovery and retries any autoplay-blocked transition.
  useEffect(() => {
    const onVisible = () => {
      logAudio("vis", document.visibilityState);
      if (document.visibilityState !== "visible") return;
      // Progress is written only ~1 Hz while hidden; catch the UI up now.
      const audio = audioRef.current;
      if (audio && audio.readyState > 0) {
        lastProgressRef.current = audio.currentTime;
        _setProgress(audio.currentTime, audio.duration || 0);
      }
      recoverAttemptsRef.current = 0;
      retryPendingPlay();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Hide/pagehide are the last reliable signals before an iOS PWA discard.
  useEffect(() => {
    const save = () => {
      const audio = audioRef.current;
      if (audio) sampleListen(audio, true);
      const listenSession = listenSessionRef.current;
      if (listenSession) reportListen(listenSession, true);
      const s = usePlayerStore.getState();
      logAudio("save", `idx=${s.index}`);
      if (s.index < 0) {
        localStorage.removeItem(SESSION_KEY);
        return;
      }
      try {
        localStorage.setItem(
          SESSION_KEY,
          JSON.stringify({
            tracks: s.queue.map((q) => q.track),
            index: s.index,
            currentTime: audioRef.current?.currentTime ?? s.currentTime,
            savedAt: Date.now(),
          })
        );
      } catch {
        // Preserve the prior snapshot when storage is unavailable.
      }
    };
    const onHide = () => {
      if (document.visibilityState === "hidden") save();
    };
    const onPageHide = () => {
      logAudio("pagehide");
      save();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);

  // Cold restores are paused so the next gesture can legally resume playback.
  useEffect(() => {
    const cold = usePlayerStore.getState().index < 0;
    const raw = localStorage.getItem(SESSION_KEY);
    logAudio("mount", `cold=${cold} snap=${raw ? "yes" : "no"}`);
    if (!cold) return; // store survived (in-app remount / thaw) - nothing to restore
    if (!raw) return;
    try {
      const s = JSON.parse(raw) as {
        tracks: TrackDTO[];
        index: number;
        currentTime: number;
        savedAt?: number;
      };
      // Resume-on-launch, not resurrect-forever: ignore stale snapshots.
      if (s.savedAt && Date.now() - s.savedAt > 24 * 60 * 60 * 1000) {
        localStorage.removeItem(SESSION_KEY);
        return;
      }
      if (s.tracks?.length && s.index >= 0 && s.index < s.tracks.length) {
        restoredPositionRef.current =
          s.currentTime > 0
            ? { trackId: s.tracks[s.index].id, position: s.currentTime }
            : null;
        usePlayerStore
          .getState()
          .hydrateSession(s.tracks, s.index, s.currentTime);
      }
    } catch {
      // Corrupt snapshot - ignore.
    }
  }, []);

  // Loudness normalization only attenuates tracks above the target.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const lufs = track?.loudnessLufs;
    const norm =
      normalizeVolume && lufs != null
        ? Math.min(1, 10 ** ((TARGET_LUFS - lufs) / 20))
        : 1;
    audio.volume = Math.max(0, Math.min(1, volume * norm));
  }, [volume, track?.id, track?.loudnessLufs, normalizeVolume]);

  useEffect(() => {
    const audio = audioRef.current;
    if (audio && seekRequest !== null) {
      restoredPositionRef.current = null; // a deliberate seek cancels a pending restore
      audio.currentTime = seekRequest;
      freshLoadRef.current = false; // stop onPlaying's cold-start snap-to-0
      resetListenSample(audio); // moving the playhead is not listening time
      _clearSeek();
      updatePositionState(); // reflect the seek in the OS scrubber immediately
    }
  }, [seekRequest]); // eslint-disable-line react-hooks/exhaustive-deps

  // WebKit re-enables ±seek actions once media becomes seekable, so these
  // handlers are re-applied on play to preserve previous/next controls.
  const applyMediaSessionHandlers = useCallback(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    const { toggle, next, prev } = usePlayerStore.getState();
    session.setActionHandler("play", () => {
      logAudio("mediasession:play");
      // Resume synchronously inside iOS's transient MediaSession activation.
      attemptPlay(true);
      if (!usePlayerStore.getState().isPlaying) _setPlaying(true);
    });
    session.setActionHandler("pause", () => {
      logAudio("mediasession:pause");
      if (usePlayerStore.getState().isPlaying) toggle();
    });
    session.setActionHandler("previoustrack", prev);
    session.setActionHandler("nexttrack", next);
    // Route OS scrubbing through the store's single seek path.
    try {
      session.setActionHandler("seekto", (d) => {
        logAudio("mediasession:seekto", String(d.seekTime));
        if (d.seekTime == null) return;
        const dur = audioRef.current?.duration;
        // Clamp short of the end so a full-right drag can't fire 'ended' and
        // auto-advance instead of seeking.
        const t = Math.max(
          0,
          Number.isFinite(dur) ? Math.min(d.seekTime, dur! - 0.25) : d.seekTime
        );
        // Move the paused silence-loop pin with the scrubber.
        if (pausedPosRef.current != null) pausedPosRef.current = t;
        usePlayerStore.getState().seekTo(t);
      });
    } catch {
      // Unsupported action on this browser.
    }
    for (const seek of ["seekbackward", "seekforward"] as const) {
      try {
        session.setActionHandler(seek, null);
      } catch {
        // Unsupported action on this browser.
      }
    }
    // Stable identity is required by mount registration and onPlaying.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    applyMediaSessionHandlers();
    return () => {
      if (!("mediaSession" in navigator)) return;
      const session = navigator.mediaSession;
      for (const action of [
        "play",
        "pause",
        "previoustrack",
        "nexttrack",
        "seekto",
      ] as const) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // Unsupported action.
        }
      }
    };
  }, [applyMediaSessionHandlers]);

  useEffect(() => {
    if (!("mediaSession" in navigator) || !track) return;
    const artwork = track.artS3Key
      ? [{ src: artSrc(track.id), sizes: "512x512" }]
      : [{ src: `${BASE_PATH}/icon-512.png`, sizes: "512x512", type: "image/png" }];
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist ?? undefined,
      album: track.album ?? undefined,
      artwork,
    });
  }, [track?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
  }, [isPlaying]);

  if (!track) return null;

  // PlayerProgress reconciles this with the element's reported duration.
  const serverDuration = track.durationSec ?? 0;

  const art = (size: string, iconSize: number) => (
    <div className="shrink-0">
      <TrackArt track={track} size={size} iconSize={iconSize} thumb />
    </div>
  );

  const trackInfo = (
    <>
      <p className="truncate text-sm font-medium text-fg">{track.title}</p>
      <p className="truncate text-xs text-fg-muted">
        {track.artist ? (
          track.isSuggested ? (
            track.artist
          ) : (
            <Link
              href={`/artist?name=${encodeURIComponent(track.artist)}`}
              className="hover:text-accent-bright"
            >
              {track.artist}
            </Link>
          )
        ) : (
          "Unknown artist"
        )}
        {track.ownerName ? (
          <>
            {" · from "}
            <Link
              href={`/discover/${track.ownerId}`}
              className="hover:text-accent-bright"
            >
              {track.ownerName}
            </Link>
          </>
        ) : null}
      </p>
    </>
  );

  const transportButton = (
    action: () => void,
    label: string,
    icon: React.ReactNode,
    className: string,
    dataTour?: string
  ) => (
    <button
      onClick={action}
      aria-label={label}
      title={label}
      data-tour={dataTour}
      className={`flex items-center justify-center rounded-full ${className}`}
    >
      {icon}
    </button>
  );

  return (
    <div className="relative border-t border-border-subtle bg-surface-1">
      <PlayerQueueWarmers startedUid={playingUid} />
      {overlaysReady && (
        <>
          <QueuePanel open={queueOpen} onClose={closeQueue} variant="desktop" />
          <NowPlayingScreen
            open={npOpen}
            onClose={closeNp}
            onOpenQueue={openMobileQueue}
            onPlaySimilar={handlePlaySimilar}
          />
          <QueuePanel
            open={mobileQueueOpen}
            onClose={closeMobileQueue}
            variant="mobile"
          />
        </>
      )}
      <audio
        ref={audioRef}
        onPlaying={(e) => {
          logAudio("playing");
          pendingPlayRef.current = false; // playback truly began: nothing owed
          expectedPauseRef.current = 0; // ...and no deliberate pause is pending
          setPlayingUid(currentUid);
          pausedPosRef.current = null; // resumed: stop pinning the frozen scrubber
          silenceRef.current?.pause(); // the track holds the session again
          clearSilenceCap();
          setPlaybackState("playing");
          updatePositionState();
          // WebKit may have re-enabled ±seek actions once media became seekable.
          applyMediaSessionHandlers();
          // Land any final restore target before applying the cold-start guard.
          tryRestorePosition();
          // Reset an unrequested cold-stream clock drift.
          if (freshLoadRef.current) {
            freshLoadRef.current = false;
            if (
              usePlayerStore.getState().seekRequest === null &&
              e.currentTarget.currentTime > 0.8
            ) {
              e.currentTarget.currentTime = 0;
            }
          }
          resetListenSample(e.currentTarget);
        }}
        onTimeUpdate={(e) => {
          if (loadedUidRef.current !== currentUid) return;
          const ct = e.currentTarget.currentTime;
          const dur = e.currentTarget.duration || 0;
          sampleListen(e.currentTarget);
          const listenSession = listenSessionRef.current;
          if (listenSession) reportListen(listenSession);
          // Push progress at ~4 Hz (~1 Hz while hidden, where nothing paints),
          // plus seeks and duration corrections.
          if (
            Math.abs(ct - lastProgressRef.current) >=
              (document.hidden ? 1 : 0.25) ||
            dur !== usePlayerStore.getState().duration
          ) {
            lastProgressRef.current = ct;
            _setProgress(ct, dur);
            updatePositionState(); // keep the OS scrubber in step while playing
            // Correct iOS if it retained the silence loop's paused state.
            setPlaybackState("playing");
          }
        }}
        // canplay is the first dependable iOS point for owed play and seek work.
        onCanPlay={() => {
          tryRestorePosition();
          retryPendingPlay();
        }}
        onWaiting={() => logAudio("waiting")}
        onStalled={() => {
          logAudio("stalled");
          retryPendingPlay();
        }}
        onError={onAudioError}
        onEnded={() => {
          if (loadedUidRef.current !== currentUid) return; // outgoing slot: a tap already moved on
          logAudio("ended");
          finishListenSession(audioRef.current);
          // Keep locked-page networking alive through the track-end gap.
          startSilenceLoop();
          autoAdvanceRef.current = true; // mark the upcoming load as automatic
          next();
        }}
        onPause={() => {
          const audio = audioRef.current;
          if (!audio) return;
          sampleListen(audio, true);
          const listenSession = listenSessionRef.current;
          if (listenSession) reportListen(listenSession, true);
          const playing = usePlayerStore.getState().isPlaying;
          // Record the inputs needed to classify on-device pause failures.
          logAudio(
            "pause",
            `exp=${expectedPauseRef.current} ended=${audio.ended} playing=${playing} vis=${document.visibilityState}`
          );
          // Consume deliberate pauses before reconciling system pauses; an
          // expired mark is stale and must not suppress the reconcile.
          if (
            expectedPauseRef.current &&
            Date.now() - expectedPauseRef.current < EXPECTED_PAUSE_MS
          ) {
            expectedPauseRef.current = 0;
            return;
          }
          if (audio.ended) return; // natural track end → onEnded advances
          if (!playing) return; // intent already paused
          // Unmarked pauses are system intent (disconnect, call, or focus loss).
          // Reconcile even in background so audio never resumes through speakers.
          logAudio("pause:reconcile");
          _setPlaying(false);
        }}
        onSeeking={(e) => resetListenSample(e.currentTarget)}
        onSeeked={(e) => resetListenSample(e.currentTarget)}
        onLoadedMetadata={() => {
          // Begin bounded restore attempts once metadata makes seeking possible.
          const audio = audioRef.current;
          if (!audio) return;
          const requestedStart = usePlayerStore.getState().startAt;
          if (
            requestedStart?.uid === currentUid &&
            Number.isFinite(audio.duration) &&
            audio.duration > 0
          ) {
            restoredPositionRef.current = {
              trackId: track.id,
              position: audio.duration * requestedStart.fraction,
            };
            _clearStartAt(currentUid);
          }
          // Fall back to measured duration for pre-probe tracks.
          const listenSession = listenSessionRef.current;
          if (
            listenSession &&
            listenSession.durationSeconds == null &&
            Number.isFinite(audio.duration) &&
            audio.duration > 0
          ) {
            listenSession.durationSeconds = audio.duration;
            listenSession.nextCheckpointSeconds =
              listenQualificationSeconds(audio.duration) ??
              Number.POSITIVE_INFINITY;
          }
          // Recover a warm same-track reload that returned to zero.
          if (restoredPositionRef.current == null) {
            const stored = usePlayerStore.getState().currentTime;
            if (stored > 1 && audio.currentTime < 0.5)
              restoredPositionRef.current = { trackId: track.id, position: stored };
          }
          tryRestorePosition();
          updatePositionState(); // seed the OS scrubber before first playback
        }}
      />
      {/* Played only in installed iOS PWAs to retain the audio session across
          pauses and track-end loading gaps. */}
      <audio
        ref={silenceRef}
        src={`${BASE_PATH}/silence.m4a`}
        loop
        preload="auto"
        onTimeUpdate={() => {
          // Continuously override the silence loop's own timeline/state.
          if (pausedPosRef.current == null) return;
          const now = performance.now();
          if (now - lastSilenceSyncRef.current < 1000) return;
          lastSilenceSyncRef.current = now;
          updatePositionState(pausedPosRef.current);
          setPlaybackState("paused");
        }}
      />

      {/* Mobile (below md, matching MobileNav): a minimal mini-player - art +
          title/artist on the left (tap to open the now-playing sheet),
          rewind/play/skip on the right, and a thin non-interactive progress
          line underneath (also taps through to the sheet). */}
      <div className="flex flex-col gap-2 px-4 pb-2 pt-3 md:hidden">
        <div className="flex items-center gap-3">
          <button
            onClick={openNp}
            aria-label="Open now playing"
            className="flex min-w-0 flex-1 items-center gap-3 text-left"
          >
            {art("h-10 w-10", 18)}
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-fg">
                {track.title}
              </p>
              <p className="truncate text-xs text-fg-muted">
                {track.artist || "Unknown artist"}
                {track.ownerName ? ` · from ${track.ownerName}` : ""}
              </p>
            </div>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {transportButton(
              prev,
              "Previous",
              <PrevIcon size={20} />,
              "h-11 w-11 text-fg-muted active:bg-surface-2"
            )}
            {transportButton(
              toggle,
              isPlaying ? "Pause" : "Play",
              isPlaying ? <PauseIcon size={22} /> : <PlayIcon size={22} />,
              "h-12 w-12 bg-accent text-accent-fg shadow-lg shadow-accent/40 active:bg-accent-hover"
            )}
            {transportButton(
              next,
              "Next",
              <NextIcon size={20} />,
              "h-11 w-11 text-fg-muted active:bg-surface-2"
            )}
          </div>
        </div>
        <button
          onClick={openNp}
          aria-label="Open now playing"
          className="w-full"
        >
          <PlayerProgress
            barOnly
            className="flex w-full"
            serverDuration={serverDuration}
          />
        </button>
      </div>

      {/* Desktop (md and up): the original single row, unchanged. Below about
          1020px the track info and volume give way so the seek bar keeps a
          usable width instead of collapsing and overflowing the page. */}
      <div className="hidden items-center gap-3 py-3 pl-4 pr-6 md:flex">
        <div className="flex w-56 min-w-32 items-center gap-2">
          {art("h-11 w-11", 20)}
          <div className="min-w-0 flex-1">{trackInfo}</div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <AddToPlaylistMenu
            trackIds={[track.id]}
            floating
            triggerClassName="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-surface-2 hover:text-fg"
          />
          {transportButton(
            toggleQueue,
            queueOpen ? "Hide queue" : "Show queue",
            <QueueIcon size={16} />,
            `h-10 w-10 hover:bg-surface-2 ${
              queueOpen
                ? "text-accent-bright hover:text-accent-bright"
                : "text-fg-muted hover:text-fg"
            }`
          )}
          {transportButton(
            toggleShuffle,
            shuffled ? "Disable shuffle" : "Enable shuffle",
            <ShuffleIcon size={16} />,
            `h-10 w-10 hover:bg-surface-2 ${
              shuffled
                ? "text-accent-bright hover:text-accent-bright"
                : "text-fg-muted hover:text-fg"
            }`
          )}
          {transportButton(
            handlePlaySimilar,
            playSimilarOn ? "Stop play similar" : "Play similar",
            <SimilarIcon size={16} />,
            `h-10 w-10 hover:bg-surface-2 ${
              playSimilarOn
                ? "text-accent-bright hover:text-accent-bright"
                : "text-fg-muted hover:text-fg"
            }`,
            "play-similar"
          )}
          {transportButton(
            prev,
            "Previous",
            <PrevIcon size={18} />,
            "h-10 w-10 text-fg-muted hover:bg-surface-2 hover:text-fg"
          )}
          {transportButton(
            toggle,
            isPlaying ? "Pause" : "Play",
            isPlaying ? <PauseIcon size={20} /> : <PlayIcon size={20} />,
            "h-10 w-10 bg-accent text-accent-fg shadow-md shadow-accent/40 hover:bg-accent-hover"
          )}
          {transportButton(
            next,
            "Next",
            <NextIcon size={18} />,
            "h-10 w-10 text-fg-muted hover:bg-surface-2 hover:text-fg"
          )}
        </div>

        <PlayerProgress
          className="flex min-w-40 flex-1"
          serverDuration={serverDuration}
        />

        <div className="flex w-64 min-w-24 items-center gap-2">
          <span title="Volume" className="flex shrink-0">
            <VolumeIcon size={16} className="text-fg-muted" />
          </span>
          <input
            type="range"
            min={0}
            max={1}
            step="any"
            value={volume}
            onChange={(e) => setVolume(Number(e.target.value))}
            className="h-1 min-w-0 flex-1 accent-accent"
            aria-label="Volume"
            title="Volume"
          />
        </div>
      </div>
    </div>
  );
}
