# Capture claude hook payloads live
Type: task
Status: open
Blocked by: none
Phase: 1

## Question
Run a live claude session with MessageDisplay and StopFailure hooks that dump their stdin payloads, then scrub them with the assets/fixtures scrubber (structure only) into assets/fixtures/claude/. Record the claude version and the payload field names (delta/final vs text/last). Needed by the claude content profile (see Define real-host profile acceptance).
