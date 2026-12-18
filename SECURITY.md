# Security Policy

## Local-First & API Key Protection Architecture

PaperLens is designed as a **Local-First** desktop application. Your papers, annotations, reading states, terminology databases, and API keys stay strictly on your own machine:

1. **Encryption at Rest (Windows DPAPI)**:
   - Starting in **v1.4.1**, cloud LLM API keys (`model_providers.api_key`) and Zotero Private API keys (`zotero_config.apiKey`) are automatically encrypted before storage in SQLite using Windows DPAPI (`CryptProtectData`, scoped to the current Windows user account) with the `dpapi:v1:` prefix.
   - Legacy plaintext keys from older versions are migrated transparently on startup.
   - If your `paperlens.db` file is copied to another machine or Windows account, encrypted keys cannot be decrypted and safely degrade to empty.
   - On non-Windows platforms (running from source), protect your local data directory with user-only filesystem permissions (`chmod 700`).

2. **HTTP Response Redaction**:
   - All backend GET/PUT/POST endpoints (`/api/bootstrap`, `/api/settings/providers/*`, `/api/zotero/*`) **never** return plaintext API keys back to the renderer process. Only `hasApiKey`, `apiKeyMasked` (e.g. `sk-••••a9f2`), and `keyEncrypted` flags are sent.
   - Updating unrelated fields (such as Base URL or auto-sync) preserves the stored encrypted secret unless you explicitly submit a new key or invoke `clearApiKey: true`.

3. **Transport, Binding & Log Hygiene**:
   - The embedded FastAPI backend listens strictly on `127.0.0.1` (loopback only) with CORS restricted to `localhost` / `127.0.0.1`.
   - Zotero Web API key verification uses `GET /keys/current` with the `Zotero-API-Key` header (the key never appears in the request URL).
   - Backend error payloads and `desktop.log` apply secret-redaction regexes (`sk-...`, `Bearer ...`, `Zotero-API-Key`, `/keys/...`).

4. **Backup Hygiene**:
   - One-click `.zip` backups (`/api/system/backup`) support `?stripKeys=true` to strip all cloud & Zotero API keys from the snapshot before export (recommended when moving backups across machines or sharing a workspace).

5. **Zotero Read-Only Guarantee**:
   - PaperLens copies `zotero.sqlite` to a temporary directory before read-only querying and **never** locks Zotero, modifies, or deletes original PDF files inside your Zotero storage folder.

## Reporting a Vulnerability

If you discover a security issue, please report it privately via GitHub Security Advisories (or directly to the repository maintainer) rather than posting secrets or exploits in public issues.
