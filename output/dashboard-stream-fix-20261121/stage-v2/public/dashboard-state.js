/** Reconstruct full display state from a negotiated, ordered dashboard stream. */
export function applyDashboardPacket(current, packet) {
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!object(packet) || !Number.isSafeInteger(packet.sequence) || packet.sequence < 1) {
    throw new Error('Invalid dashboard packet');
  }
  if (packet.kind === 'snapshot' && packet.sequence === 1 && object(packet.snapshot)) {
    return { sequence: packet.sequence, snapshot: packet.snapshot };
  }
  if (packet.kind !== 'patch' || !current || packet.sequence !== current.sequence + 1
      || !object(packet.changes) || !Array.isArray(packet.removed)
      || packet.removed.some(key => typeof key !== 'string')) {
    throw new Error('Dashboard stream needs a fresh snapshot');
  }
  const snapshot = { ...current.snapshot, ...packet.changes };
  for (const key of packet.removed) delete snapshot[key];
  return { sequence: packet.sequence, snapshot };
}
