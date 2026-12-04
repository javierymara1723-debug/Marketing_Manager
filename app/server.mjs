// Hostinger entry point. Node 22.18+ runs the TypeScript sources directly.
import { start } from "./src/server.ts";

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
