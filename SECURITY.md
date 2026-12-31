# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.5.x` | Yes |
| `< 0.5.0` | No |

## Threat Model Overview

RAQS is a **local-first quantitative research workbench** bound to loopback (`127.0.0.1`). Untrusted or agent-authored custom factors, custom methods, and skill scripts execute inside an OS-level sandbox (`Seatbelt` (`libsandbox` / `sandbox-exec`) on macOS, `bwrap` on Linux) with network denial, read-only mounts, and fail-closed refusal when isolation is unavailable.

See [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) for the complete 9-layer sandbox, SSRF/DNS-pinning, secret redaction, and session-token architecture.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities (sandbox escapes, SSRF bypasses, credential leaks, or holdout-integrity bypasses) in public GitHub issues.

Instead, report them privately using GitHub Security Advisories:

- Open a private report at <https://github.com/FREGOLA-REX/RAQS/security/advisories/new>

Please include:
1. Component affected (`raqs/` engine, OS sandbox, `studio/` gateway, or web UI)
2. Operating system, Python version, and Node.js version
3. Minimal reproduction steps or proof-of-concept
4. Potential impact (e.g., sandbox escape, data exfiltration, credential disclosure)

We aim to acknowledge reports within **72 hours** and provide a remediation plan or patch timeline once reproduced.
