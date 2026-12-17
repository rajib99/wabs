import { inArray } from "drizzle-orm";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Badge, Card, PageTitle } from "@/components/ui/card";
import { Input, Select } from "@/components/ui/input";
import { requireRole } from "@/lib/admin-auth";
import { db, schema } from "@/lib/db";
import { allDistricts, districtLabel } from "@/lib/matching/districts";
import { ANSWER_FILTERS, MATCH, PAGE_SIZES, type Params, PAYMENT, PHOTO, readFilters, searchUsers, SEEN, SORTS, STAGES, usersHref } from "@/lib/user-search";

export const dynamic = "force-dynamic";

const GENDER: Record<string, string> = { male: "পুরুষ", female: "মহিলা" };
const LABELS = { religion: "ধর্ম", marital_status: "বৈবাহিক অবস্থা", district: "জেলা", education: "শিক্ষা", job_type: "চাকরির ধরন" };
const when = (d: Date | null) => (d ? d.toLocaleDateString("en-GB", { timeZone: "Asia/Dhaka" }) : "—");
const listOf = (table: Record<string, { label: string }>): [string, string][] => Object.entries(table).map(([value, t]) => [value, t.label]);

export default async function UsersPage({ searchParams }: { searchParams: Promise<Params> }) {
  await requireRole("owner");
  const filters = readFilters(await searchParams);
  const [{ rows, total, page, pages, size }, bank] = await Promise.all([
    searchUsers(filters), db().select().from(schema.questions).where(inArray(schema.questions.key, [...ANSWER_FILTERS])),
  ]);
  const options = (key: (typeof ANSWER_FILTERS)[number]): [string, string][] => key === "district"
    ? allDistricts().map((d) => [d.slug, d.bn])
    : ((bank.find((q) => q.key === key)?.options ?? []) as { value: string; label: string }[]).map((o) => [o.value, o.label]);
  const select = (name: string, label: string, list: [string, string][]) => (
    <label className="flex flex-col gap-1 text-sm">{label}
      <Select name={name} defaultValue={filters[name] ?? ""}><option value="">সব</option>{list.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</Select>
    </label>
  );
  const input = (name: string, label: string, type: string) => (
    <label className="flex flex-col gap-1 text-sm">{label}<Input type={type} name={name} defaultValue={filters[name]} min={type === "number" ? 18 : undefined} max={type === "number" ? 99 : undefined} /></label>
  );
  const more = ["age_min", "age_max", ...ANSWER_FILTERS, "photo", "match", "payment", "from", "to"].filter((k) => filters[k]).length;
  const filtered = Object.keys(filters).some((k) => !["sort", "size", "page"].includes(k));
  const first = total ? (page - 1) * size + 1 : 0;
  const link = "inline-flex min-h-10 items-center rounded-md border bg-card px-3 text-sm";
  const nav = pages > 1 && (
    <nav aria-label="পাতা" className="flex flex-wrap items-center gap-2">
      {page > 1 && <><Link className={link} href={usersHref(filters, { page: "1" })}>প্রথম</Link><Link className={link} href={usersHref(filters, { page: String(page - 1) })}>← আগের</Link></>}
      <span className="text-sm tabular-nums">পাতা {page} / {pages}</span>
      {page < pages && <><Link className={link} href={usersHref(filters, { page: String(page + 1) })}>পরের →</Link><Link className={link} href={usersHref(filters, { page: String(pages) })}>শেষ</Link></>}
    </nav>
  );
  return (
    <>
      <PageTitle>ব্যবহারকারী</PageTitle>
      {/* The key makes the fields follow the address when filters are cleared. */}
      <form key={usersHref(filters)} className="flex flex-col gap-3">
        <div className="flex gap-2">
          <Input name="q" defaultValue={filters.q} placeholder="ফোন নম্বর বা নাম" aria-label="খুঁজুন" />
          <Button>খুঁজুন</Button>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {select("stage", "কোন ধাপে", listOf(STAGES))}
          {select("gender", "পাত্র/পাত্রী", Object.entries(GENDER))}
          {select("seen", "শেষ কবে লিখেছেন", listOf(SEEN))}
          <label className="flex flex-col gap-1 text-sm">সাজানো<Select name="sort" defaultValue={filters.sort ?? "new"}>{listOf(SORTS).map(([v, t]) => <option key={v} value={v}>{t}</option>)}</Select></label>
          <label className="flex flex-col gap-1 text-sm">প্রতি পাতায়<Select name="size" defaultValue={String(size)}>{PAGE_SIZES.map((n) => <option key={n}>{n}</option>)}</Select></label>
        </div>
        <details open={more > 0}>
          <summary className="cursor-pointer text-sm">আরও ফিল্টার {more > 0 && <Badge>{more}</Badge>}</summary>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {input("age_min", "বয়স কমপক্ষে", "number")}
            {input("age_max", "বয়স সর্বোচ্চ", "number")}
            {ANSWER_FILTERS.map((key) => <div key={key}>{select(key, LABELS[key], options(key))}</div>)}
            {select("photo", "ছবি", listOf(PHOTO))}
            {select("match", "প্রস্তাব", listOf(MATCH))}
            {select("payment", "পেমেন্ট", listOf(PAYMENT))}
            {input("from", "যোগ দিয়েছেন (থেকে)", "date")}
            {input("to", "যোগ দিয়েছেন (পর্যন্ত)", "date")}
          </div>
        </details>
      </form>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm tabular-nums">{total} জন{total > 0 && `, দেখানো হচ্ছে ${first}-${first + rows.length - 1}`}</span>
        {filtered && <Link href="/admin/users" className="text-sm underline">ফিল্টার মুছুন</Link>}
        <div className="ml-auto">{nav}</div>
      </div>
      <Card className="overflow-x-auto p-0">
        <table className="w-full text-sm">
          <thead className="bg-muted text-left"><tr>{["আইডি / নম্বর", "নাম", "পাত্র/পাত্রী", "বয়স", "জেলা", "অবস্থা", "প্রোফাইল", "শেষ মেসেজ", "যোগ দিয়েছেন"].map((h) => <th key={h} className="whitespace-nowrap p-2 first:pl-4 last:pr-4">{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((u) => (
              <tr key={u.phone} className="border-t">
                <td className="p-2 pl-4"><Link className="break-all underline" href={`/admin/users/${encodeURIComponent(u.phone)}`}>{u.phone}</Link>{u.contactPhone && u.contactPhone !== u.phone && <div className="text-xs text-muted-foreground">{u.contactPhone}{!u.contactPhoneVerified && " (যাচাই হয়নি)"}</div>}</td>
                <td className="p-2">{u.name ?? "—"}</td>
                <td className="p-2">{GENDER[u.gender ?? ""] ?? "—"}</td>
                <td className="p-2 tabular-nums">{u.age == null ? "—" : String(u.age)}</td>
                <td className="p-2">{u.district == null ? "—" : districtLabel(String(u.district))}</td>
                <td className="p-2"><Badge>{u.status}</Badge>{u.blocked && <Badge className="ml-1">blocked</Badge>}</td>
                <td className="p-2">{u.profileComplete ? "সম্পূর্ণ" : "অসম্পূর্ণ"}</td>
                <td className="whitespace-nowrap p-2 tabular-nums">{when(u.lastInboundAt)}</td>
                <td className="whitespace-nowrap p-2 pr-4 tabular-nums">{when(u.createdAt)}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={9} className="p-4 text-muted-foreground">কাউকে পাওয়া যায়নি।</td></tr>}
          </tbody>
        </table>
      </Card>
      {nav}
    </>
  );
}
