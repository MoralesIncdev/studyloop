import type { AttestationsFile } from "./types";

/** Retired learner history stays saved but is not progress on current claims. */
export function currentAttestationCounts(
  units: readonly { id: string }[] | undefined,
  attestations: AttestationsFile
): { attested: number; restated: number } {
  let attested = 0;
  let restated = 0;
  for (const unit of units ?? []) {
    const entry = attestations[unit.id];
    if (entry?.status !== "attested") continue;
    attested++;
    if (entry.userTake?.trim()) restated++;
  }
  return { attested, restated };
}
