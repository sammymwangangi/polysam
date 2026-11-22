/** Research-only entry veto. Uses executable all-in price, not a displayed ask or future outcome. */
export function researchEntryGate(effectivePrice: number, minimum: number): { allowed: boolean; reason?: string } {
  if (minimum === 0) return { allowed: true };
  if (!Number.isFinite(minimum) || minimum <= 0 || minimum >= 1) throw new Error("Invalid research entry floor");
  if (!Number.isFinite(effectivePrice) || effectivePrice <= 0 || effectivePrice >= 1) return { allowed: false, reason: "invalid all-in execution price" };
  return effectivePrice + 1e-9 >= minimum ? { allowed: true }
    : { allowed: false, reason: `research entry veto: all-in ${(effectivePrice * 100).toFixed(2)}c below ${(minimum * 100).toFixed(2)}c floor` };
}
