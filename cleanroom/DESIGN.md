# Airlock · clean-room pilot

Only product input was the owner's OpenSpec version 5, change greenfield-agent-bus-typescript. SHA256 69f512fb461f928a99fab00228a82f56e9ca8eb92401e571141aa063adf460bf. The CLI table and supplied defaults are the only baseline observations. No execution or study of prior implementations. All test principals and logs are invented. The scenario register records scope, not claimed coverage.

Decision record
- Keep one validated, versioned aggregate per project in SQLite. The command transaction sees the entire conflict domain. This trades throughput and write amplification for easy rollback and explicit cross-record checks. Separate append-only identities for receipts, principal bindings and hints. Managed listener owns no SQL handles, delegates ordered work to one worker.
- Lock the canonical directory inode using Linux flock on a duplicate file description. Each opener holds it until after close. Claim no other OS, network filesystem or power-loss certification. Use durable marker transitions. Stop on partial state.
- Provision a local operator and scoped client files. Separate endpoint authentication from request authority. No transport, claimed name or prose authorizes a session. Pull only. No timer-driven model work. Explicit operations carry a business ID independent of protocol IDs.
- Separate trusted adapter process and display projection from the service. Install from approved local bytes. A same-user process is trusted OS code. No untrusted sandbox claim. Treat all host evidence as unverified until separately observed.
- No implicit activation. Stage isolated roots and whole profiles. Disable by revoking bindings before stopping listeners. Retain separate state and explicitly reselect a known-good executable and its original root for rollback. Never infer continuity.

