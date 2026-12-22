import { defineConfig, devices } from "@playwright/test";

const { CI } = process.env;
const browser = (name: string, device: string) => ({
  name,
  use: devices[device],
  testIgnore: "restart.spec.ts",
  workers: 1,
});

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/servers.ts",
  fullyParallel: true,
  forbidOnly: !!CI,
  retries: CI ? 1 : 0,
  workers: 3,
  timeout: 30_000,
  reporter: CI ? [["list"], ["github"]] : "list",
  use: { trace: "retain-on-failure", screenshot: "only-on-failure", actionTimeout: 10_000 },
  projects: [
    browser("chromium", "Desktop Chrome"),
    browser("firefox", "Desktop Firefox"),
    browser("webkit", "Desktop Safari"),
    {
      name: "restart",
      testMatch: "restart.spec.ts",
      // It stops the server the others use.
      dependencies: ["chromium", "firefox", "webkit"],
      use: devices["Desktop Chrome"],
    },
  ],
});
