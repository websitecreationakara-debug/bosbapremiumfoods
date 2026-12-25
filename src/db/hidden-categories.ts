import { getDb } from "@/db";
import { categories } from "@/db/schema";
import { hiddenCategoryIds, inHiddenCategory } from "@/lib/hidden-categories";

// Drops products in hidden categories from anything a customer (or a catalogue
// feed) is about to see. Server only.
export async function withoutHiddenCategories<T extends { category_id: string | null }>(
  rows: T[],
): Promise<T[]> {
  const hidden = hiddenCategoryIds(await getDb().select().from(categories));
  return hidden.size ? rows.filter((r) => !inHiddenCategory(r, hidden)) : rows;
}
