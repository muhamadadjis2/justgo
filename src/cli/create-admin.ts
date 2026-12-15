/**
 * Buat / reset akun admin dashboard.
 *   docker compose run --rm api node dist/cli/create-admin.js <username>
 * Password acak kuat & secret TOTP dicetak SEKALI di terminal — simpan di password manager,
 * lalu masukkan secret ke Google Authenticator / Authy / 1Password.
 */
import { randomBytes } from "node:crypto";
import { prisma } from "../db.js";
import { encrypt, hashPassword, newTotpSecret } from "../lib/security.js";
import { audit } from "../core/audit.js";

async function main() {
  const username = process.argv[2];
  if (!username || !/^[a-z0-9_.-]{3,64}$/i.test(username)) {
    console.error("Pemakaian: create-admin <username>  (3–64 karakter: huruf, angka, _ . -)");
    process.exit(1);
  }
  const password = process.env.ADMIN_PASSWORD || randomBytes(18).toString("base64url");
  if (password.length < 14) {
    console.error("ADMIN_PASSWORD minimal 14 karakter.");
    process.exit(1);
  }
  const secret = newTotpSecret();
  const data = { passwordHash: await hashPassword(password), totpSecret: encrypt(secret), active: true };
  const admin = await prisma.adminUser.upsert({ where: { username }, create: { username, ...data }, update: data });
  await prisma.adminSession.deleteMany({ where: { adminId: admin.id } }); // reset = semua sesi lama dicabut
  await audit(prisma, { actorType: "SYSTEM", action: "admin.create_or_reset", entity: "admin", entityId: admin.id });

  const otpauth = `otpauth://totp/CampusJastip:${encodeURIComponent(username)}?secret=${secret}&issuer=CampusJastip&digits=6&period=30`;
  console.log("\n✅ Admin siap:", username);
  if (!process.env.ADMIN_PASSWORD) console.log("Password :", password);
  console.log("TOTP key :", secret);
  console.log("otpauth  :", otpauth);
  console.log("\nSimpan sekarang — data ini tidak ditampilkan lagi.\n");
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
