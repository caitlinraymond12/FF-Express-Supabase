ALTER TABLE "Person"
ADD COLUMN "email" TEXT,
ADD COLUMN "passwordHash" TEXT;

CREATE UNIQUE INDEX "Person_email_key" ON "Person"("email");
