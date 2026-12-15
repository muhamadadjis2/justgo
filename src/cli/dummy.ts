/**
 * Data dummy simulasi (khusus development/demo, ditolak di production).
 *   npm run dummy:seed                 → simulasi 6 bulan terakhir, skenario moderat
 *   npm run dummy:seed -- 6 optimis    → jumlah bulan & skenario (pesimis | moderat | optimis)
 *   npm run dummy:clean                → hapus semua data dummy
 */
import { prisma } from "../db.js";
import { cleanDummy, seedDummy } from "../core/dummy.js";
import { SCENARIOS, type ScenarioKey } from "../core/projection.js";

async function main() {
  const [cmd, monthsArg, scenarioArg] = process.argv.slice(2);
  if (cmd === "clean") {
    const r = await cleanDummy();
    console.log(`Data dummy dihapus: ${r.users} user, ${r.orders} order.`);
    return;
  }
  if (cmd !== "seed") {
    console.error("Pemakaian: dummy seed [bulan=6] [pesimis|moderat|optimis]  |  dummy clean");
    process.exit(1);
  }
  const scenario = (scenarioArg ?? "moderat") as ScenarioKey;
  if (!(scenario in SCENARIOS)) throw new Error(`Skenario tidak dikenal: ${scenario}`);
  const t0 = Date.now();
  const r = await seedDummy({ months: Number(monthsArg ?? 6) || 6, scenario });
  const d = (x: Date) => x.toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta", day: "numeric", month: "short", year: "numeric" });
  console.log(
    `Data dummy (${SCENARIOS[scenario].label}) ${d(r.from)} – ${d(r.to)}: ${r.orders} order (${r.completed} selesai), ` +
      `${r.customers} customer, ${r.runners} driver, ${r.topups} top-up, ${r.payouts} penarikan, ${r.ledger} entri ledger. ` +
      `Rekonsiliasi OK. (${((Date.now() - t0) / 1000).toFixed(1)} dtk)`,
  );
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
