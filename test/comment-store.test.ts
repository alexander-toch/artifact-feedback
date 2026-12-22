import { testSitepingStore } from "@siteping/adapter-kit/testing";
import { PrismaStore } from "@siteping/adapter-prisma";
import { testDb } from "./helpers.ts";

testSitepingStore(async () => new PrismaStore(await testDb()));
