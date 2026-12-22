// What differs between macOS and Windows, in one place, so the rest of the
// app asks "open this", "is the disk encrypted" or "check the fingerprint
// reader" and never names an operating system tool itself.
//
// Everything here uses tools the system already has: osascript, open, xattr
// and fdesetup on macOS; PowerShell and NTFS streams on Windows. No native
// module is added.

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile, execFileSync } = require("node:child_process");

const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";

/** Words for the interface, so buttons say what the person knows. */
const names = isWin
  ? { fileManager: "File Explorer", showIn: "Show in File Explorer", viewer: "the default viewer", openIn: "Open", biometric: "Windows Hello", computer: "this PC", launchKey: "Shift", diskEncryption: "BitLocker (Device encryption)" }
  : { fileManager: "Finder", showIn: "Show in Finder", viewer: "Preview", openIn: "Open in Preview", biometric: "Touch ID", computer: "this Mac", launchKey: "Option", diskEncryption: "FileVault" };

const POWERSHELL = isWin ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell";

/** Runs a short PowerShell script (Windows only). Values go in through env, never into the script text. */
function ps(script, env = {}, timeoutMs = 120000) {
  return new Promise((resolve) => {
    execFile(
      POWERSHELL,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { timeout: timeoutMs, windowsHide: true, env: { ...process.env, ...env } },
      (err, stdout) => resolve({ ok: !err, out: String(stdout || "").trim() }),
    );
  });
}

// WinRT from Windows PowerShell 5.1: await an IAsyncOperation and return its result.
const WINRT_AWAIT = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
[Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime] | Out-Null
`;

let helloAvailable = null; // cached: Windows Hello can be asked

/**
 * Whether the fingerprint reader (Touch ID) or Windows Hello can be asked.
 * macOS answers at once; Windows asks the system once and remembers.
 */
async function biometricAvailable(systemPreferences) {
  if (isMac) return Boolean(systemPreferences && systemPreferences.canPromptTouchID());
  if (!isWin) return false;
  if (helloAvailable === null) {
    const r = await ps(`${WINRT_AWAIT}
Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])`, {}, 30000);
    helloAvailable = r.ok && r.out === "Available";
  }
  return helloAvailable;
}

/**
 * Asks for Touch ID or Windows Hello. Resolves when the person is verified,
 * rejects when they cancel or it fails.
 */
async function promptBiometric(systemPreferences, reason) {
  if (isMac) return systemPreferences.promptTouchID(reason);
  if (!isWin) throw new Error("No fingerprint check on this system.");
  const r = await ps(`${WINRT_AWAIT}
Await ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($env:NS_REASON)) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])`, { NS_REASON: `Nightside: ${reason}` });
  if (!(r.ok && r.out === "Verified")) throw new Error("Windows Hello did not verify you.");
}

/**
 * Opens an image or a PDF for reading: Preview on macOS (it runs no scripts),
 * the default app on Windows (Photos, or the browser's PDF viewer).
 */
function openViewer(file, shell) {
  if (isMac) return new Promise((resolve) => execFile("/usr/bin/open", ["-a", "Preview", file], (err) => resolve(!err)));
  return shell.openPath(file).then((err) => err === "");
}

/**
 * Marks a stored file as coming from outside, so the system checks it if it
 * is ever opened: the quarantine attribute on macOS, the Mark of the Web
 * (Zone.Identifier stream, zone 3, internet) on Windows.
 */
function markDownloaded(file) {
  if (isMac) {
    const stamp = Math.floor(Date.now() / 1000).toString(16);
    return new Promise((resolve) => execFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0081;${stamp};Nightside;`, file], (err) => resolve(!err)));
  }
  if (isWin) {
    try {
      fs.writeFileSync(`${file}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }
  return Promise.resolve(false);
}

/** Whether the launch key (Option on macOS, Shift on Windows) is held as the app opens. */
function launchKeyHeld() {
  try {
    if (isMac) {
      const out = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", 'ObjC.import("AppKit"); $.NSEvent.modifierFlags'], { encoding: "utf8", timeout: 3000 });
      return (Number(out.trim()) & 0x80000) !== 0;
    }
    if (isWin) {
      const out = execFileSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Control]::ModifierKeys"], { encoding: "utf8", timeout: 5000, windowsHide: true });
      return /Shift/.test(out);
    }
  } catch {
    // not readable: no session switch
  }
  return false;
}

/**
 * Whether the system disk is encrypted (FileVault, BitLocker), or null when
 * it cannot be told without administrator rights.
 */
async function diskEncrypted() {
  if (isMac) {
    return new Promise((resolve) => execFile("/usr/bin/fdesetup", ["status"], { timeout: 5000 }, (err, out) => resolve(err ? null : /FileVault is On/i.test(String(out)))));
  }
  if (isWin) {
    // The shell's BitLocker property needs no administrator rights: 1, 3 and 5 mean protection is on.
    const drive = (process.env.SystemDrive || "C:").replace(/\\$/, "");
    const r = await ps(`(New-Object -ComObject Shell.Application).NameSpace($env:NS_DRIVE + '\\').Self.ExtendedProperty('System.Volume.BitLockerProtection')`, { NS_DRIVE: drive }, 15000);
    if (!r.ok || !/^\d+$/.test(r.out)) return null;
    return ["1", "3", "5"].includes(r.out);
  }
  return null;
}

/** Folders that sync to a cloud, as they appear in a path on either system. */
const SYNC_HINTS = [
  ["/Library/Mobile Documents", "iCloud Drive"],
  ["/Library/CloudStorage", "a cloud storage folder"],
  ["/iCloudDrive", "iCloud Drive"],
  ["/Dropbox", "Dropbox"],
  ["/Google Drive", "Google Drive"],
  ["/My Drive", "Google Drive"],
  ["/OneDrive", "OneDrive"],
  ["/Box Sync", "Box"],
  ["/Box/", "Box"],
];

/** The cloud a path syncs to, or null. Desktop and Documents may sync (iCloud on macOS, OneDrive on Windows): "maybe". */
function syncedFolder(p, home) {
  const norm = String(p).replace(/\\/g, "/");
  for (const [needle, name] of SYNC_HINTS) if (norm.includes(needle)) return name;
  const h = String(home).replace(/\\/g, "/");
  if (norm.startsWith(`${h}/Desktop`) || norm.startsWith(`${h}/Documents`)) return "maybe";
  return null;
}

module.exports = { isMac, isWin, names, biometricAvailable, promptBiometric, openViewer, markDownloaded, launchKeyHeld, diskEncrypted, syncedFolder };
