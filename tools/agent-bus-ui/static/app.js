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
  refreshAll();
  connectEvents();
})();
