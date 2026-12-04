// Usage: node scripts/hash-password.ts <name>   (reads the password from stdin)
import { createInterface } from "node:readline/promises";
import { hashPassword } from "../src/web/auth.ts";

const name = process.argv[2];
if (!name || !/^[a-z0-9_-]+$/i.test(name)) throw new Error("Give a user name, e.g. george");
const rl = createInterface({ input: process.stdin, output: process.stderr });
const pw = await rl.question("Password: ");
rl.close();
if (pw.length < 12) throw new Error("Use at least 12 characters.");
console.log(`${name}:${hashPassword(pw)}`);
