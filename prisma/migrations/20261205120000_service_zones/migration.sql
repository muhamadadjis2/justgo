-- AlterTable
ALTER TABLE `orders` ADD COLUMN `zoneId` INTEGER NULL;

-- AlterTable
ALTER TABLE `user_channels` ADD COLUMN `username` VARCHAR(64) NULL;

-- CreateTable
CREATE TABLE `service_zones` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(80) NOT NULL,
    `centerLat` DOUBLE NOT NULL,
    `centerLng` DOUBLE NOT NULL,
    `radiusKm` DOUBLE NOT NULL,
    `active` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `runner_zones` (
    `runnerUserId` INTEGER NOT NULL,
    `zoneId` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `runner_zones_zoneId_idx`(`zoneId`),
    PRIMARY KEY (`runnerUserId`, `zoneId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `runner_zones` ADD CONSTRAINT `runner_zones_runnerUserId_fkey` FOREIGN KEY (`runnerUserId`) REFERENCES `runners`(`userId`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `runner_zones` ADD CONSTRAINT `runner_zones_zoneId_fkey` FOREIGN KEY (`zoneId`) REFERENCES `service_zones`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `orders` ADD CONSTRAINT `orders_zoneId_fkey` FOREIGN KEY (`zoneId`) REFERENCES `service_zones`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
