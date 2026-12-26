/**
 * KartSim Headless Replay Studio (v1.0.2)
 *
 * Pure replay-only shell over KartSim's native 3D WebGL engine:
 *  - Headless Ready mode: hides all KartSim lobby/home/taskbar/ready UI & lobby BGM;
 *    shows ONLY the centered Replay Studio panel when idle, and pure 100% full-screen
 *    3D race + HUD + full Finish / Surround Camera / Time Attack Result / NEW RECORD
 *    animation while replaying
 *  - Character/rider selector menu populated from KartSim's full garage character catalog
 *    with instant search and localStorage persistence
 *  - Smart filename auto-matcher: automatically identifies Track and Kart from the JSON
 *    filename (by trackId, Chinese track name, #kartId, internalId, or Chinese kart name),
 *    seamlessly falling back to the JSON's embedded race metadata when absent
 *  - Full-window drag-and-drop (or file picker) instant auto-play
 *  - Built-in 60fps canvas video recorder (auto-saves WebM/MP4 right after finish animation)
 *  - Supports URL query launch: ?replay=...&autostart=1&speed=1|2|4|8&keys=0|1
 */
import { AIFrameClock, parseAIInput, type AIInputRecording } from "@kartsim-client/timeattack/ai-input-file";
import type { AIRaceRequest } from "@kartsim-client/timeattack/ai-race";
import type { ReadyHomeController } from "@kartsim-client/timeattack/ready-home";
import type { ReadyTrack } from "@kartsim-client/timeattack/ready-flow";
import type { GarageCatalogEntry } from "@kartsim-client/resources/garage-catalog";
import { trackDisplayTitle } from "@kartsim-client/resources/track-names";
import { AIKeyOverlay } from "@kartsim-client/ui/ai-key-overlay";

// ---------------------------------------------------------------------------
// 1. Offline Auto-Login Pre-Seed (runs immediately before KartSim app.js boots)
// ---------------------------------------------------------------------------
const OFFLINE_TOKEN = "offline_" + "0".repeat(35);
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const CHAR_STORAGE_KEY = "kartsim.replayStudio.character.v1";
const DRIVER_NAME_STORAGE_KEY = "kartsim.replayStudio.driverName.v1";
const DEFAULT_DRIVER_NAME = "KartAI";

(function ensureOfflineSessionToken(): void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return;
  try {
    const origin = window.location.origin;
    const sessionKey = `kartsim.multiplayer.session:${origin}`;
    const savedKey = `kartsim.multiplayer.session-saved:${origin}`;
    const current = localStorage.getItem(sessionKey);
    if (!current || !TOKEN_RE.test(current)) {
      localStorage.setItem(sessionKey, OFFLINE_TOKEN);
    }
    localStorage.setItem(savedKey, String(Date.now()));
  } catch {
    // ignore storage errors
  }
})();

// ---------------------------------------------------------------------------
// 2. Types & Global Diagnostics
// ---------------------------------------------------------------------------
interface StudioAIInputRecording extends AIInputRecording {
  dualBoostAuto?: boolean;
  claimedRaceMs?: number;
}

interface StudioAIRaceRequest extends AIRaceRequest {
  driverName?: string;
  exitRequested?: boolean;
  playFinishAnimation?: boolean;
  showNewRecord?: boolean;
  previousBestMs?: number | null;
  onFinishCrossed?(elapsedMs: number): void;
  onShowResult?(
    action: { elapsedMs: number; bestMs: number; isNewRecord: boolean },
    counts: Record<string, unknown>,
  ): void;
}

interface StudioClock extends AIFrameClock {
  speedMultiplier?: number;
}

class StudioViewClock extends AIFrameClock {
  speedMultiplier = 1;
  userPaused = false;
  constructor(private readonly onFrame: () => void) {
    super();
  }
  override advance(
    wall: number,
    paused: boolean,
    step: (now: number) => boolean | void,
    boundary?: () => number | undefined,
  ): void {
    super.advance(wall, paused || this.userPaused, step, boundary);
    this.onFrame();
  }
}

interface TrackEntry {
  id: string;
  path: string;
  titleZh: string;
  normId: string;
  normTitle: string;
}

interface KartEntry {
  itemId: number;
  path: string;
  title: string;
  internalId: string;
  systemKey?: string;
  normInternal: string;
  normTitle: string;
}

interface CharacterEntry {
  itemId: number;
  path: string;
  title: string;
  internalId: string;
  searchKey: string;
}

interface MatchReport {
  track: TrackEntry;
  trackSource: "filename" | "json";
  kart: KartEntry;
  kartSource: "filename" | "json";
  filenameMatchedTrackId?: string;
  filenameMatchedKartId?: number;
}

interface LocalFingeringItem {
  id: string;
  group: "best" | "recent" | "sample";
  name: string;
  sizeKb: number;
  mtimeStr: string;
  trackId?: string;
  kartId?: number;
  tickMs?: number;
  raceMs?: number;
  stage?: number;
}

interface LocalFingeringListResponse {
  maxRecent: number;
  items: LocalFingeringItem[];
}

interface LoadedFingering {
  label: string;
  sourceId?: string;
  rawBytes: Uint8Array;
  input: StudioAIInputRecording;
  match?: MatchReport;
}

interface PendingAutoPlay {
  bytes: Uint8Array;
  label: string;
  sourceId?: string;
}

interface StudioAudioContext {
  state?: AudioContextState | string;
  createMediaStreamDestination?: () => MediaStreamAudioDestinationNode;
  suspend?: () => Promise<void>;
  resume?: () => Promise<void>;
}

interface RecordingDiagnostics {
  filename: string | null;
  mimeType: string;
  hasAudio: boolean;
  audioTrackCount: number;
  videoTrackCount: number;
  fallbackReason: string | null;
  sizeBytes: number;
  activeTapCount: number;
  targetWidth: number;
  targetHeight: number;
  actualWidth: number;
  actualHeight: number;
  clampedByHardware: boolean;
  resolutionNote: string | null;
  targetBitrateMbps: number;
  renderedFrames: number;
  expectedFrames: number;
  droppedFrames: number;
  effectiveFps: number;
  maxFrameGapMs: number;
  recordDurationSec: number;
}

interface StudioDiagnostics {
  version: string;
  headlessMode: boolean;
  ready: boolean;
  running: boolean;
  phase: "booting" | "ready" | "loading" | "racing" | "finish-celebration" | "result-new-record" | "returned";
  characterCount: number;
  selectedCharacter: { itemId: number; title: string; internalId: string; path: string } | null;
  loadedLabel: string | null;
  matchedTrack: { id: string; titleZh: string; source: "filename" | "json" } | null;
  matchedKart: { itemId: number; title: string; internalId: string; source: "filename" | "json" } | null;
  finishCrossedElapsedMs: number | null;
  showResultEvent: { elapsedMs: number; bestMs: number; isNewRecord: boolean; counts: Record<string, unknown> } | null;
  lastResult: { status: string; elapsedMs: number; runMs: number } | null;
  lastRecording: RecordingDiagnostics | null;
  lastError: string | null;
  setSpeed: (mult: number) => void;
  selectCharacterById: (itemId: number) => boolean;
  testFilenameMatch: (filename: string) => { trackId: string | null; trackTitle: string | null; kartId: number | null; kartTitle: string | null };
  dropJsonForTest: (filename: string, jsonText: string) => Promise<void>;
  startById: (id: string) => Promise<void>;
  returnNow: () => void;
}

declare global {
  interface Window {
    __KARTSIM_REPLAY_STUDIO__?: StudioDiagnostics;
  }
}

// ---------------------------------------------------------------------------
// 3. State & Options
// ---------------------------------------------------------------------------
let activeController: ReadyHomeController | undefined;
let activeClock: StudioViewClock | undefined;
let activeAiRequest: StudioAIRaceRequest | undefined;
let activeAudioCtx: StudioAudioContext | undefined;
let loadedFingering: LoadedFingering | undefined;
let pendingAutoPlay: PendingAutoPlay | undefined;
let localItems: LocalFingeringItem[] = [];
let maxRecentCount = 20;
let autoStartConsumed = false;
let isLaunching = false;
let isRacing = false;
let raceBarVisible = true;
let seekTargetCursor: number | null = null;
let lastBarPaintMs = 0;

let cachedTracks: TrackEntry[] = [];
let cachedKarts: KartEntry[] = [];
let cachedCharacters: CharacterEntry[] = [];
let catalogsLoaded = false;
let selectedCharacter: CharacterEntry | undefined;
let charSearchQuery = "";
let displayDriverName = DEFAULT_DRIVER_NAME;

const POPULAR_CHAR_NAMES = ["皮蛋", "黑妞", "宝宝", "葱头", "小乖", "蓝蓝", "琪琪", "奇奇", "海盗船长", "船长", "尼欧", "雯雯", "月熙", "日影"];

const opts = {
  autoPlayOnDrop: true,
  playFinishAnimation: true,
  showNewRecord: true,
  showKeyOverlay: true,
  recordVideo: false,
  speedMultiplier: 1,
};

const urlParams = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : new URLSearchParams();
const initialReplayParam = urlParams.get("replay")?.trim() || "";
const initialAutostart = urlParams.get("autostart") === "1" || urlParams.get("autostart") === "true";
const initialSpeed = Number(urlParams.get("speed") || "1");
if ([0.5, 1, 2, 4, 8].includes(initialSpeed)) opts.speedMultiplier = initialSpeed;
if (urlParams.get("keys") === "0") opts.showKeyOverlay = false;
if (urlParams.get("record") === "1") opts.recordVideo = true;
if (urlParams.get("newrecord") === "0") opts.showNewRecord = false;
const initialCharParam = Number(urlParams.get("char") || "0");
const initialNameParam = urlParams.get("name")?.trim() || "";
try {
  const savedName = typeof localStorage !== "undefined" ? localStorage.getItem(DRIVER_NAME_STORAGE_KEY) : null;
  if (initialNameParam) displayDriverName = initialNameParam.slice(0, 20);
  else if (savedName && savedName.trim()) displayDriverName = savedName.trim().slice(0, 20);
} catch {
  if (initialNameParam) displayDriverName = initialNameParam.slice(0, 20);
}

const diag: StudioDiagnostics = {
  version: "v1.0.2",
  headlessMode: true,
  ready: false,
  running: false,
  phase: "booting",
  characterCount: 0,
  selectedCharacter: null,
  loadedLabel: null,
  matchedTrack: null,
  matchedKart: null,
  finishCrossedElapsedMs: null,
  showResultEvent: null,
  lastResult: null,
  lastRecording: null,
  lastError: null,
  setSpeed(mult: number) {
    opts.speedMultiplier = mult;
    seekTargetCursor = null;
    if (activeClock && diag.phase === "racing") {
      activeClock.speedMultiplier = mult;
    }
    syncUi();
  },
  selectCharacterById(itemId: number): boolean {
    const found = cachedCharacters.find(c => c.itemId === itemId);
    if (!found) return false;
    setSelectedCharacter(found);
    return true;
  },
  testFilenameMatch(filename: string) {
    const m = detectFromFilename(filename, cachedTracks, cachedKarts);
    return {
      trackId: m.track?.id ?? null,
      trackTitle: m.track?.titleZh ?? null,
      kartId: m.kart?.itemId ?? null,
      kartTitle: m.kart?.title ?? null,
    };
  },
  async dropJsonForTest(filename: string, jsonText: string) {
    const bytes = new TextEncoder().encode(jsonText);
    await handleIncomingFingering(bytes, filename, undefined, true);
  },
  async startById(id: string) {
    await loadFromServerId(id, true);
  },
  returnNow() {
    if (activeAiRequest) {
      activeAiRequest.exitRequested = true;
      return;
    }
    const host = activeController?.host as { returnToReady?: () => Promise<unknown> } | undefined;
    void host?.returnToReady?.();
  },
};

if (typeof window !== "undefined") {
  window.__KARTSIM_REPLAY_STUDIO__ = diag;
}

// ---------------------------------------------------------------------------
// 4. Filename Auto-Matcher (Track + Kart) & Catalog Loader
// ---------------------------------------------------------------------------
function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[\s_\-\[\]()（）【】#·.]+/g, "");
}

function stripJsonExtension(filename: string): string {
  return filename
    .replace(/\.fingering\.json$/i, "")
    .replace(/\.actions\.json$/i, "")
    .replace(/\.json$/i, "");
}

function detectFromFilename(
  filename: string,
  tracks: TrackEntry[],
  karts: KartEntry[],
): { track?: TrackEntry; kart?: KartEntry } {
  const stem = stripJsonExtension(filename);
  const lower = stem.toLowerCase();
  const norm = normalizeToken(stem);
  const wantsReverse = /(?:_rvs\b|反向|\[反\]|【反】)/i.test(stem);

  // --- 1. Match Track (longest match wins so specific IDs/titles beat short prefixes) ---
  let matchedTrack: TrackEntry | undefined;

  // 1a. Match track.id directly (case-insensitive, word/delimiter-safe or substring for clear IDs like village_R01)
  const tracksByIdLen = [...tracks].sort((a, b) => b.id.length - a.id.length);
  for (const t of tracksByIdLen) {
    if (t.id.length < 3) continue;
    const idLower = t.id.toLowerCase();
    const esc = idLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|[^a-z0-9])${esc}(?=$|[^a-z0-9])`, "i");
    if (re.test(lower)) {
      matchedTrack = t;
      break;
    }
  }
  // 1b. Match normalized track.id (handles e.g. villageR01)
  if (!matchedTrack) {
    const byNormIdLen = [...tracks].sort((a, b) => b.normId.length - a.normId.length);
    for (const t of byNormIdLen) {
      if (t.normId.length < 4) continue;
      if (norm.includes(t.normId)) {
        matchedTrack = t;
        break;
      }
    }
  }
  // 1c. Match Chinese track display title (e.g. 城镇高速公路, 森林发夹)
  if (!matchedTrack) {
    const byTitleLen = [...tracks].sort((a, b) => b.normTitle.length - a.normTitle.length);
    for (const t of byTitleLen) {
      if (t.normTitle.length < 2) continue;
      const cleanTitle = t.normTitle.replace(/^反/, "");
      if (t.normTitle.length >= 2 && norm.includes(t.normTitle)) {
        matchedTrack = t;
        break;
      }
      if (wantsReverse && t.id.toLowerCase().endsWith("_rvs") && cleanTitle.length >= 2 && norm.includes(cleanTitle)) {
        matchedTrack = t;
        break;
      }
    }
  }

  // --- 2. Match Kart ---
  let matchedKart: KartEntry | undefined;
  const pickByItemId = (id: number): KartEntry | undefined =>
    karts.find(k => k.itemId === id && !k.systemKey) ?? karts.find(k => k.itemId === id);

  // 2a. Explicit kart ID tags: #1587, kart_1587, kart-1587, kart1587, id1587, 车1587
  const explicitIdMatch = stem.match(/(?:^|[^a-z0-9])(?:#|kart[_\-]?|id[_\-]?|车[_\-]?)(\d{1,5})(?=$|[^0-9])/i);
  if (explicitIdMatch) {
    matchedKart = pickByItemId(Number(explicitIdMatch[1]));
  }

  // 2b. Match kart.internalId (e.g. zenithXUN, cottonXUN)
  if (!matchedKart) {
    const kartsByInternal = [...karts]
      .filter(k => k.internalId.length >= 3)
      .sort((a, b) => b.internalId.length - a.internalId.length || Number(Boolean(a.systemKey)) - Number(Boolean(b.systemKey)));
    for (const k of kartsByInternal) {
      const esc = k.internalId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?:^|[^a-z0-9])${esc}(?=$|[^a-z0-9])`, "i");
      if (re.test(lower)) {
        matchedKart = k;
        break;
      }
    }
  }

  // 2c. Match Chinese kart title (normalized without spaces, e.g. 疾影迅 -> 疾影 迅)
  if (!matchedKart) {
    const kartsByTitle = [...karts]
      .filter(k => k.normTitle.length >= 2)
      .sort((a, b) => b.normTitle.length - a.normTitle.length || Number(Boolean(a.systemKey)) - Number(Boolean(b.systemKey)));
    for (const k of kartsByTitle) {
      if (norm.includes(k.normTitle)) {
        matchedKart = k;
        break;
      }
    }
  }

  // 2d. Standalone numeric token after stripping timestamps (20261215_180000), lap times (01m38s50), stage (s1/s2), and track ID
  if (!matchedKart) {
    let scrubbed = lower
      .replace(/\b\d{8}[_\-]?\d{6}\b/g, " ")
      .replace(/\b\d{1,2}m\d{2}s\d{2,3}\b/g, " ")
      .replace(/\bs[12]\b/g, " ")
      .replace(/\bgate\d+\b/g, " ")
      .replace(/\bv\d+(?:\.\d+)*\b/g, " ");
    if (matchedTrack) {
      const escT = matchedTrack.id.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      scrubbed = scrubbed.replace(new RegExp(escT, "ig"), " ");
    }
    const nums = scrubbed.match(/(?:^|[^a-z0-9])(\d{2,5})(?=$|[^a-z0-9])/g) ?? [];
    for (const rawNum of nums) {
      const n = Number(rawNum.replace(/[^0-9]/g, ""));
      if (!Number.isInteger(n) || n <= 0) continue;
      const found = pickByItemId(n);
      if (found) {
        matchedKart = found;
        break;
      }
    }
  }

  return { track: matchedTrack, kart: matchedKart };
}

/**
 * Parses a fingering JSON and resolves Track + Kart using:
 *   1) Filename auto-match (if track or kart is encoded in the filename)
 *   2) JSON embedded `race.trackId` / `race.kart.itemId` fallback
 * Also patches missing track/kart fields from filename match BEFORE strict parseAIInput validation!
 */
function parseAndMatchFingering(bytes: Uint8Array, filename: string): {
  input: StudioAIInputRecording;
  match: MatchReport;
} {
  const fnMatch = detectFromFilename(filename, cachedTracks, cachedKarts);
  let effectiveBytes = bytes;

  // If the user dropped a custom/renamed JSON whose header omitted track/kart, fill them from filename match first
  try {
    const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, any>;
    let mutated = false;
    if (fnMatch.track && doc && typeof doc === "object") {
      if (!doc.race || typeof doc.race !== "object") { doc.race = { laps: 2, kart: {} }; mutated = true; }
      if (!doc.race.trackId) { doc.race.trackId = fnMatch.track.id; mutated = true; }
      if (doc.conversion?.sourceConfiguration && !doc.conversion.sourceConfiguration.track) {
        doc.conversion.sourceConfiguration.track = fnMatch.track.id;
        mutated = true;
      }
    }
    if (fnMatch.kart && doc && typeof doc === "object") {
      if (!doc.race || typeof doc.race !== "object") { doc.race = { laps: 2, kart: {} }; mutated = true; }
      if (!doc.race.kart || typeof doc.race.kart !== "object") { doc.race.kart = {}; mutated = true; }
      if (typeof doc.race.kart.itemId !== "number") { doc.race.kart.itemId = fnMatch.kart.itemId; mutated = true; }
      if (doc.conversion?.sourceConfiguration && typeof doc.conversion.sourceConfiguration.kart !== "number") {
        doc.conversion.sourceConfiguration.kart = fnMatch.kart.itemId;
        mutated = true;
      }
    }
    if (mutated) {
      effectiveBytes = new TextEncoder().encode(JSON.stringify(doc));
    }
  } catch {
    // Let parseAIInput throw its clear Chinese error
  }

  const parsed = parseAIInput(effectiveBytes) as StudioAIInputRecording;

  const jsonTrack = cachedTracks.find(t => t.id.toLowerCase() === parsed.trackId.toLowerCase());
  const jsonKart = cachedKarts.find(k => k.itemId === parsed.kartId && !k.systemKey)
    ?? cachedKarts.find(k => k.itemId === parsed.kartId);

  const track = fnMatch.track ?? jsonTrack;
  if (!track) {
    throw new Error(`未能在资源中找到赛道（文件名：${filename}，JSON：${parsed.trackId}）`);
  }
  const kart = fnMatch.kart ?? jsonKart;
  if (!kart) {
    throw new Error(`未能在车库资源中找到车辆（文件名：${filename}，JSON：#${parsed.kartId}）`);
  }

  const resolvedInput: StudioAIInputRecording = {
    ...parsed,
    trackId: track.id,
    kartId: kart.itemId,
  };

  return {
    input: resolvedInput,
    match: {
      track,
      trackSource: fnMatch.track ? "filename" : "json",
      kart,
      kartSource: fnMatch.kart ? "filename" : "json",
      filenameMatchedTrackId: fnMatch.track?.id,
      filenameMatchedKartId: fnMatch.kart?.itemId,
    },
  };
}

async function ensureCatalogsLoaded(controller: ReadyHomeController): Promise<void> {
  if (catalogsLoaded) return;
  const library = controller.host.getLibrary();
  if (!library) throw new Error("KartSim 资源库尚未就绪");

  const [rawTracks, rawGarage] = await Promise.all([
    library.timeAttackTrackCatalog(),
    library.timeAttackGarageCatalog(),
  ]);

  cachedTracks = (rawTracks as ReadyTrack[]).map(t => {
    const titleZh = trackDisplayTitle(t.id, t.id, "zh-CN");
    return {
      id: t.id,
      path: t.path,
      titleZh,
      normId: normalizeToken(t.id),
      normTitle: normalizeToken(titleZh),
    };
  });

  const garageKarts = (rawGarage.karts as GarageCatalogEntry[]) ?? [];
  cachedKarts = garageKarts.map(k => ({
    itemId: k.itemId,
    path: k.path,
    title: k.title || k.internalId || `#${k.itemId}`,
    internalId: k.internalId || "",
    systemKey: k.systemKey,
    normInternal: normalizeToken(k.internalId || ""),
    normTitle: normalizeToken(k.title || ""),
  }));

  const garageChars = (rawGarage.characters as GarageCatalogEntry[]) ?? [];
  const seenChar = new Set<string>();
  const chars: CharacterEntry[] = [];
  for (const c of garageChars) {
    const key = `${c.itemId}:${c.path.toLowerCase()}`;
    if (seenChar.has(key)) continue;
    seenChar.add(key);
    const title = c.title || c.internalId || `角色 #${c.itemId}`;
    chars.push({
      itemId: c.itemId,
      path: c.path,
      title,
      internalId: c.internalId || "",
      searchKey: `${title} ${c.internalId || ""} ${c.itemId}`.toLowerCase(),
    });
  }

  // Sort classic popular characters first, then ascending itemId
  const popularRank = (c: CharacterEntry): number => {
    const idx = POPULAR_CHAR_NAMES.findIndex(name => c.title === name || c.title.startsWith(name));
    return idx >= 0 ? idx : 9999;
  };
  chars.sort((a, b) => popularRank(a) - popularRank(b) || a.itemId - b.itemId);
  cachedCharacters = chars;
  diag.characterCount = chars.length;

  // Pick initial character: URL ?char= -> localStorage -> current selection -> first character
  let savedId = 0;
  try {
    const raw = localStorage.getItem(CHAR_STORAGE_KEY);
    if (raw) savedId = Number(JSON.parse(raw).itemId) || 0;
  } catch {
    // ignore
  }
  const curSel = controller.host.getSelection();
  const initialChar =
    (initialCharParam > 0 ? chars.find(c => c.itemId === initialCharParam) : undefined)
    ?? (savedId > 0 ? chars.find(c => c.itemId === savedId) : undefined)
    ?? (curSel?.characterItemId ? chars.find(c => c.itemId === curSel.characterItemId) : undefined)
    ?? chars[0];
  if (initialChar) {
    setSelectedCharacter(initialChar, false);
  }

  catalogsLoaded = true;
}

function setSelectedCharacter(char: CharacterEntry, persist = true): void {
  selectedCharacter = char;
  diag.selectedCharacter = {
    itemId: char.itemId,
    title: char.title,
    internalId: char.internalId,
    path: char.path,
  };
  if (persist) {
    try {
      localStorage.setItem(CHAR_STORAGE_KEY, JSON.stringify({ itemId: char.itemId, path: char.path }));
    } catch {
      // ignore
    }
  }
  syncCharacterSelect();
}

// ---------------------------------------------------------------------------
// 5. Formatting & 60fps Canvas Video Recorder
// ---------------------------------------------------------------------------
function formatRaceMs(ms: number | undefined | null): string {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return "--:--.--";
  const totalCs = Math.round(ms / 10);
  const m = Math.floor(totalCs / 6000);
  const s = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

const audioTapBuses = new WeakMap<AudioContext, GainNode>();
let activeAudioTapCount = 0;
let audioTapHookInstalled = false;

function getOrCreateAudioTapBus(ctx: AudioContext): GainNode {
  let bus = audioTapBuses.get(ctx);
  if (!bus) {
    bus = ctx.createGain();
    bus.gain.value = 1;
    audioTapBuses.set(ctx, bus);
  }
  return bus;
}

function installAudioTapHook(): void {
  if (
    audioTapHookInstalled ||
    typeof AudioNode === "undefined" ||
    typeof AudioDestinationNode === "undefined" ||
    typeof AudioContext === "undefined"
  ) {
    return;
  }
  audioTapHookInstalled = true;
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (
    this: AudioNode,
    destination: AudioNode | AudioParam,
    outputIndex?: number,
  ): AudioNode | void {
    const result = origConnect.apply(this, arguments as unknown as Parameters<typeof origConnect>);
    if (
      destination instanceof AudioDestinationNode &&
      this.context instanceof AudioContext &&
      destination === this.context.destination
    ) {
      try {
        const bus = getOrCreateAudioTapBus(this.context);
        if (this !== bus) {
          if (typeof outputIndex === "number") {
            origConnect.call(this, bus, outputIndex);
          } else {
            origConnect.call(this, bus);
          }
        }
      } catch {
        // Never disrupt live speaker playback if mirroring fails.
      }
    }
    return result;
  } as typeof AudioNode.prototype.connect;
}

const RECORD_TARGET_WIDTH = 1920;
const RECORD_TARGET_HEIGHT = 1080;
const RECORD_TARGET_FPS = 60;
const RECORD_VIDEO_BITRATE = 30_000_000;
const RECORD_TARGET_BITRATE_MBPS = RECORD_VIDEO_BITRATE / 1_000_000;

interface StudioRenderApp {
  renderer?: {
    setDrawingBufferSize?: (width: number, height: number, pixelRatio: number) => void;
    getContext?: () => WebGLRenderingContext | WebGL2RenderingContext | null;
  };
  configureBackbuffer?: () => void;
}

interface RecordingBackbufferSession {
  targetWidth: number;
  targetHeight: number;
  actualWidth: number;
  actualHeight: number;
  clampedByHardware: boolean;
  resolutionNote: string | null;
  restore: () => void;
}

function applyRecordingBackbuffer(
  canvas: HTMLCanvasElement | null,
  targetWidth: number,
  targetHeight: number,
): RecordingBackbufferSession {
  const app = (typeof window !== "undefined"
    ? (window as unknown as { __kartRenderQaApp?: StudioRenderApp }).__kartRenderQaApp
    : undefined);
  const renderer = app?.renderer;
  const origConfigure = app?.configureBackbuffer;
  const origSetSize = renderer?.setDrawingBufferSize;
  let restored = false;

  if (!app || !renderer || typeof origConfigure !== "function" || typeof origSetSize !== "function") {
    const actualWidth = canvas?.width ?? 0;
    const actualHeight = canvas?.height ?? 0;
    return {
      targetWidth,
      targetHeight,
      actualWidth,
      actualHeight,
      clampedByHardware: actualWidth < targetWidth || actualHeight < targetHeight,
      resolutionNote: "未找到主渲染器 resize 接口，维持当前画布尺寸",
      restore() {
        restored = true;
      },
    };
  }

  let clampedByHardware = false;
  let resolutionNote: string | null = null;

  const gl = renderer.getContext?.() ?? null;
  const maxRb = gl ? Number(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || 0 : 0;
  const maxTex = gl ? Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0 : 0;
  const maxVp = gl ? (gl.getParameter(gl.MAX_VIEWPORT_DIMS) as ArrayLike<number> | null) : null;
  const maxVpW = maxVp ? Number(maxVp[0]) || 0 : 0;
  const maxVpH = maxVp ? Number(maxVp[1]) || 0 : 0;
  const capW = Math.min(targetWidth, ...[maxRb, maxTex, maxVpW].filter(v => v > 0));
  const capH = Math.min(targetHeight, ...[maxRb, maxTex, maxVpH].filter(v => v > 0));

  const wrappedConfigure = () => {
    const curOrigSet = renderer.setDrawingBufferSize;
    if (typeof curOrigSet !== "function") {
      origConfigure.call(app);
      return;
    }
    renderer.setDrawingBufferSize = (w: number, h: number, _s: number) => {
      let scale = Math.min(capW / w, capH / h);
      if (Math.floor(w * scale) < Math.floor(capW) && Math.floor(h * scale) < Math.floor(capH)) {
        scale += Number.EPSILON * Math.max(1, scale);
      }
      curOrigSet.call(renderer, w, h, scale);
    };
    try {
      origConfigure.call(app);
    } finally {
      renderer.setDrawingBufferSize = curOrigSet;
    }
  };

  app.configureBackbuffer = wrappedConfigure;
  try {
    wrappedConfigure();
  } catch (err) {
    if (app.configureBackbuffer === wrappedConfigure) {
      app.configureBackbuffer = origConfigure;
    }
    throw err;
  }

  const actualWidth = canvas?.width ?? 0;
  const actualHeight = canvas?.height ?? 0;

  if (actualWidth < targetWidth || actualHeight < targetHeight) {
    clampedByHardware = true;
    const hwLimits = [
      maxRb > 0 ? `RB=${maxRb}` : "",
      maxTex > 0 ? `TEX=${maxTex}` : "",
      maxVpW > 0 && maxVpH > 0 ? `VP=${maxVpW}x${maxVpH}` : "",
    ].filter(Boolean).join(", ");
    resolutionNote = `受画布或硬件上限影响，实际渲染 ${actualWidth}x${actualHeight}${hwLimits ? ` (${hwLimits})` : ""}`;
  }

  return {
    targetWidth,
    targetHeight,
    actualWidth,
    actualHeight,
    clampedByHardware,
    resolutionNote,
    restore() {
      if (restored) return;
      restored = true;
      if (app.configureBackbuffer === wrappedConfigure) {
        app.configureBackbuffer = origConfigure;
      }
      try {
        app.configureBackbuffer?.();
      } catch {
        // ignore restore failures during teardown
      }
    },
  };
}

interface ActiveRecorder {
  stopAndDownload: (filenameBase: string) => void;
  abort: () => void;
}

function startCanvasRecorder(
  root: HTMLElement,
  audioCtx?: StudioAudioContext,
  backbuffer?: RecordingBackbufferSession,
): ActiveRecorder | undefined {
  const canvas = (root.querySelector("canvas") ?? document.querySelector("canvas")) as HTMLCanvasElement | null;
  if (!canvas || typeof canvas.captureStream !== "function" || typeof MediaRecorder === "undefined") {
    backbuffer?.restore();
    const reason = "浏览器不支持 canvas 录屏（MediaRecorder）";
    diag.lastRecording = {
      filename: null,
      mimeType: "",
      hasAudio: false,
      audioTrackCount: 0,
      videoTrackCount: 0,
      fallbackReason: reason,
      sizeBytes: 0,
      activeTapCount: activeAudioTapCount,
      targetWidth: backbuffer?.targetWidth ?? RECORD_TARGET_WIDTH,
      targetHeight: backbuffer?.targetHeight ?? RECORD_TARGET_HEIGHT,
      actualWidth: canvas?.width ?? 0,
      actualHeight: canvas?.height ?? 0,
      clampedByHardware: false,
      resolutionNote: backbuffer?.resolutionNote ?? null,
      targetBitrateMbps: RECORD_TARGET_BITRATE_MBPS,
      renderedFrames: 0,
      expectedFrames: 0,
      droppedFrames: 0,
      effectiveFps: 0,
      maxFrameGapMs: 0,
      recordDurationSec: 0,
    };
    setStatus(`${reason}，已跳过录制。`, "warn");
    return undefined;
  }

  const canvasStream = canvas.captureStream(RECORD_TARGET_FPS);
  let audioTap: GainNode | undefined;
  let mediaStreamDest: MediaStreamAudioDestinationNode | undefined;
  let audioTracks: MediaStreamTrack[] = [];
  let tapConnected = false;
  let fallbackReason: string | null = null;
  let suspendWarned = false;

  const releaseAudioTap = () => {
    if (tapConnected && audioTap && mediaStreamDest) {
      try {
        audioTap.disconnect(mediaStreamDest);
      } catch {
        // ignore disconnect failures on closed contexts
      }
      tapConnected = false;
      activeAudioTapCount = Math.max(0, activeAudioTapCount - 1);
    }
    if (mediaStreamDest) {
      for (const track of mediaStreamDest.stream.getTracks()) track.stop();
      mediaStreamDest = undefined;
    }
    audioTap = undefined;
    audioTracks = [];
  };

  if (!audioCtx) {
    fallbackReason = "未获取到音频上下文";
  } else if (audioCtx.state === "closed") {
    fallbackReason = "音频上下文已关闭";
  } else if (typeof audioCtx.createMediaStreamDestination !== "function") {
    fallbackReason = "当前环境不支持音频流导出";
  } else {
    try {
      const nativeCtx = audioCtx as AudioContext;
      audioTap = getOrCreateAudioTapBus(nativeCtx);
      mediaStreamDest = nativeCtx.createMediaStreamDestination();
      audioTap.connect(mediaStreamDest);
      tapConnected = true;
      activeAudioTapCount++;
      audioTracks = mediaStreamDest.stream.getAudioTracks();
      if (audioTracks.length === 0) {
        releaseAudioTap();
        fallbackReason = "未能创建音轨";
      } else if (audioCtx.state === "suspended") {
        const warnSuspended = () => {
          if (!suspendWarned) {
            suspendWarned = true;
            setStatus("音频上下文处于暂停状态（需点击页面启用声音），本次录屏可能无声。", "warn");
          }
        };
        if (typeof audioCtx.resume === "function") {
          void audioCtx.resume().then(() => {
            if (audioCtx.state !== "running") warnSuspended();
          }, warnSuspended);
        } else {
          warnSuspended();
        }
      }
    } catch (err) {
      releaseAudioTap();
      fallbackReason = `音轨初始化失败（${err instanceof Error ? err.message : String(err)}）`;
    }
  }

  if (fallbackReason) {
    setStatus(`无法录制游戏声音（${fallbackReason}），已退回无声录屏。`, "warn");
  }

  const avCandidates = [
    "video/mp4;codecs=avc1.64002a,mp4a.40.2",
    "video/mp4;codecs=avc1.640028,mp4a.40.2",
    "video/webm;codecs=vp9,opus",
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  const videoOnlyCandidates = [
    "video/mp4;codecs=avc1.64002a",
    "video/mp4;codecs=avc1.640028",
    "video/webm;codecs=vp9",
    "video/mp4;codecs=avc1.42E01E",
    "video/mp4",
    "video/webm;codecs=vp8",
    "video/webm",
  ];
  const chunks: Blob[] = [];

  const tryStart = (
    targetStream: MediaStream,
    candidates: string[],
    withAudio: boolean,
  ): { recorder: MediaRecorder; mimeType: string } | undefined => {
    const supported = candidates.filter(m => MediaRecorder.isTypeSupported(m));
    const attempts = supported.length > 0 ? [...supported, ""] : [""];
    for (const candidate of attempts) {
      try {
        const rec = new MediaRecorder(targetStream, {
          ...(candidate ? { mimeType: candidate } : {}),
          videoBitsPerSecond: RECORD_VIDEO_BITRATE,
          ...(withAudio ? { audioBitsPerSecond: 192_000 } : {}),
        });
        rec.ondataavailable = (ev: BlobEvent) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        rec.start(500);
        return { recorder: rec, mimeType: rec.mimeType || candidate };
      } catch {
        chunks.length = 0;
      }
    }
    return undefined;
  };

  let stream: MediaStream = canvasStream;
  let hasAudio = false;
  let started: { recorder: MediaRecorder; mimeType: string } | undefined;

  if (audioTracks.length > 0) {
    const combinedStream = new MediaStream([...canvasStream.getVideoTracks(), ...audioTracks]);
    started = tryStart(combinedStream, avCandidates, true);
    if (started) {
      stream = combinedStream;
      hasAudio = true;
    } else {
      releaseAudioTap();
      fallbackReason = "浏览器不支持当前音视频编码";
      setStatus(`无法录制游戏声音（${fallbackReason}），已退回无声录屏。`, "warn");
    }
  }

  if (!started) {
    started = tryStart(canvasStream, videoOnlyCandidates, false);
    if (!started) {
      releaseAudioTap();
      for (const track of canvasStream.getTracks()) track.stop();
      backbuffer?.restore();
      const reason = "无法启动 MediaRecorder";
      diag.lastRecording = {
        filename: null,
        mimeType: "",
        hasAudio: false,
        audioTrackCount: 0,
        videoTrackCount: 0,
        fallbackReason: reason,
        sizeBytes: 0,
        activeTapCount: activeAudioTapCount,
        targetWidth: backbuffer?.targetWidth ?? RECORD_TARGET_WIDTH,
        targetHeight: backbuffer?.targetHeight ?? RECORD_TARGET_HEIGHT,
        actualWidth: backbuffer?.actualWidth ?? canvas.width,
        actualHeight: backbuffer?.actualHeight ?? canvas.height,
        clampedByHardware: backbuffer?.clampedByHardware ?? false,
        resolutionNote: backbuffer?.resolutionNote ?? null,
        targetBitrateMbps: RECORD_TARGET_BITRATE_MBPS,
        renderedFrames: 0,
        expectedFrames: 0,
        droppedFrames: 0,
        effectiveFps: 0,
        maxFrameGapMs: 0,
        recordDurationSec: 0,
      };
      setStatus(`录屏启动失败：${reason}。`, "err");
      return undefined;
    }
    stream = canvasStream;
  }

  const { recorder, mimeType } = started;
  const videoTrackCount = stream.getVideoTracks().length;
  const audioTrackCount = stream.getAudioTracks().length;
  const targetWidth = backbuffer?.targetWidth ?? RECORD_TARGET_WIDTH;
  const targetHeight = backbuffer?.targetHeight ?? RECORD_TARGET_HEIGHT;
  const actualWidth = backbuffer?.actualWidth ?? canvas.width;
  const actualHeight = backbuffer?.actualHeight ?? canvas.height;
  const clampedByHardware = backbuffer?.clampedByHardware ?? (actualWidth < targetWidth || actualHeight < targetHeight);
  const resolutionNote = backbuffer?.resolutionNote ?? null;

  if (resolutionNote) {
    setStatus(`${resolutionNote}。`, "warn");
  }

  const recordStartPerfMs = performance.now();
  let rafHandle: number | undefined;
  let renderedFrames = 0;
  let lastRafPerfMs = recordStartPerfMs;
  let maxFrameGapMs = 0;
  let finalFrameStats: {
    renderedFrames: number;
    expectedFrames: number;
    droppedFrames: number;
    effectiveFps: number;
    maxFrameGapMs: number;
    recordDurationSec: number;
  } | undefined;
  let stopped = false;
  let cleaned = false;

  const tickFrame = (nowMs: number) => {
    if (cleaned) return;
    renderedFrames++;
    const gap = nowMs - lastRafPerfMs;
    if (renderedFrames > 1 && gap > maxFrameGapMs) maxFrameGapMs = gap;
    lastRafPerfMs = nowMs;
    rafHandle = requestAnimationFrame(tickFrame);
  };
  if (typeof requestAnimationFrame === "function") {
    rafHandle = requestAnimationFrame(tickFrame);
  }

  const snapshotFrameStats = () => {
    if (finalFrameStats) return finalFrameStats;
    const recordDurationSec = Math.max(0, (performance.now() - recordStartPerfMs) / 1000);
    const expectedFrames = Math.round(recordDurationSec * RECORD_TARGET_FPS);
    const droppedFrames = Math.max(0, expectedFrames - renderedFrames);
    const effectiveFps = recordDurationSec > 0 ? Number((renderedFrames / recordDurationSec).toFixed(2)) : 0;
    return {
      renderedFrames,
      expectedFrames,
      droppedFrames,
      effectiveFps,
      maxFrameGapMs: Number(maxFrameGapMs.toFixed(1)),
      recordDurationSec: Number(recordDurationSec.toFixed(2)),
    };
  };

  const buildDiag = (filename: string | null, sizeBytes: number): RecordingDiagnostics => ({
    filename,
    mimeType,
    hasAudio,
    audioTrackCount,
    videoTrackCount,
    fallbackReason,
    sizeBytes,
    activeTapCount: activeAudioTapCount,
    targetWidth,
    targetHeight,
    actualWidth,
    actualHeight,
    clampedByHardware,
    resolutionNote,
    targetBitrateMbps: RECORD_TARGET_BITRATE_MBPS,
    ...snapshotFrameStats(),
  });

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (rafHandle !== undefined && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafHandle);
      rafHandle = undefined;
    }
    finalFrameStats = snapshotFrameStats();
    releaseAudioTap();
    for (const track of canvasStream.getTracks()) track.stop();
    for (const track of stream.getTracks()) track.stop();
    backbuffer?.restore();
  };

  diag.lastRecording = buildDiag(null, 0);

  return {
    stopAndDownload(filenameBase: string) {
      if (stopped) return;
      stopped = true;
      const ext = mimeType.includes("mp4") ? "mp4" : "webm";
      const filename = `${filenameBase}.${ext}`;
      recorder.onstop = () => {
        cleanup();
        if (chunks.length === 0) {
          diag.lastRecording = buildDiag(null, 0);
          return;
        }
        const blob = new Blob(chunks, { type: mimeType || "video/webm" });
        const d = buildDiag(filename, blob.size);
        diag.lastRecording = d;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        const mb = (blob.size / (1024 * 1024)).toFixed(1);
        const spec = `${d.actualWidth}x${d.actualHeight} · ${d.effectiveFps}fps · 掉帧 ${d.droppedFrames}`;
        const clampTag = d.clampedByHardware ? ` · ${d.resolutionNote || "受上限限制"}` : "";
        if (hasAudio) {
          setStatus(`录屏已保存：${filename}（${mb} MB · ${spec}${clampTag} · 含音频）`, d.clampedByHardware ? "warn" : "ok");
        } else {
          setStatus(`录屏已保存：${filename}（${mb} MB · ${spec}${clampTag} · 无声回退：${fallbackReason || "无可用音轨"}）`, "warn");
        }
      };
      try {
        if (recorder.state !== "inactive") {
          recorder.stop();
        } else {
          cleanup();
          diag.lastRecording = buildDiag(null, 0);
        }
      } catch {
        cleanup();
        diag.lastRecording = buildDiag(null, 0);
      }
    },
    abort() {
      if (stopped) return;
      stopped = true;
      recorder.onstop = () => {
        cleanup();
        diag.lastRecording = buildDiag(null, 0);
      };
      try {
        if (recorder.state !== "inactive") recorder.stop();
        else cleanup();
      } catch {
        cleanup();
      }
      if (cleaned) {
        diag.lastRecording = buildDiag(null, 0);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 6. Headless Pure Replay Panel DOM UI
// ---------------------------------------------------------------------------
const STUDIO_CSS = `
/* Suppress KartSim's native startup illustration & floating language picker in headless replay mode */
.startup-loading, .ks-language-picker { display: none !important; opacity: 0 !important; pointer-events: none !important; }
/* Keep AIKeyOverlay cleanly above the bottom playback dock */
.ai-keys { bottom: 86px !important; }

#ks-headless-shell {
  position: fixed; inset: 0; z-index: 99990;
  display: flex; align-items: center; justify-content: center; padding: 20px;
  background:
    radial-gradient(ellipse at 20% 15%, rgba(56, 226, 157, 0.12), transparent 52%),
    radial-gradient(ellipse at 82% 85%, rgba(59, 130, 246, 0.14), transparent 55%),
    #080c15;
  font-family: "Microsoft YaHei", "PingFang SC", -apple-system, sans-serif;
  color: #eef2f8;
  transition: opacity 0.22s ease;
}
#ks-headless-shell.hidden-for-race {
  opacity: 0; pointer-events: none; visibility: hidden;
}
#ks-headless-shell.window-drag::after {
  content: "松开鼠标 · 自动识别地图与车辆并立即开始 3D 回放";
  position: fixed; inset: 18px; z-index: 99999;
  display: flex; align-items: center; justify-content: center;
  border: 2.5px dashed #38e29d; border-radius: 20px;
  background: rgba(7, 22, 20, 0.88); backdrop-filter: blur(6px);
  color: #6ee7b7; font-size: 22px; font-weight: 800; letter-spacing: 0.5px;
  pointer-events: none;
}

.ks-card {
  width: min(760px, 100%); max-height: calc(100vh - 40px);
  display: flex; flex-direction: column;
  background: rgba(14, 19, 30, 0.96);
  border: 1px solid rgba(56, 226, 157, 0.34); border-radius: 18px;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.65);
  overflow: hidden;
}
.ks-head {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px; background: rgba(19, 26, 41, 0.96);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.ks-head-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ks-title { font-size: 17px; font-weight: 800; color: #38e29d; letter-spacing: 0.4px; }
.ks-ver {
  font-size: 11px; padding: 2px 8px; border-radius: 999px;
  background: rgba(96, 165, 250, 0.16); color: #93c5fd; font-weight: 700;
}
.ks-badge {
  font-size: 11.5px; padding: 3px 9px; border-radius: 999px;
  background: rgba(56, 226, 157, 0.15); color: #38e29d; font-weight: 700;
}
.ks-icon-btn {
  background: rgba(255, 255, 255, 0.08); color: #dce4f2;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px; padding: 5px 11px; cursor: pointer; font-size: 12px; font-weight: 600;
}
.ks-icon-btn:hover { background: rgba(255, 255, 255, 0.16); }

.ks-body {
  padding: 12px 16px; overflow-y: auto;
  display: flex; flex-direction: column; gap: 10px;
  scrollbar-width: thin; scrollbar-color: rgba(148, 163, 184, 0.35) transparent;
}
.ks-body::-webkit-scrollbar, .ks-list::-webkit-scrollbar { width: 6px; }
.ks-body::-webkit-scrollbar-track, .ks-list::-webkit-scrollbar-track { background: transparent; }
.ks-body::-webkit-scrollbar-thumb, .ks-list::-webkit-scrollbar-thumb {
  background: rgba(148, 163, 184, 0.32); border-radius: 999px;
}
.ks-status {
  padding: 8px 11px; border-radius: 10px; font-size: 12.5px; line-height: 1.45;
  background: rgba(28, 38, 56, 0.72); border: 1px solid rgba(148, 163, 184, 0.24); color: #dbe5f4;
}
.ks-status.ok { border-color: rgba(56, 226, 157, 0.5); color: #7af0be; background: rgba(14, 44, 34, 0.72); }
.ks-status.warn { border-color: rgba(251, 191, 36, 0.55); color: #fcd34d; background: rgba(52, 38, 12, 0.72); }
.ks-status.err { border-color: rgba(248, 113, 113, 0.6); color: #fca5a5; background: rgba(56, 18, 22, 0.75); }

.ks-drop {
  border: 2px dashed rgba(56, 226, 157, 0.55); border-radius: 13px;
  padding: 13px 14px; text-align: center; cursor: pointer;
  background: linear-gradient(180deg, rgba(16, 38, 36, 0.45), rgba(16, 24, 38, 0.7));
  transition: border-color 0.15s, background 0.15s, transform 0.15s;
}
.ks-drop:hover, .ks-drop.drag {
  border-color: #38e29d; background: rgba(18, 54, 44, 0.62); transform: translateY(-1px);
}
.ks-drop-title { font-size: 15px; font-weight: 800; color: #f1f5f9; margin-bottom: 3px; }
.ks-drop-sub { font-size: 11.5px; color: #94a3b8; line-height: 1.45; }

.ks-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 640px) { .ks-grid-2 { grid-template-columns: 1fr; } }

.ks-box {
  padding: 12px; border-radius: 12px;
  background: rgba(18, 25, 39, 0.88); border: 1px solid rgba(255, 255, 255, 0.08);
  display: flex; flex-direction: column; gap: 8px;
}
.ks-box-label {
  display: flex; align-items: center; justify-content: space-between;
  font-size: 12px; font-weight: 700; color: #94a3b8;
}
.ks-input, .ks-select {
  width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: #0d1320; color: #f1f5f9; font-size: 13px; outline: none;
}
.ks-input:focus, .ks-select:focus { border-color: #38e29d; }
.ks-char-note { font-size: 11.5px; color: #64748b; }

.ks-match-name { font-weight: 700; font-size: 13px; color: #f8fafc; word-break: break-all; }
.ks-match-row { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #cbd5e1; flex-wrap: wrap; }
.ks-pill {
  font-size: 10.5px; padding: 1px 6px; border-radius: 999px; font-weight: 700;
}
.ks-pill.fn { background: rgba(56, 226, 157, 0.2); color: #6ee7b7; }
.ks-pill.js { background: rgba(96, 165, 250, 0.18); color: #93c5fd; }
.ks-play-btn {
  width: 100%; margin-top: auto; padding: 9px 12px; border: none; border-radius: 9px;
  background: linear-gradient(135deg, #22c55e, #10b981); color: #052214;
  font-weight: 800; font-size: 13.5px; cursor: pointer;
}
.ks-play-btn:disabled { opacity: 0.42; cursor: not-allowed; }
.ks-play-btn:hover:not(:disabled) { filter: brightness(1.08); }

.ks-opts {
  display: grid; grid-template-columns: 1fr 1fr; gap: 7px 14px;
  padding: 11px 12px; border-radius: 12px;
  background: rgba(15, 21, 33, 0.86); border: 1px solid rgba(255, 255, 255, 0.08);
}
@media (max-width: 640px) { .ks-opts { grid-template-columns: 1fr; } }
.ks-opt { display: flex; align-items: center; gap: 7px; font-size: 12px; color: #cbd5e1; cursor: pointer; user-select: none; }
.ks-opt input { accent-color: #38e29d; }
.ks-speed-row {
  grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between;
  padding-top: 6px; border-top: 1px solid rgba(255, 255, 255, 0.07);
}
.ks-speed-btns { display: flex; gap: 5px; }
.ks-speed-btn {
  padding: 3px 10px; border-radius: 6px; border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.06); color: #cbd5e1; cursor: pointer; font-size: 12px;
}
.ks-speed-btn.active { background: #38e29d; color: #072116; border-color: #38e29d; font-weight: 700; }

.ks-list {
  display: flex; flex-direction: column; gap: 6px; max-height: 148px; overflow-y: auto;
  scrollbar-width: thin; scrollbar-color: rgba(148, 163, 184, 0.35) transparent;
}
.ks-item {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 11px; border-radius: 9px; background: rgba(20, 28, 42, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.08); cursor: pointer; text-align: left; color: inherit;
}
.ks-item:hover { border-color: rgba(56, 226, 157, 0.6); background: rgba(22, 42, 50, 0.94); }
.ks-item.active { border-color: #38e29d; background: rgba(16, 48, 38, 0.72); }
.ks-item-main { min-width: 0; flex: 1; }
.ks-item-name { font-size: 12.5px; font-weight: 600; color: #e2e8f0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ks-item-sub { font-size: 11px; color: #94a3b8; margin-top: 2px; }
.ks-tag { flex-shrink: 0; font-size: 10.5px; padding: 2px 7px; border-radius: 999px; font-weight: 700; }
.ks-tag.best { background: rgba(250, 204, 21, 0.18); color: #fde047; }
.ks-tag.recent { background: rgba(56, 189, 248, 0.16); color: #7dd3fc; }
.ks-tag.sample { background: rgba(167, 139, 250, 0.18); color: #c4b5fd; }
.ks-empty { font-size: 12px; color: #64748b; padding: 6px 2px; }

/* Bottom in-race playback control dock (progress bar + speed + exit replay) */
#ks-race-dock {
  position: fixed; left: 50%; bottom: 12px; transform: translateX(-50%); z-index: 99995;
  width: min(680px, calc(100vw - 24px));
  display: none; flex-direction: column; gap: 7px;
  padding: 9px 14px 10px; border-radius: 14px;
  background: rgba(9, 13, 22, 0.82); border: 1px solid rgba(56, 226, 157, 0.36);
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.52);
  color: #eef2f8; font-family: "Microsoft YaHei", "PingFang SC", -apple-system, sans-serif;
  font-size: 12px; backdrop-filter: blur(8px); user-select: none;
}
#ks-race-dock.visible { display: flex; }
.ks-dock-progress-row { display: flex; align-items: center; gap: 10px; }
.ks-dock-time {
  font-variant-numeric: tabular-nums; font-weight: 700; font-size: 12px;
  color: #e2e8f0; min-width: 112px; white-space: nowrap;
}
.ks-progress-track {
  position: relative; flex: 1; height: 10px; border-radius: 999px;
  background: rgba(255, 255, 255, 0.14); cursor: pointer; overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.1);
}
.ks-progress-track:hover { background: rgba(255, 255, 255, 0.2); }
.ks-progress-fill {
  position: absolute; inset: 0 auto 0 0; width: 0%; border-radius: 999px;
  background: linear-gradient(90deg, #22c55e, #38e29d);
  pointer-events: none; transition: width 0.06s linear;
}
.ks-progress-fill.seeking { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
.ks-dock-phase {
  font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 999px;
  background: rgba(56, 226, 157, 0.16); color: #6ee7b7; white-space: nowrap;
}
.ks-dock-phase.seeking { background: rgba(251, 191, 36, 0.2); color: #fde68a; }
.ks-dock-controls {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
}
.ks-dock-left, .ks-dock-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ks-dock-info {
  font-size: 11.5px; color: #94a3b8; max-width: 210px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.ks-race-btn {
  padding: 4px 9px; border-radius: 7px; border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.08); color: #e2e8f0; cursor: pointer;
  font-size: 12px; font-weight: 600; line-height: 1.2;
}
.ks-race-btn:hover { background: rgba(255, 255, 255, 0.18); }
.ks-race-btn.active { background: #38e29d; border-color: #38e29d; color: #052214; font-weight: 800; }
.ks-race-btn.exit {
  background: rgba(239, 68, 68, 0.26); border-color: rgba(248, 113, 113, 0.55);
  color: #fecaca; font-weight: 700;
}
.ks-race-btn.exit:hover { background: rgba(239, 68, 68, 0.42); color: #fff; }
.ks-race-btn.subtle { color: #94a3b8; font-weight: 500; padding: 4px 7px; }
#ks-dock-reveal {
  position: fixed; right: 12px; bottom: 12px; z-index: 99994; display: none;
  padding: 5px 10px; border-radius: 999px;
  background: rgba(9, 13, 22, 0.72); border: 1px solid rgba(56, 226, 157, 0.42);
  color: #6ee7b7; font-size: 11.5px; font-weight: 700; cursor: pointer;
  font-family: "Microsoft YaHei", sans-serif;
}
#ks-dock-reveal.visible { display: inline-flex; align-items: center; }
`;

let shellEl: HTMLElement | undefined;
let raceDockEl: HTMLElement | undefined;
let dockRevealBtn: HTMLButtonElement | undefined;
let dockTimeEl: HTMLElement | undefined;
let dockFillEl: HTMLElement | undefined;
let dockPhaseEl: HTMLElement | undefined;
let dockInfoEl: HTMLElement | undefined;
let dockPauseBtn: HTMLButtonElement | undefined;
let dockSpeedBtns: HTMLButtonElement[] = [];
let statusEl: HTMLElement | undefined;
let badgeEl: HTMLElement | undefined;
let matchEl: HTMLElement | undefined;
let playBtnEl: HTMLButtonElement | undefined;
let listEl: HTMLElement | undefined;
let listCountEl: HTMLElement | undefined;
let charCountEl: HTMLElement | undefined;
let charSelectEl: HTMLSelectElement | undefined;
let charSearchEl: HTMLInputElement | undefined;
let driverNameInputEl: HTMLInputElement | undefined;
let speedBtns: HTMLButtonElement[] = [];
let bootPollTimer: number | undefined;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

function setStatus(message: string, tone: "info" | "ok" | "warn" | "err" = "info"): void {
  if (!statusEl) return;
  statusEl.textContent = message;
  statusEl.className = `ks-status${tone === "info" ? "" : " " + tone}`;
}

function syncCharacterSelect(): void {
  if (!charSelectEl || !charCountEl) return;
  const q = charSearchQuery.trim().toLowerCase();
  const filtered = q ? cachedCharacters.filter(c => c.searchKey.includes(q)) : cachedCharacters;
  charCountEl.textContent = catalogsLoaded
    ? (q ? `匹配 ${filtered.length} / ${cachedCharacters.length} 位` : `共 ${cachedCharacters.length} 位可选`)
    : "载入中…";

  charSelectEl.innerHTML = "";
  if (filtered.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = catalogsLoaded ? "无匹配角色" : "正在加载角色列表…";
    charSelectEl.appendChild(opt);
    return;
  }

  for (const c of filtered) {
    const opt = document.createElement("option");
    opt.value = `${c.itemId}|${c.path}`;
    opt.textContent = `${c.title} (#${c.itemId}${c.internalId ? ` · ${c.internalId}` : ""})`;
    if (selectedCharacter && selectedCharacter.itemId === c.itemId && selectedCharacter.path === c.path) {
      opt.selected = true;
    }
    charSelectEl.appendChild(opt);
  }
}

function mountStudioUi(): void {
  if (typeof document === "undefined" || shellEl) return;
  if (!document.body) {
    document.addEventListener("DOMContentLoaded", mountStudioUi, { once: true });
    return;
  }

  const style = document.createElement("style");
  style.textContent = STUDIO_CSS;
  document.head.appendChild(style);

  const shell = document.createElement("div");
  shell.id = "ks-headless-shell";
  shell.innerHTML = `
    <div class="ks-card">
      <div class="ks-head">
        <div class="ks-head-left">
          <span class="ks-title">KartAI 无头指法回放面板</span>
          <span class="ks-ver">v1.0.2</span>
          <span class="ks-badge" id="ks-badge">引擎启动中…</span>
        </div>
        <button class="ks-icon-btn" id="ks-refresh-btn" type="button">刷新本地列表</button>
      </div>

      <div class="ks-body">
        <div class="ks-status" id="ks-status">正在初始化 KartSim 3D 物理与渲染引擎，无需大厅，请稍候…</div>

        <div class="ks-drop" id="ks-drop">
          <div class="ks-drop-title">拖入指法 JSON 文件到此处（或窗口任意位置）立即播放</div>
          <div class="ks-drop-sub">
            支持按文件名自动匹配地图与车辆（如 <code>village_R01_1587.json</code>、<code>城镇高速公路_疾影迅.json</code>），未注明时自动读取 JSON 内置配置
          </div>
          <input type="file" id="ks-file-input" accept=".json,application/json" style="display:none" />
        </div>

        <div class="ks-grid-2">
          <div class="ks-box">
            <div class="ks-box-label">
              <span>角色与显示ID</span>
              <span id="ks-char-count">载入中…</span>
            </div>
            <div style="display:flex;align-items:center;gap:6px">
              <span style="font-size:12px;color:#94a3b8;white-space:nowrap">显示角色ID</span>
              <input class="ks-input" id="ks-driver-name" type="text" maxlength="20" placeholder="输入赛中显示的车手ID（如 KartAI）" />
            </div>
            <input class="ks-input" id="ks-char-search" type="text" placeholder="搜索外观角色（如：皮蛋 / 黑妞 / 宝宝 / 葱头）" />
            <select class="ks-select" id="ks-char-select"></select>
            <div class="ks-char-note">角色与显示ID仅影响画面外观与赛中昵称，不影响任何物理性能。</div>
          </div>

          <div class="ks-box">
            <div class="ks-box-label">
              <span>自动匹配预览（地图 / 车辆）</span>
              <span id="ks-match-tag">待载入</span>
            </div>
            <div id="ks-match-info">
              <div class="ks-match-name">尚未载入指法文件</div>
              <div class="ks-char-note" style="margin-top:4px">拖入任意 .fingering.json 或点击下方本地记录即可自动匹配并播放</div>
            </div>
            <button class="ks-play-btn" id="ks-play-btn" type="button" disabled>等待引擎就绪…</button>
          </div>
        </div>

        <div class="ks-opts">
          <label class="ks-opt">
            <input type="checkbox" id="ks-opt-autodrop" checked />
            <span>拖入 / 选定指法文件后直接播放</span>
          </label>
          <label class="ks-opt">
            <input type="checkbox" id="ks-opt-finish" checked />
            <span>完整播放完赛欢呼 / 环绕镜头 / 结算面板</span>
          </label>
          <label class="ks-opt">
            <input type="checkbox" id="ks-opt-newrec" checked />
            <span>触发 NEW RECORD 新纪录动画与时间</span>
          </label>
          <label class="ks-opt">
            <input type="checkbox" id="ks-opt-keys" checked />
            <span>显示实时按键指示器 (AIKeyOverlay)</span>
          </label>
          <label class="ks-opt">
            <input type="checkbox" id="ks-opt-rec" />
            <span>录制第一人称视频（完赛动画结束后自动下载）</span>
          </label>
          <div class="ks-speed-row">
            <span style="font-size:12px;color:#cbd5e1">回放倍速（过线自动切回 1× 播放完赛动画）</span>
            <div class="ks-speed-btns">
              <button type="button" class="ks-speed-btn" data-speed="0.5">0.5×</button>
              <button type="button" class="ks-speed-btn" data-speed="1">1×</button>
              <button type="button" class="ks-speed-btn" data-speed="2">2×</button>
              <button type="button" class="ks-speed-btn" data-speed="4">4×</button>
              <button type="button" class="ks-speed-btn" data-speed="8">8×</button>
            </div>
          </div>
        </div>

        <div class="ks-box" style="gap:6px">
          <div class="ks-box-label">
            <span>本地指法记录（点击直接播放）</span>
            <span id="ks-list-count">读取中…</span>
          </div>
          <div class="ks-list" id="ks-list"></div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(shell);
  shellEl = shell;

  // Bottom in-race playback dock: progress bar + pause/resume + speed + exit replay
  const dock = document.createElement("div");
  dock.id = "ks-race-dock";
  dock.innerHTML = `
    <div class="ks-dock-progress-row">
      <span class="ks-dock-time" id="ks-dock-time">00:00.00 / 00:00.00</span>
      <div class="ks-progress-track" id="ks-progress-track" title="点击进度条前方可快进跳转至目标位置">
        <div class="ks-progress-fill" id="ks-progress-fill"></div>
      </div>
      <span class="ks-dock-phase" id="ks-dock-phase">准备中</span>
    </div>
    <div class="ks-dock-controls">
      <div class="ks-dock-left">
        <button type="button" class="ks-race-btn" id="ks-dock-pause">暂停</button>
        <span class="ks-dock-info" id="ks-dock-info">3D 回放</span>
      </div>
      <div class="ks-dock-right">
        <span style="color:#94a3b8;font-size:11.5px">倍速</span>
        <button type="button" class="ks-race-btn" data-rspeed="0.5">0.5×</button>
        <button type="button" class="ks-race-btn" data-rspeed="1">1×</button>
        <button type="button" class="ks-race-btn" data-rspeed="2">2×</button>
        <button type="button" class="ks-race-btn" data-rspeed="4">4×</button>
        <button type="button" class="ks-race-btn" data-rspeed="8">8×</button>
        <button type="button" class="ks-race-btn subtle" id="ks-dock-hide" title="隐藏控制栏 (F9)">隐藏</button>
        <button type="button" class="ks-race-btn exit" id="ks-race-return">退出回放</button>
      </div>
    </div>
  `;
  document.body.appendChild(dock);
  raceDockEl = dock;
  dockTimeEl = dock.querySelector("#ks-dock-time") as HTMLElement;
  dockFillEl = dock.querySelector("#ks-progress-fill") as HTMLElement;
  dockPhaseEl = dock.querySelector("#ks-dock-phase") as HTMLElement;
  dockInfoEl = dock.querySelector("#ks-dock-info") as HTMLElement;
  dockPauseBtn = dock.querySelector("#ks-dock-pause") as HTMLButtonElement;
  dockSpeedBtns = Array.from(dock.querySelectorAll("[data-rspeed]")) as HTMLButtonElement[];

  const reveal = document.createElement("button");
  reveal.id = "ks-dock-reveal";
  reveal.type = "button";
  reveal.textContent = "显示回放栏 (F9)";
  reveal.onclick = () => {
    raceBarVisible = true;
    syncUi();
  };
  document.body.appendChild(reveal);
  dockRevealBtn = reveal;

  dockPauseBtn.onclick = () => {
    if (!activeClock || diag.phase !== "racing") return;
    activeClock.userPaused = !activeClock.userPaused;
    if (activeClock.userPaused) {
      void activeAudioCtx?.suspend?.();
    } else {
      void activeAudioCtx?.resume?.();
    }
    syncDockControls();
  };

  const trackBar = dock.querySelector("#ks-progress-track") as HTMLElement;
  trackBar.onclick = (ev: MouseEvent) => {
    if (!activeAiRequest || !activeClock || diag.phase !== "racing") return;
    const rect = trackBar.getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = Math.max(0, Math.min(0.995, (ev.clientX - rect.left) / rect.width));
    const totalTicks = activeAiRequest.input.ticks.length;
    const targetTick = Math.floor(frac * totalTicks);
    if (targetTick > activeAiRequest.cursor + 25) {
      activeClock.userPaused = false;
      void activeAudioCtx?.resume?.();
      seekTargetCursor = targetTick;
      activeClock.speedMultiplier = 16;
      updateDockProgress(true);
    } else if (targetTick < activeAiRequest.cursor) {
      if (dockPhaseEl) {
        dockPhaseEl.textContent = "仅支持向前快进";
        setTimeout(() => updateDockProgress(true), 1200);
      }
    }
  };

  for (const btn of dockSpeedBtns) {
    btn.onclick = () => {
      const sp = Number(btn.dataset.rspeed || "1");
      diag.setSpeed(sp);
    };
  }
  (dock.querySelector("#ks-dock-hide") as HTMLButtonElement).onclick = () => {
    raceBarVisible = false;
    syncUi();
  };
  (dock.querySelector("#ks-race-return") as HTMLButtonElement).onclick = () => {
    if (activeClock?.userPaused) {
      activeClock.userPaused = false;
      void activeAudioCtx?.resume?.();
    }
    diag.returnNow();
  };

  statusEl = shell.querySelector("#ks-status") as HTMLElement;
  badgeEl = shell.querySelector("#ks-badge") as HTMLElement;
  matchEl = shell.querySelector("#ks-match-info") as HTMLElement;
  playBtnEl = shell.querySelector("#ks-play-btn") as HTMLButtonElement;
  listEl = shell.querySelector("#ks-list") as HTMLElement;
  listCountEl = shell.querySelector("#ks-list-count") as HTMLElement;
  charCountEl = shell.querySelector("#ks-char-count") as HTMLElement;
  charSelectEl = shell.querySelector("#ks-char-select") as HTMLSelectElement;
  charSearchEl = shell.querySelector("#ks-char-search") as HTMLInputElement;
  driverNameInputEl = shell.querySelector("#ks-driver-name") as HTMLInputElement;
  driverNameInputEl.value = displayDriverName;
  driverNameInputEl.oninput = () => {
    const cleaned = (driverNameInputEl?.value ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").slice(0, 20);
    displayDriverName = cleaned.trim() || DEFAULT_DRIVER_NAME;
    try {
      localStorage.setItem(DRIVER_NAME_STORAGE_KEY, displayDriverName);
    } catch {
      // ignore
    }
  };

  (shell.querySelector("#ks-refresh-btn") as HTMLButtonElement).onclick = () => {
    void refreshLocalList();
  };

  charSearchEl.oninput = () => {
    charSearchQuery = charSearchEl?.value ?? "";
    syncCharacterSelect();
  };
  charSelectEl.onchange = () => {
    const val = charSelectEl?.value ?? "";
    const [idStr, ...pathParts] = val.split("|");
    const id = Number(idStr);
    const p = pathParts.join("|");
    const found = cachedCharacters.find(c => c.itemId === id && c.path === p)
      ?? cachedCharacters.find(c => c.itemId === id);
    if (found) setSelectedCharacter(found);
  };

  const dropEl = shell.querySelector("#ks-drop") as HTMLElement;
  const fileInput = shell.querySelector("#ks-file-input") as HTMLInputElement;
  dropEl.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    if (file) void handleDroppedOrPickedFile(file);
    fileInput.value = "";
  };

  // Full-window drag & drop -> instant auto-play!
  let dragDepth = 0;
  window.addEventListener("dragenter", (ev) => {
    ev.preventDefault();
    dragDepth++;
    shellEl?.classList.add("window-drag");
    dropEl.classList.add("drag");
  });
  window.addEventListener("dragover", (ev) => {
    ev.preventDefault();
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      shellEl?.classList.remove("window-drag");
      dropEl.classList.remove("drag");
    }
  });
  window.addEventListener("drop", (ev) => {
    ev.preventDefault();
    dragDepth = 0;
    shellEl?.classList.remove("window-drag");
    dropEl.classList.remove("drag");
    const file = ev.dataTransfer?.files?.[0];
    if (file) void handleDroppedOrPickedFile(file);
  });

  const bindCheck = (
    id: string,
    key: "autoPlayOnDrop" | "playFinishAnimation" | "showNewRecord" | "showKeyOverlay" | "recordVideo",
  ) => {
    const el = shell.querySelector(id) as HTMLInputElement;
    el.checked = opts[key];
    el.onchange = () => {
      opts[key] = el.checked;
      if (key === "recordVideo" && el.checked) {
        opts.speedMultiplier = 1;
        syncUi();
      }
    };
  };
  bindCheck("#ks-opt-autodrop", "autoPlayOnDrop");
  bindCheck("#ks-opt-finish", "playFinishAnimation");
  bindCheck("#ks-opt-newrec", "showNewRecord");
  bindCheck("#ks-opt-keys", "showKeyOverlay");
  bindCheck("#ks-opt-rec", "recordVideo");

  speedBtns = Array.from(shell.querySelectorAll(".ks-speed-btn")) as HTMLButtonElement[];
  for (const btn of speedBtns) {
    btn.onclick = () => {
      const sp = Number(btn.dataset.speed || "1");
      opts.speedMultiplier = sp;
      if (sp !== 1 && opts.recordVideo) {
        opts.recordVideo = false;
        (shell.querySelector("#ks-opt-rec") as HTMLInputElement).checked = false;
      }
      if (activeClock && diag.phase === "racing") {
        activeClock.speedMultiplier = sp;
      }
      syncUi();
    };
  }

  playBtnEl.onclick = () => { void launchLoadedFingering(); };

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "F9" && isRacing) {
      ev.preventDefault();
      raceBarVisible = !raceBarVisible;
      syncUi();
    }
  });

  // Mirror KartSim's native startup loading progress into our headless panel while booting
  bootPollTimer = window.setInterval(() => {
    if (diag.ready) {
      if (bootPollTimer !== undefined) {
        clearInterval(bootPollTimer);
        bootPollTimer = undefined;
      }
      return;
    }
    const pct = document.querySelector(".ks-loading-percent")?.textContent?.trim();
    const dl = document.querySelector(".ks-download-title")?.textContent?.trim();
    if (pct && pct !== "0%") {
      setStatus(`正在初始化 KartSim 引擎（${pct}）${dl ? ` · ${dl}` : ""}…`);
    }
  }, 300);

  syncCharacterSelect();
  syncUi();
  void refreshLocalList();
}

function syncDockControls(): void {
  for (const btn of dockSpeedBtns) {
    const sp = Number(btn.dataset.rspeed || "1");
    btn.classList.toggle("active", sp === opts.speedMultiplier && seekTargetCursor === null);
  }
  if (dockPauseBtn) {
    const canPause = diag.phase === "racing";
    dockPauseBtn.disabled = !canPause;
    dockPauseBtn.textContent = activeClock?.userPaused ? "继续" : "暂停";
    dockPauseBtn.classList.toggle("active", Boolean(activeClock?.userPaused));
  }
}

function updateDockProgress(force = false): void {
  if (!isRacing || !activeAiRequest) return;
  const nowPerf = performance.now();
  if (!force && nowPerf - lastBarPaintMs < 50) return;
  lastBarPaintMs = nowPerf;

  const totalTicks = Math.max(1, activeAiRequest.input.ticks.length);
  const tickMs = activeAiRequest.input.tickMs;
  const curTicks = Math.min(totalTicks, activeAiRequest.cursor);

  // Stop fast-seek once cursor reaches target
  if (seekTargetCursor !== null && (curTicks >= seekTargetCursor || diag.phase !== "racing")) {
    seekTargetCursor = null;
    if (activeClock) {
      activeClock.speedMultiplier = diag.phase === "racing" ? opts.speedMultiplier : 1;
    }
    syncDockControls();
  }

  const totalMs = activeAiRequest.input.claimedRaceMs ?? activeAiRequest.input.durationMs;
  const curMs = diag.phase === "finish-celebration" || diag.phase === "result-new-record"
    ? (diag.finishCrossedElapsedMs ?? totalMs)
    : Math.min(totalMs, curTicks * tickMs);
  const pct = diag.phase === "finish-celebration" || diag.phase === "result-new-record"
    ? 100
    : Math.max(0, Math.min(100, (curTicks / totalTicks) * 100));

  if (dockTimeEl) {
    dockTimeEl.textContent = `${formatRaceMs(curMs)} / ${formatRaceMs(totalMs)}`;
  }
  if (dockFillEl) {
    dockFillEl.style.width = `${pct.toFixed(2)}%`;
    dockFillEl.classList.toggle("seeking", seekTargetCursor !== null);
  }
  if (dockPhaseEl) {
    const seeking = seekTargetCursor !== null;
    dockPhaseEl.classList.toggle("seeking", seeking);
    if (seeking) {
      dockPhaseEl.textContent = `快进至 ${formatRaceMs(seekTargetCursor! * tickMs)}`;
    } else if (activeClock?.userPaused) {
      dockPhaseEl.textContent = "已暂停";
    } else if (diag.phase === "finish-celebration") {
      dockPhaseEl.textContent = "冲线欢呼";
    } else if (diag.phase === "result-new-record") {
      dockPhaseEl.textContent = "NEW RECORD";
    } else if (curTicks === 0) {
      dockPhaseEl.textContent = "起步倒计时";
    } else {
      dockPhaseEl.textContent = `回放中 ${opts.speedMultiplier}×`;
    }
  }
}

function syncUi(): void {
  if (shellEl) {
    shellEl.classList.toggle("hidden-for-race", isRacing);
  }
  if (raceDockEl) {
    raceDockEl.classList.toggle("visible", isRacing && raceBarVisible);
  }
  if (dockRevealBtn) {
    dockRevealBtn.classList.toggle("visible", isRacing && !raceBarVisible);
  }
  if (dockInfoEl && loadedFingering?.match) {
    const riderName = selectedCharacter?.title ?? "";
    dockInfoEl.textContent = `${displayDriverName} · ${loadedFingering.match.track.titleZh} · ${loadedFingering.match.kart.title}${riderName ? ` (${riderName})` : ""}`;
  }
  syncDockControls();
  if (isRacing) updateDockProgress(true);

  if (badgeEl) {
    if (diag.phase === "finish-celebration") badgeEl.textContent = "完赛欢呼中";
    else if (diag.phase === "result-new-record") badgeEl.textContent = "NEW RECORD";
    else if (isRacing) badgeEl.textContent = `3D 回放中 ${opts.speedMultiplier}×`;
    else if (activeController && catalogsLoaded) badgeEl.textContent = "无头模式已就绪";
    else badgeEl.textContent = "初始化中…";
  }

  for (const btn of speedBtns) {
    const sp = Number(btn.dataset.speed || "1");
    btn.classList.toggle("active", sp === opts.speedMultiplier);
  }

  const matchTagEl = shellEl?.querySelector("#ks-match-tag");
  if (matchEl) {
    if (loadedFingering?.match) {
      const m = loadedFingering.match;
      const inp = loadedFingering.input;
      const trackBadge = m.trackSource === "filename"
        ? `<span class="ks-pill fn">文件名匹配</span>`
        : `<span class="ks-pill js">JSON 配置</span>`;
      const kartBadge = m.kartSource === "filename"
        ? `<span class="ks-pill fn">文件名匹配</span>`
        : `<span class="ks-pill js">JSON 配置</span>`;
      const timeStr = inp.claimedRaceMs ? `预期成绩 ${formatRaceMs(inp.claimedRaceMs)}` : `时长 ${formatRaceMs(inp.durationMs)}`;
      if (matchTagEl) matchTagEl.textContent = `${inp.tickMs}ms · ${inp.laps}圈`;
      matchEl.innerHTML = `
        <div class="ks-match-name">${escapeHtml(loadedFingering.label)}</div>
        <div class="ks-match-row">地图：<b>${escapeHtml(m.track.titleZh)}</b> (${escapeHtml(m.track.id)}) ${trackBadge}</div>
        <div class="ks-match-row">车辆：<b>${escapeHtml(m.kart.title)}</b> (#${m.kart.itemId}) ${kartBadge}</div>
        <div class="ks-char-note">${timeStr} · ${inp.dualBoostAuto ? "自动双喷" : "手动双喷"} · ${inp.ticks.length.toLocaleString()} 帧</div>
      `;
    } else if (pendingAutoPlay) {
      if (matchTagEl) matchTagEl.textContent = "排队待播";
      matchEl.innerHTML = `
        <div class="ks-match-name">${escapeHtml(pendingAutoPlay.label)}</div>
        <div class="ks-char-note">引擎就绪后将自动匹配地图/车辆并立即播放…</div>
      `;
    } else {
      if (matchTagEl) matchTagEl.textContent = "待载入";
      matchEl.innerHTML = `
        <div class="ks-match-name">尚未载入指法文件</div>
        <div class="ks-char-note" style="margin-top:4px">拖入任意 .fingering.json 或点击下方本地记录即可自动匹配并播放</div>
      `;
    }
  }

  if (playBtnEl) {
    if (!activeController || !catalogsLoaded) {
      playBtnEl.disabled = true;
      playBtnEl.textContent = "等待 KartSim 引擎就绪…";
    } else if (isLaunching || isRacing) {
      playBtnEl.disabled = true;
      playBtnEl.textContent = isLaunching ? "正在载入赛道与车辆…" : "3D 回放进行中…";
    } else if (!loadedFingering) {
      playBtnEl.disabled = true;
      playBtnEl.textContent = "拖入指法文件即可直接播放";
    } else {
      playBtnEl.disabled = false;
      playBtnEl.textContent = opts.recordVideo ? "▶ 重新播放并录制视频" : "▶ 立即播放当前指法";
    }
  }

  renderLocalList();
}

function renderLocalList(): void {
  if (!listEl || !listCountEl) return;
  const recentCount = localItems.filter(x => x.group === "recent").length;
  listCountEl.textContent = `共 ${localItems.length} 份（近期 ${recentCount}/${maxRecentCount}）`;

  if (localItems.length === 0) {
    listEl.innerHTML = `<div class="ks-empty">暂无本地训练指法，请直接拖入任意 .fingering.json 文件</div>`;
    return;
  }

  listEl.innerHTML = "";
  for (const item of localItems) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ks-item" + (loadedFingering?.sourceId === item.id ? " active" : "");
    const tagLabel = item.group === "best" ? "最佳" : item.group === "recent" ? "近期" : "示例";
    const metaParts: string[] = [];
    if (item.raceMs) metaParts.push(formatRaceMs(item.raceMs));
    if (item.trackId) metaParts.push(trackDisplayTitle(item.trackId, item.trackId, "zh-CN"));
    if (item.kartId) metaParts.push(`#${item.kartId}`);
    if (item.tickMs) metaParts.push(`${item.tickMs}ms`);
    metaParts.push(`${item.sizeKb}KB`);
    btn.innerHTML = `
      <div class="ks-item-main">
        <div class="ks-item-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
        <div class="ks-item-sub">${escapeHtml(metaParts.join(" · "))}</div>
      </div>
      <span class="ks-tag ${item.group}">${tagLabel}</span>
    `;
    btn.onclick = () => { void loadFromServerId(item.id, opts.autoPlayOnDrop); };
    listEl.appendChild(btn);
  }
}

// ---------------------------------------------------------------------------
// 7. Loading & Auto-Playing Fingering JSON
// ---------------------------------------------------------------------------
async function refreshLocalList(): Promise<void> {
  try {
    const resp = await fetch("/api/local-fingerings", { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = (await resp.json()) as LocalFingeringListResponse;
    localItems = Array.isArray(data.items) ? data.items : [];
    maxRecentCount = typeof data.maxRecent === "number" ? data.maxRecent : 20;
    renderLocalList();
  } catch (error) {
    if (listCountEl) listCountEl.textContent = "离线";
    setStatus(`读取本地指法列表失败：${error instanceof Error ? error.message : String(error)}`, "warn");
  }
}

async function handleDroppedOrPickedFile(file: File): Promise<void> {
  setStatus(`已接收文件 ${file.name}，正在解析并匹配地图与车辆…`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  await handleIncomingFingering(bytes, file.name, undefined, opts.autoPlayOnDrop);
}

async function loadFromServerId(id: string, autoPlay: boolean): Promise<void> {
  setStatus(`正在读取 ${id}…`);
  const resp = await fetch(`/api/local-fingerings/${id.split("/").map(encodeURIComponent).join("/")}`, { cache: "no-store" });
  if (!resp.ok) {
    const msg = `无法读取指法 ${id}（HTTP ${resp.status}）`;
    diag.lastError = msg;
    setStatus(msg, "err");
    throw new Error(msg);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const label = id.split("/").pop() || id;
  await handleIncomingFingering(bytes, label, id, autoPlay);
}

async function handleIncomingFingering(
  bytes: Uint8Array,
  label: string,
  sourceId: string | undefined,
  autoPlay: boolean,
): Promise<void> {
  // If engine is still booting or currently playing another run, queue for immediate play on Ready
  if (!activeController || !catalogsLoaded) {
    pendingAutoPlay = { bytes, label, sourceId };
    setStatus(`已载入 ${label}，等待引擎初始化完成后自动匹配并播放…`, "ok");
    syncUi();
    return;
  }
  if (isRacing || isLaunching) {
    pendingAutoPlay = { bytes, label, sourceId };
    setStatus(`正在切换至新指法：${label}…`, "ok");
    diag.returnNow();
    return;
  }

  try {
    const { input, match } = parseAndMatchFingering(bytes, label);
    loadedFingering = { label, sourceId, rawBytes: bytes, input, match };
    diag.loadedLabel = label;
    diag.matchedTrack = { id: match.track.id, titleZh: match.track.titleZh, source: match.trackSource };
    diag.matchedKart = { itemId: match.kart.itemId, title: match.kart.title, internalId: match.kart.internalId, source: match.kartSource };
    diag.lastError = null;
    setStatus(
      `已匹配：${match.track.titleZh} (${match.track.id}) + ${match.kart.title} (#${match.kart.itemId})`,
      "ok",
    );
    syncUi();

    if (autoPlay) {
      await launchLoadedFingering();
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    diag.lastError = msg;
    setStatus(`指法载入失败：${msg}`, "err");
    syncUi();
  }
}

// ---------------------------------------------------------------------------
// 8. Launch 3D Race With Chosen Character + Matched Track/Kart + Full Finish Anim
// ---------------------------------------------------------------------------
async function launchLoadedFingering(): Promise<void> {
  if (!activeController || !catalogsLoaded || !loadedFingering?.match || isLaunching || isRacing) return;
  const controller = activeController;
  const host = controller.host;
  const previous = host.getSelection();
  const previousOptions = host.getReadyOptions();
  if (!previous || controller.disposed) {
    setStatus("引擎会话尚未就绪，请稍后再试。", "warn");
    return;
  }

  const { input, label, match } = loadedFingering;
  const rider = selectedCharacter ?? cachedCharacters[0];
  if (!rider) {
    setStatus("未找到可用的回放角色。", "err");
    return;
  }

  isLaunching = true;
  diag.phase = "loading";
  diag.finishCrossedElapsedMs = null;
  diag.showResultEvent = null;
  diag.lastResult = null;
  diag.lastError = null;
  setStatus(`正在载入 3D 场景：${match.track.titleZh} · ${match.kart.title} · 角色 ${rider.title}…`);
  syncUi();

  let keysOverlay: AIKeyOverlay | undefined;
  let recorder: ActiveRecorder | undefined;
  try {

    const clock = new StudioViewClock(() => {
      keysOverlay?.update();
      updateDockProgress(false);
    });
    clock.speedMultiplier = opts.recordVideo ? 1 : opts.speedMultiplier;
    activeClock = clock;
    activeAudioCtx = host.getAudioContext?.() as StudioAudioContext | undefined;
    seekTargetCursor = null;

    const ai: StudioAIRaceRequest = {
      id: Date.now(),
      input,
      cursor: 0,
      clock,
      driverName: displayDriverName,
      exitRequested: false,
      playFinishAnimation: opts.playFinishAnimation,
      showNewRecord: opts.showNewRecord,
      previousBestMs: opts.showNewRecord ? null : 1,
      onFinishCrossed(elapsedMs) {
        seekTargetCursor = null;
        diag.finishCrossedElapsedMs = elapsedMs;
        diag.phase = "finish-celebration";
        keysOverlay?.dispose();
        keysOverlay = undefined;
        setStatus(`已冲过终点（${formatRaceMs(elapsedMs)}）！正在播放完赛欢呼与环绕镜头…`, "ok");
        syncUi();
      },
      onShowResult(action, counts) {
        diag.phase = "result-new-record";
        diag.showResultEvent = {
          elapsedMs: action.elapsedMs,
          bestMs: action.bestMs,
          isNewRecord: action.isNewRecord,
          counts,
        };
        const nr = action.bestMs === action.elapsedMs && opts.showNewRecord ? " · NEW RECORD!" : "";
        setStatus(`完赛结算 ${formatRaceMs(action.elapsedMs)}${nr}`, "ok");
        syncUi();
      },
      restore() {
        keysOverlay?.dispose();
        keysOverlay = undefined;
        if (recorder) {
          const stem = `kartsim_${match.track.id}_${match.kart.itemId}_${formatRaceMs(diag.finishCrossedElapsedMs ?? ai.result?.elapsedMs).replace(/[:.]/g, "-")}`;
          recorder.stopAndDownload(stem);
          recorder = undefined;
        }
        if (activeClock?.userPaused) {
          activeClock.userPaused = false;
          void activeAudioCtx?.resume?.();
        }
        host.setSelection(previous);
        host.setReadyOptions(previousOptions);
        ai.removeVisibilityListener?.();
        activeClock = undefined;
        activeAiRequest = undefined;
        seekTargetCursor = null;
        isRacing = false;
        diag.running = false;
        diag.phase = "returned";
      },
      onReturn() {
        if (isRacing || isLaunching) return;
        diag.phase = "ready";
        if (ai.result?.status === "finished") {
          const animNote = opts.playFinishAnimation
            ? (opts.showNewRecord ? "（已完整播放完赛与 NEW RECORD 动画）" : "（已完整播放完赛动画）")
            : "";
          setStatus(`回放完成：${formatRaceMs(ai.result.elapsedMs)} · ${match.track.titleZh} / ${match.kart.title} / ${rider.title} ${animNote}`, "ok");
        } else if (ai.result?.status === "unfinished") {
          setStatus("指法已播放完毕（本次未冲过终点线）。", "warn");
        } else {
          setStatus("已返回无头回放面板，可继续拖入其他指法文件。");
        }
        syncUi();
        void refreshLocalList();
      },
      onResult(result) {
        diag.lastResult = { status: result.status, elapsedMs: result.elapsedMs, runMs: result.runMs };
      },
    };

    const raceSelection = {
      ...previous,
      story: undefined,
      ranked: undefined,
      aiRace: ai,
      mapPath: match.track.path,
      trackId: match.track.id,
      vehiclePath: match.kart.path,
      vehicleItemId: match.kart.itemId,
      vehicleSystemKey: match.kart.systemKey,
      characterItemId: rider.itemId,
      characterPath: rider.path,
    };
    const raceOptions = {
      ...previousOptions,
      speed: input.speed,
      settingSpeed: input.speed,
      version: "国服",
      booster: input.booster,
      showGhost: false,
    };

    activeAiRequest = ai;
    isLaunching = false;
    isRacing = true;
    raceBarVisible = true;
    diag.running = true;
    diag.phase = "racing";
    syncUi();

    await controller.startRaceFromReady(raceSelection as never, raceOptions as never);
    if (host.shell.current === "Ready") {
      throw new Error("3D 比赛未能成功启动，请检查所选赛道与车辆资源。");
    }

    activeAudioCtx = host.getAudioContext?.() as StudioAudioContext | undefined;
    if (opts.showKeyOverlay && !ai.result) {
      keysOverlay = AIKeyOverlay.open(host.root, ai, `${displayDriverName} · ${rider.title} · ${match.kart.title}`);
    }
    if (opts.recordVideo) {
      const recCanvas = (host.root.querySelector("canvas") ?? document.querySelector("canvas")) as HTMLCanvasElement | null;
      const backbuffer = applyRecordingBackbuffer(recCanvas, RECORD_TARGET_WIDTH, RECORD_TARGET_HEIGHT);
      recorder = startCanvasRecorder(host.root, activeAudioCtx, backbuffer);
    }
    syncUi();
  } catch (error) {
    if (recorder) {
      recorder.abort();
      recorder = undefined;
    }
    isLaunching = false;
    isRacing = false;
    activeAiRequest = undefined;
    seekTargetCursor = null;
    diag.running = false;
    diag.phase = "ready";
    const msg = error instanceof Error ? error.message : String(error);
    diag.lastError = msg;
    setStatus(`启动回放失败：${msg}`, "err");
    syncUi();
  }
}

// ---------------------------------------------------------------------------
// 9. Headless Ready Hook Entrypoint
// ---------------------------------------------------------------------------
export function onReplayStudioReady(controller: ReadyHomeController): void {
  activeController = controller;
  mountStudioUi();

  void (async () => {
    try {
      await ensureCatalogsLoaded(controller);
      diag.ready = true;
      if (!isRacing) diag.phase = "ready";
      syncCharacterSelect();
      if (!isRacing && !diag.lastResult) {
        setStatus(
          `无头回放引擎已就绪（共载入 ${cachedTracks.length} 张赛道、${cachedKarts.length} 台车辆、${cachedCharacters.length} 位角色）。直接拖入 .fingering.json 即可开始播放！`,
          "ok",
        );
      }
      syncUi();

      // Priority 1: queued file dropped while booting or switching mid-race
      if (pendingAutoPlay) {
        const queued = pendingAutoPlay;
        pendingAutoPlay = undefined;
        await handleIncomingFingering(queued.bytes, queued.label, queued.sourceId, true);
        return;
      }

      // Priority 2: URL ?replay=...&autostart=1 launch
      if (initialReplayParam && !autoStartConsumed) {
        autoStartConsumed = true;
        await loadFromServerId(initialReplayParam, initialAutostart);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      diag.lastError = msg;
      setStatus(`初始化目录失败：${msg}`, "err");
      syncUi();
    }
  })();
}

// Install Web Audio destination mirror before KartSim creates any AudioContext
installAudioTapHook();
// Mount immediately so the clean headless Replay Studio panel is visible from millisecond 0
mountStudioUi();
