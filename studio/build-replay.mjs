/**
 * Builds the zero-pollution Headless KartSim Replay Studio frontend into `./dist-kartsim/`.
 * Resolves KartSim from env `KARTSIM_DIR`, `./KartSim`, or `../KartSim`.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const studioDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = path.resolve(studioDir, "..");

function findKartSimDir() {
  const candidates = [
    process.env.KARTSIM_DIR,
    path.join(repoRoot, "KartSim"),
    path.resolve(repoRoot, "..", "KartSim"),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (existsSync(path.join(cand, "client", "vite.config.ts"))) {
      return path.resolve(cand);
    }
  }
  throw new Error(
    "Cannot find KartSim source directory. Clone https://github.com/kbl13350/KartSim into ./KartSim or set KARTSIM_DIR."
  );
}

const kartSimDir = findKartSimDir();
const clientDir = path.join(kartSimDir, "client");
const viteBin = path.join(clientDir, "node_modules", "vite", "bin", "vite.js");
const configPath = path.join(studioDir, "vite.replay.config.ts");

if (!existsSync(viteBin)) {
  console.error(`[build-replay] Missing Vite at ${viteBin}. Run 'npm install' inside ${clientDir} first.`);
  process.exit(1);
}

console.log(`[build-replay] Using KartSim at ${kartSimDir}`);
console.log(`[build-replay] Building Headless KartSim Replay Studio -> ${path.join(repoRoot, "dist-kartsim")} ...`);
const res = spawnSync(process.execPath, [viteBin, "build", "--config", configPath], {
  cwd: clientDir,
  stdio: "inherit",
  env: {
    ...process.env,
    KARTSIM_DIR: kartSimDir,
    KARTSIM_REPLAY_OUT_DIR: path.join(repoRoot, "dist-kartsim"),
    VITE_MULTIPLAYER_SAME_ORIGIN: "1",
  },
});

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}
console.log("[build-replay] Build succeeded!");
