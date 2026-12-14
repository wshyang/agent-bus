/// <reference lib="dom" />
import { arrange } from "./layout.js";
function elem(id) {
    const n = document.getElementById(id);
    if (!n)
        throw Error();
    return n;
}
function values(x) {
    return Array.isArray(x) ? x : [];
}
function obj(x) {
    return !!x && typeof x === "object" && !Array.isArray(x);
}
function button(text, fn) {
    const b = document.createElement("button");
    b.textContent = text;
    b.onclick = fn;
    return b;
}
const token = location.hash.slice(1);
history.replaceState(null, "", "/");
const pins = new Set(), cards = new Map(), pane = elem("panes"), items = elem("items"), excerpt = elem("excerpt");
let order = [], paused = false, peer = "", view = "Live Sessions", content = false, evidence = "", busy = false, revision = 0;
function reset() {
    revision++;
    content = false;
    excerpt.textContent = "";
    evidence = "";
    items.textContent = "";
    elem("references").replaceChildren();
}
for (const tab of ["Live Sessions", "Needs Attention", "Wave Map", "Events"]) {
    const b = button(tab, () => {
        reset();
        view = tab;
        void refresh();
    });
    elem("nav").append(b);
}
elem("pause").onclick = () => {
    paused = !paused;
    elem("pause").textContent = paused
        ? "Resume arrangement"
        : "Pause arrangement";
};
elem("content").onclick = () => {
    revision++;
    content = !content;
    excerpt.textContent = "";
    void refresh();
};
function clear() {
    reset();
    cards.clear();
    pane.replaceChildren();
    elem("status").textContent = "Unavailable · access expired or gap";
    elem("attention").textContent = "";
    elem("content").hidden = true;
}
async function refresh() {
    if (busy || document.hidden)
        return;
    busy = true;
    const rev = revision;
    try {
        const q = new URLSearchParams();
        if (peer)
            q.set("peer", peer);
        if (evidence)
            q.set("evidence", evidence);
        if (peer && content && pins.has(peer))
            q.set("follow", peer);
        const r = await fetch("/projection?" + q.toString(), {
            headers: { Authorization: "Bearer " + token },
            signal: AbortSignal.timeout(3000),
        });
        if (!r.ok)
            throw Error();
        const d = await r.json();
        if (rev !== revision)
            return;
        if (!obj(d) ||
            !Array.isArray(d["peers"]) ||
            typeof d["project"] !== "string" ||
            typeof d["asOf"] !== "number")
            throw Error();
        const rows = [], alerts = [];
        for (const p of values(d["peers"])) {
            if (!obj(p) ||
                typeof p["inc"] !== "string" ||
                typeof p["signal"] !== "number" ||
                !Array.isArray(p["blockers"]))
                throw Error();
            const inc = p["inc"];
            rows.push({ inc, signal: p["signal"] });
            let card = cards.get(inc);
            if (!card) {
                card = document.createElement("article");
                const title = document.createElement("strong"), info = document.createElement("div");
                const pin = button("Follow", () => {
                    reset();
                    if (pins.has(inc))
                        pins.delete(inc);
                    else
                        pins.add(inc);
                    peer = inc;
                    void refresh();
                });
                card.append(title, info, pin, button("Inspect", () => {
                    reset();
                    peer = inc;
                    void refresh();
                }));
                cards.set(inc, card);
                pane.append(card);
            }
            const [title, info, pin] = Array.from(card.children);
            if (!title || !info || !pin)
                throw Error();
            title.textContent = String(p["alias"]) + " · " + String(p["role"]);
            info.textContent =
                String(p["id"]) +
                    " · " +
                    (p["alive"] ? "live" : "offline") +
                    " · " +
                    String(p["unread"]) +
                    " unread · activity " +
                    String(p["observation"]);
            pin.textContent = pins.has(inc) ? "Following" : "Follow";
            pin.setAttribute("aria-pressed", String(pins.has(inc)));
            card.classList.toggle("hot", p["blockers"].length > 0);
            if (p["blockers"].length)
                alerts.push(String(p["alias"]) + " · " + String(p["blockers"].length) + " open");
        }
        order = arrange(order, rows, [...pins], paused);
        for (const [inc, card] of cards) {
            const i = order.indexOf(inc);
            if (i === -1) {
                cards.delete(inc);
                card.remove();
                pins.delete(inc);
            }
            else
                card.style.order = String(i);
        }
        elem("status").textContent =
            d["project"] + " · snapshot " + new Date(d["asOf"]).toLocaleTimeString();
        elem("attention").textContent = alerts.join(" / ") || "No visible blockers";
        pane.hidden = view !== "Live Sessions";
        pane.style.display = pane.hidden ? "none" : "grid";
        elem("title").textContent = pane.hidden ? view : "Peer inspector";
        const data = view === "Events"
            ? d["events"]
            : view === "Wave Map"
                ? { tasks: d["tasks"], version: d["version"] }
                : view === "Needs Attention"
                    ? { alerts, projectTrust: d["trust"] }
                    : (d["evidence"] ?? d["inspector"]);
        items.textContent = data
            ? JSON.stringify(data, null, 2)
            : "Select a session to inspect it.";
        const links = elem("references");
        links.replaceChildren();
        const inspector = d["inspector"];
        if (obj(inspector) && Array.isArray(inspector["pending"]))
            for (const item of values(inspector["pending"])) {
                if (obj(item) && typeof item["artifact"] === "string") {
                    const ref = item["artifact"];
                    links.append(button("Evidence " + ref.slice(0, 8), () => {
                        evidence = ref;
                        void refresh();
                    }));
                }
            }
        elem("content").hidden = pane.hidden || !pins.has(peer);
        elem("content").textContent = content
            ? "Stop Follow excerpts"
            : "Request Follow excerpts";
        excerpt.textContent = content ? JSON.stringify(d["content"], null, 2) : "";
    }
    catch {
        clear();
    }
    finally {
        busy = false;
    }
}
document.addEventListener("visibilitychange", () => {
    if (document.hidden)
        clear();
    else
        void refresh();
});
void refresh();
setInterval(() => void refresh(), 1500);
