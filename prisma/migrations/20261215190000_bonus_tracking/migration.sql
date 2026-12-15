-- AlterTable
ALTER TABLE `wallet_ledger` ADD COLUMN `bonusPart` INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE `wallets` ADD COLUMN `bonusBalance` INTEGER NOT NULL DEFAULT 0;
