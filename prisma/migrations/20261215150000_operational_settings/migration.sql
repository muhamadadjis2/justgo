-- CreateTable
CREATE TABLE `operational_settings` (
    `id` INTEGER NOT NULL DEFAULT 1,
    `payoutCutoffHour` INTEGER NOT NULL,
    `payoutFreeBank` VARCHAR(40) NOT NULL,
    `payoutTransferFee` INTEGER NOT NULL,
    `payoutMin` INTEGER NOT NULL,
    `updatedBy` INTEGER NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
