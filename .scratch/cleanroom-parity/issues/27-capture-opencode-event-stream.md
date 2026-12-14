# Capture the opencode event stream
Type: task
Status: open
Blocked by: none
Phase: 1

## Question
Capture live opencode event-bus payloads (session.text.ended and neighbours) from a real opencode v2.5.x session, scrub them structure-only into assets/fixtures/opencode/, and record the actual event field names against the clean-room decoder. These events are not persisted in opencode.db, so a live capture is the only source.
