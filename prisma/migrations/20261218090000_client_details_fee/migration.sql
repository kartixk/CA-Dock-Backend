ALTER TABLE "clients"
  ADD COLUMN "contact_person" TEXT,
  ADD COLUMN "alt_phone" TEXT,
  ADD COLUMN "city" TEXT,
  ADD COLUMN "pincode" TEXT,
  ADD COLUMN "date_of_birth" DATE,
  ADD COLUMN "tan" TEXT,
  ADD COLUMN "cin" TEXT,
  ADD COLUMN "aadhaar_enc" TEXT,
  ADD COLUMN "aadhaar_hash" TEXT,
  ADD COLUMN "aadhaar_last" TEXT;
ALTER TABLE "projects" ADD COLUMN "fee_enc" TEXT;
CREATE INDEX "clients_firm_id_aadhaar_hash_idx" ON "clients"("firm_id", "aadhaar_hash");
