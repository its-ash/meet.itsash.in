import init, { normalize_room_id } from "./wasm/wasm_signal.js";
import { DOWNLOAD_URL, FULL_ROOM_POLL_MS, SIGNAL_NEW_ROOM_URL } from "./config";
import { CallSession, isRoomFull, type CallEvent } from "./call";
import { listDevices } from "./rtc";
import { registerServiceWorker } from "./pwa";
import {
  bindCameraToggle,
  bindCopyLink,
  bindDevicePicker,
  bindEndCall,
  bindInstallLink,
  bindMicToggle,
  bindPermissionDialog,
  bindPipToggle,
  bindShareToggle,
  bindStartNewFromFull,
  hideNetworkIndicator,
  populateDeviceSelects,
  setAlone,
  setCallRoomCode,
  setEndedMessage,
  setLandingError,
  setLocalMediaState,
  setLocalVideoStream,
  setNetworkIndicator,
  setPeerStatusBadge,
  setPermission,
  setPipButtonState,
  setReconnectingIndicator,
  setRemoteVideoStream,
  setRoomLink,
  setShareButtonState,
  showView,
  startCallDurationTimer,
  stopCallDurationTimer,
} from "./ui";

const pipSupported = typeof document !== "undefined" && Boolean(document.pictureInPictureEnabled);

let activeSession: CallSession | null = null;
let enterToken = 0;
let lastResolution: { width: number; height: number } | null = null;

function currentRoomIdFromPath(): string | null {
  const stored = sessionStorage.getItem("meet:redirect-path");
  const path = stored ?? location.pathname;
  sessionStorage.removeItem("meet:redirect-path");
  const match = path.match(/^\/([a-z0-9]{4})\/?$/i);
  return match ? match[1].toLowerCase() : null;
}

async function createRoom(): Promise<void> {
  setLandingError(null);
  try {
    const res = await fetch(SIGNAL_NEW_ROOM_URL);
    if (!res.ok) throw new Error("failed to allocate room");
    const { roomId } = (await res.json()) as { roomId: string };
    history.pushState({}, "", `/${roomId}`);
    void enterRoom(roomId);
  } catch {
    setLandingError("Could not start a meeting. Please try again.");
  }
}

function joinRoom(rawInput: string): void {
  setLandingError(null);
  const roomId = normalize_room_id(rawInput);
  if (!roomId) {
    setLandingError("Enter a valid 4-character meeting code.");
    return;
  }
  history.pushState({}, "", `/${roomId}`);
  void enterRoom(roomId);
}

function handleCallEvent(event: CallEvent): void {
  switch (event.type) {
    case "local-stream":
      setLocalVideoStream(event.stream);
      break;
    case "media":
      setLocalMediaState(event.audio, event.video);
      break;
    case "permission":
      setPermission(event.blocked, event.denied);
      break;
    case "remote-stream":
      setRemoteVideoStream(event.stream);
      break;
    case "waiting":
      stopCallDurationTimer();
      setAlone(true);
      showView("call");
      break;
    case "connected":
      setAlone(false);
      showView("call");
      startCallDurationTimer();
      hideNetworkIndicator();
      break;
    case "reconnecting":
      setReconnectingIndicator();
      break;
    case "network-stats":
      setNetworkIndicator(event.stats.level, event.stats.downloadKbps, event.stats.uploadKbps);
      if (lastResolution) {
        setPeerStatusBadge(lastResolution.width, lastResolution.height, event.stats.transport);
      }
      break;
    case "video-resolution":
      lastResolution = { width: event.width, height: event.height };
      setPeerStatusBadge(event.width, event.height, null);
      break;
    case "discarded":
      stopCallDurationTimer();
      setEndedMessage("Session ended", "This meeting is open in another tab.");
      showView("ended");
      break;
    case "full":
      stopCallDurationTimer();
      showView("full");
      break;
    case "peer-left":
      // The "waiting" event that follows shows the waiting panel again.
      break;
    case "screen-share-started":
      sharingScreen = true;
      setShareButtonState(true);
      break;
    case "screen-share-stopped":
      sharingScreen = false;
      setShareButtonState(false);
      break;
  }
}

/** Joins a room. A full room is polled, so the meeting opens as soon as a slot frees. */
async function enterRoom(roomId: string): Promise<void> {
  const token = ++enterToken;
  activeSession?.stop();
  activeSession = null;
  setPermission(false, false);

  while (await isRoomFull(roomId)) {
    if (token !== enterToken) return;
    showView("full");
    await new Promise((resolve) => setTimeout(resolve, FULL_ROOM_POLL_MS));
    if (token !== enterToken) return;
  }
  if (token !== enterToken) return;

  setRoomLink(roomId);
  setCallRoomCode(roomId);
  setAlone(true);
  showView("call");

  const session = new CallSession(roomId, handleCallEvent);
  activeSession = session;
  try {
    // Never fails on denied/missing camera or mic — both are optional.
    await session.start();
  } catch {
    session.stop();
    if (activeSession !== session) return;
    setEndedMessage("Could not start the call", "Something went wrong while starting the meeting. Please try again.");
    showView("ended");
  }
}

function bindLandingForm(): void {
  document.getElementById("btn-create-room")?.addEventListener("click", () => void createRoom());

  const form = document.getElementById("form-join-room") as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = document.getElementById("input-room-id") as HTMLInputElement;
    joinRoom(input.value);
  });
}

let sharingScreen = false;

function bindCallControls(): void {
  bindMicToggle((enabled) => {
    // Track enable/disable is wired via the local stream captured in main-scope session.
    activeSession?.setMicEnabled(enabled);
  });
  bindCameraToggle(async (enable) => (await activeSession?.setCameraEnabled(enable)) ?? false);
  bindPermissionDialog(() => activeSession?.requestMedia() ?? Promise.resolve());
  bindEndCall(() => {
    activeSession?.stop();
    location.href = "/";
  });
  bindCopyLink();
  bindStartNewFromFull(() => void createRoom());

  bindShareToggle(() => {
    if (!activeSession) return;
    if (sharingScreen) {
      void activeSession.stopScreenShare();
    } else {
      activeSession.startScreenShare().catch(() => {
        // User dismissed the screen picker or denied permission — no-op.
      });
    }
  });

  bindDevicePicker(() => {
    void listDevices().then(({ cameras, microphones }) => {
      populateDeviceSelects(
        cameras,
        microphones,
        (deviceId) => void activeSession?.switchDevices({ videoDeviceId: deviceId }),
        (deviceId) => void activeSession?.switchDevices({ audioDeviceId: deviceId }),
      );
    });
  });

  if (pipSupported) {
    const remoteVideo = document.getElementById("remote-video") as HTMLVideoElement;
    remoteVideo.addEventListener("enterpictureinpicture", () => setPipButtonState(true));
    remoteVideo.addEventListener("leavepictureinpicture", () => setPipButtonState(false));
    bindPipToggle(() => void togglePip());
  }
}

async function togglePip(): Promise<void> {
  const remoteVideo = document.getElementById("remote-video") as HTMLVideoElement;
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
    } else if (document.pictureInPictureEnabled && !remoteVideo.disablePictureInPicture && remoteVideo.videoWidth > 0) {
      await remoteVideo.requestPictureInPicture();
    }
  } catch {
    // PiP request rejected (e.g. no video loaded yet) — ignore.
  }
}

async function main(): Promise<void> {
  addEventListener("pageshow", (e) => e.persisted && location.reload());
  registerServiceWorker();
  await init();
  bindLandingForm();
  bindInstallLink(DOWNLOAD_URL);
  bindCallControls();

  const roomId = currentRoomIdFromPath();
  if (roomId) {
    // A fresh navigation to /xxxx was redirected through 404.html (GitHub
    // Pages has no file at that path), which lands here at "/" — restore
    // the room ID to the visible URL without adding a history entry.
    if (location.pathname !== `/${roomId}`) {
      history.replaceState({}, "", `/${roomId}`);
    }
    await enterRoom(roomId);
  } else if (new URLSearchParams(location.search).has("new")) {
    history.replaceState({}, "", "/");
    showView("landing");
    await createRoom();
  } else {
    showView("landing");
  }
}

void main();
