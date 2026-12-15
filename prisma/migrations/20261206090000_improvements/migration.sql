-- Pendaftaran runner mandiri
ALTER TABLE `runners`
    ADD COLUMN `vehicle` ENUM('MOTOR', 'OTHER') NULL,
    ADD COLUMN `vehicleNote` VARCHAR(60) NULL,
    ADD COLUMN `telegramPhone` VARCHAR(32) NULL,
    ADD COLUMN `ktpFileRef` VARCHAR(255) NULL,
    ADD COLUMN `selfieFileRef` VARCHAR(255) NULL,
    ADD COLUMN `appliedAt` DATETIME(3) NULL,
    ADD COLUMN `rejectReason` VARCHAR(255) NULL;

-- Ledger: biaya transfer penarikan
ALTER TABLE `wallet_ledger` MODIFY `entryType` ENUM('TOPUP', 'ORDER_PAYMENT', 'RUNNER_EARNING', 'PLATFORM_FEE', 'PAYOUT', 'PAYOUT_FEE', 'TRANSFER_IN', 'TRANSFER_OUT', 'REFUND', 'ADJUSTMENT') NOT NULL;

-- Penarikan: bank, biaya transfer, jadwal proses (cutoff)
ALTER TABLE `runner_payouts`
    ADD COLUMN `bankName` VARCHAR(40) NULL,
    ADD COLUMN `fee` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `scheduledFor` DATE NULL;
DROP INDEX `runner_payouts_status_idx` ON `runner_payouts`;
CREATE INDEX `runner_payouts_status_scheduledFor_idx` ON `runner_payouts`(`status`, `scheduledFor`);
CREATE INDEX `runner_payouts_runnerUserId_status_idx` ON `runner_payouts`(`runnerUserId`, `status`);

-- Order: alamat/patokan warung + hold deposit runner (CASH)
ALTER TABLE `orders`
    ADD COLUMN `storeAddress` VARCHAR(255) NULL,
    ADD COLUMN `runnerHold` INTEGER NOT NULL DEFAULT 0;

-- Ulasan order
CREATE TABLE `order_ratings` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `orderId` INTEGER NOT NULL,
    `customerId` INTEGER NOT NULL,
    `runnerId` INTEGER NULL,
    `driverStars` TINYINT NOT NULL,
    `appStars` TINYINT NOT NULL,
    `feedback` VARCHAR(500) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `order_ratings_orderId_key`(`orderId`),
    INDEX `order_ratings_runnerId_idx`(`runnerId`),
    INDEX `order_ratings_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `order_ratings` ADD CONSTRAINT `order_ratings_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
