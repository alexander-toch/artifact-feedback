import { testSitepingStore } from "@siteping/adapter-kit/testing";
import { PrismaStore } from "@siteping/adapter-prisma";
import { testDb } from "./helpers.ts";

testSitepingStore(async () => {
  const db = await testDb();
  // The suite makes up its project names, and a comment needs its artifact.
  await db.$executeRawUnsafe(`CREATE TRIGGER artifact BEFORE INSERT ON SitepingFeedback BEGIN
    INSERT OR IGNORE INTO Artifact (id, slug, title) VALUES (NEW.projectName, NEW.projectName, ''); END`);
  return new PrismaStore(db);
});
