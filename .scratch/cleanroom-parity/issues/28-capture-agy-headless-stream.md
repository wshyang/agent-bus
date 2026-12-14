# Capture the agy headless stream
Type: task
Status: deferred
Blocked by: none
Phase: 1
Deferred: 2026-12-14, out of agy usage. Frontier skips deferred tickets; set Status: open to resume.

## Question
Run agy -p (headless, stream-json/NDJSON) for a normal turn, a tool call, a tool error and, if reachable, an API error; scrub structure-only into assets/fixtures/agy/. Record the agy CLI version, the init/result record shapes and how they differ from the clean-room synthetic agy-headless decoder. Interactive protobuf is out of scope.
