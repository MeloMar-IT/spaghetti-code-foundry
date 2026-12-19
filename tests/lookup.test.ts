import { describe, expect, it } from "vitest";
import { LookupError, findAiAccountId, findPersonId } from "../src/auth/lookup.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const UNKNOWN = "33333333-3333-4333-8333-333333333333";

function lookupError(fn: () => unknown): LookupError {
  try {
    fn();
  } catch (e) {
    if (e instanceof LookupError) return e;
    throw e;
  }
  throw new Error("no LookupError");
}

describe("findPersonId", () => {
  const users = [{ id: A, email: "ann@example.com" }, { id: "bob-id", email: "bob@example.com" }];

  it("takes an id, or an e-mail in any case", () => {
    expect(findPersonId(A, users)).toBe(A);
    expect(findPersonId("ANN@Example.com", users)).toBe(A);
  });

  it("says what was not found", () => {
    expect(lookupError(() => findPersonId("x@y.z", users))).toMatchObject({ code: "not-found", message: 'no person with the e-mail "x@y.z"' });
    expect(lookupError(() => findPersonId("bob", users)).message).toBe('no person with the id or e-mail "bob"');
  });

  it("stops when two accounts have the e-mail", () => {
    const e = lookupError(() => findPersonId("Ann@example.com", [...users, { id: B, email: "ANN@example.com" }]));
    expect(e.code).toBe("ambiguous");
    expect(e.ids).toEqual([A, B]);
    expect(e.message).toContain(`${A}, ${B}`);
  });

  it("returns an unknown UUID as it is", () => {
    expect(findPersonId(UNKNOWN, users)).toBe(UNKNOWN);
  });

  it("does not echo long or control-character text", () => {
    expect(lookupError(() => findPersonId("a".repeat(300), users)).message).toBe("no person with the id or e-mail that text");
    expect(lookupError(() => findPersonId("a\u0007@b.c", users)).message).toBe("no person with the e-mail that text");
  });
});

describe("findAiAccountId", () => {
  const accounts = [{ id: A, name: "Team Claude" }, { id: B, name: A }];

  it("takes an id or an exact name", () => {
    expect(findAiAccountId(B, accounts)).toBe(B);
    expect(findAiAccountId("Team Claude", accounts)).toBe(A);
    expect(lookupError(() => findAiAccountId("team claude", accounts))).toMatchObject({ code: "not-found", message: 'no AI account with the name "team claude"' });
  });

  it("takes name:<name> as an exact name, also when it looks like an id (#1523)", () => {
    const named = [...accounts, { id: "c-id", name: UNKNOWN }, { id: "d-id", name: "name:x" }];
    expect(findAiAccountId("name:Team Claude", named)).toBe(A);
    expect(findAiAccountId(`name:${A}`, named)).toBe(B); // the name, not the account that has this id
    expect(findAiAccountId(`name:${UNKNOWN}`, named)).toBe("c-id");
    expect(findAiAccountId(UNKNOWN, named)).toBe(UNKNOWN);
    expect(findAiAccountId("name:name:x", named)).toBe("d-id");
    expect(lookupError(() => findAiAccountId("name:", named))).toMatchObject({ code: "not-found", message: 'no AI account with the name ""' });
    expect(lookupError(() => findAiAccountId("name:team claude", named)).code).toBe("not-found");
    const twice = lookupError(() => findAiAccountId("name:Same", [{ id: A, name: "Same" }, { id: B, name: "Same" }]));
    expect(twice).toMatchObject({ code: "ambiguous", ids: [A, B] });
  });

  it("asks for the id when name:<name> and an account named literally name:<name> both exist (#1523)", () => {
    const both = [{ id: A, name: "Team" }, { id: B, name: "name:Team" }];
    expect(lookupError(() => findAiAccountId("name:Team", both))).toMatchObject({ code: "ambiguous", ids: [A, B] });
    expect(findAiAccountId("name:name:Team", both)).toBe(B);
    expect(findAiAccountId(B, both)).toBe(B);
    const solo = [{ id: A, name: "name:Solo" }]; // name:Solo asks for "Solo", which is not there
    expect(lookupError(() => findAiAccountId("name:Solo", solo))).toMatchObject({ code: "not-found", message: 'no AI account with the name "Solo"' });
    expect(findAiAccountId("name:name:Solo", solo)).toBe(A);
  });

  it("stops when two accounts have the name", () => {
    const e = lookupError(() => findAiAccountId("Same", [{ id: A, name: "Same" }, { id: B, name: "Same" }]));
    expect(e.code).toBe("ambiguous");
    expect(e.ids).toEqual([A, B]);
  });

  it("reads UUID-shaped text as an id: the id wins, and an unknown one passes through", () => {
    expect(findAiAccountId(A, accounts)).toBe(A);
    expect(findAiAccountId(UNKNOWN, [{ id: B, name: UNKNOWN }])).toBe(UNKNOWN);
  });
});
