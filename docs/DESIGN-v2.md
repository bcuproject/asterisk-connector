# Asterisk Connector v2 — one PBX service for every project

Status: **draft for review** (3 Dec 2026). Nothing here is built yet.

## Why

Today the same Asterisk work is written again in each project:

- **WhatsApp Call Watcher** (Lovable panel) logs in to the server as **root over SSH** and sends ~30 hand-written shell
  scripts: write configs with heredocs, upload files as base64, reload, read SIP passwords back from the CLI.
- **SoyTuTaxi / BCU voice agents** run on the same server and are managed through this connector's MCP tools.
- Sweet Spot, AGGS and future projects will need extensions, trunks, call routing and AI agents too.

v2 turns this repository into **one service per Asterisk server** that any project calls through a small, typed,
authenticated API, and that Claude keeps using through MCP. Projects stop running shell commands on the PBX.

## The answer to "can we call it from different projects?" — yes, by design

```
 SoyTuTaxi (Supabase)  ─┐                                   ┌─ Claude (MCP, existing tools)
 Lovable panel (Start) ─┼─ HTTPS + project API key ─► Asterisk Connector ─► Asterisk (local: AMI/ARI + helper)
 Sweet Spot / AGGS     ─┘        (REST /v1)              on the PBX         └─ voice-agent apps (/opt/…)
                       ◄──────── signed webhooks (call events, job results) ──┘
```

Each project gets its **own API key**, its **own extension range**, its **own config files** and its **own webhook**.
A project can only see and change what it owns, so one project's deploy can't break another project's calls.

Reusable pieces, like `whatsapp-kit`:

| Package | What it is |
| --- | --- |
| `asterisk-connector` (this repo) | The service installed on each PBX (REST + MCP + webhooks) |
| `@bcuproject/asterisk-client` (`/client`, published from this repo) | Dependency-free TypeScript SDK every project imports: `createAsterisk({ url, apiKey })` |
| `@bcuproject/whatsapp-kit` | WhatsApp Cloud API (messages, webhooks, calls, number settings), used for the WhatsApp side |

## 1. Projects, API keys and scopes

A **project** is a row in the connector's local store (SQLite at `/var/lib/asterisk-connector/state.db`, root-owned 0600):

| Field | Example |
| --- | --- |
| `id` / `name` | `soytutaxi` / SoyTuTaxi |
| `extensionRanges` | `2000-2099` (phones), `2100-2149` (web dialers), `2150-2159` (gateways) |
| `prefix` | `stt` → contexts `stt-…`, files `pjsip_stt.conf`, `extensions_stt.conf` |
| `webhookUrl` + `webhookSecret` | where events go, HMAC-signed |
| `soundsDir` | `/var/lib/asterisk/sounds/custom/stt` |

**API keys** (`ak_<id>_<secret>`, only the SHA-256 hash is stored) belong to one project and carry **scopes**:

`read` · `calls` (originate, hang up, transfer *its own* calls) · `extensions` · `routes` · `trunks` · `files` ·
`apps` · `install` · `admin` (projects, keys, raw config, server-wide reload).

Keys can be limited to source IPs, expire, and are rotated with an overlap period. Every request is audit-logged as a JSON
line (key id, project, action, target, result; never secrets or file contents). Rate limits per key.

The existing MCP endpoint stays and maps to an `admin` key, so Claude keeps today's tools.

## 2. Resources (REST `/v1`, OpenAPI spec served at `/v1/openapi.json`)

| Resource | Operations | Notes |
| --- | --- | --- |
| `GET /v1/server` | version, uptime, active calls, load, disk | `read` |
| `/v1/extensions` | list · create · update · delete · `POST /:ext/rotate-secret` · `GET /:ext/registration` | Number taken from the project's range; uniqueness guaranteed by the store (same idea as Lovable's `sip_extension_registry`). Kinds: `phone` (UDP/TLS), `webrtc` (WSS + DTLS), `gateway` (desktop app), `trunk-registration` (3CX). The password is returned **once** on create/rotate. |
| `/v1/credentials/:token` | resolve a short-lived dial token → SIP login | For web dialers and desktop gateways: links never contain the password (the Lovable "reusable link" idea, without SSH). |
| `/v1/devices` | `POST /activation-codes` · `POST /activate` · `POST /heartbeat` | One-time activation code → per-install device token (hashed), exactly the Lovable gateway flow, now reusable by any project. |
| `/v1/trunks` | list · create · update · delete · status | Types: `whatsapp-meta` (Meta's SIP calling), `sip-provider`, `gsm`. |
| `/v1/routes` | `PUT` the project's inbound/outbound rules | Declarative: number or WhatsApp line → extension / ring group / queue / AI agent (AudioSocket) / webhook-decides. Rendered into the project's own dialplan file. |
| `/v1/calls` | list live · `POST` originate · `POST /:id/hangup` · `/transfer` · `/record` | Through **ARI/AMI**, not CLI scraping. A project only sees calls on its extensions/trunks. |
| `/v1/files` | `PUT` (streamed upload, sha256, size limit) · `GET` · `DELETE` · list | Real uploads instead of base64 in shell commands. Areas: `sounds` (prompts, converted to the right format), `moh`, `apps`. |
| `/v1/apps` | upload a package (`.tar.gz` + `app.json` manifest) · install · update · restart · logs · status | For AudioSocket relays / voice agents: the manifest declares the folder, the systemd unit and the env keys; the helper installs it. Replaces "base64 bundle inside the SSH command". |
| `/v1/configs` | read · diff · write · reload · backups · restore | `admin` only; same safety as today (backup, atomic write, reload, roll back on ERROR). Projects normally never need it: extensions/routes/trunks render their own files. |
| `/v1/jobs/:id` | status + log (SSE stream) | Long tasks run as jobs: fresh install, firewall apply, app install, bulk deploy. |

### Changes are always safe

Same pipeline as the current `edit_config`, applied to everything generated:

1. Render the project's files (`pjsip_<prefix>.conf`, `extensions_<prefix>.conf`) from the store.
2. Validate: every endpoint has its AOR and auth, every `Goto`/`Dial` target exists, WebRTC endpoints have DTLS, no
   transport pinned on gateways (the checks Lovable's panel learned the hard way).
3. Back up, write atomically, make sure `#tryinclude` lines exist once, de-duplicate sections across files.
4. Reload only what changed (`pjsip reload`, `dialplan reload`).
5. Verify against the **running** Asterisk (endpoint loaded, auth matches, AOR exists). On failure, restore and reload.
6. Return a diff and a verification report; send a `deploy.completed` / `deploy.failed` webhook.

## 3. Events (webhooks to each project)

`call.ringing` · `call.answered` · `call.ended` (duration, cause) · `registration.changed` (extension online/offline) ·
`deploy.completed` / `deploy.failed` · `job.finished` · `trunk.down` / `trunk.up` · `device.activated` ·
`device.offline` (no heartbeat).

Signed like Meta's: `X-Connector-Signature: sha256=<HMAC(body, webhookSecret)>`, retried with backoff, de-duplicated by
event id. The client SDK has `verifyWebhook()` and a ready `Request → Response` handler (same shape as whatsapp-kit).

## 4. How it runs on the server (no root shell)

- The connector runs as the unprivileged `claude-mcp` user, bound to `127.0.0.1`, behind Caddy (HTTPS).
- **Live calls and state** through **ARI** (REST + WebSocket events) and **AMI**, with their own Asterisk users limited
  to what the connector needs. No more `asterisk -rx` parsing for calls/registrations.
- **Everything privileged** (write `/etc/asterisk`, reload, install apps, firewall, systemd) goes through one
  **root-owned helper** with a fixed list of operations and argument checks, extending today's `claude-app-helper`.
  The API never passes shell text to it.
- `RUN_MODE=ssh` stays for connectors that manage a PBX from another machine; the same helper operations are called
  over SSH with a pinned host key.

## 5. WhatsApp calls

Preferred: **Meta's official WhatsApp Business Calling over SIP**.

1. `POST /v1/trunks { type: "whatsapp-meta", phoneNumberId }` creates the TLS/SRTP Opus trunk and its dialplan.
2. The project (or the connector, with the project's Meta token) uses **whatsapp-kit** to point that number's calling
   settings at this PBX and to request call permission / start business calls.
3. Inbound WhatsApp calls then ring extensions, queues or AI agents like any other trunk; outbound uses `POST /v1/calls`.

The Lovable desktop gateway (WhatsApp desktop app + VB-Cable) stays supported as an extension of kind `gateway` with
device activation, but it is the fallback: it depends on WhatsApp's desktop UI and isn't an official integration.

To check before building: Meta's exact calling-settings fields for SIP, TLS certificate requirements, and codecs on our
Asterisk version.

## 6. The client SDK

```ts
import { createAsterisk } from "@bcuproject/asterisk-client";

const pbx = createAsterisk({ url: "https://206-189-123-28.sslip.io", apiKey: process.env.ASTERISK_API_KEY! });

const ext = await pbx.extensions.create({ kind: "webrtc", label: "Dispatcher Ana" });   // { extension: "2101", password, wssUrl }
const link = await pbx.credentials.dialLink(ext.extension, { ttlMinutes: 60 * 24 * 30 }); // no password in the link
await pbx.routes.set({ inbound: [{ from: { trunk: "wa-main" }, to: { ringGroup: ["2101", "2102"], timeout: 30, then: { agent: "taxi" } } }] });
await pbx.files.upload("sounds", "welcome.wav", file);
const call = await pbx.calls.originate({ from: "2101", to: "+447700900001" });
await pbx.calls.hangup(call.id);
```

Dependency-free, `fetch` + Web Crypto, runs on Deno/Supabase, Node 18+, Bun, Workers. Typed errors with `.code`.

## 7. Plan

| Phase | What | Result |
| --- | --- | --- |
| 1 | Projects + API keys + scopes + audit; REST for today's tools; OpenAPI; SDK skeleton | Any project can read status and configs safely |
| 2 | Extensions (with the registry), credentials/dial links, device activation; per-project rendered files + safe deploy | Replaces the Lovable panel's SSH deploy and the extension registry |
| 3 | ARI/AMI: live calls, originate/hangup/transfer, events → webhooks | Projects react to calls in real time |
| 4 | Files and apps (packages instead of base64), jobs with streamed logs, fresh install as a job | Replaces the base64/heredoc installers |
| 5 | WhatsApp Meta SIP trunk + whatsapp-kit wiring; routes to AI agents | Official WhatsApp calls into the PBX |
| 6 | Move the Lovable panel and SoyTuTaxi onto the SDK; retire their SSH code | One way to talk to the PBX |

## Before building

- **This repository is public.** Keep secrets out of it (they live in `.env` / the state DB on the server), and remove
  the committed `setup/__pycache__/` folder. Consider making it private.
- Decide: one PBX for all projects or one per project/customer (the design supports both; the SDK takes a URL per
  server).
- Decide the extension ranges per project, and which project goes first (suggested: the Lovable panel, phase 2).
