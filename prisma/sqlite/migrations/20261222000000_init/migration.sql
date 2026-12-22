-- CreateTable
CREATE TABLE "SitepingFeedback" (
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
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "SitepingAnnotation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "feedbackId" TEXT NOT NULL,
    "cssSelector" TEXT NOT NULL,
    "xpath" TEXT NOT NULL,
    "textSnippet" TEXT NOT NULL,
    "elementTag" TEXT NOT NULL,
    "elementId" TEXT,
    "textPrefix" TEXT NOT NULL,
    "textSuffix" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "neighborText" TEXT NOT NULL,
    "anchorKey" TEXT,
    "xPct" REAL NOT NULL,
    "yPct" REAL NOT NULL,
    "wPct" REAL NOT NULL,
    "hPct" REAL NOT NULL,
    "scrollX" REAL NOT NULL,
    "scrollY" REAL NOT NULL,
    "viewportW" INTEGER NOT NULL,
    "viewportH" INTEGER NOT NULL,
    "devicePixelRatio" REAL NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SitepingAnnotation_feedbackId_fkey" FOREIGN KEY ("feedbackId") REFERENCES "SitepingFeedback" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SitepingComment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "feedbackId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "authorName" TEXT NOT NULL,
    "authorEmail" TEXT NOT NULL,
    "authorRole" TEXT NOT NULL DEFAULT 'client',
    "clientId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SitepingComment_feedbackId_fkey" FOREIGN KEY ("feedbackId") REFERENCES "SitepingFeedback" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Artifact" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "expireAfterDays" INTEGER,
    "lastActivityAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "Version" (
    "artifactId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY ("artifactId", "number"),
    CONSTRAINT "Version_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "Artifact" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "VersionFile" (
    "artifactId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "path" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "blobHash" TEXT NOT NULL,

    PRIMARY KEY ("artifactId", "number", "path"),
    CONSTRAINT "VersionFile_artifactId_number_fkey" FOREIGN KEY ("artifactId", "number") REFERENCES "Version" ("artifactId", "number") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VersionFile_blobHash_fkey" FOREIGN KEY ("blobHash") REFERENCES "Blob" ("hash") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Blob" (
    "hash" TEXT NOT NULL PRIMARY KEY,
    "size" INTEGER NOT NULL
);

-- CreateTable
CREATE TABLE "BlobChunk" (
    "hash" TEXT NOT NULL,
    "index" INTEGER NOT NULL,
    "data" TEXT NOT NULL,

    PRIMARY KEY ("hash", "index")
);

-- CreateIndex
CREATE UNIQUE INDEX "SitepingFeedback_clientId_key" ON "SitepingFeedback"("clientId");

-- CreateIndex
CREATE INDEX "SitepingFeedback_projectName_idx" ON "SitepingFeedback"("projectName");

-- CreateIndex
CREATE INDEX "SitepingFeedback_projectName_status_createdAt_idx" ON "SitepingFeedback"("projectName", "status", "createdAt");

-- CreateIndex
CREATE INDEX "SitepingFeedback_projectName_url_idx" ON "SitepingFeedback"("projectName", "url");

-- CreateIndex
CREATE INDEX "SitepingAnnotation_feedbackId_idx" ON "SitepingAnnotation"("feedbackId");

-- CreateIndex
CREATE UNIQUE INDEX "SitepingComment_clientId_key" ON "SitepingComment"("clientId");

-- CreateIndex
CREATE INDEX "SitepingComment_feedbackId_createdAt_idx" ON "SitepingComment"("feedbackId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Artifact_slug_key" ON "Artifact"("slug");

-- CreateIndex
CREATE INDEX "VersionFile_blobHash_idx" ON "VersionFile"("blobHash");

