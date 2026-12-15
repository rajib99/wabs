import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { db, schema } from "@/lib/db";
import { advanceMatch, answerQuestion, askOtherParty, cardFields, closeMatch, getMatch, isVisibleTo, matchCardText, offerToWaitingSide, pastMatches, questionsFor, requestMoreMatches, requestNumber, respondToMatch, stepFor, TRANSITIONS, transition, visibleMatches } from "@/lib/matches";
import { approvedPhoto, isExplicitYes, isPhotoAsk, requestPhoto, respondToPhotoRequest } from "@/lib/photos";
import { hasRoomForMatch } from "@/lib/matching/find";
import { getStorage } from "@/lib/storage";
import { inbound, makeMatch, makeUser, outbound, sentEvents } from "./helpers";

const A = "+8801711000201";
const B = "+8801711000202";
const pair = async () => { await makeUser(A, "male"); await makeUser(B, "female"); };

describe("state machine", () => {
  it("refuses transitions that are not in the table", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    expect(await transition(m.id, "both_interested", "t")).toBe(false);
    expect((await getMatch(m.id))!.state).toBe("proposed");
    expect(TRANSITIONS.contact_released).toEqual([]);
  });
  it("records timestamps, emits a deduped event, and is safe to repeat", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    expect(await transition(m.id, "offered_to_both", "t", { marks: ["offered_to_a", "offered_to_b"] })).toBe(true);
    expect(await transition(m.id, "offered_to_both", "t")).toBe(true);
    const row = await getMatch(m.id);
    expect(Object.keys(row!.stateTimestamps)).toEqual(expect.arrayContaining(["offered_to_both", "offered_to_a", "offered_to_b"]));
    const ev = sentEvents().filter((e) => e.name === "match/state.changed");
    expect(ev.map((e) => e.id)).toEqual([`match-${m.id}-offered_to_both`, `match-${m.id}-offered_to_both`]);
  });
  it("walks the happy path: both are asked at once, open the details, like it, then the number", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    await advanceMatch(m.id, "proposed");
    await advanceMatch(m.id, "proposed"); // a retried step sends nothing twice
    expect((await getMatch(m.id))!.state).toBe("offered_to_both");
    for (const p of [A, B]) {
      // First only the question whether they want to see it: no details yet.
      const sent = await outbound(p);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("আপনার জন্য একটি সম্ভাব্য প্রস্তাব");
      expect(sent[0]).not.toContain("পেশা");
    }

    expect(await respondToMatch(A, m.id, "interested")).toMatchObject({ ok: false }); // must see it first
    expect((await respondToMatch(A, m.id, "see_details")).ok).toBe(true);
    const card = (await outbound(A)).at(-1)!;
    expect(card).toContain("পেশা");
    expect(card).toContain("জিজ্ঞেস");
    expect(card).not.toContain(B);
    expect(stepFor((await getMatch(m.id))!, A)).toBe("viewing");
    expect(stepFor((await getMatch(m.id))!, B)).toBe("offered");

    expect(await respondToMatch(A, m.id, "interested")).toMatchObject({ ok: true, state: "a_interested" });
    await advanceMatch(m.id, "a_interested");
    expect((await outbound(B)).at(-1)).toContain("আগ্রহ জানিয়েছেন");
    expect(stepFor((await getMatch(m.id))!, A)).toBe("waiting_for_other_side");

    await respondToMatch(B, m.id, "see_details");
    expect(await respondToMatch(B, m.id, "interested")).toMatchObject({ ok: true, state: "both_interested" });
    await advanceMatch(m.id, "both_interested");
    for (const p of [A, B]) expect((await outbound(p)).at(-1)).toContain("সুখবর");
  });
  it("b may be first to open and like it", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    await advanceMatch(m.id, "proposed");
    await respondToMatch(B, m.id, "see_details");
    expect(await respondToMatch(B, m.id, "interested")).toMatchObject({ state: "b_interested" });
    await respondToMatch(A, m.id, "see_details");
    await advanceMatch(m.id, "b_interested");
    expect((await outbound(A)).at(-1)).toContain("অন্য পক্ষ আগ্রহ জানিয়েছেন");
    expect(await respondToMatch(A, m.id, "interested")).toMatchObject({ state: "both_interested" });
  });
  it("both saying yes at the same moment completes the match", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    await advanceMatch(m.id, "proposed");
    await Promise.all([respondToMatch(A, m.id, "see_details"), respondToMatch(B, m.id, "see_details")]);
    await Promise.all([respondToMatch(A, m.id, "interested"), respondToMatch(B, m.id, "interested")]);
    expect((await getMatch(m.id))!.state).toBe("both_interested");
  });
  it("one side failing to receive the offer does not keep it from the other", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    const { getChannel } = await import("@/lib/channel");
    const spy = vi.spyOn(getChannel(), "sendText").mockRejectedValueOnce(new Error("network"));
    await expect(advanceMatch(m.id, "proposed")).rejects.toThrow();
    const sent = async () => (await db().select().from(schema.messages).where(eq(schema.messages.status, "sent"))).map((x) => x.phone).sort();
    expect(await sent()).toEqual([B]);
    await advanceMatch(m.id, "proposed");
    expect(await sent()).toEqual([A, B]);
    spy.mockRestore();
  });
  it("opening the details restarts the deadline but sends nothing", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    await advanceMatch(m.id, "proposed");
    await respondToMatch(A, m.id, "see_details");
    expect(sentEvents().at(-1)).toMatchObject({ id: `match-${m.id}-shown_to_a`, data: { state: "offered_to_both", opened: true } });
  });
  it("a match made the old way: b is told as soon as they have room", async () => {
    await pair();
    const m = await makeMatch(A, B, "shown_to_a");
    expect(isVisibleTo(m, B)).toBe(false);
    expect(await offerToWaitingSide(async () => false)).toBe(0);
    expect(await outbound(B)).toHaveLength(0);
    expect(await offerToWaitingSide(hasRoomForMatch)).toBe(1);
    expect(await offerToWaitingSide(hasRoomForMatch)).toBe(0);
    expect(await outbound(B)).toHaveLength(1);
    expect(stepFor((await getMatch(m.id))!, A)).toBe("viewing"); // a keeps their place
    expect(stepFor((await getMatch(m.id))!, B)).toBe("offered");
  });
  it("an older match waiting on b finishes as before", async () => {
    await pair();
    const m = await makeMatch(A, B, "offered_to_b");
    await respondToMatch(B, m.id, "see_details");
    expect(await respondToMatch(B, m.id, "interested")).toMatchObject({ state: "both_interested" });
  });
  it("a's early number request gets the payment details as soon as b agrees", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    await advanceMatch(m.id, "proposed");
    await respondToMatch(A, m.id, "see_details");
    await requestNumber(A, m.id);
    await respondToMatch(B, m.id, "see_details");
    await respondToMatch(B, m.id, "interested");
    await advanceMatch(m.id, "both_interested");
    expect((await outbound(A)).some((t) => t.includes("01700000000"))).toBe(true);
    expect((await outbound(B)).some((t) => t.includes("01700000000"))).toBe(false);
  });
});

describe("questions through BS", () => {
  it("a's question waits until b opens the details, then the answer comes back, without contact details", async () => {
    await pair();
    const m = await makeMatch(A, B, "proposed");
    await advanceMatch(m.id, "proposed");
    await respondToMatch(A, m.id, "see_details");
    // A question is not a yes: a has not said they are interested.
    expect(await askOtherParty(A, m.id, "উনি কি রান্না করতে পারেন? আমার নম্বর 01712345678")).toMatchObject({ ok: true, state: "offered_to_both" });
    expect((await outbound(B)).some((t) => t.includes("রান্না"))).toBe(false); // b has not opened the match yet
    await respondToMatch(B, m.id, "see_details");
    const delivered = (await outbound(B)).find((t) => t.includes("রান্না"))!;
    expect(delivered).toBeTruthy();
    expect(delivered).not.toContain("01712345678");

    const [q] = await questionsFor(B);
    expect(await answerQuestion(A, q!.id, "হ্যাঁ")).toMatchObject({ ok: false }); // only the other side answers
    expect(await answerQuestion(B, q!.id, "হ্যাঁ, ভালো রান্না করেন। কল দিন ০১৮১২৩৪৫৬৭৮")).toMatchObject({ ok: true });
    const answer = (await outbound(A)).at(-1)!;
    expect(answer).toContain("ভালো রান্না");
    expect(answer).not.toContain("০১৮১২৩৪৫৬৭৮");
    expect(await questionsFor(B)).toHaveLength(0);
  });
  it("a question to someone who already sees the match goes at once", async () => {
    await pair();
    const m = await makeMatch(A, B, "both_interested");
    await askOtherParty(B, m.id, "উনার অফিস কোথায়?");
    expect((await outbound(A)).at(-1)).toContain("অফিস");
  });
});

describe("past matches and the next one", () => {
  it("counts and lists every proposal sent, with details only for the ones opened", async () => {
    await pair(); await makeUser("+8801711000203", "female");
    const first = await makeMatch(A, B, "shown_to_a");
    await db().update(schema.matches).set({ state: "declined" }).where(eq(schema.matches.id, first.id)); // a said no
    await makeMatch(A, "+8801711000203", "offered_to_a");
    const past = await pastMatches(A);
    expect(past.total_sent).toBe(2);
    expect(past.matches[0]!.card).toContain("পেশা");
    expect(past.matches[1]!.card).toBeNull();
    expect((await pastMatches(B)).total_sent).toBe(0); // b was never asked
  });
  it("a decline asks the engine for the next proposal; asking for more resumes a paused person", async () => {
    await pair();
    const m = await makeMatch(A, B, "shown_to_a");
    await respondToMatch(A, m.id, "decline");
    expect(sentEvents().filter((e) => e.name === "matching/run").map((e) => e.data.phone)).toContain(A);
    await db().update(schema.users).set({ matchingPaused: true }).where(eq(schema.users.phone, A));
    await requestMoreMatches(A);
    const [u] = await db().select().from(schema.users).where(eq(schema.users.phone, A));
    expect(u!.matchingPaused).toBe(false);
  });
});

describe("visibility and privacy", () => {
  it("b cannot see or act on a match before it is offered to them", async () => {
    await pair();
    const m = await makeMatch(A, B, "a_interested");
    expect(isVisibleTo(m, B)).toBe(false);
    expect(await visibleMatches(B)).toHaveLength(0);
    expect(await respondToMatch(B, m.id, "interested")).toMatchObject({ ok: false });
    expect(await respondToMatch(B, m.id, "decline")).toMatchObject({ ok: false });
  });
  it("a stranger cannot act on or see a match", async () => {
    await pair(); await makeUser("+8801711000299", "male");
    const m = await makeMatch(A, B, "shown_to_b");
    expect(await respondToMatch("+8801711000299", m.id, "interested")).toMatchObject({ ok: false });
    expect(await requestPhoto("+8801711000299", m.id)).toMatchObject({ ok: false });
  });
  it("the card has no name or phone, and strips contact details typed into free text", async () => {
    await makeUser(A, "male", { name: "গোপন-নাম", profession: "ব্যবসায়ী, কল করুন 01712345678", family_details: "ইমেইল me@x.com, নম্বর ০১৭১২৩৪৫৬৭৮" });
    const fields = await cardFields(A);
    const card = await matchCardText(A, 88);
    expect(card).not.toContain("গোপন-নাম");
    expect(card).not.toContain("01712345678");
    expect(card).not.toContain("০১৭১২৩৪৫৬৭৮");
    expect(card).not.toContain("me@x.com");
    expect(card).not.toContain(A);
    expect(fields.family).toContain("[গোপন]");
    expect(card).toContain("৮৮%");
  });
});

describe("decline and expiry", () => {
  it("decline and expiry send the other party the identical neutral text", async () => {
    await pair(); await makeUser("+8801711000203", "female");
    const declined = await makeMatch(A, B, "shown_to_b");
    await respondToMatch(B, declined.id, "decline");
    const expired = await makeMatch(A, "+8801711000203", "shown_to_b");
    await closeMatch(expired.id, "expired", "system", "no_response");
    const texts = await outbound(A);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toBe(texts[1]);
    expect(await outbound(B)).toHaveLength(0); // the decliner gets the agent's reply instead
  });
  it("b is not told about a match that a declined before b saw it", async () => {
    await pair();
    const m = await makeMatch(A, B, "shown_to_a");
    await respondToMatch(A, m.id, "decline");
    expect(await outbound(B)).toHaveLength(0);
  });
  it("expiry guarded by onlyFrom does not overwrite a newer state", async () => {
    await pair();
    const m = await makeMatch(A, B, "a_interested");
    expect(await closeMatch(m.id, "expired", "system", "no_response", undefined, "shown_to_a")).toBe(false);
    expect((await getMatch(m.id))!.state).toBe("a_interested");
  });
});

describe("photo consent", () => {
  const withPhoto = async (phone: string) => {
    await getStorage().put(`t/${phone}.jpg`, new Uint8Array([1, 2, 3]), "image/jpeg");
    await db().insert(schema.photos).values({ phone, r2Key: `t/${phone}.jpg`, ownerConfirmedAt: new Date(), approvedByAdmin: true });
  };
  it("recognises explicit yes only", () => {
    for (const y of ["হ্যাঁ", "জি পাঠান", "ঠিক আছে", "yes", "রাজি"]) expect(isExplicitYes(y)).toBe(true);
    for (const n of ["না", "ঠিক আছে না", "হ্যাঁ না মানে না", "পরে দেখি", "no"]) expect(isExplicitYes(n)).toBe(false);
    for (const y of ["ha pathan", "thik ase", "ji pathiye din", "Haa"]) expect(isExplicitYes(y), y).toBe(true);
    for (const n of ["na", "thik ase na", "dibo na", "hahaha", "pore dekhi"]) expect(isExplicitYes(n), n).toBe(false);
  });
  it("sends only after an explicit yes from the owner", async () => {
    await pair(); await withPhoto(B);
    const m = await makeMatch(A, B, "shown_to_b");
    expect(await requestPhoto(A, m.id)).toMatchObject({ ok: true });
    const [req] = await db().select().from(schema.photoRequests);
    expect(req!.status).toBe("pending");
    expect((await outbound(B)).at(-1)).toContain("অনুমতি");

    // The model claiming allow=true without a user yes is refused.
    expect(await respondToPhotoRequest(B, req!.id, true, "পরে দেখি")).toMatchObject({ ok: false });
    let images = await db().select().from(schema.messages).where(eq(schema.messages.type, "image"));
    expect(images).toHaveLength(0);

    // A third party cannot answer for the owner.
    expect(await respondToPhotoRequest(A, req!.id, true, "হ্যাঁ")).toMatchObject({ ok: false });

    expect(await respondToPhotoRequest(B, req!.id, true, "হ্যাঁ দিন")).toMatchObject({ ok: true });
    images = await db().select().from(schema.messages).where(eq(schema.messages.type, "image"));
    expect(images).toHaveLength(1);
    expect(images[0]!.phone).toBe(A);
  });
  it("an owner who agreed in advance has the photo sent at once, without being asked", async () => {
    await makeUser(A, "male"); await makeUser(B, "female", {}, { photoShareConsent: true });
    await withPhoto(B);
    const m = await makeMatch(A, B, "shown_to_b");
    expect(await requestPhoto(A, m.id)).toMatchObject({ ok: true });
    const [req] = await db().select().from(schema.photoRequests);
    expect(req!.status).toBe("approved");
    expect(await outbound(B)).toHaveLength(0);
    const images = await db().select().from(schema.messages).where(eq(schema.messages.type, "image"));
    expect(images.map((i) => i.phone)).toEqual([A]);
  });
  it("advance consent never releases a photo an admin removed", async () => {
    await makeUser(A, "male"); await makeUser(B, "female", {}, { photoShareConsent: true });
    await db().insert(schema.photos).values({ phone: B, r2Key: "t/y.jpg", ownerConfirmedAt: new Date(), approvedByAdmin: false });
    const m = await makeMatch(A, B, "shown_to_b");
    await requestPhoto(A, m.id);
    expect((await db().select().from(schema.photoRequests))[0]!.status).toBe("no_photo");
    expect(await db().select().from(schema.messages).where(eq(schema.messages.type, "image"))).toHaveLength(0);
  });
  it("a confirmed photo is shareable at once, without admin approval", async () => {
    await makeUser(A, "male"); await makeUser(B, "female", {}, { photoShareConsent: true });
    await getStorage().put("t/z.jpg", new Uint8Array([1, 2, 3]), "image/jpeg");
    await db().insert(schema.photos).values({ phone: B, r2Key: "t/z.jpg", ownerConfirmedAt: new Date(), approvedByAdmin: null });
    const m = await makeMatch(A, B, "shown_to_b");
    await requestPhoto(A, m.id);
    expect((await db().select().from(schema.photoRequests))[0]!.status).toBe("approved");
    expect((await db().select().from(schema.messages).where(eq(schema.messages.type, "image"))).map((i) => i.phone)).toEqual([A]);
  });
  it("a no is relayed politely and nothing is sent", async () => {
    await pair(); await withPhoto(B);
    const m = await makeMatch(A, B, "shown_to_b");
    await requestPhoto(A, m.id);
    const [req] = await db().select().from(schema.photoRequests);
    await respondToPhotoRequest(B, req!.id, false, "না");
    expect((await db().select().from(schema.messages).where(eq(schema.messages.type, "image")))).toHaveLength(0);
    expect((await outbound(A)).at(-1)).toContain("রাজি হননি");
  });
  it("photos the owner has not confirmed, or an admin removed, are never shared", async () => {
    await pair();
    await db().insert(schema.photos).values({ phone: B, r2Key: "t/x.jpg", ownerConfirmedAt: null, approvedByAdmin: null });
    expect(await approvedPhoto(B)).toBeUndefined();
    await db().insert(schema.photos).values({ phone: B, r2Key: "t/w.jpg", ownerConfirmedAt: new Date(), approvedByAdmin: false });
    expect(await approvedPhoto(B)).toBeUndefined();
    const m = await makeMatch(A, B, "shown_to_b");
    await requestPhoto(A, m.id);
    const [req] = await db().select().from(schema.photoRequests);
    expect(req!.status).toBe("no_photo");
  });

  const images = async () => db().select().from(schema.messages).where(eq(schema.messages.type, "image"));
  const delivered = async () => (await images()).filter((i) => i.status === "sent").map((i) => i.phone);
  const say = async (phone: string, text: string) => {
    const { preflight } = await import("@/lib/conversation/pipeline");
    return preflight((await inbound(phone, text)).id);
  };
  const away = (phone: string) => db().update(schema.users).set({ lastInboundAt: new Date(Date.now() - 30 * 3600_000) }).where(eq(schema.users.phone, phone));

  it("permission given while the other side is away: they get the photo when they write again, once", async () => {
    await pair(); await withPhoto(B);
    const m = await makeMatch(A, B, "both_interested");
    await requestPhoto(A, m.id);
    await away(A);
    const [req] = await db().select().from(schema.photoRequests);
    expect(await respondToPhotoRequest(B, req!.id, true, "হ্যাঁ")).toMatchObject({ ok: true, outcome: "waiting" });
    expect(await delivered()).toEqual([]);
    await say(A, "hi");
    expect(await delivered()).toEqual([A]);
    await say(A, "hi");
    expect(await delivered()).toEqual([A]);
  });
  it("a photo lost to the 24-hour window before this fix is delivered too", async () => {
    await pair(); await withPhoto(B);
    const m = await makeMatch(A, B, "both_interested");
    const [req] = await db().insert(schema.photoRequests).values({ matchId: m.id, requester: A, owner: B, status: "approved" }).returning();
    await db().insert(schema.messages).values({ phone: A, direction: "outbound", type: "image", rawText: "x", mediaKey: "t/old.jpg", dedupeKey: `photo-${req!.id}`, status: "skipped_window" });
    await say(A, "hi");
    expect(await delivered()).toEqual([A]);
  });
  it("a request made before there was a photo is answered once the photo and permission arrive", async () => {
    await pair();
    const m = await makeMatch(A, B, "both_interested");
    expect(await requestPhoto(A, m.id)).toMatchObject({ outcome: "no_photo" });
    await withPhoto(B);
    const { setPhotoConsent } = await import("@/lib/photos");
    await setPhotoConsent(B, true, "হ্যাঁ");
    expect(await delivered()).toEqual([A]);
  });
  it("asking again after the photo arrived works, and never sends without permission", async () => {
    await pair();
    const m = await makeMatch(A, B, "both_interested");
    await requestPhoto(A, m.id);
    await withPhoto(B);
    expect(await requestPhoto(A, m.id)).toMatchObject({ outcome: "asked" });
    expect((await outbound(B)).at(-1)).toContain("অনুমতি দেবেন");
    expect(await delivered()).toEqual([]);
  });
  it("a general yes releases a request that was waiting; a general no does not refuse it", async () => {
    await pair(); await withPhoto(B);
    const m = await makeMatch(A, B, "both_interested");
    await requestPhoto(A, m.id);
    const { setPhotoConsent } = await import("@/lib/photos");
    await setPhotoConsent(B, false, "না");
    expect((await db().select().from(schema.photoRequests))[0]!.status).toBe("pending");
    expect(await delivered()).toEqual([]);
    await setPhotoConsent(B, true, "হ্যাঁ");
    expect(await delivered()).toEqual([A]);
  });
  it("typing ছবি and answering হ্যাঁ work without the LLM", async () => {
    await pair(); await withPhoto(B);
    await makeMatch(A, B, "both_interested");
    expect(await say(A, "ছবি")).toBe("done");
    expect((await outbound(A)).at(-1)).toContain("অনুমতি চেয়ে");
    expect(await say(B, "Ha")).toBe("done");
    expect(await delivered()).toEqual([A]);
    expect((await outbound(B)).at(-1)).toContain("পাঠানো হয়েছে");
  });
  it("a yes to something else, or with a condition, releases nothing", async () => {
    await pair(); await withPhoto(B);
    const m = await makeMatch(A, B, "both_interested");
    await requestPhoto(A, m.id);
    expect(await say(B, "হ্যাঁ, কিন্তু আগে ওনার ছবি দেখান")).toBe("agent");
    await db().insert(schema.messages).values({ phone: B, direction: "outbound", type: "text", rawText: "অন্য একটি প্রশ্ন", status: "sent" });
    expect(await say(B, "হ্যাঁ")).toBe("agent");
    expect(await delivered()).toEqual([]);
  });
  it("a refusal stays a refusal", async () => {
    await pair(); await withPhoto(B);
    const m = await makeMatch(A, B, "both_interested");
    await requestPhoto(A, m.id);
    expect(await say(B, "না")).toBe("done");
    expect(await requestPhoto(A, m.id)).toMatchObject({ outcome: "denied" });
    expect(await delivered()).toEqual([]);
  });
  it("nothing is delivered for a closed match", async () => {
    await pair(); await withPhoto(B);
    const m = await makeMatch(A, B, "both_interested");
    await requestPhoto(A, m.id); await away(A);
    const [req] = await db().select().from(schema.photoRequests);
    await respondToPhotoRequest(B, req!.id, true, "হ্যাঁ");
    await closeMatch(m.id, "declined", "t", "party_declined");
    await say(A, "hi");
    expect(await delivered()).toEqual([]);
  });
  it("recognises a request for the photo, and nothing longer", () => {
    for (const t of ["ছবি", "\"ছবি\"", "chobi dekhte chai", "ছবি দেখতে চাই", "Photo", "ওনার ছবি দেখান", "pic din please"]) expect(isPhotoAsk(t), t).toBe(true);
    for (const t of ["ছবি দেব না", "আমার ছবি পাঠাব", "ছবি কেমন লাগল", "photo pathabo"]) expect(isPhotoAsk(t), t).toBe(false);
  });

  const addPhotos = async (phone: string, n: number, from = 0) => {
    for (let i = from; i < from + n; i++) {
      await getStorage().put(`t/${phone}-${i}.jpg`, new Uint8Array([1, 2, 3]), "image/jpeg");
      await db().insert(schema.photos).values({ phone, r2Key: `t/${phone}-${i}.jpg`, ownerConfirmedAt: new Date(), createdAt: new Date(Date.now() - 60_000 + i * 1000) });
    }
  };
  const shown = async () => (await images()).filter((i) => i.phone === A && i.status === "sent").map((i) => i.mediaKey);
  const open = async (consent: boolean | null, photos: number) => {
    await makeUser(A, "male"); await makeUser(B, "female", {}, { photoShareConsent: consent });
    await addPhotos(B, photos);
    const m = await makeMatch(A, B, "proposed");
    await advanceMatch(m.id, "proposed");
    await respondToMatch(A, m.id, "see_details");
    return m;
  };
  it("photos come with the details, after the card, with one caption", async () => {
    await open(true, 3);
    expect(new Set(await shown()).size).toBe(3);
    const texts = await outbound(A);
    expect(texts.filter((t) => t.includes("প্রস্তাবের পক্ষের ছবি"))).toHaveLength(1);
    expect(texts.findIndex((t) => t.includes("পেশা"))).toBeLessThan(texts.findIndex((t) => t.includes("প্রস্তাবের পক্ষের ছবি")));
    expect(texts.some((t) => t.includes("আরও ছবি"))).toBe(false);
  });
  it("at most five at a time; asking shows the next ones, each once", async () => {
    await open(true, 12);
    expect(await shown()).toHaveLength(5);
    expect((await outbound(A)).at(-1)).toContain("আরও ৭টি ছবি");
    expect(await say(A, "আরও ছবি")).toBe("done");
    expect(await shown()).toHaveLength(10);
    await say(A, "aro chobi");
    expect(new Set(await shown()).size).toBe(12);
    await say(A, "more photos");
    expect(await shown()).toHaveLength(12);
    expect((await outbound(A)).at(-1)).toContain("আগেই পাঠিয়েছি");
  });
  it("an ordinary message does not bring more photos", async () => {
    await open(true, 7);
    await say(A, "hi");
    expect(await shown()).toHaveLength(5);
  });
  it("without advance permission the details come without photos, and nobody is asked yet", async () => {
    for (const consent of [false, null]) {
      await open(consent, 2);
      expect(await shown()).toHaveLength(0);
      expect((await outbound(B)).some((t) => t.includes("অনুমতি দেবেন"))).toBe(false);
      await db().delete(schema.users);
    }
  });
  it("a yes to one request covers the photos of that moment, not ones added later", async () => {
    const m = await open(false, 2);
    await requestPhoto(A, m.id);
    const [req] = await db().select().from(schema.photoRequests);
    await respondToPhotoRequest(B, req!.id, true, "হ্যাঁ");
    expect(await shown()).toHaveLength(2);
    await getStorage().put("t/later.jpg", new Uint8Array([1]), "image/jpeg");
    await db().insert(schema.photos).values({ phone: B, r2Key: "t/later.jpg", ownerConfirmedAt: new Date(), createdAt: new Date(Date.now() + 1000) });
    expect(await requestPhoto(A, m.id)).toMatchObject({ outcome: "all_shown" });
    expect(await shown()).not.toContain("t/later.jpg");
  });
  it("a photo that cannot be read does not hold up the details or the others", async () => {
    await makeUser(A, "male"); await makeUser(B, "female", {}, { photoShareConsent: true });
    await addPhotos(B, 2);
    await db().insert(schema.photos).values({ phone: B, r2Key: "t/missing.jpg", ownerConfirmedAt: new Date() });
    const m = await makeMatch(A, B, "proposed");
    await advanceMatch(m.id, "proposed");
    expect((await respondToMatch(A, m.id, "see_details")).ok).toBe(true);
    expect(await shown()).toHaveLength(2);
  });
  it("migration 0016 updates default texts only", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { sql } = await import("drizzle-orm");
    const { DEFAULT_MESSAGES } = await import("@/lib/settings-defaults");
    const { getSetting, setSetting } = await import("@/lib/settings");
    const run = async () => {
      for (const st of readFileSync(`drizzle/${readdirSync("drizzle").find((f) => f.startsWith("0016_"))}`, "utf8").split("--> statement-breakpoint")) await db().execute(sql.raw(st));
    };
    await setSetting("messages", { ...DEFAULT_MESSAGES, photo_caption: "আপনার অনুরোধ করা প্রস্তাবের ছবি।", match_offer: "admin text" });
    await run(); await run();
    expect(await getSetting("messages")).toEqual({ ...DEFAULT_MESSAGES, match_offer: "admin text" });
  });
});
