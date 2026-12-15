-- Satu akun per platform per user (penautan runner aman dari race condition)
CREATE UNIQUE INDEX `user_channels_userId_platform_key` ON `user_channels`(`userId`, `platform`);
