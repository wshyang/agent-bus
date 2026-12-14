export function arrange(
  previous: string[],
  peers: { inc: string; signal: number }[],
  pins: string[],
  pause: boolean,
) {
  const rank = new Map(peers.map((p) => [p.inc, p.signal]));
  const ordered = [...new Set([...previous, ...rank.keys()])].filter((p) =>
    rank.has(p),
  );
  if (pause) return ordered;
  const rest = ordered
    .filter((x) => !pins.includes(x))
    .sort((a, b) => (rank.get(b) ?? 0) - (rank.get(a) ?? 0));
  return ordered.map((x) => (pins.includes(x) ? x : (rest.shift() ?? x)));
}
