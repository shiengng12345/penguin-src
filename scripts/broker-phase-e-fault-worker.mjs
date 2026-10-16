import { lookup } from "node:dns/promises";
import { createServer as createHttpServer } from "node:http";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";

const runPrefix = process.env.BROKER_PHASE_E_RUN_PREFIX ?? "phase-e-worker";
const caseId = process.argv[process.argv.indexOf("--case") + 1];

const cleanupPass = (ownedResources = [], mutated = false, ownedResourcesReleased = false) => ({
  status: "pass",
  mutated,
  sharedResourceMutation: false,
  ownedResources,
  ownedResourcesReleased,
  verification: ownedResourcesReleased ? "worker-observed" : "not-verified",
});

function listen(server) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(server.address().port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close(() => {
      if (server.listening) return reject(new Error("fixture server remained listening after close"));
      resolve();
    });
  });
}

function waitForExit(child) {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

function localErrorResult(observedClassification, result, ownedResources, mutated = true, ownedResourcesReleased = false) {
  return {
    observedClassification,
    result: { ...result, runPrefix, evidenceLayer: "fixture" },
    cleanup: cleanupPass(ownedResources, mutated, ownedResourcesReleased),
  };
}

async function runCase() {
  switch (caseId) {
    case "network-disconnect": {
      const server = createNetServer();
      const port = await listen(server);
      await close(server);
      try {
        await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1_000) });
        return localErrorResult("unexpected-success", { port }, [`loopback-port:${port}`], true, true);
      } catch (error) {
        return localErrorResult("transport-unavailable", { port, error: String(error) }, [`loopback-port:${port}`], true, true);
      }
    }
    case "dns-failure": {
      const hostname = `${runPrefix}.invalid`;
      try {
        await lookup(hostname);
        return localErrorResult("unexpected-success", { hostname }, [], false, true);
      } catch (error) {
        return localErrorResult("dns-resolution-failure", { hostname, code: error.code ?? null }, [], false, true);
      }
    }
    case "tls-failure": {
      const sockets = new Set();
      const server = createNetServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.end("not-a-tls-handshake");
        setTimeout(() => socket.destroy(), 100);
      });
      const port = await listen(server);
      try {
        await new Promise((resolve, reject) => {
          const socket = connectTls({ host: "127.0.0.1", port, rejectUnauthorized: true });
          const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error("TLS fixture handshake timed out"));
          }, 1_000);
          socket.once("secureConnect", () => {
            clearTimeout(timer);
            socket.destroy();
            resolve();
          });
          socket.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
        });
        return localErrorResult("unexpected-success", { port }, [`loopback-port:${port}`], true, true);
      } catch (error) {
        return localErrorResult("tls-failure", { port, code: error.code ?? null, error: String(error) }, [`loopback-port:${port}`], true, true);
      } finally {
        for (const socket of sockets) socket.destroy();
        await close(server);
      }
    }
    case "timeout": {
      const server = createHttpServer(() => {});
      const port = await listen(server);
      try {
        await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(75) });
        return localErrorResult("unexpected-success", { port }, [`loopback-port:${port}`], true, true);
      } catch (error) {
        return localErrorResult("timeout", { port, name: error.name, error: String(error) }, [`loopback-port:${port}`], true, true);
      } finally {
        await close(server);
      }
    }
    case "http-401":
    case "http-403": {
      const expectedStatus = caseId === "http-401" ? 401 : 403;
      const server = createHttpServer((_request, response) => {
        response.writeHead(expectedStatus, { "content-type": "text/plain" });
        response.end("fixture auth response");
      });
      const port = await listen(server);
      try {
        const response = await fetch(`http://127.0.0.1:${port}`);
        const body = await response.text();
        return localErrorResult(expectedStatus === 401 ? "unauthorized" : "forbidden", {
          port,
          status: response.status,
          bodyLength: body.length,
        }, [`loopback-port:${port}`], false, true);
      } finally {
        await close(server);
      }
    }
    case "response-loss": {
      let requestReceived = false;
      const server = createHttpServer((request) => {
        requestReceived = true;
        request.socket.destroy();
      });
      const port = await listen(server);
      try {
        await fetch(`http://127.0.0.1:${port}`, { method: "POST", body: "owned-fixture-payload" });
        return localErrorResult("unexpected-success", { port, requestReceived }, [`loopback-port:${port}`], true, true);
      } catch (error) {
        return localErrorResult("unknown-outcome", {
          port,
          requestReceived,
          error: String(error),
          retryOrResend: false,
        }, [`loopback-port:${port}`], true, true);
      } finally {
        await close(server);
      }
    }
    case "broker-restart": {
      const childScript = `import { createServer } from 'node:http'; const server = createServer((_req,res)=>res.end('fixture broker')); server.listen(${JSON.stringify(0)}, '127.0.0.1', () => console.log(server.address().port));`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { output += chunk; });
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("fixture broker did not announce a port")), 2_000);
        child.stdout.on("data", () => {
          const value = Number(output.trim());
          if (Number.isInteger(value) && value > 0) {
            clearTimeout(timer);
            resolve(value);
          }
        });
        child.once("error", reject);
      });
      child.kill("SIGTERM");
      const exit = await waitForExit(child);
      try {
        await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) });
        return localErrorResult("unexpected-success", { port, exit }, [`child:${child.pid}`], true, exit.code !== null || exit.signal !== null);
      } catch (error) {
        return localErrorResult("broker-restarted", {
          port,
          exit,
          error: String(error),
          ownedChild: true,
        }, [`child:${child.pid}`], true, exit.code !== null || exit.signal !== null);
      }
    }
    case "process-crash": {
      const child = spawn(process.execPath, ["--input-type=module", "-e", "process.kill(process.pid, 'SIGKILL')"], {
        stdio: "ignore",
      });
      const exit = await waitForExit(child);
      return localErrorResult(exit.signal === "SIGKILL" ? "process-crashed" : "unexpected-exit", {
        exit,
        ownedChild: true,
      }, [`child:${child.pid}`], false, exit.code !== null || exit.signal !== null);
    }
    case "disk-full": {
      const quotaBytes = 4 * 1024;
      const attemptedBytes = quotaBytes + 1;
      const root = mkdtempSync(join(tmpdir(), `${runPrefix}-disk-full-`));
      const filePath = join(root, "quota.bin");
      let fd;
      let writtenBytes = 0;
      try {
        fd = openSync(filePath, "w", 0o600);
        while (writtenBytes < attemptedBytes) {
          const nextBytes = Math.min(1024, attemptedBytes - writtenBytes);
          if (writtenBytes + nextBytes > quotaBytes) {
            const error = new Error("owned quota fixture exhausted");
            error.code = "ENOSPC";
            throw error;
          }
          writeSync(fd, Buffer.alloc(nextBytes));
          writtenBytes += nextBytes;
        }
        return localErrorResult("unexpected-success", {
          adapter: "owned-quota-file",
          quotaBytes,
          attemptedBytes,
          writtenBytes,
        }, [`temporary-quota:${root}`], true, true);
      } catch (error) {
        if (error.code === "ENOSPC") {
          return {
            status: "blocked",
            reason: "owned quota fixture simulated an ENOSPC boundary but did not observe the host filesystem's disk-full error path",
            result: {
              adapter: "owned-quota-file",
              quotaBytes,
              attemptedBytes,
              writtenBytes,
              simulatedClassification: "disk-full",
              runPrefix,
              evidenceLayer: "fixture",
            },
            cleanup: cleanupPass([`temporary-quota:${root}`], true, true),
          };
        }
        return { status: "blocked", reason: `owned quota fixture failed: ${error.code ?? error.message}`, cleanup: cleanupPass([`temporary-quota:${root}`], true, true) };
      } finally {
        if (fd !== undefined) closeSync(fd);
        rmSync(root, { recursive: true, force: true });
      }
    }
    case "webview-unavailable":
      return {
        status: "blocked",
        reason: "native WebView availability requires the GUI harness, which is unavailable in this execution environment",
        cleanup: cleanupPass([], false, true),
      };
    default:
      throw new Error(`unknown fault case: ${caseId}`);
  }
}

try {
  process.stdout.write(`${JSON.stringify(await runCase())}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
  process.exitCode = 1;
}
