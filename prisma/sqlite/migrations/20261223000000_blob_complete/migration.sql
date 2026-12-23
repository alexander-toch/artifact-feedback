-- What interrupted uploads left. Before the new column, so that a failed migration can be run again.
DELETE FROM "BlobChunk" WHERE "hash" NOT IN (SELECT "hash" FROM "Blob");
-- True for the previous release, which writes the row after the last chunk.
ALTER TABLE "Blob" ADD COLUMN "complete" BOOLEAN NOT NULL DEFAULT true;
