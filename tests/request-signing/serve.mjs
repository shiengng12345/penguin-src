// Starts the SPEC receiver for a test in another language: knows `offlineCasino`
// with the key given on stdin, prints `{"port":N}`, then one JSON line per call
// it verified. Ends when stdin closes after the key.
import { startReceiver } from "./receiver.mjs";

let key = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  key += chunk;
  if (key.includes("\n")) break;
}
const receiver = await startReceiver(0);
receiver.state.keys = { offlineCasino: [key.trim()] };
receiver.state.onCall = async () => {
  const call = receiver.state.calls.at(-1);
  process.stdout.write(JSON.stringify({ result: call.result, headers: Object.keys(call.headers).filter((name) => name.startsWith("x-")) }) + "\n");
};
process.stdout.write(JSON.stringify({ port: receiver.port }) + "\n");
setTimeout(() => { receiver.stop(); process.exit(0); }, 60_000).unref();
process.on("SIGTERM", () => { receiver.stop(); process.exit(0); });
