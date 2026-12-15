-- Foto serah terima barang: wajib diunggah runner sebelum order bisa diselesaikan.
ALTER TABLE `orders`
    ADD COLUMN `deliveryProofRef` VARCHAR(255) NULL,
    ADD COLUMN `deliveryProofAt` DATETIME(3) NULL;
