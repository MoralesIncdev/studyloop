import { describe, expect, it } from "vitest";
import { currentAttestationCounts } from "./attestationCounts";
import type { AttestationsFile } from "./types";

describe("current analysis attestation counts", () => {
  it("does not report 500 retired attestations as progress on an untouched replacement claim", () => {
    const retired: AttestationsFile = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [
      `retired-${i}`, { status: "attested", userTake: "My earlier explanation", at: "2026-01-01T00:00:00Z" },
    ]));
    const before = structuredClone(retired);
    expect(currentAttestationCounts([{ id: "new-claim-hash" }], retired)).toEqual({ attested: 0, restated: 0 });
    expect(retired).toEqual(before);
  });

  it("counts only explicit current attestations, with nonempty learner text distinguishing restated from claimed", () => {
    const attestations: AttestationsFile = {
      restated: { status: "attested", userTake: "  My explanation  ", at: "t" },
      claimed: { status: "attested", at: "t" },
      blank: { status: "attested", userTake: " \n ", at: "t" },
      dismissed: { status: "dismissed", userTake: "A saved earlier take", at: "t" },
      taken: { userTake: "A take without explicit attestation", at: "t" },
      retired: { status: "attested", userTake: "An old take", at: "t" },
    };
    const units = ["restated", "claimed", "blank", "dismissed", "taken", "untouched"].map(id => ({ id }));
    expect(currentAttestationCounts(units, attestations)).toEqual({ attested: 3, restated: 1 });
  });

  it.each([undefined, []])("reports zero when no current unit list exists", units => {
    expect(currentAttestationCounts(units, { retired: { status: "attested", userTake: "Saved history", at: "t" } }))
      .toEqual({ attested: 0, restated: 0 });
  });

  it("requires attestation of the new identity and never transfers an old restatement", () => {
    const units = [{ id: "new-hash" }];
    const state: AttestationsFile = { "old-hash": { status: "attested", userTake: "Old explanation", at: "t" } };
    expect(currentAttestationCounts(units, state)).toEqual({ attested: 0, restated: 0 });
    const newlyAttested: AttestationsFile = { ...state, "new-hash": { status: "attested", at: "later" } };
    expect(currentAttestationCounts(units, newlyAttested)).toEqual({ attested: 1, restated: 0 });
    expect(currentAttestationCounts(units, { ...newlyAttested, "new-hash": { status: "dismissed", at: "later-still" } }))
      .toEqual({ attested: 0, restated: 0 });
    expect(state["old-hash"].userTake).toBe("Old explanation");
  });
});
