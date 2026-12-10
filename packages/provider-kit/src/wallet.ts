/**
 * The provider wallet's key file, made and guarded without the Solana CLI.
 *
 * A key file is the JSON array of 64 numbers `solana-keygen` writes, so files
 * made here and by the CLI are interchangeable. Only the owner may read it:
 * mode 600 on macOS and Linux; on Windows an access list that names only the
 * current user (inherited entries removed). Nothing here prints, logs or
 * returns the secret half.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Keypair } from "@solana/web3.js";

/** Where `wallet new` and `init --new-wallet` write the key unless told otherwise: outside any project folder, so it is not committed or shared with it. */
export function defaultWalletPath(home: string = homedir()): string {
  return join(home, ".config", "rap", "provider-wallet.json");
}

/** Runs a program and returns its standard output. Replaced in tests. */
export type RunProgram = (file: string, args: string[], env?: Record<string, string>) => string;

const runProgram: RunProgram = (file, args, env) => {
  try {
    let childEnv: NodeJS.ProcessEnv | undefined;
    if (env) {
      childEnv = { ...process.env };
      // An empty value removes the variable from the child's environment.
      for (const [name, value] of Object.entries(env)) {
        for (const key of Object.keys(childEnv)) if (key.toLowerCase() === name.toLowerCase()) delete childEnv[key];
        if (value !== "") childEnv[name] = value;
      }
    }
    return execFileSync(file, args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...(childEnv ? { env: childEnv } : {}) });
  } catch (error) {
    // Only permission tools run here, and their output names accounts and paths, never key material.
    const detail = String((error as { stderr?: unknown }).stderr ?? "").trim() || (error instanceof Error ? error.message : String(error));
    throw new Error(`${file} failed: ${detail.replace(/\s+/g, " ").slice(0, 300)}`);
  }
};

export interface WalletFs {
  platform: NodeJS.Platform;
  run: RunProgram;
}

const realFs = (): WalletFs => ({ platform: process.platform, run: runProgram });

/** Well-known Windows accounts that may hold a key file besides its owner: SYSTEM and the local Administrators group (both can read any file anyway). */
const WINDOWS_TRUSTED_SIDS = new Set(["S-1-5-18", "S-1-5-32-544"]);
const SID = /^S-1-[0-9-]+$/;

/**
 * Who may read a file on Windows, by security identifier (names are translated per language, SIDs are not),
 * and the current user's SID. Read with Windows PowerShell, which every Windows 10 and 11 install has.
 * The path travels in an environment variable, so no quoting is involved.
 */
const ACL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  // .NET directly, not Get-Acl: Windows PowerShell started from PowerShell 7 inherits a module path
  // where Get-Acl's module will not load. The rules come back as SIDs, so nothing is looked up by name.
  "$acl=(New-Object System.IO.FileInfo $env:RAP_KEY_FILE).GetAccessControl()",
  "foreach($e in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])){ if($e.AccessControlType -eq 'Allow'){ 'ALLOW ' + $e.IdentityReference.Value } }",
  "'ME ' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
].join("; ");

export interface WindowsAcl {
  me: string;
  allowed: string[];
}

export function readWindowsAcl(path: string, fs: WalletFs = realFs()): WindowsAcl {
  // -EncodedCommand (UTF-16LE base64) keeps the script clear of Windows command-line quoting.
  const output = fs.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(ACL_SCRIPT, "utf16le").toString("base64")], { RAP_KEY_FILE: path, PSModulePath: "" });
  let me = "";
  const allowed: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [kind, sid] = line.trim().split(" ");
    if (!sid || !SID.test(sid)) continue;
    if (kind === "ME") me = sid;
    if (kind === "ALLOW") allowed.push(sid);
  }
  if (!me) throw new Error(`the current user could not be read from: ${output.replace(/\s+/g, " ").slice(0, 300)}`);
  return { me, allowed };
}

/** The accounts other than the owner, SYSTEM and Administrators that may read the file; empty when it is private. */
export function windowsAclStrangers(acl: WindowsAcl): string[] {
  return [...new Set(acl.allowed.filter((sid) => sid !== acl.me && !WINDOWS_TRUSTED_SIDS.has(sid)))];
}

/** The one command that makes a key file private, for fix lines. */
export function protectCommand(path: string): string {
  return `rap-provider wallet protect --key "${path}"`;
}

/**
 * Why a key file is not private, or undefined when only its owner can read it.
 * Never throws; a file whose permissions cannot be read is treated as not private.
 */
export function keyFileExposure(path: string, fs: WalletFs = realFs(), fileMode: (p: string) => number = (p) => statSync(p).mode): string | undefined {
  if (fs.platform === "win32") {
    if (!existsSync(path)) return "the key file could not be read";
    try {
      const strangers = windowsAclStrangers(readWindowsAcl(path, fs));
      return strangers.length === 0 ? undefined : `the key file can be read by other Windows accounts (${strangers.join(", ")}); run: ${protectCommand(path)}`;
    } catch (error) {
      return `the key file's Windows permissions could not be read (${error instanceof Error ? error.message : "unknown error"}); run: ${protectCommand(path)}`;
    }
  }
  try {
    return (fileMode(path) & 0o077) === 0 ? undefined : `the key file must not be readable by group or others; run: ${protectCommand(path)} (or chmod 600 on it)`;
  } catch {
    return "the key file could not be read";
  }
}

/** Makes a key file readable by its owner only. Throws when it cannot, so a caller never reports a key as private that is not. */
export function protectKeyFile(path: string, fs: WalletFs = realFs()): void {
  if (fs.platform === "win32") {
    const { me } = readWindowsAcl(path, fs);
    // Removes inherited entries and replaces every grant with the current user's, by SID so no name is looked up.
    fs.run("icacls.exe", [path, "/inheritance:r", "/grant:r", `*${me}:F`]);
    for (const sid of windowsAclStrangers(readWindowsAcl(path, fs))) fs.run("icacls.exe", [path, "/remove:g", `*${sid}`]);
    const left = windowsAclStrangers(readWindowsAcl(path, fs));
    if (left.length > 0) throw new Error(`other accounts can still read the key file (${left.join(", ")})`);
    return;
  }
  chmodSync(path, 0o600);
}

/** The address of a keypair file, read without printing anything from it. */
export function keyFileAddress(path: string, readFile: (p: string) => string = (p) => readFileSync(p, "utf8")): { ok: true; address: string } | { ok: false; message: string } {
  let bytes: number[] | undefined;
  try {
    const parsed: unknown = JSON.parse(readFile(path));
    if (!Array.isArray(parsed) || parsed.length !== 64 || !parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return { ok: false, message: `${path} is not a 64-byte Solana keypair file` };
    bytes = parsed as number[];
    const keypair = Keypair.fromSecretKey(Uint8Array.from(bytes));
    const address = keypair.publicKey.toBase58();
    keypair.secretKey.fill(0);
    return { ok: true, address };
  } catch {
    // The error is not echoed: it could carry file contents.
    return { ok: false, message: `${path} could not be read as a Solana keypair file` };
  } finally {
    bytes?.fill(0);
  }
}

export type NewWalletResult =
  | { ok: true; path: string; address: string }
  | { ok: false; message: string; existingAddress?: string };

/**
 * Writes a new keypair file at `path` and makes it private. Refuses, and overwrites nothing, when a file is
 * already there. If the file cannot be made private it is still kept (a deleted key could hold funds later),
 * and the result says how to fix it.
 */
export function createWalletFile(path: string, fs: WalletFs = realFs()): NewWalletResult {
  if (existsSync(path)) {
    const existing = keyFileAddress(path);
    return { ok: false, message: `${path} already exists; nothing was overwritten.${existing.ok ? ` It holds the wallet ${existing.address}.` : ""}`, ...(existing.ok ? { existingAddress: existing.address } : {}) };
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const keypair = Keypair.generate();
  const address = keypair.publicKey.toBase58();
  const text = JSON.stringify(Array.from(keypair.secretKey));
  keypair.secretKey.fill(0);
  try {
    // "wx" fails if the file appeared since the check above, so a race cannot overwrite a key either.
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  } catch {
    return { ok: false, message: `${path} could not be written; nothing was overwritten.` };
  }
  try {
    protectKeyFile(path, fs);
  } catch (error) {
    return { ok: false, message: `The wallet ${address} was written to ${path}, but it could not be made private (${error instanceof Error ? error.message : "unknown error"}). Run: ${protectCommand(path)}` };
  }
  return { ok: true, path, address };
}
