import test from "node:test";
import assert from "node:assert/strict";
import { localChoice } from "../src/app/core";
import * as Tax from "../src/tax/tax";

const near = (actual: number, expected: number, tol = 0.01) =>
  assert.ok(Math.abs(actual - expected) <= tol, `expected ${expected}, got ${actual}`);

// The form after picking a city as a nonresident: the switch stays on "nonresident" when you pick another local.
const nonresident = { localResident: false, localRate: 0 };

test("local choice: a nonresident switch left from another city doesn't zero a tax owed only by residents", () => {
  for (const [state, localId] of [["NY", "nyc"], ["MD", "montgomery"], ["OR", "metro-shs"]]) {
    assert.equal(localChoice({ ...nonresident, state, localId }).resident, true, localId);
  }
  // New York City, single, $80,000: NY taxable income is 80,000 - 8,000 = 72,000.
  const r = Tax.calculate({ grossAnnual: 80000, filingStatus: "single", state: "NY", local: localChoice({ ...nonresident, state: "NY", localId: "nyc" }) });
  near(r.localTax, 12000 * 0.03078 + 13000 * 0.03762 + 25000 * 0.03819 + 22000 * 0.03876);
});

test("local choice: the nonresident switch counts where the form shows it", () => {
  for (const [state, localId] of [["MI", "detroit"], ["OH", "columbus"], ["NY", "yonkers"]]) {
    assert.equal(localChoice({ ...nonresident, state, localId }).resident, false, localId);
    assert.equal(localChoice({ ...nonresident, localResident: true, state, localId }).resident, true, localId);
  }
});

test("local choice: no local, or Other with its rate", () => {
  assert.deepEqual(localChoice({ ...nonresident, state: "MI", localId: "none" }), { id: "none", resident: true, customRate: 0 });
  assert.deepEqual(localChoice({ ...nonresident, state: "OH", localId: "custom", localRate: 1.5 }), { id: "custom", resident: true, customRate: 1.5 });
});
