# Changelog

All notable changes to `@hflin/cclin` will be documented in this file.

## [0.12.0] - 2026-12-31

### Added
- **Layered Memory & BM25 Retrieval**:
  - Split persistent memory into global (`<CCLIN_HOME>/memories/global.json`) and per-project (`<CCLIN_HOME>/memories/projects/<hash12>.json`) layers with atomic writes and cross-process file locking (`wx` lockfile).
  - Added `forget_note` and `search_memory` tools with zero-dependency Chinese/English tokenization and BM25 ranking across project notes, global notes, legacy `notes.md` (read-only compatible), and `history/*.jsonl`.
  - Refactored `src/runtime/memory-store.ts` into acyclic modules (`memory-storage.ts`, `memory-search.ts`, `memory-bm25.ts`).
- **Cross-Platform Support (macOS / Linux / Windows)**:
  - Unified `CCLIN_HOME` resolution (`src/utils/paths.ts`, supporting `~`, `~/`, `~\`) across config, prompt, memory, skills, and MCP modules.
  - Made `bash` execution asynchronous with platform shell routing (`cmd.exe /d /s /c` + `windowsVerbatimArguments` on Windows, `/bin/sh` on POSIX), split stdout/stderr byte budgets, and process-tree cleanup (`taskkill /T /F` on Windows, process group kill on POSIX).
  - Added CRLF/LF line-ending preservation for `read_file` / `edit_file` / `write_file`, cross-platform command/path safety checks (Windows drive/ADS/trailing-dot handling and quote-aware command splitting), safe clipboard capture (`pngpaste` → `osascript` fallback on macOS, PowerShell `param` + `-ExecutionPolicy Bypass` on Windows, `mkdtemp` private temp dir), symlink-aware skill discovery, and Windows legacy memory hash migration.
  - Added GitHub Actions 3-OS CI matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`, Node 22).
- **End-to-End Cancellation (`AbortSignal`)**:
  - Propagated `AbortSignal` through `Session`, `compactHistory`, ReAct loop, OpenAI / Anthropic / Gemini providers, `ToolOrchestrator`, `McpClientPool`, `spawn_agent`, and `bash` process-tree termination.
  - Added `Esc` cancellation while busy or awaiting approval in Ink TUI, preserving strict conversation role/tool-call pairing so subsequent turns continue cleanly without API protocol errors.
