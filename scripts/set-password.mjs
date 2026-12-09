// Sets the Embark site access password (same scheme as Acme Embark). Stores only a scrypt hash, plus a fresh session secret,
// so every existing session is signed out.
//
//   node scripts/set-password.mjs --local --vercel     prompt for a password (hidden)
//   node scripts/set-password.mjs --generate --local   generate a strong password and print it once
//   NEW_PASSWORD=... node scripts/set-password.mjs --local
//   node scripts/set-password.mjs --generate --local --vercel --keychain
//       generate, store the password ONLY in the macOS login Keychain (never printed), and sync the hash everywhere.
//       Retrieve it with: security find-generic-password -s "Embark SMV2 site password" -w
//       (or Keychain Access → search "Embark SMV2 site password" → Show password)
//
// --local writes .env.local. --vercel sets Production and Preview variables on the linked Vercel project
// (run `npx vercel link` first); the next deployment uses them. With neither flag the values are printed.
import { randomBytes, randomInt, scryptSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

const args = new Set(process.argv.slice(2));
const alphabet = "abcdefghjkmnpqrstuvwxyz23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const generate = () =>
  Array.from({ length: 6 }, () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join("")).join("-");

function ask(question) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (text) => { if (text.includes(question)) process.stdout.write(text); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write("\n"); resolve(answer); });
  });
}

let password;
if (process.env.NEW_PASSWORD) password = process.env.NEW_PASSWORD.normalize("NFKC");
else if (args.has("--generate") || !process.stdin.isTTY) password = generate();
else {
  password = (await ask("New access password: ")).normalize("NFKC");
  if ((await ask("Repeat password: ")).normalize("NFKC") !== password) throw new Error("Passwords do not match.");
  if (password.length < 12) throw new Error("Use at least 12 characters, or run with --generate.");
}

const N = 32768, r = 8, p = 1, salt = randomBytes(16);
const hash = scryptSync(password, salt, 32, { N, r, p, maxmem: 256 * N * r });
const values = {
  SITE_PASSWORD_HASH: ["scrypt", N, r, p, salt.toString("base64url"), hash.toString("base64url")].join(":"),
  SESSION_SECRET: randomBytes(32).toString("base64url"),
};

const KEYCHAIN_SERVICE = "Embark SMV2 site password";
// Keychain first: if it fails, nothing else has been changed yet.
if (args.has("--keychain")) {
  // -U updates an existing item. The password is passed to `security` directly and never written to stdout.
  const res = spawnSync("security", ["add-generic-password", "-U", "-a", "embarksmv2", "-s", KEYCHAIN_SERVICE, "-l", KEYCHAIN_SERVICE, "-w", password], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`Could not store the password in the Keychain: ${res.stderr}`);
  console.log(`Stored the password in the login Keychain as "${KEYCHAIN_SERVICE}".`);
}

if (args.has("--local")) {
  const file = ".env.local";
  const kept = existsSync(file)
    ? readFileSync(file, "utf8").split("\n").filter((line) => line && !Object.keys(values).some((k) => line.startsWith(k + "=")))
    : [];
  writeFileSync(file, [...kept, ...Object.entries(values).map(([k, v]) => `${k}=${v}`)].join("\n") + "\n", { mode: 0o600 });
  console.log("Updated .env.local");
}

if (args.has("--vercel")) {
  for (const [key, value] of Object.entries(values)) for (const environment of ["production", "preview"]) {
    const res = spawnSync("npx", ["-y", "vercel@latest", "env", "add", key, environment, "--force", "--sensitive", "--yes"], { input: value + "\n", encoding: "utf8" });
    if (res.status !== 0) throw new Error(`Could not set ${key} for ${environment}: ${res.stderr || res.stdout}`);
    console.log(`Set ${key} for ${environment}`);
  }
  console.log("Redeploy for the change to take effect.");
}

if (!args.has("--keychain")) {
  if (!args.has("--local") && !args.has("--vercel")) console.log(Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n"));
  if (!process.env.NEW_PASSWORD && (args.has("--generate") || !process.stdin.isTTY)) console.log(`\nAccess password (shown once): ${password}`);
}
