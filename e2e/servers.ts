import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { constants, hostname } from "node:os";

// With the host, because containers share this Docker server but not the process ids.
const PREFIX = `artifact-feedback-e2e-${hostname()
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")}-`;

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const inProject = (project: string, ...args: string[]) =>
  docker("compose", "-f", "e2e/compose.yaml", "-p", project, ...args);

export const compose = (...args: string[]) => inProject(process.env.E2E_PROJECT as string, ...args);

const remove = (project: string) => inProject(project, "down", "--volumes", "--timeout", "1");

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A run that was killed could not clean up.
function removeLeftovers() {
  const label = "com.docker.compose.project";
  const found = [
    ["ps", "--all"],
    ["volume", "ls"],
    ["network", "ls"],
  ].flatMap((list) =>
    docker(...list, "--filter", `label=${label}`, "--format", `{{.Label "${label}"}}`).split("\n"),
  );
  for (const project of new Set(found)) {
    if (project.startsWith(PREFIX) && !isRunning(Number(project.slice(PREFIX.length)))) remove(project);
  }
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
    E2E_PROJECT: PREFIX + process.pid,
    E2E_IMAGE: built || "artifact-feedback:e2e",
    E2E_PLAIN_PORT: plain,
    E2E_BRANDED_PORT: branded,
  });
  const stop = () => {
    remove(PREFIX + process.pid);
  };
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      try {
        stop();
      } finally {
        process.exit(128 + constants.signals[signal]);
      }
    });
  }

  removeLeftovers();
  try {
    if (!built) compose("build", "plain");
    compose("up", "--detach", "--wait", "--no-build");
  } catch (error) {
    try {
      stop();
    } catch (left) {
      console.error(left);
    }
    throw error;
  }
  return stop;
}
