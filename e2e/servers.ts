import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";

export function compose(...args: string[]): string {
  const project = ["compose", "-f", "e2e/compose.yaml", "-p", process.env.E2E_PROJECT as string];
  return execFileSync("docker", [...project, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createServer().listen(0, "127.0.0.1"));
  await Promise.all(servers.map((server) => once(server, "listening")));
  const ports = servers.map((server) => (server.address() as AddressInfo).port);
  await Promise.all(servers.map((server) => once(server.close(), "close")));
  return ports;
}

export default async function start() {
  const [plain, branded] = await freePorts(2);
  const built = process.env.E2E_IMAGE;
  // The workers and docker compose read these.
  Object.assign(process.env, {
    E2E_PROJECT: `artifact-feedback-e2e-${process.pid}`,
    E2E_IMAGE: built || "artifact-feedback:e2e",
    E2E_PLAIN_PORT: plain,
    E2E_BRANDED_PORT: branded,
  });
  const stop = () => {
    compose("down", "--volumes", "--timeout", "1");
  };

  try {
    if (!built) compose("build", "plain");
    compose("up", "--detach", "--wait", "--no-build");
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
