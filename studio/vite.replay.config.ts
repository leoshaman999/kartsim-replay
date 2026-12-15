/**
 * Zero-pollution Vite build config for Headless Modified KartSim Replay Studio (v1.0.2).
 *
 * Keeps upstream `./KartSim/client/` 100% untouched on disk!
 * All modifications are applied strictly at bundle-time via verified single-match hooks
 * and compiled into `kart-ai-lab/dist-kartsim/`.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const modDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = path.resolve(modDir, "..");
const kartSimDir = path.resolve(process.env.KARTSIM_DIR || (existsSync(path.join(repoRoot, "KartSim")) ? path.join(repoRoot, "KartSim") : path.resolve(repoRoot, "..", "KartSim")));
const clientDir = path.join(kartSimDir, "client");
const mirrorDir = path.join(kartSimDir, "mirror");
const mirrorAssetsDir = path.join(mirrorDir, "assets");
const outDir = path.resolve(process.env.KARTSIM_REPLAY_OUT_DIR || path.join(repoRoot, "dist-kartsim"));

function aiRuntimeVersion(): string {
  const hash = createHash("sha256");
  for (const folder of ["app", "driving", "physics", "input", "world", "vehicle", "timeattack", "game/ghost", "resources", "generated"]) {
    const walk = (relative: string): void => {
      const dirPath = path.join(clientDir, "src", relative);
      if (!existsSync(dirPath)) return;
      for (const entry of readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const name = `${relative}/${entry.name}`;
        if (entry.isDirectory()) walk(name);
        else if (!/\.test\./.test(name) && /\.(ts|js|json|csv)$/.test(name)) hash.update(name).update(readFileSync(path.join(clientDir, "src", name)));
      }
    };
    walk(folder);
  }
  const manifestPath = path.join(mirrorDir, "__p3553", "resources");
  if (existsSync(manifestPath)) hash.update(readFileSync(manifestPath));
  return `p3553-ai1-${hash.digest("hex").slice(0, 16)}`;
}

const base = {
  define: { __AI_RUNTIME_VERSION__: JSON.stringify(aiRuntimeVersion()) },
  plugins: [],
  build: { target: "es2022", copyPublicDir: false },
};

const workerName = "VorbisDecodeWorker-IhDQFtip.js";
const workers = existsSync(mirrorAssetsDir)
  ? readdirSync(mirrorAssetsDir).filter(name => /^VorbisDecodeWorker-IhDQFtip(?:-[\w-]+)?\.js$/.test(name))
  : [];
const workerFile = workers.includes(workerName) ? workerName : workers.length === 1 ? workers[0] : null;
if (!workerFile) {
  throw new Error(`Modified KartSim build failed: missing ${workerName} under ${mirrorAssetsDir}`);
}

interface Hook {
  file: string;
  find: string;
  put: string;
  where: "before" | "top" | "replace";
}

const HOOKS: Hook[] = [
  // 1. Pre-seed offline token & mount Replay Studio early before app.js boots
  {
    file: "src/main.ts",
    find: "",
    put: 'import "@kartsim-mod/replay-studio";\n',
    where: "top",
  },

  // 2. Extend AI fingering parser to accept native 4ms ticks, 32MB files, dualBoostAuto & speedMultiplier
  {
    file: "src/timeattack/ai-input-file.ts",
    find: "export const AI_TICKS_MS: readonly number[] = [16, 8];",
    put: "export const AI_TICKS_MS: readonly number[] = [16, 8, 4];",
    where: "replace",
  },
  {
    file: "src/timeattack/ai-input-file.ts",
    find: "export const MAX_AI_FILE_BYTES = 8 * 1024 * 1024;",
    put: "export const MAX_AI_FILE_BYTES = 32 * 1024 * 1024;",
    where: "replace",
  },
  {
    file: "src/timeattack/ai-input-file.ts",
    find: "export interface AIInputRecording extends AIConfig { tickMs: number; ticks: DrivingInputEvent[][] }",
    put: "export interface AIInputRecording extends AIConfig { tickMs: number; ticks: DrivingInputEvent[][]; dualBoostAuto?: boolean; claimedRaceMs?: number; }",
    where: "replace",
  },
  {
    file: "src/timeattack/ai-input-file.ts",
    find: 'if (!bytes.length || bytes.length > MAX_AI_FILE_BYTES) throw new Error("指法 JSON 不能超过 8 MB。");',
    put: 'if (!bytes.length || bytes.length > MAX_AI_FILE_BYTES) throw new Error("指法 JSON 不能超过 32 MB。");',
    where: "replace",
  },
  {
    file: "src/timeattack/ai-input-file.ts",
    find: 'throw new Error("请选择 16 或 8 毫秒逐帧的 kart-ai-live-trajectory-v1 指法文件。");',
    put: 'throw new Error("请选择 16、8 或 4 毫秒逐帧的 kart-ai-live-trajectory-v1 指法文件。");',
    where: "replace",
  },
  {
    file: "src/timeattack/ai-input-file.ts",
    find: "  return { trackId, kartId, laps, speed, booster: source.personalNitro ? 0 : 1, startSlot,\n    durationMs: ticks.length * tickMs, tickMs, ticks };",
    put: [
      "  const dualBoostAuto = race.dualBoostAuto === true;",
      "  const summaryObj = file.summary && typeof file.summary === \"object\" && !Array.isArray(file.summary) ? (file.summary as Record<string, unknown>) : undefined;",
      "  const claimedRaceMs = typeof summaryObj?.raceMs === \"number\" ? summaryObj.raceMs : undefined;",
      "  return { trackId, kartId, laps, speed, booster: source.personalNitro ? 0 : 1, startSlot,",
      "    durationMs: ticks.length * tickMs, tickMs, ticks, dualBoostAuto, claimedRaceMs };",
    ].join("\n"),
    where: "replace",
  },
  {
    file: "src/timeattack/ai-input-file.ts",
    find: "  private budget = 0;",
    put: "  private budget = 0;\n  speedMultiplier = 1;",
    where: "replace",
  },
  {
    file: "src/timeattack/ai-input-file.ts",
    find: "    this.budget += Math.max(0, wall - this.wall); this.wall = wall;\n    // Bound each render's work, retaining the debt for later frames.\n    for (let i = 0; i < 32; i++) {",
    put: [
      "    const mult = Number.isFinite(this.speedMultiplier) && this.speedMultiplier > 0 ? this.speedMultiplier : 1;",
      "    this.budget += Math.max(0, wall - this.wall) * mult; this.wall = wall;",
      "    // Bound each render's work, retaining the debt for later frames.",
      "    const maxSteps = Math.max(32, Math.min(256, Math.ceil(32 * mult)));",
      "    for (let i = 0; i < maxSteps; i++) {",
    ].join("\n"),
    where: "replace",
  },

  // 3. Extend AIRaceRequest with full finish-animation, driverName & instant exit controls
  {
    file: "src/timeattack/ai-race.ts",
    find: "  onResult(result: AIRunResult, replay?: Uint8Array): void;",
    put: [
      "  onResult(result: AIRunResult, replay?: Uint8Array): void;",
      "  driverName?: string;",
      "  exitRequested?: boolean;",
      "  playFinishAnimation?: boolean;",
      "  showNewRecord?: boolean;",
      "  previousBestMs?: number | null;",
      "  onFinishCrossed?(elapsedMs: number): void;",
      "  onShowResult?(action: { elapsedMs: number; bestMs: number; isNewRecord: boolean }, counts: Record<string, unknown>): void;",
    ].join("\n"),
    where: "replace",
  },
  {
    file: "src/timeattack/ai-race.ts",
    find: 'if (!cancelled && !ai.replay) throw new Error("本次跑图没有生成完整的录像，请重新跑图。");',
    put: 'if (!cancelled && !ai.replay && !ai.playFinishAnimation) throw new Error("本次跑图没有生成完整的录像，请重新跑图。");',
    where: "replace",
  },

  // 4. Respect fingering's dualBoostAuto flag so 4ms trainer runs match 100% bit-exact physics
  {
    file: "src/app/race-configuration.ts",
    find: "  const dualBoostAuto = !aiRaceOf(host.session.selection) && host.gameOptions.dualBoostAuto;",
    put: "  const __aiCfg = aiRaceOf(host.session.selection);\n  const dualBoostAuto = __aiCfg ? (__aiCfg.input.dualBoostAuto === true) : host.gameOptions.dualBoostAuto;",
    where: "replace",
  },

  // 5. Apply custom Replay Studio displayed driver ID (localName) & New Record previousBestMs
  {
    file: "src/timeattack/race-publication.ts",
    find: "",
    put: 'import { aiRaceOf as __replayAiRaceOf } from "./ai-race";\n',
    where: "top",
  },
  {
    file: "src/timeattack/race-publication.ts",
    find: "  session.localName = host.getLocalNickname();",
    put: "  const __replayAiName = __replayAiRaceOf(selection)?.driverName?.trim();\n  session.localName = __replayAiName || host.getLocalNickname();",
    where: "replace",
  },
  {
    file: "src/timeattack/race-publication.ts",
    find: "  const previousRecord = host.library.record(\n    dependencies.recordKey(selection, host.getReadyOptions()),\n  )?.elapsedMs ?? null;",
    put: [
      "  const __replayAi = __replayAiRaceOf(selection);",
      "  const previousRecord = __replayAi?.playFinishAnimation",
      "    ? (__replayAi.showNewRecord === false ? 1 : (__replayAi.previousBestMs ?? null))",
      "    : (host.library.record(",
      "      dependencies.recordKey(selection, host.getReadyOptions()),",
      "    )?.elapsedMs ?? null);",
    ].join("\n"),
    where: "replace",
  },

  // 6. Do NOT cut off to Ready at phase === 3 when playFinishAnimation is enabled
  {
    file: "src/timeattack/driving-loop.ts",
    find: [
      "  if (host.session.lifecycle.phase >= dependencies.countdownPhase &&",
      "      host.session.lifecycle.phase <= dependencies.finishAcceptedPhase) {",
      "    host.ghostRecorder?.update(effectiveNowMs);",
      "  }",
      "  if (ai && !ai.result && (host.session.lifecycle.phase === 3 || ai.cursor >= ai.input.ticks.length)) {",
      "    if (host.session.lifecycle.phase === 2) host.handleTimeAttackActions(",
      "      host.session.lifecycle.forceFinish?.(rawNowMs, { failed: true }), rawNowMs);",
      "    captureAIResult(host as unknown as AIRaceResultHost);",
      "    void host.returnToReady?.();",
      "    return;",
      "  }",
    ].join("\n"),
    put: [
      "  if (!(ai && ai.result) && host.session.lifecycle.phase >= dependencies.countdownPhase &&",
      "      host.session.lifecycle.phase <= dependencies.finishAcceptedPhase) {",
      "    host.ghostRecorder?.update(effectiveNowMs);",
      "  }",
      "  if (ai && !ai.result && (host.session.lifecycle.phase === 3 || ai.cursor >= ai.input.ticks.length)) {",
      "    if (host.session.lifecycle.phase === 2) host.handleTimeAttackActions(",
      "      host.session.lifecycle.forceFinish?.(rawNowMs, { failed: true }), rawNowMs);",
      "    captureAIResult(host as unknown as AIRaceResultHost);",
      "    if (ai.playFinishAnimation) {",
      "      (ai.clock as { speedMultiplier?: number }).speedMultiplier = 1;",
      "      ai.onFinishCrossed?.(ai.result?.elapsedMs ?? 0);",
      "    } else {",
      "      void host.returnToReady?.();",
      "      return;",
      "    }",
      "  }",
    ].join("\n"),
    where: "replace",
  },

  // 7. Keep AIFrameClock advancing at 1x through phase 3 (3s surround celebration) and phase 4 (result + NEW RECORD)
  {
    file: "src/timeattack/stage-update.ts",
    find: [
      "  if (ai && !aiStep) {",
      "    ai.clock.advance(frame.nowMs, host.paused || host.shell.halted || ai.result !== undefined ||",
      '      (typeof document !== "undefined" && document.hidden), now => {',
      "        updateTimeAttackStage(stage, { nowMs: now }, dependencies, true);",
      "        return host.shell.started && !ai.result;",
      "      }, () => host.session.lifecycle.phase === 1 ? host.session.lifecycle.startAtMs : undefined);",
      "    return;",
      "  }",
    ].join("\n"),
    put: [
      "  if (ai && !aiStep) {",
      "    if (ai.exitRequested) {",
      "      ai.exitRequested = false;",
      "      void host.returnToReady?.();",
      "      return;",
      "    }",
      "    const keepPostFinish = ai.playFinishAnimation === true && host.session.lifecycle.phase >= 3;",
      "    if (keepPostFinish) (ai.clock as { speedMultiplier?: number }).speedMultiplier = 1;",
      "    ai.clock.advance(frame.nowMs, host.paused || host.shell.halted || (!keepPostFinish && ai.result !== undefined) ||",
      '      (typeof document !== "undefined" && document.hidden), now => {',
      "        updateTimeAttackStage(stage, { nowMs: now }, dependencies, true);",
      "        return host.shell.started && (ai.playFinishAnimation ? true : !ai.result);",
      "      }, () => host.session.lifecycle.phase === 1 ? host.session.lifecycle.startAtMs : undefined);",
      "    return;",
      "  }",
    ].join("\n"),
    where: "replace",
  },

  // 8. Render TimeAttack result scoreboard & NEW RECORD animation during AI fingering replay (without online settle)
  {
    file: "src/timeattack/action-dispatch.ts",
    find: "  if (aiRaceOf(host.session.selection)) return;",
    put: [
      "  const __replayAi = aiRaceOf(host.session.selection);",
      "  if (__replayAi && !__replayAi.playFinishAnimation) return;",
      "  if (__replayAi?.playFinishAnimation) {",
      "    const result = stage.ui?.result;",
      '    if (!result) throw new Error("TimeAttack result renderer 尚未建立。");',
      "    const counts = host.getPhysics().timeAttackResultCounts();",
      "    result.show({ elapsedMs: action.elapsedMs, bestMs: action.bestMs, ...counts });",
      "    if (action.bestMs === action.elapsedMs && __replayAi.showNewRecord !== false) {",
      "      stage.action2D.showNewRecord(host.session.lifecycle.effectiveTime(rawNowMs));",
      "    }",
      "    __replayAi.onShowResult?.(action, counts);",
      "    return;",
      "  }",
    ].join("\n"),
    where: "replace",
  },

  // 9. Give the result + NEW RECORD animation a full 6s display window (3s surround + 6s result = 9000ms)
  {
    file: "src/timeattack/lifecycle.ts",
    find: "if (this.returnedToReady || !isAfter(now, this.finishAtMs + 8000)) return [];",
    put: "if (this.returnedToReady || !isAfter(now, this.finishAtMs + 9000)) return [];",
    where: "replace",
  },

  // 10. Headless Ready Stage: bypass KartSim's lobby/taskbar/readyView/BGM & hand control straight to Replay Studio
  {
    file: "src/timeattack/ready-flow.ts",
    find: "",
    put: 'import { onReplayStudioReady } from "@kartsim-mod/replay-studio";\n',
    where: "top",
  },
  {
    file: "src/timeattack/ready-flow.ts",
    find: [
      "  if (host.shell.isReadyStageOpening) return;",
      "  const { selection, library, bgm } = controller.readyStageContext();",
      "  let readyShown = false;",
      "  preloadReadyHome(controller as unknown as ReadyHomeController);",
    ].join("\n"),
    put: [
      "  if (host.shell.isReadyStageOpening) return;",
      "  const { bgm } = controller.readyStageContext();",
      "  host.shell.beginReadyStage();",
      "  try {",
      "    controller.activeTrackSelect?.dispose();",
      "    controller.activeTrackSelect = undefined;",
      "    host.releaseRaceForReady();",
      "    const __bgm = bgm as { clearTransition?(): void; stop?(owner?: unknown): void; current?: unknown; retiring?: unknown };",
      "    __bgm.clearTransition?.();",
      "    __bgm.stop?.(__bgm.current);",
      "    __bgm.stop?.(__bgm.retiring);",
      "  } finally {",
      "    host.shell.endReadyStage();",
      "    onReplayStudioReady(controller as unknown as ReadyHomeController);",
      "  }",
      "  return;",
    ].join("\n"),
    where: "replace",
  },
];

function replayStudioHooks() {
  const done = new Set<Hook>();
  return {
    name: "kartsim-replay-studio-hooks",
    enforce: "pre" as const,
    transform(this: { error(msg: string): never }, code: string, id: string) {
      const normalized = id.split("?")[0]!.replace(/\\/g, "/");
      let out = code.replace(/\r\n/g, "\n");
      let changed = false;
      for (const hook of HOOKS) {
        if (!normalized.endsWith(`/client/${hook.file}`)) continue;
        if (hook.where === "top") {
          out = hook.put + out;
        } else {
          const at = out.indexOf(hook.find);
          if (at < 0 || out.indexOf(hook.find, at + 1) >= 0) {
            this.error(`Replay Studio hook failed: "${hook.find.slice(0, 80)}" not found exactly once in ${hook.file}`);
          }
          out = out.slice(0, at) + hook.put + out.slice(at + (hook.where === "replace" ? hook.find.length : 0));
        }
        changed = true;
        done.add(hook);
      }
      return changed ? { code: out, map: null } : null;
    },
    buildEnd(this: { error(msg: string): never }) {
      const missed = HOOKS.filter(h => !done.has(h)).map(h => h.file);
      if (missed.length) {
        this.error(`Replay Studio hooks missed files: ${[...new Set(missed)].join(", ")}`);
      }
    },
  };
}

const baseCfg = base as Record<string, any>;

export default {
  ...baseCfg,
  root: clientDir,
  publicDir: mirrorDir,
  resolve: {
    ...(baseCfg.resolve ?? {}),
    alias: {
      ...(baseCfg.resolve?.alias ?? {}),
      "@kartsim-mod": modDir,
      "@kartsim-client": path.join(clientDir, "src"),
      [`/assets/${workerName}`]: path.join(mirrorAssetsDir, workerFile),
    },
  },
  plugins: [...(baseCfg.plugins ?? []), replayStudioHooks()],
  build: {
    ...(baseCfg.build ?? {}),
    outDir,
    emptyOutDir: true,
    copyPublicDir: false,
    rollupOptions: {
      ...(baseCfg.build?.rollupOptions ?? {}),
      input: {
        main: path.join(clientDir, "index.html"),
      },
    },
  },
  server: {
    ...(baseCfg.server ?? {}),
    fs: {
      allow: [clientDir, mirrorDir, modDir],
    },
  },
};
