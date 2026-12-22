# Nightside Client roadmap

Twenty features, specified one per file, built in the order below. Each phase ends with a working
app (a commit, so the app rebuilds) before the next one starts.

## Build order

| Phase | Specs | Why this order |
|---|---|---|
| 0. Foundations | [00](00-foundations.md) | Settings v2, the storage layer, the vault and one CLI runner. Almost every feature stands on these. |
| 1. Inbox basics | [01](01-multiple-inboxes.md), [02](02-star-archive-done.md), [03](03-search.md), [04](04-attachment-safety.md) | Daily use first. Multiple inboxes reshapes the settings and the store, so it lands before anything else builds on them. |
| 2. Privacy core | [05](05-encrypted-store.md), [06](06-touch-id-lock.md), [07](07-no-trace-mode.md), [08](08-burn-after-reading.md) | The storage backends are done before sending, so sent messages and receipt words are protected from the first day. 08 ships local delete first and full burn once the CLI gains `inbox --ack ID`. |
| 3. Trust and routing | [09](09-one-click-tor.md), [10](10-address-lookup.md), [11](11-contacts.md), [12](12-fingerprint-card.md), [13](13-drop-health.md), [14](14-envelope-inspector.md) | Tor and verified lookups come before the app sends anything, so no message ever leaves without a pinned key and the chosen route. |
| 4. Sending | [15](15-compose.md), [16](16-sent-box.md), [17](17-reply-threads.md) | Compose, then keeping the receipt words, then reading replies from them. |
| 5. Offline | [18](18-qr-show.md), [19](19-qr-read.md) | Needs sealing to a file (15) and the inspector (14). |
| 6. Owner setup | [20](20-new-drop-wizard.md) | Last: largest, and it plugs into the inbox wizard (01), health (13) and the fingerprint card (12). |

## Dependencies

```
00 ─┬─ 01 ─┬─ 02 ── 03
    │      ├─ 12 ──────────────┐
    │      └─ 13               │
    ├─ 04                      │
    ├─ 05 ── 06                │
    ├─ 07                      │
    ├─ 08 (CLI: inbox --ack)   │
    └─ 09 ── 10 ─┬─ 11 ── 15 ─┬─ 16 ── 17
                 └─ 14        └─ 18 ── 19
                                       20 ◄─ 01, 12, 13
```

## Open points for the owner

Every spec lists its defaults as numbered decisions. These ones matter most:

1. **Name of 07.** "No-trace mode" for now; Ghost mode, Blackout and Moonless were also considered.
2. **08 needs a CLI change:** `nightside inbox --ack ID` in the nightside repo. Until then Burn
   deletes on this Mac only.
3. **16 re-authentication:** receipt words ask for Touch ID or the passphrase on every reveal.
4. **18 density:** maximum packing (level L, 2,667 bytes a code) by default on screen.
5. **12 fingerprint drawing:** the visual fingerprint is a new, versioned drawing rule (print v1). Worth proposing to
   the protocol docs so other clients draw the same chart.
6. **19 decoder:** one third-party QR decoding library is added, sandboxed: jsQR 1.4.0 (Apache-2.0), in a hidden sandboxed window.
