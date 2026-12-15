// Windows: jalankan vitest dengan cwd berhuruf drive kapital ("C:\" bukan "c:\"),
// kalau tidak modul vitest ter-load dua kali dan semua suite gagal ("failed to find the runner").
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..").replace(/^[a-z]:/, (d) => d.toUpperCase());
const bin = path.join(root, "node_modules", "vitest", "vitest.mjs");
const r = spawnSync(process.execPath, [bin, "run", ...process.argv.slice(2)], { cwd: root, stdio: "inherit" });
process.exit(r.status ?? 1);
