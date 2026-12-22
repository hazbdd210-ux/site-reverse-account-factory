# Bridge Anything — integration notes for site-reverse-account-factory

Vendored skill: `references/bridge-anything/SKILL.md` (MIT, Artesiana; upstream
`duozokker/bridge-anything`, commit `170c2c3903ad5d845d110ad1b58a6582841da130`).
It covers a different problem from `opencode-bridge`: building a typed bridge
(REST + MCP + optional CLI) next to **legacy / on-premise software with no
usable API** (practice management, dealer systems, tax/accounting desktop
apps, ERPs), using REA (Reverse Engineer Anything) to locate and verify data
access and write paths.

## When to use it

- An app, automation or agent needs data from an on-prem/legacy system that
  has no API, or only a partner-only API.
- The user wants an MCP server or REST API for a desktop/server system of
  record.
- The user asks to bridge legacy software for interoperability on an
  installation they are licensed for or have written permission to analyse.

Do **not** use it to bypass licence checks, DRM, encrypted credentials or
other access controls; if that is the only way in, stop and ask the vendor or
the customer's administrator.

## Non-negotiable rules (from the vendored skill)

1. **Evidence first.** Every table, column, file, query and write path cited
   in `BRIDGE.md` must trace to a schema dump, SQL string in an assembly,
   recorded file write/diff, or vendor document. Unverified = `UNKNOWNS.md`,
   never a guess.
2. **Three living files from step 1:** `BRIDGE.md` (data map, mappings, access
   path, evidence), `UNKNOWNS.md` (open question + probe that answers it),
   `DATA-PROTECTION.md` (personal-data fields, destinations, retention,
   agreements).
3. **Work on a copy.** Test installation, restored backup or snapshot. The
   live system is touched only read-only in step 4 after the user approves.
4. **Prerequisite:** REA connected (`npx rea-agents setup`, then restart
   agent); if REA tools are missing, load REA's `reverse-engineer-anything`
   skill.
5. **Access-path order (per data area):** vendor API/SDK/export →
   interface files/import folders → read-only DB user on replica/snapshot →
   UI automation. Writes only through a path the app itself uses, reproduced
   exactly (same statements, order, transaction boundaries, triggers,
   sequences) or via the app's import/interface function.
6. **Data protection:** replace personal data before fixtures/logs/screenshots
   leave the test machine; check GDPR/HIPAA/§203 StGB notes when the data is
   health, financial or employee data (EU/Germany/US).

## Seven steps (completion-gated)

1. **Right to do this** — record installation, who authorised it, purpose
   (interoperability), vendor official options with link or "none found".
2. **Find the data** — `inspect_desktop_application`, config files
   (`*.config/*.ini/*.xml/*.json/*.udl`), registry, data-access code
   (`inspect_managed_artifact` for .NET, `open_binary` for native,
   `analyze_javascript_application` for Electron/Node, HAR +
   `inspect_web_network_capture` for HTTP clients), engine files. Engine table
   (SQL Server, Firebird, SQL Anywhere, Btrieve/Zen, Access, dBase/FoxPro,
   SQLite, PostgreSQL/MySQL, Caché/IRIS, Oracle) is in
   `references/bridge-anything/references/find-the-data.md`.
3. **Map each data area** — keys/IDs, deletion mode, change markers,
   encodings/date formats/code tables; derive write SQL from code and confirm
   by diffing DB before/after one UI action; compare 3–5 real records against
   the UI. Record every mismatch in `UNKNOWNS.md`.
4. **Choose access path per area** — table data area → path → `read` or
   `read_write` with reason; user approves.
5. **Build the bridge** — contract first, one `source/` layer, business logic
   in `service/`, thin `rest.ts` / `mcp.ts` / optional `cli.ts`; see
   `references/bridge-anything/references/bridge-blueprint.md` for layout,
   schema rules (domain names, string IDs, ISO dates, minor-unit money, decoded
   code tables, cursor pagination, `changedSince` only with a reliable marker),
   MCP tool hints, read-only grants check at startup, parameterised queries +
   timeouts + page limits, writes (`dryRun`, idempotency key, confirmation or
   approval workflow, append-only audit log), packaging as Windows service or
   systemd unit, localhost/practice-network binding, hashed client API keys,
   anonymised fixture tests, MCP test, version-drift refuse-write guard.
6. **Connect the app** — generate typed client from `contract/` or register
   MCP server; app talks only to the bridge, never the legacy DB.
7. **Share (optional)** — internal / open source / OpenCoupler; mapping and
   confirmation flow in
   `references/bridge-anything/references/publish-to-opencoupler.md`. Never
   submit a public listing without showing the user the full text and getting
   an explicit yes (`submit_listing` with `confirm: true` only then).

## Required reading

- `references/bridge-anything/SKILL.md` — full workflow
- `references/bridge-anything/references/bridge-blueprint.md` — layout,
  contract, writes, packaging, tests, version drift
- `references/bridge-anything/references/find-the-data.md` — engine table,
  REA tools, interfaces (xDT/HL7/FHIR/DATEV/qbXML)
- `references/bridge-anything/references/legal-and-data-protection.md` — EU
  Art. 6/8, US §1201(f), GDPR, §203 StGB, HIPAA, fixtures
- `references/bridge-anything/references/publish-to-opencoupler.md` — optional
  marketplace listing flow
