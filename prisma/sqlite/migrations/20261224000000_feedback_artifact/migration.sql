-- Comments whose artifact was deleted while they were stored. Their replies go by cascade, so before the pragma.
DELETE FROM "SitepingFeedback" WHERE "projectName" NOT IN (SELECT "id" FROM "Artifact");
-- Otherwise dropping the table would delete every annotation and reply. Has no effect inside a transaction.
PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE "new_SitepingFeedback" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "projectName" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "url" TEXT NOT NULL,
    "urlPattern" TEXT,
    "screenshotUrl" TEXT,
    "screenshotRegion" JSONB,
    "diagnostics" JSONB,
    "viewport" TEXT NOT NULL,
    "userAgent" TEXT NOT NULL,
    "authorName" TEXT NOT NULL,
    "authorEmail" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "resolvedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "SitepingFeedback_projectName_fkey" FOREIGN KEY ("projectName") REFERENCES "Artifact" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_SitepingFeedback" ("authorEmail", "authorName", "clientId", "createdAt", "diagnostics", "id", "message", "projectName", "resolvedAt", "screenshotRegion", "screenshotUrl", "status", "type", "updatedAt", "url", "urlPattern", "userAgent", "viewport") SELECT "authorEmail", "authorName", "clientId", "createdAt", "diagnostics", "id", "message", "projectName", "resolvedAt", "screenshotRegion", "screenshotUrl", "status", "type", "updatedAt", "url", "urlPattern", "userAgent", "viewport" FROM "SitepingFeedback";
DROP TABLE "SitepingFeedback";
ALTER TABLE "new_SitepingFeedback" RENAME TO "SitepingFeedback";
CREATE UNIQUE INDEX "SitepingFeedback_clientId_key" ON "SitepingFeedback"("clientId");
CREATE INDEX "SitepingFeedback_projectName_idx" ON "SitepingFeedback"("projectName");
CREATE INDEX "SitepingFeedback_projectName_status_createdAt_idx" ON "SitepingFeedback"("projectName", "status", "createdAt");
CREATE INDEX "SitepingFeedback_projectName_url_idx" ON "SitepingFeedback"("projectName", "url");
COMMIT;
PRAGMA foreign_keys=ON;
