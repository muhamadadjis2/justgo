-- Pendaftaran runner hanya lewat dashboard admin: dokumen identitas disimpan terenkripsi di DB,
-- kolom referensi file Telegram dari pendaftaran mandiri dihapus.
ALTER TABLE `runners`
    DROP COLUMN `ktpFileRef`,
    DROP COLUMN `selfieFileRef`,
    DROP COLUMN `appliedAt`;

CREATE TABLE `runner_documents` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `runnerUserId` INTEGER NOT NULL,
    `kind` ENUM('KTP', 'SELFIE') NOT NULL,
    `mime` VARCHAR(32) NOT NULL,
    `size` INTEGER NOT NULL,
    `sha256` CHAR(64) NOT NULL,
    `data` MEDIUMBLOB NOT NULL,
    `uploadedBy` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `runner_documents_runnerUserId_kind_key`(`runnerUserId`, `kind`),
    INDEX `runner_documents_sha256_idx`(`sha256`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `runner_documents` ADD CONSTRAINT `runner_documents_runnerUserId_fkey` FOREIGN KEY (`runnerUserId`) REFERENCES `runners`(`userId`) ON DELETE CASCADE ON UPDATE CASCADE;
