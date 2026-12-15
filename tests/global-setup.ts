import "dotenv/config";
import { execSync } from "node:child_process";

/** Terapkan migrasi ke database test (MySQL Docker di 127.0.0.1:3307). */
export default function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL belum diatur di .env");
  if (!/_test(\?|$)/.test(new URL(url).pathname + (new URL(url).search || ""))) throw new Error("TEST_DATABASE_URL harus menunjuk database *_test");
  execSync("npx prisma migrate deploy", { env: { ...process.env, DATABASE_URL: url }, stdio: "inherit" });
}
