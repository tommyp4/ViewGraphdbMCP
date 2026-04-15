import { spawn, execSync, ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Configuration from .env
const VM_NAME = process.env.GCE_VM_NAME || "your-vm-name";
const ZONE = process.env.GCE_ZONE || "us-central1-a";
const PROJECT = process.env.GOOGLE_CLOUD_PROJECT;
const NEO4J_PORT = "7687";

let tunnelProcess: ChildProcess | null = null;
let mcpProcess: ChildProcess | null = null;

/**
 * Checks if the gcloud CLI is installed and available in the PATH.
 */
function isGcloudInstalled(): boolean {
  try {
    execSync("gcloud --version", { stdio: "ignore" });
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Checks if the user is currently authenticated with Google Cloud CLI.
 * Returns true if authenticated, false otherwise.
 */
function isGcloudAuthenticated(): boolean {
  try {
    // This command will return exit code 0 if authenticated, non-zero otherwise.
    execSync("gcloud auth print-access-token", { stdio: "ignore" });
    return true;
  } catch (error) {
    return false;
  }
}

async function start() {
  console.error("[Launcher] Initializing Neo4j MCP Environment...");

  // 1. Check if gcloud is installed
  if (!isGcloudInstalled()) {
    console.error("------------------------------------------------------------------");
    console.error("[Launcher] ERROR: Google Cloud CLI (gcloud) is not installed.");
    console.error("[Launcher] ACTION REQUIRED: Please install the gcloud CLI from:");
    console.error("           https://cloud.google.com/sdk/docs/install");
    console.error("------------------------------------------------------------------");
    process.exit(1);
  }

  // 2. Check Authentication
  if (!isGcloudAuthenticated()) {
    console.error("------------------------------------------------------------------");
    console.error("[Launcher] ERROR: Not authenticated with Google Cloud.");
    console.error("[Launcher] ACTION REQUIRED: Please run the following command in your terminal:");
    console.error("           gcloud auth login");
    console.error("------------------------------------------------------------------");
    process.exit(1);
  }

  console.error(`[Launcher] Starting IAP Tunnel to ${VM_NAME} in ${ZONE}...`);

  // 2. Start gcloud IAP Tunnel
  tunnelProcess = spawn("gcloud", [
    "compute", "start-iap-tunnel", VM_NAME, NEO4J_PORT,
    `--local-host-port=localhost:${NEO4J_PORT}`,
    `--zone=${ZONE}`,
    `--project=${PROJECT || ""}`,
    "--quiet"
  ], { stdio: ["ignore", "pipe", "pipe"], shell: true });

  tunnelProcess.stderr?.on("data", (data) => {
    const msg = data.toString();
    if (msg.includes("Listening on port")) {
      console.error("[Launcher] IAP Tunnel is ready.");
    }
  });

  // Give the tunnel a few seconds to initialize
  await new Promise(resolve => setTimeout(resolve, 5000));

  console.error("[Launcher] Starting Neo4j MCP Server...");

  // 3. Start the actual MCP Server
  const serverPath = path.join(__dirname, "index.js");
  mcpProcess = spawn("node", [serverPath], {
    stdio: "inherit", // This allows MCP Stdio to pass through to the parent
    env: process.env
  });

  mcpProcess.on("exit", (code) => {
    console.error(`[Launcher] MCP Server process exited with code ${code}`);
    stop();
  });
}

function stop() {
  console.error("[Launcher] Shutting down tunnel and server...");
  if (tunnelProcess) tunnelProcess.kill();
  if (mcpProcess) mcpProcess.kill();
  process.exit();
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

start().catch(err => {
  console.error("[Launcher] FATAL ERROR:", err);
  stop();
});
