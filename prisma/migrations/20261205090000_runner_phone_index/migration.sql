-- Pencarian runner berdasarkan nomor HP (penautan akun Telegram)
CREATE INDEX `users_role_phone_idx` ON `users`(`role`, `phone`);
