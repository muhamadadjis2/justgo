-- CreateTable
CREATE TABLE `pricing_settings` (
    `id` INTEGER NOT NULL DEFAULT 1,
    `distanceTiers` JSON NOT NULL,
    `platformFee` INTEGER NOT NULL,
    `goodsSurcharges` JSON NOT NULL,
    `cashMaxEstimate` INTEGER NOT NULL,
    `defaultKm` DOUBLE NOT NULL,
    `roadFactor` DOUBLE NOT NULL,
    `updatedBy` INTEGER NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
