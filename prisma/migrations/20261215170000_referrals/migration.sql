-- AlterTable
ALTER TABLE `wallet_ledger` MODIFY `entryType` ENUM('TOPUP', 'ORDER_PAYMENT', 'RUNNER_EARNING', 'PLATFORM_FEE', 'PAYOUT', 'PAYOUT_FEE', 'TRANSFER_IN', 'TRANSFER_OUT', 'REFUND', 'ADJUSTMENT', 'REFERRAL_BONUS') NOT NULL;

-- AlterTable
ALTER TABLE `users` ADD COLUMN `referralCode` VARCHAR(16) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `users_referralCode_key` ON `users`(`referralCode`);

-- CreateTable
CREATE TABLE `referrals` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `kind` ENUM('CUSTOMER', 'DRIVER') NOT NULL,
    `referrerId` INTEGER NOT NULL,
    `refereeId` INTEGER NOT NULL,
    `status` ENUM('PENDING', 'REWARDED', 'REJECTED') NOT NULL DEFAULT 'PENDING',
    `referrerBonus` INTEGER NOT NULL DEFAULT 0,
    `refereeBonus` INTEGER NOT NULL DEFAULT 0,
    `refereePhone` VARCHAR(32) NULL,
    `orderId` INTEGER NULL,
    `note` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `rewardedAt` DATETIME(3) NULL,

    UNIQUE INDEX `referrals_refereeId_key`(`refereeId`),
    INDEX `referrals_referrerId_status_rewardedAt_idx`(`referrerId`, `status`, `rewardedAt`),
    INDEX `referrals_refereePhone_idx`(`refereePhone`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `referral_settings` (
    `id` INTEGER NOT NULL DEFAULT 1,
    `customerEnabled` BOOLEAN NOT NULL,
    `customerReferrerBonus` INTEGER NOT NULL,
    `customerRefereeBonus` INTEGER NOT NULL,
    `customerMinGoods` INTEGER NOT NULL,
    `customerMonthlyCap` INTEGER NOT NULL,
    `customerLifetimeCap` INTEGER NOT NULL,
    `driverEnabled` BOOLEAN NOT NULL,
    `driverBonus` INTEGER NOT NULL,
    `driverRequiredOrders` INTEGER NOT NULL,
    `driverMonthlyCap` INTEGER NOT NULL,
    `driverLifetimeCap` INTEGER NOT NULL,
    `updatedBy` INTEGER NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `referrals` ADD CONSTRAINT `referrals_referrerId_fkey` FOREIGN KEY (`referrerId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `referrals` ADD CONSTRAINT `referrals_refereeId_fkey` FOREIGN KEY (`refereeId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
