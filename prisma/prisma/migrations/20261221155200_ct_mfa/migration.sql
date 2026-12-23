-- AlterTable
ALTER TABLE `ct_users` ADD COLUMN `mfa_secret_encrypted` TEXT NULL,
    ADD COLUMN `mfa_enabled_at` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `ct_mfa_recovery_codes` (
    `id` VARCHAR(36) NOT NULL,
    `user_id` VARCHAR(36) NOT NULL,
    `code_hash` VARCHAR(64) NOT NULL,
    `used_at` DATETIME(3) NULL,

    INDEX `ct_mfa_recovery_codes_user_id_idx`(`user_id`),
    INDEX `ct_mfa_recovery_codes_user_id_code_hash_idx`(`user_id`, `code_hash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ct_mfa_recovery_codes` ADD CONSTRAINT `ct_mfa_recovery_codes_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ct_users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
