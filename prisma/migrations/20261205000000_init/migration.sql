-- CreateTable
CREATE TABLE `users` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `role` ENUM('CUSTOMER', 'RUNNER') NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `phone` VARCHAR(32) NULL,
    `status` ENUM('ACTIVE', 'SUSPENDED') NOT NULL DEFAULT 'ACTIVE',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `user_channels` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `userId` INTEGER NOT NULL,
    `platform` ENUM('TELEGRAM', 'WHATSAPP') NOT NULL,
    `platformUserId` VARCHAR(64) NOT NULL,
    `platformChatId` VARCHAR(64) NOT NULL,
    `verifiedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `user_channels_userId_idx`(`userId`),
    UNIQUE INDEX `user_channels_platform_platformUserId_key`(`platform`, `platformUserId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `conversation_states` (
    `platform` ENUM('TELEGRAM', 'WHATSAPP') NOT NULL,
    `platformUserId` VARCHAR(64) NOT NULL,
    `state` VARCHAR(64) NOT NULL,
    `data` JSON NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`platform`, `platformUserId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `runners` (
    `userId` INTEGER NOT NULL,
    `verification` ENUM('PENDING', 'VERIFIED', 'REJECTED') NOT NULL DEFAULT 'PENDING',
    `dutyStatus` ENUM('OFF_DUTY', 'ON_DUTY') NOT NULL DEFAULT 'OFF_DUTY',
    `activeOrderCount` INTEGER NOT NULL DEFAULT 0,
    `openOfferAttemptId` INTEGER NULL,
    `lastOfferedAt` DATETIME(3) NULL,
    `lastLat` DOUBLE NULL,
    `lastLng` DOUBLE NULL,
    `lastAccuracyM` DOUBLE NULL,
    `locationUpdatedAt` DATETIME(3) NULL,
    `termsAcceptedAt` DATETIME(3) NULL,
    `verifiedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `runners_verification_dutyStatus_activeOrderCount_idx`(`verification`, `dutyStatus`, `activeOrderCount`),
    PRIMARY KEY (`userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `wallets` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `userId` INTEGER NOT NULL,
    `type` ENUM('CUSTOMER_DEPOSIT', 'RUNNER_DEPOSIT', 'RUNNER_EARNINGS') NOT NULL,
    `balance` INTEGER NOT NULL DEFAULT 0,
    `reservedAmount` INTEGER NOT NULL DEFAULT 0,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `wallets_userId_type_key`(`userId`, `type`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `wallet_ledger` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `walletId` INTEGER NOT NULL,
    `direction` ENUM('CREDIT', 'DEBIT') NOT NULL,
    `amount` INTEGER NOT NULL,
    `balanceAfter` INTEGER NOT NULL,
    `entryType` ENUM('TOPUP', 'ORDER_PAYMENT', 'RUNNER_EARNING', 'PLATFORM_FEE', 'PAYOUT', 'TRANSFER_IN', 'TRANSFER_OUT', 'REFUND', 'ADJUSTMENT') NOT NULL,
    `referenceType` VARCHAR(32) NOT NULL,
    `referenceId` VARCHAR(64) NOT NULL,
    `note` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `wallet_ledger_referenceType_referenceId_idx`(`referenceType`, `referenceId`),
    UNIQUE INDEX `wallet_ledger_walletId_entryType_referenceType_referenceId_key`(`walletId`, `entryType`, `referenceType`, `referenceId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `payment_topups` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `userId` INTEGER NOT NULL,
    `walletType` ENUM('CUSTOMER_DEPOSIT', 'RUNNER_DEPOSIT', 'RUNNER_EARNINGS') NOT NULL,
    `nominal` INTEGER NOT NULL,
    `uniqueCode` INTEGER NOT NULL,
    `amount` INTEGER NOT NULL,
    `reference` VARCHAR(32) NOT NULL,
    `proofFileRef` VARCHAR(255) NULL,
    `status` ENUM('AWAITING_PROOF', 'PENDING_VERIFICATION', 'APPROVED', 'REJECTED', 'EXPIRED') NOT NULL DEFAULT 'AWAITING_PROOF',
    `verifiedBy` INTEGER NULL,
    `verifiedAt` DATETIME(3) NULL,
    `rejectReason` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `proofAt` DATETIME(3) NULL,

    UNIQUE INDEX `payment_topups_reference_key`(`reference`),
    INDEX `payment_topups_status_createdAt_idx`(`status`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `runner_payouts` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `runnerUserId` INTEGER NOT NULL,
    `amount` INTEGER NOT NULL,
    `bankInfo` VARCHAR(255) NOT NULL,
    `status` ENUM('REQUESTED', 'PAID', 'REJECTED') NOT NULL DEFAULT 'REQUESTED',
    `transferRef` VARCHAR(64) NULL,
    `processedBy` INTEGER NULL,
    `processedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `runner_payouts_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `orders` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(16) NOT NULL,
    `idempotencyKey` VARCHAR(64) NOT NULL,
    `customerId` INTEGER NOT NULL,
    `runnerId` INTEGER NULL,
    `paymentMethod` ENUM('CASH', 'CUSTOMER_DEPOSIT') NOT NULL,
    `itemDescription` VARCHAR(500) NOT NULL,
    `storeName` VARCHAR(120) NOT NULL,
    `storeLat` DOUBLE NULL,
    `storeLng` DOUBLE NULL,
    `dropoffLat` DOUBLE NOT NULL,
    `dropoffLng` DOUBLE NOT NULL,
    `dropoffNote` VARCHAR(255) NULL,
    `estimatedGoodsAmount` INTEGER NOT NULL,
    `actualGoodsAmount` INTEGER NULL,
    `runnerFee` INTEGER NOT NULL,
    `platformFee` INTEGER NOT NULL,
    `reservedAmount` INTEGER NOT NULL DEFAULT 0,
    `capturedAmount` INTEGER NOT NULL DEFAULT 0,
    `priceApproval` ENUM('NOT_REQUIRED', 'PENDING', 'APPROVED', 'REJECTED') NOT NULL DEFAULT 'NOT_REQUIRED',
    `status` ENUM('ORDER_PLACED', 'DISPATCHING', 'NO_RUNNER_AVAILABLE', 'RUNNER_TO_STORE', 'SHOPPING_DONE', 'ON_DELIVERY', 'COMPLETED', 'CANCELLED', 'DISPUTED', 'REFUND_PENDING', 'REFUNDED') NOT NULL DEFAULT 'ORDER_PLACED',
    `dispatchRound` INTEGER NOT NULL DEFAULT 1,
    `currentAttemptId` INTEGER NULL,
    `noRunnerSince` DATETIME(3) NULL,
    `completionRequestedAt` DATETIME(3) NULL,
    `needsReview` BOOLEAN NOT NULL DEFAULT false,
    `reviewNote` VARCHAR(255) NULL,
    `cancelReason` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `acceptedAt` DATETIME(3) NULL,
    `shoppingDoneAt` DATETIME(3) NULL,
    `deliveryStartedAt` DATETIME(3) NULL,
    `completedAt` DATETIME(3) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `orders_code_key`(`code`),
    UNIQUE INDEX `orders_idempotencyKey_key`(`idempotencyKey`),
    INDEX `orders_status_createdAt_idx`(`status`, `createdAt`),
    INDEX `orders_customerId_status_idx`(`customerId`, `status`),
    INDEX `orders_runnerId_status_idx`(`runnerId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `dispatch_attempts` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `orderId` INTEGER NOT NULL,
    `runnerId` INTEGER NOT NULL,
    `round` INTEGER NOT NULL,
    `status` ENUM('OFFERED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED') NOT NULL DEFAULT 'OFFERED',
    `offeredAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt` DATETIME(3) NOT NULL,
    `respondedAt` DATETIME(3) NULL,
    `messageRef` VARCHAR(64) NULL,

    INDEX `dispatch_attempts_status_expiresAt_idx`(`status`, `expiresAt`),
    INDEX `dispatch_attempts_orderId_round_idx`(`orderId`, `round`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `order_receipts` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `orderId` INTEGER NOT NULL,
    `fileRef` VARCHAR(255) NOT NULL,
    `amount` INTEGER NOT NULL,
    `uploadedBy` INTEGER NOT NULL,
    `lat` DOUBLE NULL,
    `lng` DOUBLE NULL,
    `flagged` BOOLEAN NOT NULL DEFAULT false,
    `flagReason` VARCHAR(255) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `order_receipts_orderId_idx`(`orderId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `order_tracking_sessions` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `orderId` INTEGER NOT NULL,
    `runnerUserId` INTEGER NOT NULL,
    `customerUserId` INTEGER NOT NULL,
    `status` ENUM('WAITING_LIVE', 'LIVE', 'STALE', 'CLOSED') NOT NULL DEFAULT 'WAITING_LIVE',
    `liveStartedAt` DATETIME(3) NULL,
    `liveUntil` DATETIME(3) NULL,
    `lastPingAt` DATETIME(3) NULL,
    `lastLat` DOUBLE NULL,
    `lastLng` DOUBLE NULL,
    `customerLiveMessageRef` VARCHAR(64) NULL,
    `customerLiveSentAt` DATETIME(3) NULL,
    `lastRelayAt` DATETIME(3) NULL,
    `reminderCount` INTEGER NOT NULL DEFAULT 0,
    `lastReminderAt` DATETIME(3) NULL,
    `adminAlertedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `closedAt` DATETIME(3) NULL,

    UNIQUE INDEX `order_tracking_sessions_orderId_key`(`orderId`),
    INDEX `order_tracking_sessions_status_idx`(`status`),
    INDEX `order_tracking_sessions_runnerUserId_status_idx`(`runnerUserId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `location_pings` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `sessionId` INTEGER NOT NULL,
    `lat` DOUBLE NOT NULL,
    `lng` DOUBLE NOT NULL,
    `accuracyM` DOUBLE NULL,
    `heading` INTEGER NULL,
    `recordedAt` DATETIME(3) NOT NULL,
    `flagged` BOOLEAN NOT NULL DEFAULT false,
    `flagReason` VARCHAR(64) NULL,

    INDEX `location_pings_sessionId_recordedAt_idx`(`sessionId`, `recordedAt`),
    INDEX `location_pings_recordedAt_idx`(`recordedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `relay_messages` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `orderId` INTEGER NOT NULL,
    `senderRole` ENUM('CUSTOMER', 'RUNNER') NOT NULL,
    `bodyFiltered` TEXT NULL,
    `mediaRef` VARCHAR(255) NULL,
    `blockedReason` VARCHAR(100) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `relay_messages_orderId_createdAt_idx`(`orderId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `tickets` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `kind` ENUM('REPORT', 'DISPUTE', 'CALL_ME', 'PRICE_REJECTED', 'OPS_ALERT') NOT NULL,
    `status` ENUM('OPEN', 'RESOLVED') NOT NULL DEFAULT 'OPEN',
    `orderId` INTEGER NULL,
    `userId` INTEGER NULL,
    `message` VARCHAR(1000) NOT NULL,
    `resolution` VARCHAR(1000) NULL,
    `resolvedBy` INTEGER NULL,
    `resolvedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `tickets_status_createdAt_idx`(`status`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `webhook_events` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `platform` ENUM('TELEGRAM', 'WHATSAPP') NOT NULL,
    `updateId` VARCHAR(64) NOT NULL,
    `payloadHash` CHAR(64) NOT NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `webhook_events_receivedAt_idx`(`receivedAt`),
    UNIQUE INDEX `webhook_events_platform_updateId_key`(`platform`, `updateId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `admin_users` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `username` VARCHAR(64) NOT NULL,
    `passwordHash` VARCHAR(255) NOT NULL,
    `totpSecret` VARCHAR(255) NOT NULL,
    `active` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `admin_users_username_key`(`username`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `admin_sessions` (
    `id` CHAR(64) NOT NULL,
    `adminId` INTEGER NOT NULL,
    `csrfToken` CHAR(64) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `ip` VARCHAR(64) NULL,

    INDEX `admin_sessions_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `audit_logs` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `actorType` VARCHAR(16) NOT NULL,
    `actorId` INTEGER NULL,
    `action` VARCHAR(64) NOT NULL,
    `entity` VARCHAR(32) NOT NULL,
    `entityId` VARCHAR(64) NOT NULL,
    `before` JSON NULL,
    `after` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `audit_logs_entity_entityId_idx`(`entity`, `entityId`),
    INDEX `audit_logs_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `user_channels` ADD CONSTRAINT `user_channels_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `runners` ADD CONSTRAINT `runners_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `wallets` ADD CONSTRAINT `wallets_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `wallet_ledger` ADD CONSTRAINT `wallet_ledger_walletId_fkey` FOREIGN KEY (`walletId`) REFERENCES `wallets`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `payment_topups` ADD CONSTRAINT `payment_topups_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `orders` ADD CONSTRAINT `orders_customerId_fkey` FOREIGN KEY (`customerId`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `orders` ADD CONSTRAINT `orders_runnerId_fkey` FOREIGN KEY (`runnerId`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `dispatch_attempts` ADD CONSTRAINT `dispatch_attempts_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `order_receipts` ADD CONSTRAINT `order_receipts_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `order_tracking_sessions` ADD CONSTRAINT `order_tracking_sessions_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `location_pings` ADD CONSTRAINT `location_pings_sessionId_fkey` FOREIGN KEY (`sessionId`) REFERENCES `order_tracking_sessions`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `relay_messages` ADD CONSTRAINT `relay_messages_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `orders`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `admin_sessions` ADD CONSTRAINT `admin_sessions_adminId_fkey` FOREIGN KEY (`adminId`) REFERENCES `admin_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
