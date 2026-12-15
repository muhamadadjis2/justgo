// Salin ikon Lucide yang dipakai dashboard ke src/admin/icons.ts (lucide-static hanya devDependency).
// Jalankan ulang setelah menambah nama ikon: node scripts/gen-icons.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const NAMES = [
  "layout-dashboard", "shopping-bag", "navigation", "map-pin", "wallet", "user-plus", "banknote", "life-buoy", "file-clock",
  "log-out", "menu", "x", "circle-plus", "plus", "user-x", "circle-alert", "circle-check", "circle-check-big", "coins", "search",
  "download", "trash-2", "check", "chevron-right", "clock", "receipt", "message-circle", "route", "user", "users", "shield-check",
  "lock", "inbox", "map", "zap", "trending-up", "store", "triangle-alert", "phone", "send", "circle-x", "eye", "clipboard-list",
  "radar", "bike", "star", "id-card", "message-square-text", "upload", "refresh-cw",
  "chart-column", "landmark", "calculator", "piggy-bank",
];

const require = createRequire(import.meta.url);
const dir = path.join(path.dirname(require.resolve("lucide-static/package.json")), "icons");
const version = JSON.parse(readFileSync(path.join(dir, "..", "package.json"), "utf8")).version;

const entries = NAMES.map((n) => {
  const svg = readFileSync(path.join(dir, `${n}.svg`), "utf8");
  const inner = svg.slice(svg.indexOf(">", svg.indexOf("<svg")) + 1, svg.lastIndexOf("</svg>")).replace(/\s*\n\s*/g, "").replace(/\s+\/>/g, "/>");
  return `  "${n}": ${JSON.stringify(inner)},`;
});

writeFileSync(
  "src/admin/icons.ts",
  `// AUTO-GENERATED oleh scripts/gen-icons.mjs dari lucide-static v${version} (ISC). Jangan edit manual.\nexport const ICONS: Record<string, string> = {\n${entries.join("\n")}\n};\n`,
);
console.log(`icons.ts: ${NAMES.length} ikon`);
