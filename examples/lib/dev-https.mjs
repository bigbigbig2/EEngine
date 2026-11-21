import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const PASSPHRASE = "eengine-dev";

/**
 * Opt-in HTTPS for the examples dev server: set EENGINE_DEV_HTTPS=1 or run the
 * `dev:h2` script. Vite serves TLS through `http2.createSecureServer` (with
 * HTTP/1.1 fallback) when no proxy is configured, so the browser multiplexes
 * range reads over one HTTP/2 connection instead of Chrome's six HTTP/1.1
 * connections per origin. Streaming examples issue thousands of small range
 * requests, so this changes their request latency, not their bytes.
 *
 * The certificate is a local self-signed `localhost` / `127.0.0.1` one, created
 * once under `.local/dev-https/` with Windows' New-SelfSignedCertificate. A
 * browser must trust it, or be started with --ignore-certificate-errors.
 * Returns undefined when HTTPS is not requested.
 */
export function devHttps(repoRoot) {
  if (process.env.EENGINE_DEV_HTTPS !== "1" && process.env.npm_lifecycle_event !== "dev:h2") {
    return undefined;
  }
  const directory = resolve(repoRoot, ".local/dev-https");
  const pfx = resolve(directory, "localhost.pfx");
  if (!existsSync(pfx)) {
    if (process.platform !== "win32") {
      throw new Error(`Missing ${pfx}: create a PKCS#12 localhost certificate with passphrase "${PASSPHRASE}"`);
    }
    mkdirSync(directory, { recursive: true });
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$cert = New-SelfSignedCertificate -Subject 'CN=localhost' -FriendlyName 'EEngine dev HTTPS'" +
        " -TextExtension @('2.5.29.17={text}DNS=localhost&IPAddress=127.0.0.1')" +
        " -CertStoreLocation 'Cert:\\CurrentUser\\My' -KeyExportPolicy Exportable -NotAfter (Get-Date).AddYears(2)",
      `$password = ConvertTo-SecureString '${PASSPHRASE}' -AsPlainText -Force`,
      `Export-PfxCertificate -Cert $cert -FilePath '${pfx}' -Password $password -CryptoAlgorithmOption AES256_SHA256 | Out-Null`,
      "Remove-Item ('Cert:\\CurrentUser\\My\\' + $cert.Thumbprint)"
    ].join("; ");
    // A PowerShell 7 parent leaks its PSModulePath into Windows PowerShell,
    // which then cannot load the Cert: drive; let it use its own defaults.
    const env = { ...process.env };
    delete env.PSModulePath;
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "inherit", env });
  }
  return { pfx: readFileSync(pfx), passphrase: PASSPHRASE };
}
