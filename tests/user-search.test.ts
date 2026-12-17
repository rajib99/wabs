import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db, schema } from "@/lib/db";
import { eraseUser } from "@/lib/safety";
import { MATCH, PAYMENT, PHOTO, readFilters, searchUsers, SEEN, SORTS, STAGES, usersHref } from "@/lib/user-search";
import { makeMatch, makeUser } from "./helpers";

const A = "+8801711000951", B = "+8801711000952", C = "fb:9953", D = "fb:9954";
const find = async (params: Record<string, string>) => (await searchUsers(readFilters(params))).rows.map((u) => u.phone).sort();
const people = async () => {
  const day = 86_400_000;
  await makeUser(A, "male", { name: "করিম", age: 32, district: "sylhet", job_type: "govt" }, { name: "করিম", createdAt: new Date("2026-12-10T20:00:00Z") }); // 11 Dec in Dhaka
  await makeUser(B, "female", { age: 24, marital_status: "divorced" }, { name: "Rina_1", createdAt: new Date("2026-12-12T06:00:00Z"), lastInboundAt: new Date(Date.now() - 10 * day) });
  await makeUser(C, "male", { age: 45 }, { name: "Rahim", profileComplete: false, createdAt: new Date("2026-12-13T06:00:00Z") });
  await db().insert(schema.users).values({ phone: D, status: "awaiting_age", createdAt: new Date("2026-12-14T06:00:00Z") });
};

describe("finding users", () => {
  it("each filter, alone and together", async () => {
    await people();
    const match = await makeMatch(A, B, "both_interested");
    await db().insert(schema.payments).values({ matchId: match.id, payerPhone: B, trxId: "BBBB222222", amount: 297, status: "pending" });
    await db().insert(schema.photos).values([{ phone: A, r2Key: "a" }, { phone: B, r2Key: "b", approvedByAdmin: false }]);
    const cases: [Record<string, string>, string[]][] = [
      [{}, [A, B, C, D]],
      [{ gender: "male" }, [A, C]], [{ gender: "male", stage: "complete" }, [A]],
      [{ stage: "profile" }, [C]], [{ stage: "start" }, [D]], [{ stage: "contact" }, []],
      [{ age_min: "30" }, [A, C]], [{ age_min: "২০", age_max: "32" }, [A, B]],
      [{ district: "sylhet" }, [A]], [{ marital_status: "divorced" }, [B]], [{ job_type: "govt", gender: "female" }, []],
      [{ photo: "yes" }, [A]], [{ photo: "no" }, [B, C, D]],
      [{ match: "none" }, [C, D]], [{ match: "both" }, [A, B]], [{ match: "open" }, [A, B]], [{ match: "released" }, []],
      [{ payment: "pending" }, [B]], [{ payment: "verified" }, []],
      [{ seen: "1" }, [A, C]], [{ seen: "old7" }, [B]],
      [{ from: "2026-12-11", to: "2026-12-12" }, [A, B]], [{ to: "2026-12-10" }, []],
    ];
    for (const [params, expected] of cases) expect(await find(params), JSON.stringify(params)).toEqual(expected);
  });
  it("searches names and numbers however they are typed", async () => {
    await people();
    for (const q of ["করি", "01711000951", "+880 1711-000951", "০১৭১১০০০৯৫১"]) expect(await find({ q }), q).toEqual([A]);
    expect(await find({ q: "rina_" })).toEqual([B]); // _ is a letter here, not a wildcard
    expect(await find({ q: "%" })).toEqual([]);
    expect(await find({ q: "9953" })).toEqual([C]);
  });
  it("nonsense in the address is ignored, never an error", async () => {
    await people();
    const all = [A, B, C, D];
    const odd: Record<string, string>[] = [{ stage: "x" }, { stage: "constructor" }, { age_min: "abc" }, { from: "2026-02-31" }, { from: "'; drop" }, { sort: "toString" }, { size: "9999" }, { page: "-2" }, { gender: "x" }];
    for (const p of odd) {
      expect(await find(p), JSON.stringify(p)).toEqual(all);
    }
    expect(readFilters({ q: ["a", "b"], evil: "1", stage: " " })).toEqual({ q: "a" });
  });
  it("every listed choice and order is a valid query", async () => {
    await people();
    for (const [key, table] of Object.entries({ stage: STAGES, photo: PHOTO, match: MATCH, payment: PAYMENT, seen: SEEN, sort: SORTS })) {
      for (const value of Object.keys(table)) await expect(searchUsers({ [key]: value }), `${key}=${value}`).resolves.toBeDefined();
    }
  });
  it("erased people are shown only when asked for", async () => {
    await people();
    await eraseUser(A);
    expect(await find({})).toEqual([B, C, D]);
    expect((await searchUsers({ stage: "deleted" })).total).toBe(1);
  });
});

describe("pages", () => {
  it("cover everyone once, even with equal dates, and stop at the last page", async () => {
    const at = new Date("2026-12-01T00:00:00Z");
    await db().insert(schema.users).values(Array.from({ length: 60 }, (_, i) => ({ phone: `fb:p${i}`, createdAt: at })));
    const pages = await Promise.all(["1", "2", "3"].map((page) => searchUsers({ page })));
    expect(pages.map((p) => p.rows.length)).toEqual([25, 25, 10]);
    expect(new Set(pages.flatMap((p) => p.rows.map((u) => u.phone))).size).toBe(60);
    expect(pages[0]).toMatchObject({ total: 60, pages: 3 });
    expect(await searchUsers({ page: "99" })).toMatchObject({ page: 3 });
    expect(await searchUsers({ size: "50", page: "2" })).toMatchObject({ page: 2, pages: 2 });
    await db().delete(schema.users).where(eq(schema.users.createdAt, at));
    expect(await searchUsers({ page: "2" })).toMatchObject({ total: 0, page: 1, pages: 1 });
  });
  it("links keep the filters; a changed filter goes back to page 1", () => {
    expect(usersHref({ gender: "male", page: "3" }, { page: "4" })).toBe("/admin/users?gender=male&page=4");
    expect(usersHref({ gender: "male", page: "3" }, { gender: "female" })).toBe("/admin/users?gender=female");
    expect(usersHref({ page: "2" }, { page: "1" })).toBe("/admin/users");
  });
});
