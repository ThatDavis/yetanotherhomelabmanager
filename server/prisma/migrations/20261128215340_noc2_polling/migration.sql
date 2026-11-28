-- AlterTable
ALTER TABLE "Device" ADD COLUMN     "alertAfter" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notify" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "notifyEmail" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'unknown';

-- AlterTable
ALTER TABLE "DeviceInterface" ADD COLUMN     "monitored" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "InterfaceSample" (
    "id" TEXT NOT NULL,
    "interfaceId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "inOctets" BIGINT NOT NULL,
    "outOctets" BIGINT NOT NULL,
    "operStatus" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "InterfaceSample_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InterfaceRateBucket" (
    "id" TEXT NOT NULL,
    "interfaceId" TEXT NOT NULL,
    "tierMin" INTEGER NOT NULL,
    "bucketAt" TIMESTAMP(3) NOT NULL,
    "avgInBps" DOUBLE PRECISION NOT NULL,
    "avgOutBps" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "InterfaceRateBucket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_DeviceToWebhook" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_DeviceToWebhook_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE INDEX "InterfaceSample_interfaceId_at_idx" ON "InterfaceSample"("interfaceId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "InterfaceRateBucket_interfaceId_tierMin_bucketAt_key" ON "InterfaceRateBucket"("interfaceId", "tierMin", "bucketAt");

-- CreateIndex
CREATE INDEX "_DeviceToWebhook_B_index" ON "_DeviceToWebhook"("B");

-- AddForeignKey
ALTER TABLE "InterfaceSample" ADD CONSTRAINT "InterfaceSample_interfaceId_fkey" FOREIGN KEY ("interfaceId") REFERENCES "DeviceInterface"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InterfaceRateBucket" ADD CONSTRAINT "InterfaceRateBucket_interfaceId_fkey" FOREIGN KEY ("interfaceId") REFERENCES "DeviceInterface"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_DeviceToWebhook" ADD CONSTRAINT "_DeviceToWebhook_A_fkey" FOREIGN KEY ("A") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_DeviceToWebhook" ADD CONSTRAINT "_DeviceToWebhook_B_fkey" FOREIGN KEY ("B") REFERENCES "Webhook"("id") ON DELETE CASCADE ON UPDATE CASCADE;
