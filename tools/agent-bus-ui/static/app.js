"use strict";
// Agent-bus mission control front end.
// Every bus-derived string is rendered with textContent / createElement /
// setAttribute only. The banned markup-sink literals never appear here
// (a static grep test enforces that).

(function () {
  // Token: move #t= fragment into sessionStorage, then strip it from the
  // visible URL / history entry immediately.
  let token = sessionStorage.getItem("agentbus-ui-token") || "";
  const frag = new URLSearchParams(location.hash.replace(/^#/, ""));
  if (frag.get("t")) {
    token = frag.get("t");
    sessionStorage.setItem("agentbus-ui-token", token);
    history.replaceState(null, "", location.pathname + location.search);
  }

  const state = {
    project: null,
    meta: null,
    peers: [],
    lastGcDryRun: "",
    blobUrls: [],
    builderTasks: [],
    builderRuns: [],
    dispatchDefaults: { harness: "pi", role: "", model: "", verifierT2: "", expectedArtifact: "" },
    dispatchTasks: [],
  };

  const $ = (id) => document.getElementById(id);

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function setStatus(text) {
    $("status").textContent = text;
  }

  async function api(path, options) {
    const opts = options || {};
    const headers = { "X-AgentBus-UI-Token": token };
    if (opts.body) headers["Content-Type"] = "application/json";
    const resp = await fetch(path, {
      method: opts.method || "GET",
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    if (!resp.ok) {
      throw new Error("HTTP " + resp.status + ": " + (data.error || text.slice(0, 200)));
    }
    return data;
  }

  function cliSummary(res) {
    if (!res || typeof res !== "object") return String(res);
    if (res.exit_code === undefined) return JSON.stringify(res).slice(0, 500);
    let out = res.stdout;
    if (out && typeof out === "object") out = JSON.stringify(out, null, 1).slice(0, 1200);
    return "exit " + res.exit_code + (res.stderr ? "\nstderr: " + res.stderr : "") +
      (out ? "\n" + out : "");
  }

  async function confirmCli(message, path, body) {
    if (!window.confirm(message)) return null;
    const res = await api(path, { method: "POST", body });
    setStatus(cliSummary(res));
    return res;
  }

  function ageText(tsSeconds) {
    if (!tsSeconds) return "—";
    const mins = Math.max(0, Math.round((Date.now() / 1000 - tsSeconds) / 60));
    if (mins < 60) return mins + "m ago";
    const hrs = Math.round(mins / 60);
    if (hrs < 48) return hrs + "h ago";
    return Math.round(hrs / 24) + "d ago";
  }

  // ---- panels ------------------------------------------------------------
  function renderMeta(meta) {
    state.meta = meta;
    const pre = $("meta");
    clear(pre);
    const lines = [
      "bus_root: " + meta.bus_root,
      "schema user_version: " + meta.user_version,
      "server: " + meta.server_version,
      "daemon: " + (typeof meta.daemon === "object" ? JSON.stringify(meta.daemon) : meta.daemon),
      "leader: " + (meta.leaders ? JSON.stringify(meta.leaders) : "(switch project to load)"),
    ];
    pre.textContent = lines.join("\n");
  }

  function renderAttention(data) {
    const box = $("attention");
    clear(box);
    const monitor = (data && data.monitor) || {};
    const findings = (monitor.stdout && monitor.stdout.findings) || [];
    const supplements = (data && data.supplements) || {};
    let shown = 0;
    for (const f of findings) {
      const item = el("div", "attention-item",
        "[" + f.code + "] " + f.summary +
        (f.unstick_target ? " (unstick=" + f.unstick_target + ")" : ""));
      box.appendChild(item);
      shown += 1;
    }
    for (const p of supplements.untrusted_projects || []) {
      box.appendChild(el("div", "attention-item",
        "No project_trust grant for project: " + p));
      shown += 1;
    }
    for (const d of supplements.drift || []) {
      box.appendChild(el("div", "attention-item",
        "Ledger/board drift: task '" + d.title + "' still pending but board announced LANDED (" + d.post_id + ")"));
      shown += 1;
    }
    if (!shown) box.appendChild(el("div", "muted", "Nothing needs attention."));
  }

  function peerTitle(p) {
    return (p.alias ? "@" + p.alias + " " : "") + p.session_id;
  }

  function renderPeers(peers) {
    state.peers = peers;
    const box = $("peers");
    clear(box);
    for (const p of peers) {
      const deemph = p.status === "offline" || p.status === "stopped" ||
        p.listen_mode === "off" || p.role === "subagent";
      const card = el("div", "peer-card" + (deemph ? " deemph" : ""));
      card.appendChild(el("div", "title", peerTitle(p)));
      const dl = document.createElement("dl");
      const rows = [
        ["harness", p.harness], ["project", p.project], ["role", p.role],
        ["mode", p.mode], ["status", p.status], ["listen", p.listen_mode],
        ["filter", p.filter_mode], ["model", p.model || "—"],
        ["cwd", p.cwd || "—"], ["worktree", p.worktree_path || "—"],
        ["last_seen", ageText(p.last_seen)],
      ];
      for (const [k, v] of rows) {
        dl.appendChild(el("dt", null, k));
        dl.appendChild(el("dd", null, v));
      }
      card.appendChild(dl);
      card.addEventListener("click", () => openInspector(p));
      box.appendChild(card);
    }
    if (!peers.length) box.appendChild(el("div", "muted", "No peers."));
  }

  function renderProjects(peers) {
    const select = $("project-select");
    const projects = [...new Set(peers.map((p) => p.project).filter(Boolean))].sort();
    if (!state.project || !projects.includes(state.project)) {
      state.project = projects[0] || null;
    }
    clear(select);
    for (const proj of projects) {
      const opt = document.createElement("option");
      opt.value = proj;
      opt.textContent = proj;
      if (proj === state.project) opt.selected = true;
      select.appendChild(opt);
    }
  }

  function renderCanvas(runs, tasks, worktrees, leases) {
    const box = $("canvas");
    clear(box);
    const byRun = new Map();
    for (const t of tasks) {
      if (!byRun.has(t.run_id)) byRun.set(t.run_id, []);
      byRun.get(t.run_id).push(t);
    }
    for (const run of runs) {
      const div = el("div", "canvas-run");
      div.appendChild(el("strong", null,
        run.title + " [" + run.status + "]" +
        (run.verifier_target ? " verifier=" + run.verifier_target : "")));
      const list = el("div");
      for (const t of byRun.get(run.id) || []) {
        const chip = el("span", "task-chip" + (t.state === "blocked" ? " blocked" : ""),
          t.title + " · " + t.state +
          (t.owner_session_id ? " · " + t.owner_session_id : ""));
        chip.addEventListener("click", () => openTaskInspector(t));
        list.appendChild(chip);
      }
      div.appendChild(list);
      box.appendChild(div);
    }
    if (!runs.length) box.appendChild(el("div", "muted", "No swarm runs."));
    const wt = el("div", "muted", "Worktrees: " + worktrees.map((w) => w.name + " [" + w.status + "]").join(", "));
    const ls = el("div", "muted", "Leases: " + leases.map((l) => l.kind + ":" + l.pattern).join(", "));
    box.appendChild(wt);
    box.appendChild(ls);
  }

  // ---- inspector -----------------------------------------------------------
  function revokeBlobs() {
    for (const u of state.blobUrls) URL.revokeObjectURL(u);
    state.blobUrls = [];
  }

  async function previewArtifact(path, mount) {
    const root = state.meta && state.meta.bus_root;
    const spoolPrefix = root ? root + "/artifacts/" : null;
    if (!spoolPrefix || !path.startsWith(spoolPrefix)) {
      mount.appendChild(el("span", null, path + " (outside spool — open locally)"));
      return;
    }
    const rel = path.slice(spoolPrefix.length);
    const btn = el("button", null, "Preview: " + path.split("/").pop());
    btn.addEventListener("click", async () => {
      try {
        const resp = await fetch("/api/artifact?path=" + encodeURIComponent(rel), {
          headers: { "X-AgentBus-UI-Token": token },
        });
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        state.blobUrls.push(url);
        if (blob.type.startsWith("image/")) {
          const img = document.createElement("img");
          img.src = url;
          img.alt = path;
          mount.appendChild(img);
        } else {
          const pre = el("pre", null, (await blob.text()).slice(0, 20000));
          mount.appendChild(pre);
        }
      } catch (e) {
        mount.appendChild(el("span", null, "preview failed: " + e.message));
      }
    });
    mount.appendChild(btn);
  }

  function artifactPaths(msg) {
    if (!msg.artifacts_json) return [];
    try {
      const parsed = JSON.parse(msg.artifacts_json);
      if (Array.isArray(parsed)) return parsed.map((a) => (a && a.path) || String(a));
      if (parsed && parsed.path) return [parsed.path];
    } catch (e) { /* fall through */ }
    return [String(msg.artifacts_json)];
  }

  function messageRow(m) {
    const pre = el("pre", null,
      "[" + m.kind + "] " + (m.from_session || "?") + " -> " + (m.resolved_to || "*") +
      " · " + m.state + " · " + ageText(m.created_at) + "\n" +
      (m.subject || "") + (m.body ? "\n" + String(m.body).slice(0, 600) : ""));
    return pre;
  }

  async function openInspector(peer) {
    const drawer = $("inspector");
    const body = $("inspector-body");
    revokeBlobs();
    clear(body);
    drawer.hidden = false;
    body.appendChild(el("h2", null, peerTitle(peer)));
    const sid = peer.session_id;
    try {
      const [msgs, filters, audit] = await Promise.all([
        api("/api/sessions/" + encodeURIComponent(sid) + "/messages?limit=50"),
        api("/api/filters?session=" + encodeURIComponent(sid)),
        api("/api/audit?actor=" + encodeURIComponent(sid) + "&limit=30"),
      ]);
      body.appendChild(el("h3", null, "Configuration"));
      body.appendChild(listenControls(peer));
      body.appendChild(filterControls(peer));
      body.appendChild(el("h3", null, "Unacked backlog"));
      const backlogBox = el("div");
      for (const b of msgs.backlog || []) {
        backlogBox.appendChild(el("div", null,
          "[" + b.kind + "] from " + b.from_session + " · " + b.state + " · " + (b.subject || "")));
      }
      for (const mn of msgs.board_mentions || []) {
        backlogBox.appendChild(el("div", null,
          "[board mention] " + mn.state + " · " + (mn.subject || mn.message_id)));
      }
      if (!(msgs.backlog || []).length && !(msgs.board_mentions || []).length) {
        backlogBox.appendChild(el("div", "muted", "Nothing unacked."));
      }
      body.appendChild(backlogBox);
      body.appendChild(el("h3", null, "Recent messages"));
      for (const m of msgs.messages || []) {
        const row = messageRow(m);
        body.appendChild(row);
        for (const p of artifactPaths(m)) previewArtifact(p, body);
      }
      body.appendChild(el("h3", null, "Filters (current)"));
      body.appendChild(el("pre", null, "block: " + JSON.stringify(filters.block && filters.block.stdout) +
        "\nallowlist: " + JSON.stringify(filters.allowlist && filters.allowlist.stdout)));
      body.appendChild(el("h3", null, "Audit events (actor = this peer)"));
      for (const a of (audit.rows || [])) {
        body.appendChild(el("pre", null, a.summary));
      }
    } catch (e) {
      body.appendChild(el("div", null, "inspector load failed: " + e.message));
    }
  }

  function listenControls(peer) {
    const wrap = el("div", "row");
    const label = el("label", "small", "listen_mode for " + peer.session_id + ": ");
    const select = document.createElement("select");
    for (const mode of ["off", "normal", "all"]) {
      const opt = document.createElement("option");
      opt.value = mode;
      opt.textContent = mode;
      if (mode === peer.listen_mode) opt.selected = true;
      select.appendChild(opt);
    }
    const btn = el("button", null, "Apply listen toggle");
    btn.addEventListener("click", async () => {
      const argv = "agent-bus --session " + peer.session_id + " listen " + select.value;
      await confirmCli(
        "Run:\n" + argv +
        "\n\nAudit attribution: core records NO audit event for listen changes (sessions row only).",
        "/api/listen",
        { session: peer.session_id, mode: select.value }
      );
      refreshAll();
    });
    label.appendChild(select);
    wrap.appendChild(label);
    wrap.appendChild(btn);
    return wrap;
  }

  function filterControls(peer) {
    const wrap = el("div");
    const row = el("div", "row");
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "sender pattern";
    input.size = 28;
    const modeSelect = document.createElement("select");
    for (const m of ["reject", "mute"]) {
      const opt = document.createElement("option");
      opt.value = m; opt.textContent = m;
      modeSelect.appendChild(opt);
    }
    const note = "Audit attribution: audit_events actor = human:<user> (you), naming target peer " +
      peer.session_id + ".";
    const mk = (label, action, path, bodyFn) => {
      const b = el("button", null, label);
      b.addEventListener("click", async () => {
        const body = bodyFn();
        if (!body) return;
        const argv = "agent-bus " + action + " … --for " + peer.session_id;
        await confirmCli("Run:\n" + argv + "\n\n" + note, path, body);
        refreshAll();
      });
      return b;
    };
    row.appendChild(input);
    row.appendChild(mk("Block", "block add", "/api/filters/block", () =>
      input.value.trim() ? { session: peer.session_id, pattern: input.value.trim(), action: "add" } : null));
    row.appendChild(mk("Unblock", "block remove", "/api/filters/block", () =>
      input.value.trim() ? { session: peer.session_id, pattern: input.value.trim(), action: "remove" } : null));
    row.appendChild(modeSelect);
    const patterns = () => peer.session_id && input.value.trim()
      ? input.value.split(",").map((s) => s.trim()).filter(Boolean) : null;
    row.appendChild(mk("Allowlist set", "allowlist set", "/api/filters/allowlist", () => {
      const p = patterns();
      return p ? { session: peer.session_id, action: "set", patterns: p, mode: modeSelect.value } : null;
    }));
    row.appendChild(mk("Allowlist off", "allowlist off", "/api/filters/allowlist", () =>
      ({ session: peer.session_id, action: "off" })));
    wrap.appendChild(row);
    return wrap;
  }

  async function openTaskInspector(task) {
    const drawer = $("inspector");
    const body = $("inspector-body");
    revokeBlobs();
    clear(body);
    drawer.hidden = false;
    body.appendChild(el("h2", null, "Task " + task.id));
    body.appendChild(el("pre", null,
      "title: " + task.title + "\nstate: " + task.state +
      "\nowner: " + (task.owner_session_id || "—") +
      "\nverifier: " + (task.verifier_target || "—") +
      "\nworktree: " + (task.worktree_name || "—")));
    if (task.artifact_path) previewArtifact(String(task.artifact_path), body);
    if (task.owner_session_id) {
      const btn = el("button", null, "Open owner peer");
      btn.addEventListener("click", async () => {
        const all = await api("/api/peers?project=" + encodeURIComponent(state.project || ""));
        const peer = (all.stdout || []).find((p) => p.session_id === task.owner_session_id);
        if (peer) openInspector(peer);
        else setStatus("owner peer not in current project peer list");
      });
      body.appendChild(btn);
    }
  }

  // ---- swarm plan builder ----------------------------------------------------
  function builderDeps(task) {
    return Array.isArray(task.depends_on) ? task.depends_on : [];
  }

  function builderById(tasks) {
    const map = new Map();
    for (const t of tasks) map.set(t.id, t);
    return map;
  }

  function builderUnmet(task, byId) {
    const unmet = [];
    for (const dep of builderDeps(task)) {
      const row = byId.get(dep);
      if (!row || row.state !== "done") unmet.push(dep);
    }
    return unmet;
  }

  // Display-only mirror of the server dispatch gate; the server re-checks.
  function builderReady(task, byId) {
    if (task.state !== "pending" || task.depends_on_error) return false;
    return builderUnmet(task, byId).length === 0;
  }

  function builderDepLabel(task, byId) {
    const deps = builderDeps(task);
    if (!deps.length) return "-";
    return deps.map((d) => { const row = byId.get(d); return row ? row.title : d; }).join(",");
  }

  function builderCreateArgv(body) {
    let argv = "agent-bus tasks add --title " + JSON.stringify(body.title);
    if (body.owner) argv += " --owner " + body.owner;
    if (body.verifier_t1) argv += " --verifier " + body.verifier_t1;
    if (body.worktree) argv += " --worktree " + body.worktree;
    if (body.depends_on && body.depends_on.length) argv += " --depends-on " + body.depends_on.join(",");
    if (body.project) argv += " --project " + body.project;
    return argv;
  }

  function readDispatchFields() {
    return {
      harness: $("builder-dispatch-harness").value,
      role: $("builder-dispatch-role").value.trim(),
      model: $("builder-dispatch-model").value.trim(),
      verifierT2: $("builder-dispatch-t2").value.trim(),
      expectedArtifact: $("builder-dispatch-expected").value.trim(),
    };
  }

  function dispatchArgvPreview(tasks, f) {
    if (!tasks.length) return "(no tasks selected)";
    const byId = builderById(state.builderTasks);
    const run = state.builderRuns.find((r) => r.id === tasks[0].run_id);
    const runTitle = run ? run.title : tasks[0].run_id;
    let maxUpdated = 0;
    for (const t of tasks) maxUpdated = Math.max(maxUpdated, Number(t.updated_at) || 0);
    const lines = [];
    lines.push("Roster body:");
    for (const t of tasks) {
      lines.push("- " + t.id + " \"" + t.title + "\" depends=" + builderDepLabel(t, byId) +
        " verifier=" + (t.verifier_target || "-") + " T2=" + (f.verifierT2 || "-") +
        " worktree=" + (t.worktree_name || "-") + " expected=" + (f.expectedArtifact || "-"));
    }
    let roster = "agent-bus post --subject " + JSON.stringify("[#roster] " + runTitle + " builder dispatch") +
      " --body <roster above>";
    if (state.project) roster += " --project " + state.project;
    roster += " --idempotency-key builder-roster:" + tasks[0].run_id + ":" + maxUpdated;
    lines.push(roster);
    for (const t of tasks) {
      const bodyText = "SWARM_TASK_ID: " + t.id + " / " + t.title +
        " / WORKTREE: " + (t.worktree_name || "-") +
        " / EXPECTED_ARTIFACT: " + (f.expectedArtifact || "-") +
        " / T2_VERIFIER: " + (f.verifierT2 || "-") +
        " / DEPENDS_ON: " + (builderDeps(t).length ? builderDeps(t).join(",") : "none");
      let send = "agent-bus send --to queue:" + f.harness + "/" + f.role +
        " --kind task.assign --subject " + JSON.stringify(t.title) +
        " --body " + JSON.stringify(bodyText);
      if (f.model) send += " --require-model " + f.model;
      if (t.verifier_target) send += " --verifier " + t.verifier_target;
      send += " --idempotency-key builder:" + t.id + ":" + (t.updated_at == null ? 0 : t.updated_at);
      if (state.project) send += " --project " + state.project;
      lines.push(send);
    }
    return lines.join("\n");
  }

  function updateDispatchPreview() {
    $("builder-dispatch-preview").textContent =
      dispatchArgvPreview(state.dispatchTasks, readDispatchFields());
  }

  function openDispatch(tasks) {
    if (!tasks.length) return;
    state.dispatchTasks = tasks.slice();
    const d = state.dispatchDefaults;
    $("builder-dispatch-harness").value = d.harness || "pi";
    $("builder-dispatch-role").value = d.role || "";
    $("builder-dispatch-model").value = d.model || "";
    $("builder-dispatch-t2").value = d.verifierT2 || "";
    $("builder-dispatch-expected").value = d.expectedArtifact || "";
    $("builder-dispatch-heading").textContent = tasks.length === 1
      ? "Dispatch: " + tasks[0].title
      : "Dispatch " + tasks.length + " ready tasks";
    $("builder-dispatch").hidden = false;
    updateDispatchPreview();
  }

  async function builderRetry(task) {
    try {
      const res = await confirmCli(
        "Run:\nagent-bus tasks update " + task.id + " --state pending" +
        "\n\nIf the original task.assign is still queued/live, cancel it first via CLI " +
        "(agent-bus cancel <message_id> --reason ...) — retry does not cancel it.",
        "/api/builder/retry", { task_id: task.id });
      if (res) refreshAll();
    } catch (e) { setStatus("retry failed: " + e.message); }
  }

  async function builderReassign(task) {
    const owner = window.prompt(
      "New ledger owner ref for " + task.id + " (e.g. pi:<session> or @alias).\n" +
      "This changes the ledger owner only; an already-sent message is NOT rerouted.",
      task.owner_session_id || "");
    if (owner === null || !owner.trim()) return;
    try {
      const res = await confirmCli(
        "Run:\nagent-bus tasks update " + task.id + " --owner " + owner.trim() +
        "\n\nThis changes the ledger owner only; any already-sent message is NOT rerouted.",
        "/api/builder/reassign", { task_id: task.id, owner: owner.trim() });
      if (res) refreshAll();
    } catch (e) { setStatus("reassign failed: " + e.message); }
  }

  function renderBuilder(tasks, runs) {
    state.builderTasks = tasks;
    state.builderRuns = runs;
    const runSelect = $("builder-run");
    const previousRun = runSelect.value;
    clear(runSelect);
    for (const run of runs) {
      const opt = document.createElement("option");
      opt.value = run.id;
      opt.textContent = run.title + " [" + run.status + "]";
      runSelect.appendChild(opt);
    }
    let selectedRun = runs.find((r) => r.id === previousRun) ||
      runs.find((r) => r.status === "active") || runs[0] || null;
    if (selectedRun) runSelect.value = selectedRun.id;
    const scoped = selectedRun ? tasks.filter((t) => t.run_id === selectedRun.id) : tasks;

    const depSelect = $("builder-depends");
    const chosen = new Set([...depSelect.selectedOptions].map((o) => o.value));
    clear(depSelect);
    for (const t of scoped) {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = t.title + " [" + t.state + "]";
      if (chosen.has(t.id)) opt.selected = true;
      depSelect.appendChild(opt);
    }

    const box = $("builder-list");
    clear(box);
    const byId = builderById(tasks);
    let readyCount = 0;
    for (const t of scoped) {
      const ready = builderReady(t, byId);
      if (ready) readyCount += 1;
      const row = el("div", "builder-task");
      row.appendChild(el("div", "title", t.title));
      let meta = t.id + " · " + t.state + " · depends=" + builderDepLabel(t, byId);
      if (t.depends_on_error) meta += " · depends_on_error=" + t.depends_on_error;
      if (t.verifier_target) meta += " · verifier=" + t.verifier_target;
      if (t.worktree_name) meta += " · worktree=" + t.worktree_name;
      row.appendChild(el("div", null, meta));
      if (ready) {
        row.appendChild(el("span", "builder-ready", "ready"));
      } else {
        const unmet = builderUnmet(t, byId).map((d) => { const r = byId.get(d); return r ? r.title : d; });
        row.appendChild(el("span", "builder-notready",
          "not ready" + (unmet.length ? " — waiting on " + unmet.join(", ") : "")));
      }
      const actions = el("div", "row");
      const dispatchBtn = el("button", null, "Dispatch…");
      dispatchBtn.disabled = !ready;
      dispatchBtn.addEventListener("click", () => openDispatch([t]));
      actions.appendChild(dispatchBtn);
      if (t.state === "failed" || t.state === "blocked") {
        const retryBtn = el("button", null, "Retry");
        retryBtn.addEventListener("click", () => builderRetry(t));
        actions.appendChild(retryBtn);
      }
      if (t.state !== "done") {
        const reassignBtn = el("button", null, "Reassign…");
        reassignBtn.addEventListener("click", () => builderReassign(t));
        actions.appendChild(reassignBtn);
      }
      row.appendChild(actions);
      box.appendChild(row);
    }
    if (!scoped.length) box.appendChild(el("div", "muted", "No tasks in this run."));
    $("builder-dispatch-ready").disabled = readyCount === 0;
  }

  function bindBuilder() {
    $("builder-run").addEventListener("change", () =>
      renderBuilder(state.builderTasks, state.builderRuns));
    $("builder-create").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const title = $("builder-title").value.trim();
      if (!title) { setStatus("builder: title required"); return; }
      state.dispatchDefaults = {
        harness: $("builder-harness").value,
        role: $("builder-role").value.trim(),
        model: $("builder-model").value.trim(),
        verifierT2: $("builder-verifier-t2").value.trim(),
        expectedArtifact: $("builder-expected").value.trim(),
      };
      const body = { title };
      const owner = $("builder-owner").value.trim();
      if (owner) body.owner = owner;
      const verifierT1 = $("builder-verifier-t1").value.trim();
      if (verifierT1) body.verifier_t1 = verifierT1;
      const worktree = $("builder-worktree").value.trim();
      if (worktree) body.worktree = worktree;
      const dependsOn = [...$("builder-depends").selectedOptions].map((o) => o.value);
      if (dependsOn.length) body.depends_on = dependsOn;
      if (state.project) body.project = state.project;
      try {
        const res = await confirmCli("Run:\n" + builderCreateArgv(body),
          "/api/builder/tasks", body);
        if (res) { $("builder-title").value = ""; refreshAll(); }
      } catch (e) { setStatus("create task failed: " + e.message); }
    });
    $("builder-dispatch-ready").addEventListener("click", () => {
      const runId = $("builder-run").value;
      const byId = builderById(state.builderTasks);
      const ready = state.builderTasks.filter((t) =>
        (!runId || t.run_id === runId) && builderReady(t, byId));
      openDispatch(ready);
    });
    for (const id of ["builder-dispatch-harness", "builder-dispatch-role",
                     "builder-dispatch-model", "builder-dispatch-t2",
                     "builder-dispatch-expected"]) {
      $(id).addEventListener("input", updateDispatchPreview);
      $(id).addEventListener("change", updateDispatchPreview);
    }
    $("builder-dispatch-cancel").addEventListener("click", () => {
      $("builder-dispatch").hidden = true;
    });
    $("builder-dispatch-confirm").addEventListener("click", async () => {
      const f = readDispatchFields();
      if (!state.dispatchTasks.length) return;
      if (!f.role) { setStatus("dispatch: role required"); return; }
      state.dispatchDefaults = {
        harness: f.harness, role: f.role, model: f.model,
        verifierT2: f.verifierT2, expectedArtifact: f.expectedArtifact,
      };
      const body = {
        items: state.dispatchTasks.map((t) => {
          const item = { task_id: t.id, harness: f.harness, role: f.role };
          if (f.model) item.model = f.model;
          if (f.verifierT2) item.verifier_t2 = f.verifierT2;
          if (f.expectedArtifact) item.expected_artifact = f.expectedArtifact;
          return item;
        }),
      };
      if (state.project) body.project = state.project;
      try {
        const res = await confirmCli(
          "Run:\n" + dispatchArgvPreview(state.dispatchTasks, f) +
          "\n\nOne roster post first, then idempotent task.assign sends " +
          "(builder:<task>:<updated_at>). Stops at the first failure.",
          "/api/dispatch", body);
        if (res) { $("builder-dispatch").hidden = true; refreshAll(); }
      } catch (e) { setStatus("dispatch refused: " + e.message); }
    });
  }

  // ---- refresh + SSE ---------------------------------------------------------
  async function refreshAll() {
    const proj = state.project ? "?project=" + encodeURIComponent(state.project) : "";
    try {
      const peersRes = await api("/api/peers");
      const peers = peersRes.stdout || [];
      renderProjects(Array.isArray(peers) ? peers : []);
      const scoped = state.project ? "?project=" + encodeURIComponent(state.project) : "";
      const [meta, attention, runs, tasks, worktrees, leases] = await Promise.all([
        api("/api/meta" + scoped),
        api("/api/attention" + scoped),
        api("/api/runs" + scoped),
        api("/api/tasks" + scoped),
        api("/api/worktrees" + scoped),
        api("/api/leases" + scoped),
      ]);
      renderMeta(meta);
      renderAttention(attention);
      const scopedPeers = (state.project && Array.isArray(peers))
        ? peers.filter((p) => p.project === state.project) : peers;
      renderPeers(Array.isArray(scopedPeers) ? scopedPeers : []);
      renderCanvas(runs.rows || [], tasks.rows || [], worktrees.rows || [], leases.rows || []);
      renderBuilder(tasks.rows || [], runs.rows || []);
      $("conn-status").textContent = "live";
    } catch (e) {
      setStatus("refresh failed: " + e.message);
      $("conn-status").textContent = "error";
    }
  }

  async function connectEvents() {
    let delay = 1000;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    while (true) {
      try {
        const resp = await fetch("/api/events", {
          headers: { "X-AgentBus-UI-Token": token },
        });
        if (resp.status === 503 || !resp.ok || !resp.body) {
          // Capacity (503) and drops share the same backoff path.
          await sleep(delay);
          delay = Math.min(30000, delay * 2);
          continue;
        }
        delay = 1000;
        $("conn-status").textContent = "live (stream)";
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            if (frame.startsWith("data:")) refreshAll();
          }
        }
      } catch (e) {
        // fall through to backoff
      }
      await sleep(delay);
      delay = Math.min(30000, delay * 2);
    }
  }

  // ---- global controls ---------------------------------------------------------
  function bindGlobal() {
    $("project-select").addEventListener("change", (ev) => {
      state.project = ev.target.value || null;
      refreshAll();
    });
    $("inspector-close").addEventListener("click", () => {
      $("inspector").hidden = true;
      revokeBlobs();
    });
    $("daemon-start").addEventListener("click", async () => {
      await confirmCli("Run:\nagent-bus daemon start", "/api/daemon", { action: "start" });
      refreshAll();
    });
    $("daemon-stop").addEventListener("click", async () => {
      await confirmCli("Run:\nagent-bus daemon stop", "/api/daemon", { action: "stop" });
      refreshAll();
    });
    $("gc-dry").addEventListener("click", async () => {
      const res = await api("/api/gc", { method: "POST", body: { dry_run: true } });
      state.lastGcDryRun = cliSummary(res);
      const out = $("gc-output");
      out.hidden = false;
      out.textContent = "gc --dry-run\n" + state.lastGcDryRun;
      setStatus(cliSummary(res));
    });
    $("gc-run").addEventListener("click", async () => {
      const prior = state.lastGcDryRun || "(no dry-run captured yet — run GC dry-run first)";
      await confirmCli(
        "Run:\nagent-bus gc\n\nDry-run counts captured:\n" + prior,
        "/api/gc", { dry_run: false }
      );
      refreshAll();
    });
    $("trust-grant").addEventListener("click", async () => {
      if (!state.project) return;
      await confirmCli("Run:\nagent-bus trust project " + state.project,
        "/api/trust/project", { project: state.project, revoke: false });
      refreshAll();
    });
    $("trust-revoke").addEventListener("click", async () => {
      if (!state.project) return;
      await confirmCli("Run:\nagent-bus trust project " + state.project + " --revoke",
        "/api/trust/project", { project: state.project, revoke: true });
      refreshAll();
    });
  }

  bindGlobal();
  bindBuilder();
  refreshAll();
  connectEvents();
})();
