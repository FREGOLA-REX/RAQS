# Security Model

Quantitative research platforms routinely execute user-authored and agent-authored Python code (custom factors, custom allocators, skill scripts) alongside untrusted external PDFs and web pages. **RAQS enforces defense-in-depth with fail-closed OS isolation and strict secret redaction.**

[English](SECURITY-MODEL.md) · [简体中文](zh-CN/SECURITY-MODEL.md) · [Documentation Index](README.md) · [Vulnerability Reporting](../SECURITY.md)

---

## 1. Threat Model

RAQS is designed as a **local-first research workbench** (no cloud custody, no live brokerage execution). Its primary security threats are:

1. **Untrusted / Agent-Generated Code Execution**: Custom factor code, custom portfolio allocators, or skill scripts attempting to read host files (SSH keys, credentials, `~/.codex`), exfiltrate data over the network, spawn background processes, mutate engine modules, or exhaust CPU/memory.
2. **Prompt Injection from External Documents**: Malicious instructions embedded inside uploaded broker PDFs or scraped web pages trying to steer agent tool calls or leak secrets.
3. **Secret & Internal Path Leakage**: API keys, bearer tokens, RFC 7617 basic auth headers, or local absolute paths leaking into chat responses, side questions, audit logs, or exported artifacts.
4. **Data & OOS Tampering**: Code attempting to inspect future dates, bypass `trial_ledger`, or silently read the sealed holdout window.

---

## 2. 9-Layer OS-Level Execution Sandbox

All custom factors, custom methods, and skill scripts execute inside `raqs/sandbox.py` under nine layered controls:

| Layer | Protection |
| --- | --- |
| **1. Native OS Isolation** | **macOS**: Seatbelt (`sandbox-exec`) with explicit deny-default profile. **Linux / WSL**: bubblewrap (`bwrap`) mount, PID, and network namespace isolation. |
| **2. Fail-Closed Enforcement** | If neither `sandbox-exec` nor `bwrap` is operational on the host, custom code execution **refuses to run** rather than falling back to an unsandboxed subprocess. |
| **3. Network Denial** | Outbound and inbound sockets are blocked at the kernel sandbox layer; custom factor code has zero network access. |
| **4. Minimal Read-Only Filesystem** | Only the strictly required Python runtime and ephemeral scratch workspace are visible; user home directories, workspace SQLite databases, and sibling repositories are unreachable. |
| **5. Process Isolation & Warm Zygotes** | Execution happens in isolated worker / warm Zygote processes separate from the Studio gateway and engine coordinator, with deterministic teardown on error or timeout. |
| **6. Resource & Wall-Clock Bounds** | Strict CPU, memory, and timeout caps prevent runaway allocations or infinite loops from hanging the workbench. |
| **7. AST & Import Allowlisting** | Static inspection restricts dangerous builtins, dynamic `eval`/`exec` escapes, and disallowed system modules prior to execution. |
| **8. Module Immutability Guards** | Core numerical and engine modules are verified against monkey-patching and runtime tampering across calls. |
| **9. Causal Prefix Replay Verification** | Host-driven day-by-day prefix replay catches temporal lookahead even inside syntactically valid, sandbox-compliant factor code. |

### Platform Verification Status (Honest Scope)

- **macOS (`sandbox-exec` / Seatbelt)**: Live kernel-enforced verification completed, including escape attempts, filesystem read denials, network denials, and hostile `1.2M`-NaN input stress testing.
- **Linux / WSL (`bwrap` / bubblewrap)**: Backend fully implemented and verified via automated contract and invocation tests; operators on Linux should confirm unprivileged user namespaces are enabled in their kernel/container runtime.

---

## 3. Unified Sanitization & Secret Redaction

Studio enforces a single shared sanitization pipeline (`studio/src/agent/aside.ts` and shared redactors) across **all four user-visible and background paths**:

- Primary conversation turns
- Aside (side-question) replies
- Manual follow-up turns
- Background `autoFollowups` and audit exports

The pipeline redacts API tokens, bearer headers, RFC 7617 Basic auth credentials, and sensitive internal runtime artifacts while preserving legitimate research numbers, dates, and cited evidence IDs.

---

## 4. Document & Web Ingestion Boundaries

- External web search runs through a loopback-bound local SearXNG container (`127.0.0.1`), and fetched pages are stored as static snapshots in the local Library (`raqs/web.py`).
- External model CLIs (such as Codex CLI when configured as a reasoning backend) are launched with their own native shell, filesystem, browser, and web tools explicitly disabled (`--disable shell_tool`, read-only sandbox, stripped model catalog) so every workspace action passes strictly through RAQS's audited tools.

---

## 5. Reporting Security Issues

If you discover a sandbox escape, secret leak, or security vulnerability in RAQS, please follow the responsible disclosure procedure in [SECURITY.md](../SECURITY.md) rather than opening a public issue.
