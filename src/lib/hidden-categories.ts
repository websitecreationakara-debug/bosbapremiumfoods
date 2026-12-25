type CategoryNode = { id: string; parent_id: string | null; hidden: boolean };

// Every category a customer must not see: the ones switched off under
// Admin > Categories, plus everything nested beneath them.
export function hiddenCategoryIds(categories: CategoryNode[]): Set<string> {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const hidden = new Set<string>();
  for (const category of categories) {
    // `seen` stops a parent loop in bad data from spinning forever.
    const seen = new Set<string>();
    let node: CategoryNode | undefined = category;
    while (node && !seen.has(node.id)) {
      if (node.hidden) {
        hidden.add(category.id);
        break;
      }
      seen.add(node.id);
      node = node.parent_id ? byId.get(node.parent_id) : undefined;
    }
  }
  return hidden;
}

export const inHiddenCategory = (product: { category_id: string | null }, hidden: Set<string>) =>
  !!product.category_id && hidden.has(product.category_id);
