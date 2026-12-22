# 17. Replies as threads

Check sent messages for the owner's reply and show it under the message, like a chat.

Needs: 15, 16, 09.

## What the person sees

- In the sent box, a message with a reply shows "Replied" and opens as a thread: your message,
  then the owner's reply with its "signed by the owner" check mark and any files.
- A Check for replies button in the sent view, and automatic checks on the inbox timer.
- A notification when a reply arrives (content hidden while locked, as in 06).

## Behaviour

- Per tracked message: `nightside receipt --at WHERE --fingerprint FP --out-dir SCRATCH` with the
  ten words on standard input (never as arguments). Same route as the send (decision 2 of 09).
- Status lines (`nothing known`, `held`, `acknowledged`) update the sent row. A verified reply
  is stored with the message (through the store backend) and marks it replied.
- A reply that fails verification is never opened; the row shows "A reply was found but its
  signature did not verify" once.
- Checking stops for a message once it has a reply, or after its profile's time to live has
  passed (the receipt expires with the message).
- Rate: at most one receipt request per message per auto check, and auto checks at least
  15 minutes apart for receipts.

## Decisions

1. One reply per message (the protocol allows one).
2. Receipt checks run in the main process; the words never reach the renderer here.
3. Automatic checks ride the inbox timer (each inbox's "every N minutes") and run once at launch;
   the main process keeps them at least 15 minutes apart. "Check for replies" in Sent and
   "Check for a reply" on one message run at once.
4. A message sent through Tor is only asked about through Tor; with Tor off it is skipped and
   says so. A message sent directly is asked through Tor when Tor is on, since Tor never falls
   back to the clear web (09).
5. A reply that does not verify: the row says so until the message is opened once. Checking
   goes on, since another address of the drop may hold the verified one.
6. The notification says "A reply arrived. Open Sent to read it.", never who or what.
7. The owner's files are classified like attachments (04); one that could be harmful is never
   opened by the app, only shown in Finder.

## Done when

- [x] A reply sent from this app's inbox to a message from its own compose shows as a thread.
- [x] The words never appear in arguments or logs.
- [x] Checks stop after a reply or expiry.
