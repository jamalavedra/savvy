# Security policy

Savvy handles meeting audio, transcripts, and private business documents. Bugs that expose that
material matter more here than the size of the code would suggest, and we would rather hear about
them early.

## Reporting a vulnerability

Report privately through [GitHub Security Advisories](https://github.com/jamalavedra/savvy/security/advisories/new).
Please don't open a public issue for a security bug.

Include what you did, what happened, and what you expected. A rough proof of concept helps more
than a polished one. You should get an acknowledgement within a week.

## What we consider in scope

- Client documents, transcripts, or audio reaching a network destination the user did not select
- Provider API keys or sign-in tokens leaking out of the macOS Keychain or Windows Credential
  Manager, into logs, or into crash output
- Local state readable by another user account on the same computer
- Savvy's hosted service (`backend/`) giving one account another's data, connections or allowance.
  Please test with your own accounts and invented data
- Anything defeating the update signature check, or allowing an unsigned update to install
- Prompt injection in a source document that causes Savvy to exfiltrate other clients' data

## Known design limits

These are documented behaviour rather than vulnerabilities, though reports that they work
differently than described are very much in scope:

- **Meeting audio is streamed to a third-party transcription provider.** This is inherent to the
  current build — there is no working offline transcription. The README's "Where your data goes"
  table is the authoritative summary.
- With your own providers, recommendations come from a locally installed `codex` or `claude` CLI,
  so excerpts leave the machine under your own account with that vendor.
- With Savvy managed assistance, audio passes through Savvy's hosted service to Deepgram, and
  selected excerpts, the brief and recent transcript turns pass through it to Fireworks, under
  Savvy's accounts.
- Savvy relies on the operating system for encryption at rest, such as FileVault on a Mac, and adds
  no application-layer encryption.

## Supported versions

Only the latest release receives fixes.
